// The hosted demo (FINANCE_PUBLIC_DEMO): open to anyone with no sign-in, over untracked demo data only,
// and nothing a visitor sends changes a file.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SystemResponse } from '../src/shared/api';
import { addDays, addMonths, today } from '../src/shared/dates';
import { createApp, type App } from '../src/server/app';
import { loadConfig, PROJECT_ROOT } from '../src/server/config';

const DEMO = { FINANCE_PUBLIC_DEMO: '1' };
const HOST = 'demo.example.test';
// A visitor, through a reverse proxy: not a direct local request, which needs no login anywhere.
const VISITOR = { host: HOST, 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' };
const CSRF = { 'x-finance-csrf': '1', 'content-type': 'application/json' };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-publicdemo-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const envFor = (env: Record<string, string>, dataName = 'demo-data') => ({ FINANCE_DATA_DIR: path.join(dir, dataName), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_INBOX_DIR: path.join(dir, 'inbox'), FINANCE_ALLOWED_HOSTS: HOST, ...env });

async function open(env: Record<string, string>, dataName = 'demo-data', web?: string): Promise<App> {
  const config = loadConfig({ FINANCE_WATCH: '0', ...envFor(env, dataName) });
  config.webDist = web ?? path.join(dir, 'no-web');
  return createApp(config, { version: 'test', env });
}

/** The data made first, as the demo's start-up does before serving. */
async function demoData(dataName = 'demo-data'): Promise<void> {
  await (await open({}, dataName)).close();
}

const ask = (app: App, p: string, method = 'GET', headers: Record<string, string> = VISITOR, body?: string) => app.app.request(`http://${HOST}${p}`, { method, headers, ...(body === undefined ? {} : { body }) });

/** How many answers are held: one more for each that had to be worked out. */
const cacheSize = (analytics: object) => (analytics as { cache: Map<string, unknown> }).cache.size;

/** Every file under a folder, by what it holds. */
async function files(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const list = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
  return Object.fromEntries(await Promise.all(list.map(async (f) => [path.relative(root, f), createHash('sha256').update(await readFile(f)).digest('hex')] as const)));
}

describe('FINANCE_PUBLIC_DEMO is refused', () => {
  it('over data not generated yet', async () => {
    await expect(open(DEMO)).rejects.toThrow(/generated first/);
  });

  it('over a data directory not named as a demo', async () => {
    await demoData('data');
    await expect(open(DEMO, 'data')).rejects.toThrow(/not a demo directory/);
  });

  it('over data tracked in git, even one called demo', async () => {
    await demoData();
    execFileSync('git', ['init', '-q'], { cwd: dir });
    await expect(open(DEMO)).rejects.toThrow(/tracked in git/);
  });

  it('over a repository git cannot check, and a link called demo to data that is not', async () => {
    await demoData();
    await writeFile(path.join(dir, '.git'), 'gitdir: /nowhere\n');
    await expect(open(DEMO)).rejects.toThrow(/git can't check/);
    await rm(path.join(dir, '.git'));
    await demoData('data');
    await symlink(path.join(dir, 'data'), path.join(dir, 'demo-link'));
    await expect(open(DEMO, 'demo-link')).rejects.toThrow(/not a demo directory/);
  });

  it('but not over demo data that a repository ignores, as this one does', async () => {
    await demoData();
    execFileSync('git', ['init', '-q'], { cwd: dir });
    await writeFile(path.join(dir, '.gitignore'), 'demo-data/\n');
    await (await open(DEMO)).close();
  });

  it.each([
    ['a login', 'FINANCE_USERNAME'],
    ['a login', 'FINANCE_PASSWORD_HASH'],
    ['a login', 'FINANCE_SESSION_SECRET'],
    ['a login', 'FINANCE_OIDC_CLIENT_ID'],
    ['a login', 'FINANCE_OIDC_CLIENT_SECRET'],
    ['a login', 'FINANCE_DEMO_CODESPACE'],
    ['a model provider', 'ANTHROPIC_API_KEY'],
    ['a model provider', 'INFERENCE_BASE_URL'],
    ['a model provider', 'INFERENCE_API_KEY'],
    ['a model provider', 'FINANCE_PROVIDERS_FILE'],
    ['a model provider', 'FINANCE_AGY_BIN'],
    ['a live feed', 'FINANCE_T212_API_KEY'],
    ['a live feed', 'FINANCE_T212_API_SECRET'],
  ])('with %s set (%s), and does not repeat its value', async (what, name) => {
    await demoData();
    const err = await open({ ...DEMO, [name]: name === 'FINANCE_DEMO_CODESPACE' ? '1' : 'invented-value' }).then(() => null, (e: Error) => e);
    expect(err?.message).toContain(what);
    expect(err?.message).toContain(name);
    expect(err?.message).not.toContain('invented-value');
  });

  it('by the server itself, before it listens on a public address over data tracked in git', async () => {
    await demoData();
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/main.ts'], { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 50_000, env: { PATH: process.env.PATH, HOME: dir, HOST: '0.0.0.0', PORT: '0', ...envFor(DEMO) } });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/tracked in git/);
    expect(run.stdout).not.toMatch(/listening/);
  }, 60_000);
});

describe('the hosted demo', () => {
  let app: App;
  beforeEach(async () => {
    await demoData();
    app = await open(DEMO);
  });
  afterEach(() => app.close());

  it('refuses every route that is not GET or HEAD, and no request changes a file', async () => {
    // From the running app, so a route added later is covered. `ALL` is a middleware, or the 404 at the end.
    const routes = [...new Map(app.app.routes.filter((r) => r.method !== 'ALL').map((r) => [`${r.method} ${r.path}`, r])).values()].map((r) => ({ method: r.method, path: r.path.replace(/:\w+(\{[^}]*\})?/g, 'x').replace('*', 'x') }));
    const changing = routes.filter((r) => r.method !== 'GET');
    expect(changing.length).toBeGreaterThan(130);
    const before = await files(dir);
    for (const r of changing) {
      const res = await ask(app, r.path, r.method, { ...VISITOR, ...CSRF, origin: `https://${HOST}` }, r.method === 'DELETE' ? undefined : '{}');
      expect([`${r.method} ${r.path}`, res.status, ((await res.json()) as { code?: string }).code]).toEqual([`${r.method} ${r.path}`, 403, 'demo_read_only']);
    }
    // Reads write nothing either, whatever they answer.
    for (const r of routes.filter((x) => x.method === 'GET')) {
      const res = await ask(app, r.path);
      expect([r.path, res.status < 500]).toEqual([r.path, true]);
      await res.arrayBuffer();
    }
    expect(await files(dir)).toEqual(before);
  }, 60_000);

  it('refuses any other method, on any address, with or without the CSRF header', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'PROPFIND']) {
      for (const p of ['/', '/accounts', '/api/health', '/api/nothing-here', '/api/audit', '/api/events', '/api/auth/login']) {
        expect([method, p, (await ask(app, p, method)).status]).toEqual([method, p, 403]);
      }
    }
  });

  it('answers reads with no session, and still only for its own Host', async () => {
    expect((await ask(app, '/api/summary')).status).toBe(200);
    expect((await ask(app, '/api/summary', 'HEAD')).status).toBe(200);
    expect(await (await ask(app, '/api/auth/status')).json()).toMatchObject({ configured: false, user: null, demoLogin: null, publicDemo: true });
    expect((await app.app.request('http://evil.example/api/summary', { headers: { ...VISITOR, host: 'evil.example' } })).status).toBe(421);
  });

  it('hides what is about the server', async () => {
    for (const p of ['/api/audit', '/api/audit/export', '/api/audit/verify', '/api/sessions', '/api/sessions/running', '/api/tokens', '/api/git/log', '/api/auth/oidc/login', '/api/auth/oidc/callback', '/api/%61udit']) {
      const res = await ask(app, p);
      expect([p, res.status, ((await res.json()) as { code?: string }).code]).toEqual([p, 404, 'demo_hidden']);
    }
  });

  it('holds no event stream open', async () => {
    const res = await ask(app, '/api/events');
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
  });

  it('says nothing of the server: /api/system has the allowed fields and no path', async () => {
    const res = await ask(app, '/api/system?refresh=1');
    const text = await res.text();
    const system = JSON.parse(text) as SystemResponse;
    expect(Object.keys(system).sort()).toEqual(['auth', 'counts', 'dataDir', 'engines', 'formatVersion', 'git', 'inbox', 'inboxDir', 'providers', 'selectedEngine', 'version', 'workDir']);
    expect(system).toMatchObject({ version: 'test', dataDir: '', inboxDir: '', workDir: '', engines: [], providers: [], selectedEngine: null, inbox: { dir: '' }, git: { enabled: false, dirty: 0 } });
    const bootstrap = await (await ask(app, '/api/bootstrap')).text();
    expect(JSON.parse(bootstrap)).toMatchObject({ demo: true, publicDemo: true, dataDir: '', inboxDir: '' });
    for (const body of [text, bootstrap]) {
      expect(body).not.toContain(dir);
      expect(body).not.toContain(os.homedir());
    }
  });

  it('keeps report dates inside its data, so ranges past it are one answer, worked out once', async () => {
    const [first, last] = [addMonths(today(), -6), today()];
    const { store, analytics } = app.ctx;
    await store.upsertAccount({ id: 'main', name: 'Example current account', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: `${first}T00:00:00Z`, updatedAt: `${first}T00:00:00Z` });
    await store.addTransactions([first, last].map((date, i) => ({ id: `tx_${String(i).repeat(16)}`, accountId: 'main', date, amount: -10, currency: 'GBP', description: 'EXAMPLE SHOP', source: {}, createdAt: `${first}T00:00:00Z` })), 'test: rows');
    expect(analytics.span).toEqual({ first, last });
    const outside = [['1900-01-01', '2199-12-31'], ['1950-06-15', '2100-01-01'], [addDays(first, -1), addDays(last, 1)]];
    for (const [route, a, b] of [['/api/estate', 'from', 'to'], ['/api/estate/change', 'since', 'to'], ['/api/cashflow', 'from', 'to'], ['/api/spending', 'from', 'to'], ['/api/projections', 'pastFrom', 'pastTo']] as const) {
      const whole = await (await ask(app, `${route}?${a}=${first}&${b}=${last}`)).text();
      const kept = cacheSize(analytics);
      for (const [from, to] of outside) {
        const res = await ask(app, `${route}?${a}=${from}&${b}=${to}`);
        expect([route, from, res.status, await res.text()]).toEqual([route, from, 200, whole]);
      }
      expect([route, cacheSize(analytics)]).toEqual([route, kept]);
    }
    // Wholly before or after it: its first or last day. A date that is none, or a range backwards, is still refused.
    expect((await ask(app, '/api/spending?from=1900-01-01&to=1950-01-01')).status).toBe(200);
    expect((await ask(app, '/api/spending?from=2100-01-01&to=2150-01-01')).status).toBe(200);
    expect((await ask(app, '/api/spending?from=2026-02-30&to=2026-03-01')).status).toBe(400);
    expect((await ask(app, '/api/spending?from=2150-01-01&to=2100-01-01')).status).toBe(400);
  });

  it('gives crawlers a robots.txt, not a page', async () => {
    const res = await ask(app, '/robots.txt');
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await res.text()).toBe('User-agent: *\nAllow: /\n');
  });

  it('lets answers be kept for a minute, never a refusal, an error or the health check', async () => {
    const kept = async (p: string, method = 'GET') => (await ask(app, p, method)).headers.get('cache-control');
    expect(await kept('/api/summary')).toBe('public, max-age=60');
    expect(await kept('/api/nothing-here')).toBe('no-store');
    expect(await kept('/api/audit')).toBe('no-store');
    expect(await kept('/api/summary', 'POST')).toBe('no-store');
    expect(await kept('/api/health')).toBe('no-store');
  });
});

