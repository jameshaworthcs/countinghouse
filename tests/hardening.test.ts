// Guards a caller tries to get past: a session after signing out, passwords tried all at once, a body
// with no size given, a flood of refusals, a name that only looks local, a formula in an export.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { AuditLog, maskIdentifiers } from '../src/server/audit';
import { Auth, hashPassword, SESSION_IDLE_SECONDS, SESSION_MAX_SECONDS, SessionGeneration } from '../src/server/auth';
import { BODY_LIMITS, bodyLimitFor } from '../src/server/bodylimit';
import { isLoopbackHost, loadConfig } from '../src/server/config';
import { csvCell } from '../src/server/context';
import { GitCommitter } from '../src/server/git';
import type { AuditResponse, AuditVerifyResponse } from '../src/shared/audit';

const HOST = 'finance.example.test';
const CSRF = { 'x-finance-csrf': '1' };
const JSON_HEADERS = { ...CSRF, 'content-type': 'application/json' };
const DAY = 86_400_000;

let dir: string;
// One hash for every start: a new one is a new password, which signs everyone out by itself.
let passwordHash: string;
beforeAll(async () => {
  passwordHash = await hashPassword('correct horse');
});
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-hardening-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function makeApp(): Promise<App> {
  const env = { FINANCE_USERNAME: 'james', FINANCE_PASSWORD_HASH: passwordHash, FINANCE_SESSION_SECRET: 'x'.repeat(40) };
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', FINANCE_ALLOWED_HOSTS: HOST, ...env });
  config.webDist = path.join(dir, 'no-web');
  return createApp(config, { version: 'test', env, inbox: false, pauseJobs: true });
}
const client = (app: App, ip = '100.64.0.2') => (p: string, init: RequestInit = {}) =>
  Promise.resolve(app.app.request(`http://${HOST}${p}`, { ...init, headers: { host: HOST, 'x-forwarded-for': ip, 'x-forwarded-proto': 'https', ...(init.headers as Record<string, string> | undefined) } }));
async function signIn(req: ReturnType<typeof client>): Promise<string> {
  const res = await req('/api/auth/login', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username: 'james', password: 'correct horse' }) });
  expect(res.status).toBe(200);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

