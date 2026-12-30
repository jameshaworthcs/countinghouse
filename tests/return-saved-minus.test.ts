// A minus already saved in a box HMRC takes none in: it still changes the year's tax, so the return says so
// (docs/FORMULAS.md §20). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { figureId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Account, Figure, ReturnEntry, Transaction } from '../src/shared/schema';

const YEAR = '2025/26';
const NOW = '2026-11-25';
const OAK = 'Oak Fabrication Ltd';
const stamp = '2026-05-01T00:00:00+00:00';
const figure = (kind: Figure['kind'], amount: number, payer = OAK): Figure => ({ id: figureId(kind, amount, YEAR, payer, kind, stamp), kind, label: kind, amount, currency: 'GBP', taxYear: YEAR, payer, source: {}, createdAt: stamp });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-saved-minus-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.addFigures([figure('gross_pay', 30_000), figure('tax_deducted', 3_486)], 'test: a P60');
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** The return with these answers saved, as they are from before a minus was refused. */
const withSaved = async (saved: Record<string, ReturnEntry['value']>) => {
  const entries = Object.fromEntries(Object.entries({ 'q:pensions-benefits': true, 'q:other-income': true, ...saved }).map(([key, value]): [string, ReturnEntry] => [key, { value, updatedAt: stamp }]));
  await store.setReturns([{ id: '2025-26', taxYear: YEAR, entries, updatedAt: stamp }], 'test: return');
  const view = taxReturn(store, YEAR, undefined, NOW)!;
  return { view, box: (key: string) => view.pages.flatMap((p) => p.boxes).find((b) => b.key === key)!, listed: (key: string) => view.readiness.blockers.filter((b) => b.key === key) };
};
const payKey = async (box: string) => (await withSaved({})).view.pages.flatMap((p) => p.boxes).find((b) => b.key.startsWith('SA102:') && b.box === box)!.key;

it.each(['TR3:2', 'TR3:19', 'TR3:17'])('a minus saved in %s is to check, says why, and is still counted until you change it', async (key) => {
  const { box, listed } = await withSaved({ [key]: -500 });
  expect(box(key)).toMatchObject({ state: 'check', value: -500, entered: '-500.00', clearable: true });
  expect(box(key).check).toContain('HMRC does not accept a minus in this box');
  expect(listed(key)).toEqual([{ key, kind: 'check', text: expect.stringContaining('HMRC does not accept a minus in this box') as string }]);
});

it('a minus saved over a figure from your records is to check, on a job’s page too', async () => {
  const key = await payKey('1');
  const { box, listed } = await withSaved({ [key]: -500 });
  expect(box(key)).toMatchObject({ state: 'check', value: -500, fromRecords: 30_000 });
  expect(listed(key)).toHaveLength(1);
});

it('a minus in the two boxes that take one, nothing, and any other amount are yours as before', async () => {
  const tax = await payKey('2');
  const { box, listed } = await withSaved({ 'TR3:11': 6_000, 'TR3:12': -120.5, [tax]: -80, 'TR3:19': 500, 'TR3:2': 0 });
  for (const key of ['TR3:12', tax, 'TR3:19', 'TR3:2']) {
    expect(box(key), key).toMatchObject({ state: 'yours' });
    expect(box(key).check, key).toBeUndefined();
    expect(listed(key), key).toEqual([]);
  }
});

it('a minus your records come to is to check too', async () => {
  await store.addFigures([figure('gross_pay', -200, 'Elm Joinery Ltd'), figure('tax_deducted', -40, 'Elm Joinery Ltd')], 'test: a correction');
  const boxes = (await withSaved({})).view.pages.find((p) => p.instance?.includes('Elm'))!.boxes;
  expect(boxes.find((b) => b.box === '1')).toMatchObject({ state: 'check', value: -200, check: expect.stringContaining('HMRC does not accept a minus in this box') as string });
  expect(boxes.find((b) => b.box === '2')).toMatchObject({ state: 'records', value: -40 });
});

/** A sale of 400 shares for £9,000 on a general investment account, with no purchase of them. */
const saleWithNoPurchase = async () => {
  const account: Account = { id: 'broker', name: 'Example Broker', type: 'gia', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2025-04-06', createdAt: stamp, updatedAt: stamp };
  const sale: Transaction = { id: 'tx_00000000000000a1', accountId: 'broker', date: '2025-07-02', amount: 9_000, currency: 'GBP', description: 'Sell · Example Widgets plc', category: 'trade', trade: { side: 'sell', symbol: 'EXA', name: 'Example Widgets plc', isin: 'GB00EXAMPLE1', units: 400 }, source: {} };
  await store.setAccounts([account]);
  await store.addTransactions([sale], 'test: a sale');
};

it.each(['24', '25', '27'])('a minus saved in SA108 box %s is listed beside what stops box 26, before that is settled and after', async (no) => {
  await saleWithNoPurchase();
  const key = `SA108:${no}`;
  const { box, listed } = await withSaved({ [key]: -500 });
  expect(listed('SA108:26')).toContainEqual({ key: 'SA108:26', kind: 'missing', text: expect.stringContaining('have no purchase in your records') as string });
  expect(box(key)).toMatchObject({ state: 'check', value: -500, clearable: true });
  const minus = [{ key, kind: 'check', text: expect.stringContaining('HMRC does not accept a minus in this box') as string }];
  expect(listed(key)).toEqual(minus);
  // What the sale lacks is said on box 26 alone.
  for (const other of ['23', '24', '25', '27'].filter((x) => x !== no)) expect(listed(`SA108:${other}`), other).toEqual([]);
  expect((await withSaved({ [key]: -500, 'SA108:26': 1_000 })).listed(key)).toEqual(minus);
});

it('the CSV of the return says so too, beside what stops box 26', async () => {
  await saleWithNoPurchase();
  await withSaved({ 'SA108:24': -500 });
  const app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  try {
    const csv = await (await app.app.request(`http://localhost/api/self-assessment?taxYear=${YEAR}&format=csv`, { headers: { host: 'localhost' } })).text();
    expect(csv).toContain('have no purchase in your records');
    expect(csv).toMatch(/box 24: HMRC does not accept a minus in this box, and -£500\.00 is counted as it is/);
  } finally {
    await app.close();
  }
});
