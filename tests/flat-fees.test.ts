// A platform's flat yearly fee in the retirement outlook and in a goal's path (docs/FORMULAS.md §7 and §16):
// taken a twelfth a month, as the projection takes it. Every figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BalanceEngine } from '../src/server/analytics/balances';
import { goalsProgress } from '../src/server/analytics/goals';
import { investments } from '../src/server/analytics/investments';
import { feeDrag, momentPath, retirement, simulate } from '../src/server/analytics/model';
import { balanceId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { addMonths, addYears, today } from '../src/shared/dates';
import type { Account, Assumption } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = today();
const acct = (id: string, type: Account['type']): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp });
let n = 0;
/** No inflation, growth, spread or percentage charge, so what is left is the flat fee alone. */
const assume = (key: string, value: number, accountId?: string): Assumption => ({ id: `asm_${(n++).toString(16).padStart(16, '0')}`, key, scope: accountId ? { kind: 'account', accountId } : { kind: 'global' }, value, asOf: NOW, source: 'Example source', evidence: [], basedOn: [], rationale: 'Example', provenance: { setBy: 'owner' }, status: 'active', createdAt: stamp });

const balance = (id: string, amount: number) => ({ id: balanceId(id, NOW, amount, 'statement'), accountId: id, date: NOW, balance: amount, currency: 'GBP', kind: 'statement' as const, source: {}, createdAt: stamp });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-flat-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('sipp', 'sipp'), acct('isa', 'stocks_isa')]);
  await store.addBalances(['sipp', 'isa'].map((id) => balance(id, 20_000)), 'test');
  await store.setProfile({ ...store.profile, dateOfBirth: addYears(NOW, -47), retirementAge: 67 });
  await store.appendRecords('assumptions', [...['inflation', 'return.expected', 'return.volatility', 'fee.fund', 'fee.platform', 'contribution.growth'].map((k) => assume(k, 0)), assume('fee.platformFixed', 240, 'sipp'), assume('fee.platformFixed', 120, 'isa')], 'test');
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('a flat platform fee', () => {
  it('comes off the pension pots before you retire', () => {
    const r = investments(store, new BalanceEngine(store));
    // £240 a year for 20 years off £20,000; the ISA's fee is not a pension's.
    expect(r.retirement.pot!.p50).toBe(15_200);
    // The same as the charges page takes off the same account.
    const drag = feeDrag({ start: 20_000, monthlyContribution: 0, months: 240, mu: 0, sigma: 0, fee: 0, fixedFee: 240 });
    expect(r.retirement.pot!.p50).toBeCloseTo(drag.withFees, 0);
  });

  it('comes off what a goal’s investments are heading for', async () => {
    await store.setGoals([{ id: 'home', name: 'Home', accountIds: ['isa'], targetAmount: 19_900, targetDate: addMonths(NOW, 60), createdAt: stamp, updatedAt: stamp }, { id: 'trip', name: 'Trip', accountIds: ['isa'], targetAmount: 20_100, targetDate: addMonths(NOW, 60), createdAt: stamp, updatedAt: stamp }]);
    const [home, trip] = goalsProgress(store, new BalanceEngine(store), NOW).goals;
    // £120 a year for 5 years off £20,000.
    expect(home!.atTargetDate).toEqual({ p10: 19_400, p50: 19_400, p90: 19_400 });
    // £700 short over 60 months, with no growth.
    expect(trip).toMatchObject({ status: 'behind', neededMonthly: 12 });
  });

  it('never takes a pot below nothing', async () => {
    await store.appendRecords('assumptions', [assume('fee.platformFixed', 2400, 'sipp')], 'test');
    expect(investments(store, new BalanceEngine(store)).retirement.pot).toEqual({ p10: 0, p50: 0, p90: 0 });
  });

  it('of an emptied pension comes off no other', async () => {
    await store.setAccounts([acct('sipp', 'sipp'), acct('isa', 'stocks_isa'), acct('small', 'sipp')]);
    await store.addBalances([balance('small', 1)], 'test');
    await store.appendRecords('assumptions', [assume('fee.platformFixed', 0, 'sipp'), assume('fee.platformFixed', 240, 'small')], 'test');
    expect(investments(store, new BalanceEngine(store)).retirement.pot).toEqual({ p10: 20_000, p50: 20_000, p90: 20_000 });
  });

  it.each([
    { paying: 500, yearly: 240, other: 20_000, growth: 0.07 },
    { paying: 10_000, yearly: 1200, other: 10_000, growth: 0.1 },
  ])('of £$paying at no growth costs £$other growing at $growth nothing', async ({ paying, yearly, other, growth }) => {
    await store.setAccounts([acct('sipp', 'sipp'), acct('small', 'sipp')]);
    await store.addBalances([{ ...balance('sipp', other), id: balanceId('sipp', NOW, other, 'test') }, balance('small', paying)], 'test');
    await store.appendRecords('assumptions', [assume('fee.platformFixed', 0, 'sipp'), assume('return.expected', growth, 'sipp'), assume('fee.platformFixed', yearly, 'small')], 'test');
    await store.setGoals([{ id: 'pot', name: 'Pot', accountIds: ['sipp', 'small'], targetAmount: 1_000_000, targetDate: addMonths(NOW, 240), createdAt: stamp, updatedAt: stamp }]);
    const engine = new BalanceEngine(store);
    // The paying pension is emptied, so what is left is what the other reaches alone, as its goal has it.
    const alone = Math.round(other * (1 + growth) ** 20);
    expect(goalsProgress(store, engine, NOW).goals[0]!.atTargetDate!.p50).toBe(alone);
    expect(investments(store, engine).retirement.pot).toEqual({ p10: alone, p50: alone, p90: alone });
  });

  it('is yours in your share of a joint account, as its value is', async () => {
    const target = { targetAmount: 30_000, targetDate: addMonths(NOW, 240), createdAt: stamp, updatedAt: stamp };
    await store.setAccounts([{ ...acct('sipp', 'sipp'), ownershipShare: 0.5 }, acct('isa', 'stocks_isa'), { ...acct('joint', 'gia'), ownershipShare: 0.5 }, acct('sole', 'gia')]);
    await store.addBalances([balance('joint', 20_000), balance('sole', 10_000)], 'test');
    await store.appendRecords('assumptions', [assume('fee.platformFixed', 240, 'joint'), assume('fee.platformFixed', 120, 'sole')], 'test');
    await store.setGoals(['joint', 'sole'].map((id) => ({ id, name: id, accountIds: [id], ...target })));
    const engine = new BalanceEngine(store);
    const [joint, sole] = goalsProgress(store, engine, NOW).goals;
    expect(joint!.atTargetDate).toEqual({ p10: 7600, p50: 7600, p90: 7600 });
    expect(joint!.atTargetDate).toEqual(sole!.atTargetDate);
    expect(joint!.neededMonthly).toBe(sole!.neededMonthly);
    const view = investments(store, engine);
    expect(view.retirement.pot!.p50).toBe(7600);
    const [a, b] = ['joint', 'sole'].map((id) => view.accounts.find((x) => x.id === id)!);
    expect(a!.charges).toEqual(b!.charges);
    expect(a!.charges.annual).toBe(120);
    expect(a!.params.platformFixed.basis).toContain('50% share of joint account');
  });

  it('is in what more a month would reach a goal', async () => {
    await store.setAccounts([acct('empty', 'gia')]);
    await store.appendRecords('assumptions', [assume('fee.platformFixed', 240, 'empty')], 'test');
    await store.setGoals([{ id: 'trip', name: 'Trip', accountIds: ['empty'], targetAmount: 2400, targetDate: addMonths(NOW, 240), createdAt: stamp, updatedAt: stamp }]);
    const [trip] = goalsProgress(store, new BalanceEngine(store), NOW).goals;
    // £20 a month for the fee and £10 to save.
    expect(trip).toMatchObject({ atTargetDate: { p50: 0 }, neededMonthly: 30 });
  });
});

