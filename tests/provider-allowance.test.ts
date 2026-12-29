// A provider's "paid in this tax year" is so far, to the day it was seen: what is paid in after it counts
// too (docs/FORMULAS.md §11, "ISA"). Invented figures only.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { balanceId, transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { defaultCategories } from '../src/shared/categories';
import type { Account, BalanceSnapshot, Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
let seq = 0;
const tx = (accountId: string, date: string, amount: number, category: string, extra: Partial<Transaction> = {}): Transaction => ({ id: transactionId(accountId, date, amount, category, seq++), accountId, date, amount, currency: 'GBP', description: category, category, source: {}, ...extra });
/** What the provider's app showed on a day. */
const seen = (accountId: string, date: string, taxYearContributions: number): BalanceSnapshot => ({ id: balanceId(accountId, date, taxYearContributions, 'screenshot', stamp), accountId, date, balance: 9000, currency: 'GBP', kind: 'screenshot', taxYearContributions, taxYear: '2025/26', source: {}, createdAt: stamp });

describe('a provider’s figure for the tax year so far', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-provider-'));
    store = await Store.open(dir);
    await store.setCategories(defaultCategories());
    await store.setAccounts([acct('current', 'current'), acct('isa', 'stocks_isa'), acct('flex', 'cash_isa', { flexibleIsa: true }), acct('lisa', 'lisa')]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const year = () => allowances(store, '2025/26', '2026-07-01');

  it('counts what was paid in after the day it was seen', async () => {
    await store.addBalances([seen('isa', '2025-09-01', 15_000)], 'test');
    await store.addTransactions([tx('isa', '2025-05-01', 15_000, 'contribution'), tx('isa', '2025-12-01', 4000, 'contribution')], 'test');
    const { isa } = year();
    expect(isa).toMatchObject({ used: 19_000, remaining: 1000 });
    expect(isa.lines.map((l) => [l.amount, l.source])).toEqual([[15_000, 'provider'], [4000, 'transactions']]);
  });

  it('counts a later payment only the bank records, and none the figure has already', async () => {
    await store.addBalances([seen('isa', '2025-09-01', 5000)], 'test');
    await store.addTransactions([tx('current', '2025-08-01', -5000, 'investment-transfer', { counterpartyAccountId: 'isa' }), tx('current', '2026-01-10', -2500, 'investment-transfer', { counterpartyAccountId: 'isa' })], 'test');
    expect(year().isa).toMatchObject({ used: 7500, remaining: 12_500 });
  });

  it('takes a flexible ISA’s later withdrawals off the figure, never below nothing', async () => {
    await store.addBalances([seen('flex', '2025-09-01', 6000)], 'test');
    await store.addTransactions([tx('flex', '2025-10-01', -2000, 'withdrawal'), tx('flex', '2025-11-01', 500, 'contribution')], 'test');
    expect(year().isa).toMatchObject({ used: 4500, cashUsed: 4500 });
    await store.addTransactions([tx('flex', '2025-12-01', -9000, 'withdrawal')], 'test');
    expect(year().isa).toMatchObject({ used: 0, remaining: 20_000 });
  });

  it('earns the LISA bonus on both', async () => {
    await store.addBalances([seen('lisa', '2025-09-01', 1000)], 'test');
    await store.addTransactions([tx('lisa', '2025-12-01', 2000, 'contribution')], 'test');
    expect(year().lisa).toMatchObject({ contributed: 3000, remaining: 1000, bonusEarned: 750 });
    // With rows for all of it, each payment's bonus to the penny.
    await store.addTransactions([tx('lisa', '2025-06-01', 1000, 'contribution')], 'test');
    expect(year().lisa).toMatchObject({ contributed: 3000, bonusEarned: 750, bonusStillDue: 750 });
  });

  it('says which days after it no document covers, and none before it', async () => {
    await store.addBalances([seen('isa', '2025-09-01', 5000), seen('lisa', '2026-04-05', 1000)], 'test');
    await store.setAccounts(store.accounts.filter((a) => a.id !== 'flex'));
    const a = year();
    expect(a.isa.missing.map((m) => [m.accountId, m.from, m.to, m.openingUnknown])).toEqual([['isa', '2025-09-02', '2026-04-05', undefined]]);
    expect(a.isa.incomplete).toContain('isa, 2 Sep 2025 – 5 Apr 2026');
    expect(a.lisa!.incomplete).toBeNull();
  });

  it('says so when its records start within the weeks after it', async () => {
    await store.setAccounts([acct('isa', 'stocks_isa')]);
    await store.addBalances([seen('isa', '2025-09-01', 15_000)], 'test');
    await store.addTransactions([tx('isa', '2025-10-01', 100, 'contribution'), tx('isa', '2026-04-05', 100, 'contribution')], 'test');
    const { isa } = year();
    expect(isa.missing.map((m) => [m.accountId, m.from, m.to, m.days, m.openingUnknown])).toEqual([['isa', '2025-09-02', '2025-09-30', 29, undefined]]);
    expect(isa.incomplete).toContain('isa, 2 Sep – 30 Sep 2025');
  });
});
