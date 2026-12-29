// Goals (docs/FORMULAS.md §16): progress from the accounts that fund a goal, when it is reached at
// the recent pace, the monthly saving that would reach it by its date, and the LISA's rules. All
// data here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BalanceEngine } from '../src/server/analytics/balances';
import { accountPath, goalsProgress, lisaShare } from '../src/server/analytics/goals';
import { createApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { balanceId, transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { GoalsResponse } from '../src/shared/api';
import type { Account, Assumption, Goal, Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const goal = (g: Partial<Goal> & Pick<Goal, 'id'>): Goal => ({ name: g.id, accountIds: ['savings'], createdAt: stamp, updatedAt: stamp, ...g });
let n = 0;
const tx = (accountId: string, date: string, amount: number, category: string): Transaction => ({ id: transactionId(accountId, date, amount, category, n++), accountId, date, amount, currency: 'GBP', description: category, category, source: {} });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-goals-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('current', 'current'), acct('savings', 'savings', { name: 'Easy saver', interestRate: 0 })]);
  // June to August: pay £3,000, spend £2,000, move £500 to savings each month.
  const rows: Transaction[] = [];
  for (const m of ['2026-06', '2026-07', '2026-08']) {
    rows.push(tx('current', `${m}-01`, 3000, 'salary'), tx('current', `${m}-10`, -2000, 'groceries'), tx('current', `${m}-15`, -500, 'savings-transfer'), tx('savings', `${m}-15`, 500, 'savings-transfer'));
  }
  rows.push(tx('current', '2026-08-31', -0.01, 'bank-fees'), tx('savings', '2026-06-01', 0.01, 'interest'), tx('savings', '2026-08-31', 0.01, 'interest'));
  await store.addTransactions(rows, 'test: transactions');
  await store.addBalances([{ id: balanceId('savings', '2026-08-31', 5000, 'manual', stamp), accountId: 'savings', date: '2026-08-31', balance: 5000, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test: balance');
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const progress = () => goalsProgress(store, new BalanceEngine(store), '2026-09-15');

describe('a goal’s path', () => {
  it('cash grows by its rate and what comes in, with no spread', () => {
    const p = accountPath({ bucket: 'cash', value: 1000, expectedReturn: { value: 0, source: 'fallback', basis: '' }, volatility: { value: 0, source: 'fallback', basis: '' }, fundFee: { value: 0, source: 'fallback', basis: '' }, platformFee: { value: 0, source: 'fallback', basis: '' }, interest: { value: 0.12, source: 'account', basis: '' } }, 100, 12);
    let v = 1000;
    for (let t = 0; t < 12; t++) v = (v + 100) * Math.pow(1.12, 1 / 12);
    expect(p.mean[12]).toBeCloseTo(v, 6);
    expect(p.sd.every((s) => s < 1e-6)).toBe(true);
  });
});

describe('progress and when it is reached', () => {
  it('counts a repeated funding account once in both progress and projections', async () => {
    await store.setGoals([goal({ id: 'car', accountIds: ['savings', 'savings'], targetAmount: 7000, targetDate: '2027-01-15' })]);
    expect(store.goals[0]!.accountIds).toEqual(['savings']);
    // Exercise the progress calculation with a repeated reference as well.
    store.goals[0]!.accountIds.push('savings');
    const [g] = progress().goals;
    expect(g).toMatchObject({ current: 5000, monthly: 500, status: 'on-track', atTargetDate: { p50: 7000 }, reach: { median: '2027-01-15' } });
    expect(g!.accounts).toHaveLength(1);
    expect(g!.notes).toEqual([]);
  });

  it('an amount: today’s value, the recent pace, and the month it is reached', async () => {
    await store.setGoals([goal({ id: 'car', targetAmount: 7000, targetDate: '2027-06-01' })]);
    const [g] = progress().goals;
    expect(g).toMatchObject({ kind: 'savings', target: 7000, current: 5000, share: 5000 / 7000, monthly: 500, status: 'on-track', neededMonthly: 0 });
    // £2,000 to go at £500 a month, with no interest and no spread: four months.
    expect(g!.reach).toEqual({ early: '2027-01-15', median: '2027-01-15', late: '2027-01-15' });
    expect(g!.accounts[0]).toMatchObject({ accountId: 'savings', value: 5000, counted: 5000, monthly: 500 });
  });

  it('behind: what more a month would reach it by the date', async () => {
    await store.setGoals([goal({ id: 'deposit', targetAmount: 20000, targetDate: '2027-09-15' })]);
    const [g] = progress().goals;
    expect(g!.status).toBe('behind');
    // Twelve months of £500 reach £11,000: £9,000 short over 12 months with no growth is £750 more.
    expect(g!.atTargetDate?.p50).toBe(11000);
    expect(g!.neededMonthly).toBe(750);
  });

  it('counts whole months to the date, so what is behind says what would reach it', async () => {
    // From 15 September to 1 February is four whole months: £500 in each makes £7,000, not £7,500.
    await store.setGoals([goal({ id: 'trip', targetAmount: 7400, targetDate: '2027-02-01' })]);
    const [trip] = progress().goals;
    expect(trip).toMatchObject({ status: 'behind', reach: { median: '2027-02-15' }, atTargetDate: { p50: 7000 }, neededMonthly: 100 });
    // The day it is reached is in time, and with no whole month left no monthly amount can do it.
    await store.setGoals([goal({ id: 'trip', targetAmount: 7000, targetDate: '2027-01-15' }), goal({ id: 'soon', targetAmount: 5400, targetDate: '2026-10-01' }), goal({ id: 'past', targetAmount: 5400, targetDate: '2026-08-01' })]);
    expect(progress().goals.map((g) => [g.status, g.atTargetDate?.p50, g.neededMonthly])).toEqual([
      ['on-track', 7000, 0],
      ['behind', 5000, null],
      ['behind', 5000, null],
    ]);
  });

  it('an emergency fund is months of your spending', async () => {
    await store.setGoals([goal({ id: 'rainy-day', kind: 'emergency-fund', months: 3 })]);
    const [g] = progress().goals;
    expect(g).toMatchObject({ target: 6000, status: 'no-date' });
    expect(g!.targetBasis).toMatch(/^3 months of spending at £2,000 a month/);
  });

  it('reached, and a goal with nothing to measure says so', async () => {
    await store.setGoals([goal({ id: 'small', targetAmount: 4000 }), goal({ id: 'nothing', targetAmount: 100, accountIds: [] })]);
    const [small, nothing] = progress().goals;
    expect(small!.status).toBe('reached');
    expect(nothing!.status).toBe('unknown');
  });
});

describe('a Lifetime ISA in a goal', () => {
  beforeEach(async () => {
    await store.setAccounts([...store.accounts, acct('lisa', 'lisa', { openedOn: '2026-01-10' })]);
    await store.setProfile({ ...store.profile, dateOfBirth: '1994-05-14' });
  });
  const share = (g: Partial<Goal>) => lisaShare(store, goal({ id: 'g', accountIds: ['lisa'], ...g }), store.account('lisa')!, g.targetDate ?? '2026-09-15');

  it('counts in full for a first home within the cap once it is a year old', () => {
    expect(share({ kind: 'home-deposit', propertyPrice: 400_000, targetDate: '2028-06-01' }).share).toBe(1);
    expect(share({ kind: 'home-deposit', targetDate: '2028-06-01' }).share).toBe(1);
  });

  it('counts at 75% otherwise: another goal, a home over the cap, or too soon', () => {
    expect(share({ kind: 'savings' })).toMatchObject({ share: 0.75 });
    expect(share({ kind: 'emergency-fund' }).note).toMatch(/costs the 25% charge/);
    expect(share({ kind: 'home-deposit', targetDate: '2026-12-01' }).note).toMatch(/will not be a year old \(from 2026-01-10\) by 2026-12-01/);
    // Over the cap and too young: the ordinary charge, not the over-cap one.
    expect(share({ kind: 'home-deposit', propertyPrice: 500_000, targetDate: '2026-12-01' })).toMatchObject({ share: 0.75 });
  });

  it('counts a first home over the cap at 80% from 29 October 2026', () => {
    expect(share({ kind: 'home-deposit', propertyPrice: 500_000, targetDate: '2028-06-01' })).toMatchObject({ share: 0.8 });
    expect(share({ kind: 'home-deposit', propertyPrice: 500_000, targetDate: '2028-06-01' }).note).toMatch(/first home over £450,000 pays the 20% over-cap charge/);
  });

  describe('paid into', () => {
    const LIMIT = /takes up to £4,000 a tax year/;
    const paid = (rows: [date: string, amount: number][]) => store.addTransactions(rows.map(([date, amount]) => tx('lisa', date, amount, 'contribution')), 'test: contributions');
    const worth = (balance: number) => store.addBalances([{ id: balanceId('lisa', '2026-08-31', balance, 'manual', stamp), accountId: 'lisa', date: '2026-08-31', balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test: balance');
    /** A first home ten months away: six of them in this tax year, four in the next. */
    const home = async (targetAmount: number, accountIds = ['lisa']) => {
      await store.setGoals([goal({ id: 'home', kind: 'home-deposit', accountIds, targetAmount, targetDate: '2027-07-15' })]);
      return progress().goals[0]!;
    };
    beforeEach(async () => {
      // No growth, spread or charge: what is left is what is paid in and its bonus.
      const nil = (key: string, k: number): Assumption => ({ id: `asm_${k.toString(16).padStart(16, '0')}`, key, scope: { kind: 'global' }, value: 0, asOf: '2026-01-01', source: 'Test', rationale: 'Test', evidence: [], basedOn: [], status: 'active', provenance: { setBy: 'owner' }, createdAt: stamp });
      await store.appendRecords('assumptions', ['return.expected', 'return.volatility', 'fee.fund', 'fee.platform', 'fee.platformFixed'].map(nil), 'test: assumptions');
    });

    it('has the 25% bonus in what more a month would reach the goal', async () => {
      // £200 a month and £50 on it, for ten months.
      expect(await home(2_500)).toMatchObject({ status: 'behind', neededMonthly: 200 });
    });

    it('asks for no more than a tax year takes', async () => {
      // £666 a month is £3,996 by April; £900 a month would be £5,400.
      expect((await home(8_325)).neededMonthly).toBe(666);
      const g = await home(11_250);
      expect(g).toMatchObject({ status: 'behind', neededMonthly: null });
      expect(g.notes.join(' ')).toMatch(LIMIT);
    });

    it('counts what this tax year has had already', async () => {
      await paid([['2026-05-10', 3_000]]);
      // £1,000 left for six months.
      await worth(3_750);
      expect((await home(3_750 + 166 * 12.5)).neededMonthly).toBe(166);
      expect((await home(3_750 + 167 * 12.5)).neededMonthly).toBeNull();
    });

    it('puts what it has no room for in the goal’s other accounts', async () => {
      await store.setAccounts([...store.accounts, acct('pot', 'savings', { interestRate: 0 })]);
      // Half each. The Lifetime ISA takes £4,000 by April and £905 a month after it, with the bonus on both.
      const g = await home(20_000, ['lisa', 'pot']);
      expect(g.neededMonthly).toBe(1_810);
      expect(g.notes.join(' ')).not.toMatch(LIMIT);
    });

    it('carries the recent pace on only up to the year’s limit', async () => {
      await paid([['2026-06-10', 1_000], ['2026-07-10', 1_000], ['2026-08-10', 1_000]]);
      await worth(3_750);
      const g = await home(12_000);
      // £1,000 more by April and £4,000 after it, with £1,250 of bonus.
      expect(g.atTargetDate).toEqual({ p10: 10_000, p50: 10_000, p90: 10_000 });
      expect(g).toMatchObject({ status: 'behind', neededMonthly: null });
      expect(g.notes.filter((x) => LIMIT.test(x))).toHaveLength(2);
    });

    it('takes nothing from your 50th birthday', async () => {
      await store.setProfile({ ...store.profile, dateOfBirth: '1977-01-01' });
      expect((await home(2_500)).neededMonthly).toBeNull();
    });

    it('says it is whole pounds that do not fit', async () => {
      // Two years: £333 a month falls £10 short, and £334 is £4,008 in the tax year between.
      await store.setGoals([goal({ id: 'home', kind: 'home-deposit', accountIds: ['lisa'], targetAmount: 10_000, targetDate: '2028-09-15' })]);
      const [g] = progress().goals;
      expect(g).toMatchObject({ atTargetDate: { p50: 0 }, neededMonthly: null });
      expect(g!.notes.join(' ')).toMatch(/No whole-pound amount paid every month reaches it by its date: a Lifetime ISA takes up to £4,000/);
    });

    it.each([
      [480, '2066-09-15'],
      [481, '2066-10-15'],
      [504, '2068-09-15'],
    ])('answers for a date %i months ahead, where 480 are followed', async (months, targetDate) => {
      // Eighteen now, with £100 a month going in: £125 with the bonus, for the 383 months before you are 50.
      await store.setProfile({ ...store.profile, dateOfBirth: '2008-09-15' });
      await paid([['2026-06-10', 100], ['2026-07-10', 100], ['2026-08-10', 100]]);
      await worth(375);
      await store.setGoals([goal({ id: 'later', kind: 'home-deposit', accountIds: ['lisa'], targetAmount: 30_000, targetDate })]);
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 8, 15, 12) });
      const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
      config.webDist = path.join(dir, 'no-web');
      const app = await createApp(config, { version: 'test', env: {}, inbox: false });
      try {
        const res = await app.app.request('http://localhost/api/goals/progress', { headers: { host: 'localhost' } });
        expect(res.status).toBe(200);
        const [g] = ((await res.json()) as GoalsResponse).goals;
        // £29,625 to go at £125 a month is 237 months.
        expect(g).toMatchObject({ current: 375, monthly: 125, targetDate, status: 'on-track', reach: { median: '2046-06-15' } });
        // The range on the date is given only as far as the path goes.
        expect(g!.atTargetDate).toEqual(months > 480 ? null : { p10: 48_250, p50: 48_250, p90: 48_250 });
        expect(g!.notes.join(' ')).toMatch(/Not all of the recent pace is carried on: .* nothing from your 50th birthday/);
      } finally {
        await app.close();
        vi.useRealTimers();
      }
    });
  });

  it('is free at 60', async () => {
    await store.setProfile({ ...store.profile, dateOfBirth: '1960-01-01' });
    expect(share({ kind: 'savings' }).share).toBe(1);
  });
});