describe('an account emptied by a flat fee', () => {
  // £1, with £15 a month rising 20% a year and £20 a month taken: nothing is owed from the months that fall short.
  const floored = (() => {
    let v = 1;
    for (let t = 0; t < 60; t++) v = Math.max(0, v + 15 * 1.2 ** (t / 12) - 20);
    return v;
  })();

  it('starts again from nothing in the retirement outlook', () => {
    const r = retirement({ contributionGrowth: 0.2, months: 60, accounts: [{ start: 1, monthlyContribution: 15, mu: 0, sigma: 0, fee: 0, fixedFee: 240 }], pool: { mu: 0, sigma: 0, fee: 0 }, inflation: 0, withdrawalRate: 0.04 });
    expect(r.pot.p50).toBeCloseTo(floored, 6);
    expect(r.pot.p50).toBeCloseTo(310.34, 2);
  });

  it('starts again from nothing in the projection, its range too', () => {
    const end = simulate({ start: NOW, months: 60, accounts: [{ id: 'a', bucket: 'pension', value: 1, mu: 0, sigma: 0, fee: 0, fixedFee: 240, external: 15 }], income: 0, spending: 0, unassignedInvesting: 0, netUncertainty: 0, inflation: 0, salaryGrowth: 0, spendingGrowth: 0, contributionGrowth: 0.2, pool: { mu: 0, sigma: 0, fee: 0 } }).at(-1)!;
    expect(end.pension).toBeCloseTo(310.34, 2);
    expect(end.band.p90).toBeCloseTo(310.34, 2);
  });

  it('has no range below nothing, nor takes one from what else you have', () => {
    const end = (cash: number) => simulate({ start: NOW, months: 60, accounts: [{ id: 'a', bucket: 'pension', value: 5000, mu: 0.05, sigma: 0.2, fee: 0, fixedFee: 1100 }, { id: 'c', bucket: 'cash', value: cash }], income: 0, spending: 0, unassignedInvesting: 0, netUncertainty: 0, inflation: 0, salaryGrowth: 0, spendingGrowth: 0, contributionGrowth: 0, pool: { mu: 0.05, sigma: 0.2, fee: 0 } });
    for (const cash of [0, 1000]) for (const p of end(cash)) {
      expect(p.band.p10).toBeGreaterThanOrEqual(cash);
      expect(p.band.p10).toBeLessThanOrEqual(p.total);
    }
  });

  it('is charged no more than it had', () => {
    expect(feeDrag({ start: 1, monthlyContribution: 0, months: 240, mu: 0, sigma: 0, fee: 0, fixedFee: 240 })).toEqual({ withFees: 0, withoutFees: 1, drag: 1 });
  });

  it('stays at nothing or more whatever its spread', () => {
    const { m1, m2 } = momentPath({ start: 5000, contributions: new Array<number>(120).fill(10), mu: 0.05, sigma: 0.2, fee: 0.004, muSd: 0.02, flat: [{ start: 5000, contributions: new Array<number>(120).fill(10), mu: 0.05, fee: 0.004, yearly: 1200 }] });
    m1.forEach((m, i) => {
      expect(m).toBeGreaterThanOrEqual(0);
      expect(m2[i]!).toBeGreaterThanOrEqual(m * m * (1 - 1e-9));
    });
    expect(m1.at(-1)).toBe(0);
  });
});

it('a flat fee is taken after the month’s growth, the same in every forecast', async () => {
  // £20,000 at 12% a year for 20 years, less £20 at the end of each month.
  await store.appendRecords('assumptions', [assume('return.expected', 0.12)], 'test');
  await store.setGoals([{ id: 'pot', name: 'Pot', accountIds: ['sipp'], targetAmount: 1_000_000, targetDate: addMonths(NOW, 240), createdAt: stamp, updatedAt: stamp }]);
  const engine = new BalanceEngine(store);
  const drag = feeDrag({ start: 20_000, monthlyContribution: 0, months: 240, mu: 0.12, sigma: 0, fee: 0, fixedFee: 240 });
  expect(drag.withFees).toBeCloseTo(174_701.64, 2);
  expect(goalsProgress(store, engine, NOW).goals[0]!.atTargetDate!.p50).toBe(174_702);
  expect(investments(store, engine).retirement.pot!.p50).toBe(174_702);
});
