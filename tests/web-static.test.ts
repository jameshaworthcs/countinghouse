// How the built web app is served: small over the wire, and nothing of yours compressed with it.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';

const SCRIPT = `// ${'an example line of a built script, '.repeat(200)}\n`;
const PAGE = `<!doctype html><title>Counting House</title><!-- ${'x'.repeat(2000)} -->`;

describe('the built web app', () => {
  let app: App;
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-static-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'web');
    await mkdir(path.join(config.webDist, 'assets'), { recursive: true });
    await writeFile(path.join(config.webDist, 'index.html'), PAGE);
    await writeFile(path.join(config.webDist, 'assets', 'index-example.js'), SCRIPT);
    app = await createApp(config, { version: 'test', env: {}, inbox: false });
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const get = (p: string, headers: Record<string, string> = {}) => app.app.request(`http://127.0.0.1${p}`, { headers: { host: '127.0.0.1', ...headers } });

  it('is compressed for a browser that takes it, and kept for good', async () => {
    const res = await get('/assets/index-example.js', { 'accept-encoding': 'gzip, br' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('vary')).toMatch(/accept-encoding/i);
    expect(res.headers.get('cache-control')).toContain('immutable');
    const sent = Buffer.from(await res.arrayBuffer());
    expect(sent.length).toBeLessThan(SCRIPT.length / 3);
    expect(gunzipSync(sent).toString()).toBe(SCRIPT);
  });

  it('is sent as it is to one that does not', async () => {
    const res = await get('/assets/index-example.js');
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toBe(SCRIPT);
  });

  it('is compressed at a page’s own address too', async () => {
    const res = await get('/spending', { 'accept-encoding': 'gzip' });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(PAGE);
  });

  it('leaves the API’s answers alone', async () => {
    const res = await get('/api/bootstrap', { 'accept-encoding': 'gzip' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect((await res.text()).length).toBeGreaterThan(1024);
  });
});
