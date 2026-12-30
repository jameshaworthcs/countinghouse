// Saving your details from a page opened earlier keeps what Tax has recorded since. Everything is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { Store } from '../src/server/store';
import type { Profile } from '../src/shared/schema';

let dir: string;
let app: App;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-profile-'));
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  app = await createApp(config, { version: 'test', env: {}, inbox: false });
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const send = async <T>(method: string, p: string, body?: unknown): Promise<T> => {
  const res = await app.app.request(`http://localhost/api${p}`, { method, headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  return (await res.json()) as T;
};

it('keeps a return marked as filed since the page was opened, on disk too', async () => {
  const opened = await send<Profile>('GET', '/profile');
  // Marked from another tab or device while Settings is open.
  await send('PUT', '/self-assessment/status', { taxYear: '2024/25', status: 'filed', note: 'Example reference', sendsReturns: true });
  const saved = await send<Profile>('PUT', '/profile', { ...opened, name: 'Example Person' });
  const kept = { sendsReturns: true, years: { '2024/25': { status: 'filed', note: 'Example reference' } } };
  expect(saved).toMatchObject({ name: 'Example Person', selfAssessment: kept });
  expect((await Store.open(app.ctx.store.dataDir)).profile).toMatchObject({ name: 'Example Person', selfAssessment: kept });
});

it('does not put back a status taken away since the page was opened', async () => {
  await send('PUT', '/self-assessment/status', { taxYear: '2024/25', status: 'filed' });
  const opened = await send<Profile>('GET', '/profile');
  await send('PUT', '/self-assessment/status', { taxYear: '2024/25', status: null });
  const saved = await send<Profile>('PUT', '/profile', { ...opened, retirementAge: 60 });
  expect(saved.retirementAge).toBe(60);
  expect(saved.selfAssessment?.years ?? {}).toEqual({});
});

it('still clears your own details that are left out', async () => {
  await send('PUT', '/profile', { ...(await send<Profile>('GET', '/profile')), name: 'Example Person', grossSalary: 30000 });
  const { grossSalary: _g, ...rest } = await send<Profile>('GET', '/profile');
  expect(await send<Profile>('PUT', '/profile', rest)).not.toHaveProperty('grossSalary');
});
