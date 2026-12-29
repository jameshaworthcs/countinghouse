// A provider's researched percentage charges (docs/FORMULAS.md §4): tiers and a yearly cap are for the whole
// account, so a joint one pays your share of what the whole of it is charged. Every figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BalanceEngine } from '../src/server/analytics/balances';
import { goalsProgress } from '../src/server/analytics/goals';
import { investments } from '../src/server/analytics/investments';
import { projections } from '../src/server/analytics/projections';
import { balanceId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { addMonths, today } from '../src/shared/dates';
import { ResearchSchema, type Account, type Assumption } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = today();
let n = 0;
const id = (kind: string) => `${kind}_${(n++).toString(16).padStart(16, '0')}`;
const acct = (name: string, extra: Partial<Account> = {}): Account => ({ id: name, name, type: 'gia', institutionId: 'example', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const balance = (accountId: string, amount: number) => ({ id: balanceId(accountId, NOW, amount, 'statement'), accountId, date: NOW, balance: amount, currency: 'GBP', kind: 'statement' as const, source: {}, createdAt: stamp });
/** No growth, spread, inflation or other charge, so what is left is the platform's percentage alone. */
const nothing = (key: string): Assumption => ({ id: id('asm'), key, scope: { kind: 'global' }, value: 0, source: 'test', rationale: 'Test', asOf: NOW, evidence: [], basedOn: [], status: 'active', provenance: { setBy: 'owner' }, createdAt: stamp });
const charges = (data: { tiers: { upToGbp?: number; rate: number }[]; capGbpPerYear?: number }) =>
  ResearchSchema.parse({ id: id('res'), kind: 'provider.fees', subject: { institutionId: 'example' }, asOf: NOW, sources: [{ title: 'Example charges' }], confidence: 'high', data, provenance: { setBy: 'agent' }, createdAt: stamp });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-platform-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('joint', { ownershipShare: 0.5 }), acct('sole')]);
  await store.appendRecords('assumptions', ['inflation', 'return.expected', 'return.volatility', 'fee.fund', 'fee.platformFixed', 'contribution.growth'].map(nothing), 'test');
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const accounts = () => {
  const view = investments(store, new BalanceEngine(store));
  return ['joint', 'sole'].map((name) => view.accounts.find((a) => a.id === name)!);
};

describe('a provider’s percentage charges on a joint account', () => {
  it('are capped for the whole account, and yours is your share of the cap', async () => {
    await store.appendRecords('research', [charges({ tiers: [{ rate: 0.0025 }], capGbpPerYear: 100 })], 'test');
    await store.addBalances([balance('joint', 200_000), balance('sole', 200_000)], 'test');
    const [joint, sole] = accounts();
    expect(joint!.value).toBe(100_000);
    expect([joint!.charges.annual, sole!.charges.annual]).toEqual([50, 100]);
    expect(joint!.params.platformFee.basis).toBe(`Researched charges (Example charges, ${NOW}), capped at £100 (50% share of joint account)`);
    expect(sole!.params.platformFee.basis).not.toContain('share');
  });

  it('are tiered on what the whole account holds', async () => {
    await store.appendRecords('research', [charges({ tiers: [{ upToGbp: 250_000, rate: 0.0025 }, { rate: 0.001 }] })], 'test');
    await store.addBalances([balance('joint', 400_000), balance('sole', 400_000)], 'test');
    // £250,000 at 0.25% and £150,000 at 0.1% is £775, and half of it £387.50.
    expect(accounts().map((a) => a.charges.annual)).toEqual([387.5, 775]);
  });

  it('do not reach the cap for a whole account under it', async () => {
    await store.appendRecords('research', [charges({ tiers: [{ rate: 0.0025 }], capGbpPerYear: 100 })], 'test');
    await store.addBalances([balance('joint', 20_000), balance('sole', 20_000)], 'test');
    expect(accounts().map((a) => a.charges.annual)).toEqual([25, 50]);
  });

  it('are the same rate in the projection, the retirement outlook and a goal', async () => {
    await store.setAccounts([acct('joint', { ownershipShare: 0.5, type: 'sipp' }), acct('sole', { type: 'sipp' })]);
    await store.setProfile({ ...store.profile, dateOfBirth: addMonths(NOW, -12 * 57), retirementAge: 67 });
    await store.appendRecords('research', [charges({ tiers: [{ rate: 0.0025 }], capGbpPerYear: 100 })], 'test');
    await store.addBalances([balance('joint', 200_000), balance('sole', 200_000)], 'test');
    await store.setGoals(['joint', 'sole'].map((name) => ({ id: name, name, accountIds: [name], targetAmount: 1_000_000, targetDate: addMonths(NOW, 120), createdAt: stamp, updatedAt: stamp })));
    const engine = new BalanceEngine(store);
    // 0.05% a year for ten years.
    const kept = 200_000 * (1 - 0.0005) ** 10;
    const [joint, sole] = goalsProgress(store, engine, NOW).goals.map((g) => g.atTargetDate!.p50);
    expect(Math.abs(joint! - kept / 2)).toBeLessThan(1);
    expect(Math.abs(sole! - kept)).toBeLessThan(1);
    expect(Math.abs(investments(store, engine).retirement.pot!.p50 - 1.5 * kept)).toBeLessThan(1);
    expect(projections(store, engine).accounts.map((a) => a.annualCharges)).toEqual([50, 100]);
  });
});
