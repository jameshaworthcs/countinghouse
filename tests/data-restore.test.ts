// A data directory put back without its meta.json (a partial restore, a file lost in a copy) is never
// taken for a new one: nothing in it is written over. Every name and figure here is invented.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { Store } from '../src/server/store';

const stamp = '2026-01-01T09:00:00+00:00';
let dir: string;
let data: string;

/** Every file in the data directory, with what is in it. */
async function contents(): Promise<Record<string, string>> {
  const files = (await readdir(data, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  return Object.fromEntries(await Promise.all(files.sort().map(async (f) => [path.relative(data, f), await readFile(f, 'utf8')] as const)));
}

/** Why it was refused; undefined when it was not. */
const refusal = (opening: Promise<unknown>): Promise<string | undefined> =>
  opening.then(
    () => undefined,
    (err: Error) => err.message,
  );

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-restore-'));
  data = path.join(dir, 'data');
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

describe('data without its meta.json', () => {
  beforeEach(async () => {
    const store = await Store.open(data);
    await store.setProfile({ ...store.profile, name: 'Example Person' });
    await store.upsertAccount({ id: 'bank', name: 'Example bank', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp });
    await store.addTransactions([{ id: 'tx_00000000000000aa', accountId: 'bank', date: '2026-01-05', amount: -12.5, currency: 'GBP', description: 'Example Cafe', notes: 'Lunch', tags: ['work'], source: {} }], 'payment');
    await store.addFigures([{ id: 'fig_00000000000000aa', kind: 'interest_paid', label: 'Example interest', amount: 40, currency: 'GBP', taxYear: '2025/26', source: {}, createdAt: stamp }], 'figure');
    await rm(path.join(data, 'meta.json'));
  });

  it('is refused, and every file stays as it was', async () => {
    const before = await contents();
    const why = await refusal(Store.open(data));
    expect(await contents()).toEqual(before);
    expect(why).toMatch(/no meta\.json/);
  });

  it.each([{}, { NODE_ENV: 'production', FINANCE_INIT_DATA: '1' }])('does not start the app over it (%o)', async (env) => {
    const before = await contents();
    const config = loadConfig({ FINANCE_DATA_DIR: data, FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', ...env });
    const why = await refusal(createApp(config, { version: 'test', env: {}, inbox: false }).then((app) => app.close()));
    expect(await contents()).toEqual(before);
    expect(why).toMatch(/no meta\.json/);
  });

  it('opens with everything in it once meta.json is back', async () => {
    await writeFile(path.join(data, 'meta.json'), JSON.stringify({ format: 'finance-data', version: 13, baseCurrency: 'GBP', createdAt: stamp }));
    const store = await Store.open(data);
    expect([store.profile.name, store.account('bank')?.name, store.transaction('tx_00000000000000aa')?.notes, store.figures.length]).toEqual(['Example Person', 'Example bank', 'Lunch', 1]);
  });
});

it.each(['transactions/bank/2026.jsonl', 'balances/bank.jsonl', 'documents/2026/01/example.pdf', 'imports/2026/example.json', 'earmarks.json'])('refuses a directory with only %s in it', async (rel) => {
  await mkdir(path.dirname(path.join(data, rel)), { recursive: true });
  await writeFile(path.join(data, rel), '{}\n');
  const why = await refusal(Store.open(data));
  expect(await contents()).toEqual({ [rel]: '{}\n' });
  expect(why).toMatch(/no meta\.json/);
});

it('still sets up a new directory, or one with nothing recorded in it', async () => {
  expect((await Store.open(data)).created).toBe(true);
  await rm(data, { recursive: true });
  await mkdir(path.join(data, 'transactions'), { recursive: true });
  await writeFile(path.join(data, 'transactions', '.gitkeep'), '');
  await writeFile(path.join(data, 'README.md'), 'Example\n');
  expect((await Store.open(data)).created).toBe(true);
});
