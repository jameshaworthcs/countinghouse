// What GET /system and the demo's bootstrap say of the machine they run on (src/server/system-view.ts): only named
// fields, no tool's folder, and on demo data no folder or host at all. Every path, host and address is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { systemView } from '../src/server/system-view';

const HOME = '/home/someone/x';
/** More than the answer's type has, as an object passed on whole would carry. */
const facts = {
  version: '1',
  dataDir: `${HOME}/data`,
  inboxDir: `${HOME}/inbox`,
  workDir: `${HOME}/.work`,
  formatVersion: 13,
  engines: [{ id: 'claude-cli', available: true, detail: `2.1.356 at ${HOME}/bin/claude, using your login`, external: true, bin: `${HOME}/bin/claude` }],
  providers: [
    {
      id: 'inference', label: 'Local (gpu-box.example:8080)', driver: 'openai-compat', locality: 'local', destination: 'gpu-box.example:8080', destinationKey: 'origin:https://gpu-box.example:8080', billing: 'free', capabilities: {}, available: true,
      detail: `gpu-box.example:8080: ready, from ${HOME}/models/a.bin`, personalApproved: true, models: [], apiKey: 'example-key',
      health: { status: 'ok', aliases: { chat: { state: 'ready', model_id: `${HOME}/models/a.bin`, last_error: 'example-key' } }, gpu: { resident: 'chat', home: HOME } },
    },
  ],
  selectedEngine: null,
  git: { enabled: true, repoRoot: HOME, dirty: 0, remotes: [{ name: 'origin', url: 'https://example-key@git.example/x.git', public: false }], lastError: `fatal: ${HOME}/data is locked` },
  inbox: { dir: `${HOME}/inbox`, token: 'example-key' },
  auth: { configured: true, method: 'password', provider: null, user: 'someone-else', secret: 'example-key' },
  counts: { accounts: 1, transactions: 2, balances: 3, imports: 4, figures: 5 },
  env: { KEY: 'example-key' },
} as unknown as Parameters<typeof systemView>[0];

describe('what is said of the system', () => {
  it('is only what is named, with no key, address of a remote or folder of a tool', () => {
    const v = systemView(facts);
    expect(Object.keys(v).sort()).toEqual(['auth', 'counts', 'dataDir', 'engines', 'formatVersion', 'git', 'inbox', 'inboxDir', 'providers', 'selectedEngine', 'version', 'workDir']);
    expect(JSON.stringify(v)).not.toMatch(/example-key|git\.example|repoRoot|bin":|model_id|last_error/);
    expect(v.engines[0]!.detail).toBe('2.1.356 at …/claude, using your login');
    expect(v.git).toEqual({ enabled: true, dirty: 0, lastError: 'fatal: …/data is locked', remotes: [{ name: 'origin', public: false }] });
    // Where your own data is, Settings still shows you.
    expect(v.dataDir).toBe(`${HOME}/data`);
  });

  it('names no folder or host on demo data', () => {
    const demo = systemView(facts, { addresses: [] });
    expect(JSON.stringify(demo)).not.toMatch(/\/home|gpu-box|example-key/);
    expect(demo.dataDir).toBe('…/data');
    expect(demo.providers![0]!.destinationKey).toBe('configured:inference');
    // A host of one word, on a network of your own: only its address says that it is one.
    const own = { ...facts, providers: [{ ...facts.providers![0]!, label: 'Model service (gpubox)', destination: 'gpubox', destinationKey: 'local', detail: 'gpubox: ready' }] };
    expect(JSON.stringify(systemView(own, { addresses: ['http://gpubox/v1'] }))).not.toContain('gpubox');
  });
});

describe('the routes', () => {
  let dir: string;
  let app: App;
  beforeEach(async () => (dir = await mkdtemp(path.join(os.tmpdir(), 'finance-system-'))));
  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const get = async (name: string, at: string, env: Record<string, string> = {}) => {
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, name), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_INBOX_DIR: path.join(dir, 'inbox'), FINANCE_WATCH: '0', ...env });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
    return (await app.app.request(`http://localhost${at}`, { headers: { host: 'localhost' } })).text();
  };

  it.each(['/api/system', '/api/bootstrap'])('%s holds no path of the machine on demo data', async (at) => {
    const body = await get('demo-data', at);
    expect(body).toContain('…/demo-data');
    expect(body).not.toContain(dir);
    expect(body).not.toContain(os.homedir());
  });

  it('name no outside model service by its address on demo data, and keep what you allow of it', async () => {
    const env = { INFERENCE_BASE_URL: 'https://gpu.home-example.net:8443/v1', INFERENCE_API_KEY: 'example-key' };
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    const system = await get('demo-data', '/api/system', env);
    expect(JSON.parse(system)).toMatchObject({ providers: expect.arrayContaining([expect.objectContaining({ id: 'inference', locality: 'external', destinationKey: 'configured:inference' })]) as unknown });
    expect(system).not.toMatch(/home-example|8443/);
    // Allowed on the page by that name, it is the address that is allowed, and the page still says so.
    const { store } = app.ctx;
    const send = (allowedDestinations: string[]) => app.app.request('http://localhost/api/settings', { method: 'PUT', headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ ...store.settings, models: { ...store.settings.models, allowedDestinations } }) });
    const saved = await (await send(['Anthropic', 'configured:inference'])).text();
    expect(store.settings.models.allowedDestinations).toEqual(['Anthropic', 'origin:https://gpu.home-example.net:8443']);
    const bootstrap = await (await app.app.request('http://localhost/api/bootstrap', { headers: { host: 'localhost' } })).text();
    for (const text of [saved, bootstrap]) {
      expect(text).toContain('configured:inference');
      expect(text).not.toMatch(/home-example|8443/);
    }
    await send(['Anthropic']);
    expect(store.settings.models.allowedDestinations).toEqual(['Anthropic']);
  });

  it('says where your own data is', async () => {
    expect(await get('data', '/api/system')).toContain(path.join(dir, 'data'));
  });
});
