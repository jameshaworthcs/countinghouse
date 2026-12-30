// Spending a day, and its change on the period before, are of the days every account has data for (docs/FORMULAS.md
// §3 and §10). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spending } from '../src/server/analytics/spending';
import { transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { addDays } from '../src/shared/dates';
import type { Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-rate-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts((['current', 'savings'] as const).map((id) => ({ id, name: id, type: id, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp })));
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const row = (accountId: string, date: string, amount: number, category: string): Transaction => ({ id: transactionId(accountId, date, amount, category, 0), accountId, date, amount, currency: 'GBP', description: category, category, categorisedBy: 'user', source: {}, createdAt: stamp });

/** £10 a day on the current account, May and June 2026; the savings account's data ends on `savingsTo`. */
async function may(savingsTo: string, daily: (date: string) => number = () => 10) {
  const rows = [row('savings', '2026-05-01', 1, 'interest'), row('savings', savingsTo, 1, 'interest')];
  for (let d = '2026-05-01'; d <= '2026-06-30'; d = addDays(d, 1)) rows.push(row('current', d, -daily(d), 'groceries'));
  await store.addTransactions(rows, 'test');
  return spending(store, '2026-06-01', '2026-06-30');
}
const change = (s: ReturnType<typeof spending>) => s.signals.find((x) => x.id === 'total-change');

it('£10 a day is £10 a day when another account has data for half the month', async () => {
  const s = await may('2026-06-15');
  expect(s).toMatchObject({ total: 300, previousTotal: 310, dailyAverage: 10, coverage: { days: 15, previousDays: 31, spent: 150, previousSpent: 310 } });
  expect(change(s)).toBeUndefined();
});

it('a real change is measured on the covered days', async () => {
  const s = await may('2026-06-20', (d) => (d < '2026-06-01' ? 10 : 15));
  expect(s.dailyAverage).toBe(15);
  expect(change(s)!.title).toMatch(/^Spending up 50%/);
});

it('spending on days with data missing is in the total and not in the rate', async () => {
  const s = await may('2026-06-20', (d) => (d === '2026-06-25' ? 900 : 10));
  expect(s).toMatchObject({ total: 1190, dailyAverage: 10 });
  expect(change(s)).toBeUndefined();
});

it('with every day covered, the rate is of the whole total', async () => {
  const s = await may('2026-06-30');
  expect(s).toMatchObject({ total: 300, dailyAverage: 10, coverage: { days: 30, spent: 300 } });
});

it('with no day covered, the average is over the calendar', async () => {
  const s = await may('2026-05-31');
  expect(s).toMatchObject({ dailyAverage: 10, coverage: { days: 0, spent: 0 } });
});