describe('a session', () => {
  it('ends on the server when you sign out, on every device and after a restart', async () => {
    let app = await makeApp();
    try {
      let req = client(app);
      const laptop = await signIn(req);
      const phone = await signIn(req);
      for (const cookie of [laptop, phone]) expect((await req('/api/accounts', { headers: { cookie } })).status).toBe(200);
      expect((await req('/api/auth/logout', { method: 'POST', headers: { ...CSRF, cookie: laptop } })).status).toBe(200);
      for (const cookie of [laptop, phone]) expect((await req('/api/accounts', { headers: { cookie } })).status).toBe(401);
      expect((await stat(path.join(dir, 'work', 'session-generation'))).mode & 0o777).toBe(0o600);

      await app.close();
      app = await makeApp();
      req = client(app);
      for (const cookie of [laptop, phone]) expect((await req('/api/accounts', { headers: { cookie } })).status).toBe(401);
      expect((await req('/api/accounts', { headers: { cookie: await signIn(req) } })).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('is not signed out by someone who is not signed in, nor by a restart', async () => {
    let app = await makeApp();
    try {
      const cookie = await signIn(client(app));
      expect((await client(app)('/api/auth/logout', { method: 'POST', headers: CSRF })).status).toBe(401);
      await app.close();
      app = await makeApp();
      expect((await client(app)('/api/accounts', { headers: { cookie } })).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('is told nothing more on an event stream it opened before signing out', async () => {
    const app = await makeApp();
    try {
      const req = client(app);
      const cookie = await signIn(req);
      const reader = ((await req('/api/events', { headers: { cookie } })).body as ReadableStream<Uint8Array>).getReader();
      const text = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await text()).toContain('hello');
      await app.ctx.store.setRules([], 'rules: before signing out');
      expect(await text()).toContain('event: data');
      await req('/api/auth/logout', { method: 'POST', headers: { ...CSRF, cookie } });
      await app.ctx.store.setRules([], 'rules: after signing out');
      const next = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r('nothing'), 100))]);
      expect(next).toBe('nothing');
      await reader.cancel();
    } finally {
      await app.close();
    }
  });

  it('lasts 14 days unused and 30 in all, however often it is used', () => {
    const auth = new Auth({ username: 'james', passwordHash: 'scrypt:1:1:1:x:x', secret: Buffer.alloc(32, 1) });
    const start = Date.UTC(2026, 9, 1);
    let token = auth.issue('james', start);
    expect(auth.verify(token, start + 13 * DAY)).toMatchObject({ user: 'james', signedInAt: start });
    expect(auth.verify(token, start + SESSION_IDLE_SECONDS * 1000 + 1000)).toBeNull();
    // Used every day and carried on each time it may be: it still ends 30 days after signing in.
    let last = start;
    for (let now = start; now < start + 40 * DAY; now += DAY) {
      const session = auth.verify(token, now);
      if (!session) break;
      last = now;
      expect(session.signedInAt).toBe(start);
      if (auth.shouldRefresh(session, now)) token = auth.issue('james', now, session.signedInAt);
    }
    expect(last).toBe(start + SESSION_MAX_SECONDS * 1000);
    // Once it is as late as it can be, it is not set again on every request.
    expect(auth.shouldRefresh(auth.verify(token, last)!, last)).toBe(false);
  });

  it('gets a later cookie in use, and 401 once 30 days are up', async () => {
    const app = await makeApp();
    try {
      const req = client(app);
      let cookie = await signIn(req);
      const start = Date.now();
      for (const day of [8, 16, 24, 29]) {
        vi.useFakeTimers({ toFake: ['Date'], now: start + day * DAY });
        const res = await req('/api/accounts', { headers: { cookie } });
        expect(res.status, `day ${day}`).toBe(200);
        cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      }
      vi.setSystemTime(start + 31 * DAY);
      expect((await req('/api/accounts', { headers: { cookie } })).status).toBe(401);
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it('does not come back when the work area loses the number, or keeps a damaged one', async () => {
    const secret = Buffer.alloc(32, 1);
    const cfg = { username: 'james', passwordHash: 'scrypt:1:1:1:x:x', secret };
    const file = path.join(dir, 'session-generation');
    writeFileSync(file, '1000\n');
    const auth = new Auth({ ...cfg, generation: await SessionGeneration.open(dir) });
    const old = auth.issue('james');
    expect(auth.verify(old)).not.toBeNull();
    expect(await auth.revokeSessions()).toBe(true);
    expect(auth.verify(old)).toBeNull();
    for (const damaged of [undefined, '', 'nonsense']) {
      if (damaged === undefined) await rm(file);
      else writeFileSync(file, damaged);
      expect(new Auth({ ...cfg, generation: await SessionGeneration.open(dir) }).verify(old)).toBeNull();
      expect(Number(readFileSync(file, 'utf8'))).toBeGreaterThan(1000);
    }
  });
});

describe('sessions ended up to a time', () => {
  const DAY = 86_400_000;
  const cfg = { username: 'james', passwordHash: 'scrypt:1:1:1:x:x', secret: Buffer.alloc(32, 1) };

  it('stay ended after a restart, carried on or not, and signing out everywhere still ends the rest', async () => {
    const file = path.join(dir, 'session-generation');
    writeFileSync(file, '1000\n');
    const now = Date.now();
    const generation = await SessionGeneration.open(dir);
    const auth = new Auth({ ...cfg, generation });
    const [old, newer] = [auth.issue('james', now, now - 2 * DAY), auth.issue('james', now, now - DAY)];
    // A file from before there was a second line counts as it did.
    expect([auth.verify(old), auth.verify(newer)]).not.toContain(null);
    expect(await generation.endUntil(Math.floor((now - 1.5 * DAY) / 1000))).toBe(true);
    const restarted = new Auth({ ...cfg, generation: await SessionGeneration.open(dir) });
    for (const a of [auth, restarted]) {
      expect(a.verify(old)).toBeNull();
      expect(a.verify(a.issue('james', now, now - 2 * DAY))).toBeNull();
      expect(a.verify(newer)).not.toBeNull();
    }
    expect(await restarted.revokeSessions()).toBe(true);
    expect(restarted.verify(newer)).toBeNull();
    expect(restarted.verify(restarted.issue('james'))).not.toBeNull();
    expect(readFileSync(file, 'utf8')).toMatch(/^\d+\n$/);
  });
});

describe('passwords tried all at once', () => {
  it('lets 10 through to be checked, however many are sent together', async () => {
    const auth = new Auth({ username: 'james', passwordHash, secret: Buffer.alloc(32, 1) });
    const answers = await Promise.all(Array.from({ length: 60 }, (_, i) => auth.login('james', `guess ${i}`, '100.64.0.2')));
    expect(answers.filter((a) => a === 'invalid')).toHaveLength(10);
    expect(answers.filter((a) => a === 'throttled')).toHaveLength(50);
    expect(await auth.login('james', 'correct horse', '100.64.0.2')).toBe('throttled');
    // Another client is not held up by it…
    expect(await auth.login('james', 'correct horse', '100.64.0.9')).toBe('ok');
    // …until there have been 50 in all.
    const spread = await Promise.all(Array.from({ length: 80 }, (_, i) => auth.login('james', 'wrong', `client ${i}`)));
    expect(spread.filter((a) => a === 'invalid')).toHaveLength(40);
  });

  it('forgives a client’s failures when it gets it right, but not those still being checked', async () => {
    const auth = new Auth({ username: 'james', passwordHash, secret: Buffer.alloc(32, 1) });
    for (let i = 0; i < 9; i++) await auth.login('james', 'wrong', 'a');
    expect(await auth.login('james', 'correct horse', 'a')).toBe('ok');
    const together = await Promise.all(['correct horse', ...Array.from({ length: 9 }, () => 'wrong')].map((p) => auth.login('james', p, 'a')));
    expect(together.filter((a) => a === 'ok')).toHaveLength(1);
    expect(together.filter((a) => a === 'invalid')).toHaveLength(9);
    // Four are checked at a time, the right one among the first, so at least three failed after it did not.
    for (let i = 0; i < 7; i++) await auth.login('james', 'wrong', 'a');
    expect(auth.isThrottled('a')).toBe(true);
  });
});

describe('a request body', () => {
  /** A body sent in 1 MB pieces with no size given, and how many pieces were asked for. */
  function chunked(pieces: number) {
    const sent = { pieces: 0 };
    const chunk = new TextEncoder().encode(' '.repeat(1024 * 1024));
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (sent.pieces >= pieces) return c.close();
          sent.pieces++;
          c.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    return { sent, init: { method: 'POST', body, duplex: 'half' } as RequestInit };
  }

  it('is not read at all when no one is signed in, whatever its size', async () => {
    const app = await makeApp();
    try {
      const req = client(app);
      for (const p of ['/api/accounts', '/api/imports', '/api/imports/imp_1/draft']) {
        const { sent, init } = chunked(64);
        expect((await req(p, { ...init, headers: JSON_HEADERS })).status, p).toBe(401);
        expect(sent.pieces, p).toBe(0);
      }
      // One refused for its missing CSRF header, neither.
      const { sent, init } = chunked(64);
      expect((await req('/api/accounts', { ...init, headers: { 'content-type': 'application/json' } })).status).toBe(403);
      expect(sent.pieces).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('stops at the limit as it arrives: signing in, a change and an upload', async () => {
    const app = await makeApp();
    try {
      const req = client(app);
      const login = chunked(64);
      const refused = await req('/api/auth/login', { ...login.init, headers: JSON_HEADERS });
      expect([refused.status, await refused.json()]).toEqual([413, { error: 'This is too big: the limit is 16 KB.', code: 'too_large' }]);
      expect(login.sent.pieces).toBe(1);
      expect((await req('/api/auth/login', { method: 'POST', headers: { ...JSON_HEADERS, 'content-length': '20000' }, body: '{}' })).status).toBe(413);

      const cookie = await signIn(req);
      const change = chunked(64);
      expect((await req('/api/accounts', { ...change.init, headers: { ...JSON_HEADERS, cookie } })).status).toBe(413);
      expect(change.sent.pieces).toBe(BODY_LIMITS.json / (1024 * 1024) + 1);

      const { upload } = BODY_LIMITS;
      BODY_LIMITS.upload = 2 * 1024 * 1024;
      try {
        const file = chunked(64);
        const res = await req('/api/imports', { ...file.init, headers: { ...CSRF, 'content-type': 'multipart/form-data; boundary=x', cookie } });
        expect(res.status).toBe(413);
        expect(file.sent.pieces).toBe(3);
      } finally {
        BODY_LIMITS.upload = upload;
      }
      // One under the limit, with no size given, is read as it was.
      const small = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{"id":"test-card","name":"Test card","type":"credit_card"}')), c.close()) });
      expect((await req('/api/accounts', { method: 'POST', body: small, duplex: 'half', headers: { ...JSON_HEADERS, cookie } })).status).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('keeps room for files and drafts', () => {
    expect(bodyLimitFor('POST', '/api/imports')).toBe(BODY_LIMITS.upload);
    expect(bodyLimitFor('POST', '/api/transactions/tx_1/receipts')).toBe(BODY_LIMITS.upload);
    expect(bodyLimitFor('PUT', '/api/imports/imp_1/draft')).toBe(BODY_LIMITS.draft);
    expect(bodyLimitFor('POST', '/api/imports/imp_1/commit')).toBe(BODY_LIMITS.json);
    expect(bodyLimitFor('POST', '/api/auth/login')).toBe(BODY_LIMITS.auth);
  });

  it('is refused over a real connection too, and the server goes on answering', async () => {
    const app = await makeApp();
    const server = serve({ fetch: app.app.fetch.bind(app.app), hostname: '127.0.0.1', port: 0 }) as http.Server;
    try {
      await new Promise((r) => (server.listening ? r(null) : server.once('listening', () => r(null))));
      const port = (server.address() as AddressInfo).port;
      const status = await new Promise<number>((resolve, reject) => {
        let answered = false;
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/accounts', headers: JSON_HEADERS }, (res) => {
          answered = true;
          res.resume();
          resolve(res.statusCode!);
          req.destroy();
        });
        req.on('error', (err) => (answered ? undefined : reject(err)));
        const chunk = Buffer.alloc(256 * 1024, 32);
        const write = () => {
          if (!answered && !req.destroyed) req.write(chunk, () => setImmediate(write));
        };
        write();
      });
      expect(status).toBe(401);
      const url = `http://127.0.0.1:${port}`;
      expect((await fetch(`${url}/api/health`)).status).toBe(200);

      // Signed in, a change and a file sent in chunks are read whole.
      const login = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ username: 'james', password: 'correct horse' }) });
      const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
      const stream = (...parts: string[]) => new ReadableStream<Uint8Array>({ start: (c) => (parts.forEach((p) => c.enqueue(new TextEncoder().encode(p))), c.close()) });
      const post = (p: string, type: string, body: ReadableStream<Uint8Array>) => fetch(url + p, { method: 'POST', headers: { ...CSRF, cookie, 'content-type': type }, body, duplex: 'half' });
      expect((await post('/api/accounts', 'application/json', stream('{"id":"test-card",', '"name":"Test card","type":"credit_card"}'))).status).toBe(201);
      const form = stream('--x\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\nDate,Description,', 'Amount\r\n01/09/2026,EXAMPLE SHOP,-4.20\r\n\r\n--x--\r\n');
      const upload = await post('/api/imports', 'multipart/form-data; boundary=x', form);
      expect([upload.status, await upload.json()]).toMatchObject([201, { results: [{ fileName: 'a.csv', id: expect.any(String) as string }] }]);
    } finally {
      server.closeAllConnections();
      server.close();
      await app.close();
    }
  });
});

describe('refusals in the audit log', () => {
  const auditFile = () => path.join(dir, 'work', 'audit', readdirSync(path.join(dir, 'work', 'audit'))[0]!);

  it('never hold what was sent, and are counted once there are many from one address', async () => {
    const app = await makeApp();
    try {
      const flood = client(app, '100.64.0.9');
      const body = JSON.stringify(Object.fromEntries(Array.from({ length: 24 }, (_, k) => [`k${k}`, 'zebra '.repeat(48)])));
      const send = () => flood('/api/accounts', { method: 'POST', headers: JSON_HEADERS, body });
      for (let i = 0; i < 20; i++) expect((await send()).status).toBe(401);
      const size = statSync(auditFile()).size;
      for (let i = 0; i < 180; i++) await send();
      // Refused sign-ins count with the rest.
      for (let i = 0; i < 3; i++) await flood('/api/auth/oidc/callback');
      expect(statSync(auditFile()).size).toBe(size);
      expect(await readFile(auditFile(), 'utf8')).not.toContain('zebra');

      // Another address is still written in full, and so is what you do.
      const req = client(app);
      await req('/api/settings', { method: 'PUT', headers: JSON_HEADERS, body: '{}' });
      const cookie = await signIn(req);
      const entries = async () => ((await (await req('/api/audit?limit=300', { headers: { cookie } })).json()) as AuditResponse).entries;
      expect((await entries()).slice(0, 2).map((e) => e.action)).toEqual(['auth.sign-in', 'request']);
      expect((await entries())[1]!.request).toMatchObject({ path: '/api/settings', status: 401, contentType: 'application/json' });
      expect((await entries())[1]!.request).not.toHaveProperty('body');

      // When the quarter of an hour is up, one entry says how many more there were.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 });
      await req('/api/settings', { method: 'PUT', headers: JSON_HEADERS, body: '{}' });
      const summary = (await entries()).find((e) => e.action === 'request.suppressed')!;
      expect(summary).toMatchObject({ outcome: 'refused', actor: { type: 'anonymous', ip: '100.64.0.9' }, details: { requests: 180 } });
      expect(summary.summary).toContain('Refused 180 more requests from 100.64.0.9');
      // And the address is listed again from there.
      await send();
      expect((await entries())[0]!.actor).toMatchObject({ ip: '100.64.0.9' });
      expect(((await (await req('/api/audit/verify', { headers: { cookie } })).json()) as AuditVerifyResponse).ok).toBe(true);
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it('are counted in the log when the app closes first, and many addresses share one count', () => {
    const log = AuditLog.open(path.join(dir, 'log'));
    const refuse = (ip: string) => log.recordFrom({ category: 'request', action: 'request', outcome: 'refused', summary: 'Refused', actor: { type: 'anonymous', ip } });
    for (let i = 0; i < 25; i++) refuse('100.64.0.2');
    for (let i = 0; i < 700; i++) refuse(`2001:db8::${i.toString(16)}`);
    expect(log.status().entries).toBe(20 + 499 + 20);
    log.close();
    const lines = readFileSync(path.join(dir, 'log', readdirSync(path.join(dir, 'log'))[0]!), 'utf8').trim().split('\n').slice(-2);
    expect(lines.map((l) => (JSON.parse(l) as { summary: string }).summary)).toEqual(['Refused 5 more requests from 100.64.0.2, not signed in: counted, not listed one by one', 'Refused 181 more requests from other addresses, not signed in: counted, not listed one by one']);
  });
});

describe('the audit log against git', () => {
  it('says when entries that data commits name are missing from its end', async () => {
    const repo = path.join(dir, 'repo');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    git('commit', '-q', '--allow-empty', '-m', 'start');
    const data = path.join(repo, 'data');
    execFileSync('mkdir', [data]);
    const committer = await GitCommitter.create(data, () => true, 10, 'main');
    expect(await committer.auditCommits()).toEqual([]);

    const log = AuditLog.open(path.join(dir, 'log'));
    for (const n of [1, 2, 3, 4]) {
      const { seq } = log.record({ category: 'data', action: 'data.change', summary: `change ${n}`, actor: { type: 'app', task: 'test' } });
      writeFileSync(path.join(data, 'rules.json'), `{"n":${n}}\n`);
      committer.queue({ message: `rules: ${n}`, paths: ['rules.json'], auditSeq: seq });
      if (n > 1) await committer.flush();
    }
    log.close();
    // A code commit after it, and one that only talks about the log, change nothing.
    git('commit', '-q', '--allow-empty', '-m', 'docs: the log', '-m', 'Audit: #99');
    const committed = await committer.auditCommits();
    expect(committed.map((c) => c.entries)).toEqual([[[1, 2]], [[3, 3]], [[4, 4]]]);
    expect(committed.at(-1)!.hash).toBe(git('log', '-1', '--format=%h', '--', 'data').trim());
    expect(await AuditLog.open(path.join(dir, 'log')).verify(committed)).toMatchObject({ ok: true, entries: 4 });

    const file = path.join(dir, 'log', readdirSync(path.join(dir, 'log'))[0]!);
    writeFileSync(file, `${readFileSync(file, 'utf8').trim().split('\n').slice(0, 2).join('\n')}\n`);
    const cut = AuditLog.open(path.join(dir, 'log'));
    // The chain is whole as far as it goes; only git knows it went further.
    expect((await cut.verify()).ok).toBe(true);
    const check = await cut.verify(committed);
    expect(check.ok).toBe(false);
    expect(check.problems[0]).toMatchObject({ seq: 3, problem: expect.stringMatching(/name 2 entries that are not in the log, which ends at #2 \(the first is #3, in [0-9a-f]+\)/) as string });
  });

  /** A data repository and a log, with `change()` writing to both as the app does. */
  async function recorded() {
    const repo = path.join(dir, 'repo');
    const data = path.join(repo, 'data');
    const logDir = path.join(dir, 'log');
    execFileSync('mkdir', ['-p', data]);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    for (const [k, v] of [['user.email', 'test@example.test'], ['user.name', 'Test'], ['commit.gpgsign', 'false']] as const) git('config', k, v);
    git('commit', '-q', '--allow-empty', '-m', 'start');
    const committer = await GitCommitter.create(data, () => true, 10, 'main');
    let log = AuditLog.open(logDir);
    let n = 0;
    const app = { type: 'app', task: 'test' } as const;
    return {
      git,
      committer,
      entry: () => log.record({ category: 'app', action: 'app.start', summary: 'Started', actor: app }),
      change: async (flush = true) => {
        const { seq } = log.record({ category: 'data', action: 'data.change', summary: `change ${++n}`, actor: app });
        writeFileSync(path.join(data, 'rules.json'), `{"n":${n}}\n`);
        committer.queue({ message: `rules: ${n}`, paths: ['rules.json'], auditSeq: seq });
        if (flush) await committer.flush();
      },
      /** Keep the first `keep` entries, and start again as the app would. */
      cut: (keep: number) => {
        log.close();
        const file = path.join(logDir, readdirSync(logDir)[0]!);
        writeFileSync(file, `${readFileSync(file, 'utf8').trim().split('\n').slice(0, keep).join('\n')}\n`);
        log = AuditLog.open(logDir);
      },
      verify: async () => log.verify(await committer.auditCommits()),
    };
  }

  it('goes on saying so however much is written after the cut, by commits or not', async () => {
    const r = await recorded();
    for (let i = 0; i < 10; i++) await r.change();
    expect((await r.verify()).ok).toBe(true);
    r.cut(5);
    expect((await r.verify()).problems[0]!.problem).toMatch(/5 entries that are not in the log, which ends at #5/);
    await r.change();
    let check = await r.verify();
    expect(check.ok).toBe(false);
    expect(check.problems.map((p) => p.problem).join('\n')).toMatch(/names entry #6 after [0-9a-f]+ had named #10/);
    // Past where it was cut, nothing is missing, and it is still said.
    for (let i = 0; i < 6; i++) await r.change();
    check = await r.verify();
    expect([check.ok, check.entries]).toEqual([false, 12]);
    expect(check.problems.map((p) => p.problem).join('\n')).not.toMatch(/not in the log/);
  }, 40_000);

  it('knows an entry put in place of one a commit named, though every number is there and in order', async () => {
    const r = await recorded();
    for (let i = 0; i < 4; i++) await r.change();
    r.cut(2);
    for (let i = 0; i < 3; i++) r.entry();
    await r.change();
    const check = await r.verify();
    expect(check.ok).toBe(false);
    expect(check.problems.map((p) => p.problem)).toEqual([expect.stringMatching(/Entry #3 is not the change data commit [0-9a-f]+ named: it is no data change/)]);
  }, 40_000);

  it('is not put out by a commit that failed and left its entries to the next', async () => {
    const r = await recorded();
    await r.change();
    const hook = path.join(dir, 'repo', '.git', 'hooks', 'pre-commit');
    execFileSync('mkdir', ['-p', path.dirname(hook)]);
    // Fails once. The second is asked for before the first has failed.
    writeFileSync(hook, '#!/bin/sh\nrm "$0"\nexit 1\n', { mode: 0o755 });
    await r.change(false);
    const first = r.committer.flush();
    await r.change(false);
    await Promise.all([first, r.committer.flush()]);
    await r.change();
    const check = await r.verify();
    expect(check.problems).toEqual([]);
    expect((await r.committer.auditCommits()).flatMap((c) => c.entries).flat()).toEqual([1, 1, 2, 3, 4, 4]);
  }, 40_000);
});

describe('identifiers in the audit log', () => {
  it('masks IBANs, VAT numbers and card numbers however they are spaced, keeping the last 4', () => {
    const masked: [string, string][] = [
      ['GB29NWBK60161331926819', '••••6819'],
      ['paid to GB29 NWBK 6016 1331 9268 19 today', 'paid to ••••6819 today'],
      ['gb29nwbk60161331926819', '••••6819'],
      ['DE89370400440532013000', '••••3000'],
      ['GB123456789', 'GB••••6789'],
      ['VAT GB 123 4567 89.', 'VAT GB••••6789.'],
      ['1234-5678-9012-3456', '••••3456'],
      ['4111 1111 1111 1111', '••••1111'],
      ['3782-822463-10005', '••••0005'],
      ['12-34-56 12345678', '••••5678'],
      ['12345678', '••••5678'],
      // A date beside a number is neither part of it nor a reason to leave it.
      ['2026-12-01 4929-1234-5678-9012', '2026-12-01 ••••9012'],
      ['4929-1234-5678-9012 2026-12-01', '••••9012 2026-12-01'],
      ['3782-822463-10005 2026-12-01', '••••0005 2026-12-01'],
      ['2026-12-01 4929 1234 5678 9012 2026-12-23', '2026-12-01 ••••9012 2026-12-23'],
      ['2026-12-01 12-34-56 12345678', '2026-12-01 ••••5678'],
      ['2026-12-01 12345678 2026-12-02', '2026-12-01 ••••5678 2026-12-02'],
      ['QQ 12 34 56 C', '[NI number]'],
    ];
    for (const [text, want] of masked) expect(maskIdentifiers(text), text).toBe(want);
  });

  it('leaves dates, amounts, ids and words alone', () => {
    for (const text of ['2026-12-01 2026-12-23', '2026-12-01', '-1,234.56', 'tx_0123456789abcdef', 'imp_20261125_204848_bc83', 'AB12 this that will stay', 'GB2024 plan', 'tax year 2026/27', '100.64.0.2']) expect(maskIdentifiers(text), text).toBe(text);
  });
});

describe('a name that only looks local', () => {
  it('is no loopback address', async () => {
    for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '127.255.255.255', '::1', '[::1]']) expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ['127.evil.example', '127.0.0.1.evil.example', '127.0.0.256', '127.0.0', '127.', '127.0.0.01', '127.0.0.1\n', '128.0.0.1', '0.0.0.0']) expect(isLoopbackHost(host), host).toBe(false);
    const app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    try {
      for (const [host, status] of [['127.evil.example:4760', 421], ['127.0.0.1.evil.example', 421], ['127.0.0.2:4760', 200], ['localhost:4760', 200]] as const) {
        expect((await app.app.request('http://localhost/api/accounts', { headers: { host } })).status, host).toBe(status);
      }
    } finally {
      await app.close();
    }
  });
});

describe('a cell in an export', () => {
  it('is never a formula, and a number stays one', () => {
    for (const n of ['-12.34', '-100', '12.34', '0']) expect(csvCell(n)).toBe(n);
    expect([csvCell(-12.34), csvCell(1e-7), csvCell(-1e-7), csvCell(null)]).toEqual(['-12.34', '1e-7', '-1e-7', '']);
    for (const s of ['=1+1', '+44 20 7946 0000', '-2+3+cmd|x', '-1-1', '-12.34.5', '-5\n=1', '@SUM(A1)', '-', '\n=1', '\r\n=1', '\uFF1D1+1', '\uFF0B1', '\uFF0D1', '\uFF20SUM(A1)']) expect(csvCell(s).replace(/^"/, ''), s).toMatch(/^'/);
    expect(csvCell("-2+3+cmd|' /C calc'!A0")).toBe("'-2+3+cmd|' /C calc'!A0");
    expect(csvCell('\t=1')).toBe("'\t=1");
    // A bare carriage return ends a row too, so it is quoted wherever it is.
    expect(csvCell('\r=1')).toBe('"\'\r=1"');
    expect(csvCell('one\r=2')).toBe('"one\r=2"');
    expect(csvCell('say "hi", you')).toBe('"say ""hi"", you"');
  });
});