describe('without FINANCE_PUBLIC_DEMO', () => {
  it('a visitor needs a login, nothing is kept by a cache, and pages ask not to be listed', async () => {
    await demoData();
    const web = path.join(dir, 'web');
    await mkdir(web);
    await writeFile(path.join(web, 'index.html'), '<!doctype html><head><meta name="robots" content="noindex, nofollow" /><title>x</title></head>');
    const closed = await open({}, 'demo-data', web);
    try {
      expect((await ask(closed, '/api/summary')).status).toBe(403);
      expect((await closed.app.request('http://localhost/api/summary', { headers: { host: 'localhost' } })).headers.get('cache-control')).toBe('no-store');
      expect(await (await closed.app.request('http://localhost/api/bootstrap', { headers: { host: 'localhost' } })).json()).not.toHaveProperty('publicDemo');
      expect(await (await ask(closed, '/')).text()).toContain('noindex');
      expect(await (await ask(closed, '/robots.txt')).text()).not.toContain('Allow');
    } finally {
      await closed.close();
    }
    const demo = await open(DEMO, 'demo-data', web);
    try {
      for (const p of ['/', '/accounts']) {
        const page = await (await ask(demo, p)).text();
        expect(page).toContain('<title>x</title>');
        expect(page).not.toContain('robots');
      }
    } finally {
      await demo.close();
    }
  });
});
