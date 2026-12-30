// Which boxes of a return take a minus: the ones the form gives a sign, for tax that was refunded, and no
// other (docs/FORMULAS.md §20). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { figureId } from '../src/server/ids';
import { ProposalService } from '../src/server/proposals';
import type { Store } from '../src/server/store';
import type { Figure } from '../src/shared/schema';

const YEAR = '2025/26';
const stamp = '2026-05-01T00:00:00+00:00';
const figure = (kind: Figure['kind'], amount: number): Figure => ({ id: figureId(kind, amount, YEAR, 'Oak Fabrication Ltd', kind, stamp), kind, label: kind, amount, currency: 'GBP', taxYear: YEAR, payer: 'Oak Fabrication Ltd', source: {}, createdAt: stamp });

let dir: string;
let store: Store;
let app: App;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-minus-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.addFigures([figure('gross_pay', 30_000), figure('tax_deducted', 3_486)], 'test: a P60');
  await put('q:pensions-benefits', true);
  await put('q:other-income', true);
  await put('TR3:11', 6_000);
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const put = async (key: string, value: unknown) => {
  const res = await app.app.request('http://127.0.0.1/api/self-assessment/entry', { method: 'PUT', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ taxYear: YEAR, key, value }) });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
};
const boxes = () => taxReturn(store, YEAR)!.pages.flatMap((p) => p.boxes);
const pay = (box: string) => boxes().find((b) => b.key.startsWith('SA102:') && b.box === box)!.key;

it('takes a refund of the tax on a pension, and adds it to what is left to pay', async () => {
  // By hand: £36,000 − £12,570 = £23,430 at 20% is £4,686, less £3,486 through pay.
  expect(taxReturn(store, YEAR)!.owed.balance).toBe(1200);
  expect(await put('TR3:12', -120.5)).toEqual({ status: 200, error: undefined });
  expect(boxes().find((b) => b.key === 'TR3:12')).toMatchObject({ state: 'yours', entered: '-120.50' });
  expect(taxReturn(store, YEAR)!.owed.balance).toBe(1320.5);
  // As a job's own box does.
  expect((await put(pay('2'), -80)).status).toBe(200);
});

it('refuses a minus in a box the form has no sign for, which would take tax off the year', async () => {
  for (const key of ['TR3:2', 'TR3:3', 'TR3:4', 'TR3:14', 'TR3:17', 'TR3:19', pay('1')]) {
    const { status, error } = await put(key, -5_000);
    expect([key, status]).toEqual([key, 400]);
    expect(error).toContain('cannot be negative');
    expect((await put(key, 5_000)).status, key).toBe(200);
  }
  expect(store.taxReturn(YEAR)!.entries['TR3:2']!.value).toBe(5_000);
});

it('holds an agent’s proposal to the same signs', async () => {
  const proposals = new ProposalService(store, path.join(dir, 'proposals'));
  const propose = (entry: string, value: number) => proposals.create({ title: 'A figure for the return', summary: 'A test.', changes: [{ kind: 'set_return_entry', taxYear: YEAR, entry, value, why: 'A test.' }] }, { setBy: 'agent' });
  await expect(propose('TR3:2', -5_000)).rejects.toThrow(/do not fit/);
  expect((await propose('TR3:12', -120.5)).proposal.status).toBe('pending');
});
