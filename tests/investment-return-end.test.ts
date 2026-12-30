// Where the money-weighted return ends (docs/FORMULAS.md §12): at the last value that is known, on the day it is
// of. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { BalanceEngine } from '../src/server/analytics/balances';
import { investments } from '../src/server/analytics/investments';
import { Store } from '../src/server/store';
import { addDays, today } from '../src/shared/dates';
import type { Account, BalanceSnapshot, HoldingsSnapshot, Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const ago = (days: number) => addDays(today(), -days);
const bal = (date: string, balance: number, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: `bal_${hex()}`, accountId: 'isa', date, balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp, ...extra });
const row = (date: string, amount: number, category: string): Transaction => ({ id: `tx_${hex()}`, accountId: 'isa', date, amount, currency: 'GBP', description: category, category, source: {} });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-'));
  store = await Store.open(dir);
  await account({});
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});
const account = (extra: Partial<Account>) => store.setAccounts([{ id: 'isa', name: 'Example ISA', type: 'stocks_isa', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra }]);
const result = () => investments(store, new BalanceEngine(store)).accounts[0]!;

it.each([0, 60, 365])('10% in a year is 10% a year, %i days after the last valuation', async (days) => {
  await store.addBalances([bal(ago(days + 365), 10_000), bal(ago(days), 11_000)], 'test');
  expect(result().value).toBe(11_000);
  expect(result().xirr!).toBeCloseTo(0.1, 3);
});

it('a loss is not made smaller by the time since the last valuation', async () => {
  await store.addBalances([bal(ago(730), 10_000), bal(ago(365), 8_000)], 'test');
  expect(result().xirr!).toBeCloseTo(-0.2, 3);
});

it('money paid in since the last valuation is in the value, and not in the return', async () => {
  await store.addBalances([bal(ago(565), 10_000), bal(ago(200), 11_000)], 'test');
  await store.addTransactions([row(ago(100), 5_000, 'contribution')], 'test');
  expect(result().value).toBe(16_000);
  expect(result().xirr!).toBeCloseTo(0.1, 3);
});

it('one valuation gives no return, not a return of nothing', async () => {
  await store.addBalances([bal(ago(200), 10_000)], 'test');
  expect(result()).toMatchObject({ value: 10_000, xirr: null });
});

it('a live reading is today’s value', async () => {
  await store.addBalances([bal(ago(365), 10_000)], 'test');
  const live = [{ accountId: 'isa', value: 11_000, at: `${today()}T09:00:00+00:00`, feed: 'example' }];
  expect(investments(store, new BalanceEngine(store), live).accounts[0]!.xirr!).toBeCloseTo(0.1, 3);
});

it('cash left out of one valuation is not growth', async () => {
  // The first page shows the funds alone, £9,000, beside £1,000 of cash; the next gives the whole £10,000.
  const [d0, importId] = [ago(365), 'imp_000000000001'];
  const holdings: HoldingsSnapshot = { id: `hld_${hex()}`, accountId: 'isa', date: d0, holdings: [{ name: 'Example Fund', units: 100, value: 9_000, currency: 'GBP' }], totalValue: 9_000, source: { importId }, createdAt: stamp };
  await store.addHoldings([holdings, { ...holdings, id: `hld_${hex()}`, date: addDays(d0, 1), cash: 1_000, totalValue: 10_000, source: {} }], 'test');
  await store.addBalances([bal(d0, 9_000, { source: { importId } }), bal(today(), 10_000)], 'test');
  expect(result().xirr!).toBeCloseTo(0, 6);
});

it('an account that moves with its rows ends on its last one', async () => {
  await account({ type: 'lisa', balanceMode: 'ledger' });
  await store.addBalances([bal(ago(565), 1_000)], 'test');
  await store.addTransactions([row(ago(200), 50, 'interest')], 'test');
  expect(result()).toMatchObject({ value: 1_050 });
  expect(result().xirr!).toBeCloseTo(0.05, 3);
});
