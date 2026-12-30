// Joint accounts (docs/FORMULAS.md §2, "Joint accounts"): `Account.ownershipShare` is how much of an
// account is yours, and figures about you count that much of it.
//
// The invariant: a store whose accounts are held half and half gives, for every figure about you, what
// the same store gives with accounts of your own and every row and balance halved. Every name and
// figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Analytics } from '../src/server/analytics';
import { allowances, dividendsOf, interestOf } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { computeBaseline } from '../src/server/analytics/baseline';
import { budgets } from '../src/server/analytics/budgets';
import { cashflow, flows } from '../src/server/analytics/cashflow';
import { Coverage } from '../src/server/analytics/coverage';
import { accountSummary, estateOn } from '../src/server/analytics/estate';
import { myRowGbp, statesYourShare } from '../src/server/analytics/fx';
import { goalsProgress } from '../src/server/analytics/goals';
import { fscsExposure } from '../src/server/analytics/health';
import { investments } from '../src/server/analytics/investments';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { spending } from '../src/server/analytics/spending';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { Store } from '../src/server/store';
import { AssumptionSet } from '../src/shared/assumptions';
import { defaultCategories } from '../src/shared/categories';
import { addDays, addYears, today } from '../src/shared/dates';
import { fromMinor, toMinor } from '../src/shared/money';
import { applyShareMinor, shareOf, shareText } from '../src/shared/ownership';
import { parseTaxYear } from '../src/shared/uk';
import { AccountSchema, type Account, type BalanceSnapshot, type Figure, type HoldingsSnapshot, type Research, type Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-09-29';
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const tx = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount, currency: 'GBP', description: 'PAYMENT', source: {}, ...extra });
const bal = (accountId: string, date: string, balance: number, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: `bal_${hex()}`, accountId, date, balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp, ...extra });
const fig = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'GBP', taxYear: '2025/26', source: {}, createdAt: stamp, ...extra });

const dirs: string[] = [];
async function open(): Promise<Store> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-joint-'));
  dirs.push(dir);
  const store = await Store.open(path.join(dir, 'data'));
  await store.setCategories(defaultCategories());
  return store;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5 });
});

describe('your share', () => {
  it('is all of an account unless it says otherwise, and all of a company’s to nobody here', () => {
    expect([shareOf(undefined), shareOf(acct('a', 'current')), shareOf(acct('a', 'current', { ownershipShare: 0.25 })), shareOf(acct('a', 'current', { ownershipShare: 0.5, companyId: 'example-ltd' }))]).toEqual([1, 1, 0.25, 1]);
    expect(shareText(acct('a', 'current'))).toBeUndefined();
    expect(shareText(acct('a', 'current', { ownershipShare: 0.5 }))).toBe('50% share of joint account');
    expect(shareText(acct('a', 'current', { ownershipShare: 1 / 3 }))).toBe('33.33% share of joint account');
  });

  it('is more than nothing and no more than all', () => {
    for (const [ownershipShare, ok] of [[0.5, true], [1, true], [0, false], [-0.5, false], [1.01, false]] as const) expect(AccountSchema.safeParse(acct('a', 'current', { ownershipShare })).success, String(ownershipShare)).toBe(ok);
  });

  it('rounds to the nearest penny, half away from zero, so money out is the mirror of money in', () => {
    const half = { ownershipShare: 0.5 };
    expect([1, 3, -1, -3, 0].map((v) => applyShareMinor(v, half))).toEqual([1, 2, -1, -2, 0]);
    // A share of nothing is £0, never −£0, whoever's account it is.
    for (const account of [undefined, { ownershipShare: 1 }, { ownershipShare: 1, companyId: 'example-ltd' }, half]) expect(applyShareMinor(-0, account)).toBe(0);
    fc.assert(
      fc.property(fc.integer({ min: -1e10, max: 1e10 }), fc.integer({ min: 1, max: 1000 }).map((x) => x / 1000), (minor, ownershipShare) => {
        const mine = applyShareMinor(minor, { ownershipShare });
        expect(Number.isInteger(mine)).toBe(true);
        expect(Math.abs(mine - minor * ownershipShare)).toBeLessThanOrEqual(0.500001);
        expect(applyShareMinor(-minor, { ownershipShare })).toBe(mine === 0 ? 0 : -mine);
        if (ownershipShare === 1) expect(mine).toBe(minor);
      }),
      // All of nothing, which the run may not try by itself.
      { examples: [[0, 1]] },
    );
  });

  it('is refused on a company’s account, and counts for nothing there if a hand edit puts it', async () => {
    const store = await open();
    await store.setCompanies([{ id: 'example-ltd', name: 'Example Ltd', holdings: [], valuations: [], createdAt: stamp, updatedAt: stamp } as never]);
    await expect(store.setAccounts([acct('business', 'current', { companyId: 'example-ltd', includeInNetWorth: false, ownershipShare: 0.5 })])).rejects.toThrow(/none of it is yours/);
    await store.setAccounts([acct('business', 'current', { companyId: 'example-ltd', includeInNetWorth: false, ownershipShare: 1 })]);
  });
});

const ACCOUNTS = [
  ['current', 'current'],
  ['saver', 'savings'],
  ['card', 'credit_card'],
  ['gia', 'gia'],
] as const;
interface Row {
  account: (typeof ACCOUNTS)[number][0];
  date: string;
  /** In pence, even: half of it is exact. */
  minor: number;
  extra?: Partial<Transaction>;
}
/** The same data twice: held half and half with every amount whole, and yours alone with every amount halved. */
async function twins(rows: Row[], balances: [string, string, number][] = [], figures: Partial<Figure>[] = []): Promise<{ joint: Store; own: Store }> {
  const [joint, own] = [await open(), await open()];
  const ids = rows.map(() => `tx_${hex()}`);
  for (const [store, part] of [[joint, 1], [own, 2]] as const) {
    await store.setAccounts(ACCOUNTS.map(([id, type]) => acct(id, type, part === 1 ? { ownershipShare: 0.5 } : {})));
    await store.addTransactions(rows.map((r, i) => ({ ...tx(r.account, r.date, fromMinor(r.minor / part), r.extra), id: ids[i]!, ...(r.extra?.splits ? { splits: r.extra.splits.map((s) => ({ ...s, amount: s.amount / part })) } : {}) })), 'test: rows');
    await store.addBalances(balances.map(([id, date, amount]) => bal(id, date, amount / part)), 'test: balances');
    if (figures.length) await store.addFigures(figures.map((f, i) => ({ ...fig(f.kind!, 0, f), id: `fig_${String(i).padStart(16, '0')}`, amount: f.amount! / part })), 'test: figures');
    await store.setBudgets([{ monthly: 300, createdAt: stamp, updatedAt: stamp }, { category: 'groceries', monthly: 60, createdAt: stamp, updatedAt: stamp }]);
  }
  return { joint, own };
}
/** What is said beside a figure of a joint account, taken away so the figures compare. */
const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll(' (50% share of joint account)', '')) as T;

describe('a store held half and half', () => {
  const months = ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'];
  const everyday: Row[] = months.flatMap((m) => [
    { account: 'current' as const, date: `${m}-01`, minor: 401_234, extra: { category: 'salary', description: 'EXAMPLE EMPLOYER' } },
    { account: 'current' as const, date: `${m}-02`, minor: -181_110, extra: { category: 'rent', description: 'EXAMPLE LETTINGS' } },
    { account: 'current' as const, date: `${m}-05`, minor: -10_002, extra: { category: 'groceries', description: 'EXAMPLE FOODS' } },
    { account: 'current' as const, date: `${m}-06`, minor: -40_000, extra: { category: 'savings-transfer', counterpartyAccountId: 'saver', transferGroup: `tg_${m}` } },
    { account: 'saver' as const, date: `${m}-06`, minor: 40_000, extra: { category: 'savings-transfer', counterpartyAccountId: 'current', transferGroup: `tg_${m}` } },
    { account: 'card' as const, date: `${m}-14`, minor: -3334, extra: { category: 'eating-out', description: 'EXAMPLE CAFE' } },
    { account: 'card' as const, date: `${m}-20`, minor: 1298, extra: { category: 'refund', description: 'EXAMPLE FOODS REFUND' } },
    { account: 'current' as const, date: `${m}-22`, minor: -9000, extra: { category: 'groceries', splits: [{ amount: -60, category: 'groceries' }, { amount: -30, category: 'eating-out' }] } },
    { account: 'saver' as const, date: `${m}-28`, minor: 1778, extra: { category: 'interest', description: 'INTEREST' } },
  ]);
  const invested: Row[] = [
    { account: 'gia', date: '2026-06-10', minor: 25_554, extra: { category: 'investment-income', description: 'DIVIDEND EXAMPLE PLC' } },
    { account: 'gia', date: '2026-06-11', minor: 1110, extra: { category: 'investment-income', description: 'GROSS INTEREST' } },
  ];
  const balances: [string, string, number][] = [['current', '2026-02-28', 1000], ['saver', '2026-02-28', 5000], ['card', '2026-02-28', -40], ['gia', '2026-03-31', 8000], ['gia', '2026-09-20', 9000]];

  it('gives what half of everything gives: cash flow, spending, budgets, the month, the estate and the tax on interest and dividends', async () => {
    const { joint, own } = await twins([...everyday, ...invested], balances);
    const figures = (store: Store) => {
      const coverage = new Coverage(store);
      const { largest, ...spent } = spending(store, '2026-06-01', '2026-08-31', coverage);
      const engine = new BalanceEngine(store);
      const baseline = computeBaseline(store, coverage, '2026-04-01', '2026-08-31', new AssumptionSet([], NOW));
      const { taxBand, savings, dividends } = allowances(store, '2026/27', NOW);
      return plain({
        cashflow: cashflow(store, '2026-03-01', '2026-09-20', coverage),
        spending: { ...spent, largest: largest.map((t) => t.id) },
        budgets: budgets(store, '2026-08', NOW, coverage),
        baseline: { ...baseline, flows: baseline.flows.map((f) => [f.t.id, f.cls, f.minor]) },
        month: new Analytics(store).month('2026-08'),
        estate: ['2026-04-30', '2026-08-31'].map((d) => ({ ...estateOn(store, engine, d), wrapper: undefined, access: undefined })),
        savings: { interest: savings.interest, lines: savings.lines },
        dividends: { amount: dividends.amount, lines: dividends.lines },
        band: taxBand.lines.filter((l) => l.kind !== 'pay'),
      });
    };
    const [a, b] = [figures(joint), figures(own)];
    expect(a).toEqual(b);
    // And they are not empty.
    expect(a.baseline.available).toBe(true);
    expect(a.savings.interest).toBeCloseTo((6 * 17.78 + 11.1) / 2, 2);
    expect(a.dividends.amount).toBe(127.77);
    expect(a.month.whereItWent.items.length).toBeGreaterThan(1);
  }, 60_000);

  it('holds for any rows', async () => {
    const row = fc.record({
      account: fc.constantFrom('current' as const, 'saver' as const, 'card' as const),
      date: fc.record({ m: fc.integer({ min: 4, max: 9 }), d: fc.integer({ min: 1, max: 20 }) }).map(({ m, d }) => `2026-0${m}-${String(d).padStart(2, '0')}`),
      minor: fc.integer({ min: -400_000, max: 400_000 }).filter((v) => v !== 0).map((v) => v * 2),
      category: fc.constantFrom('groceries', 'rent', 'refund', 'interest', 'dividends', undefined),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(row, { minLength: 1, maxLength: 25 }), async (rows) => {
        const { joint, own } = await twins(rows.map(({ category, ...r }) => ({ ...r, extra: category ? { category } : {} })));
        const of = (s: Store) => {
          const a = allowances(s, '2026/27', NOW);
          return plain({ flow: cashflow(s, '2026-04-01', '2026-09-20'), interest: a.savings.lines, dividends: a.dividends.lines, estate: estateOn(s, new BalanceEngine(s), '2026-09-20').total });
        };
        expect(of(joint)).toEqual(of(own));
      }),
      { numRuns: 12 },
    );
  }, 60_000);
});

describe('what a share changes, and what it does not', () => {
  let store: Store;
  beforeEach(async () => {
    store = await open();
  });

  it('the account keeps its own balance; the estate and the deposit limit count your half', async () => {
    await store.setInstitutions([{ id: 'example-bank', name: 'Example Bank', kind: 'bank' }]);
    await store.setAccounts([acct('mine', 'current'), acct('ours', 'savings', { ownershipShare: 0.5, institutionId: 'example-bank' })]);
    await store.addBalances([bal('mine', today(), 100), bal('ours', today(), 1000.01)], 'test');
    const engine = new BalanceEngine(store);
    expect(engine.balanceOn('ours', today())).toMatchObject({ value: 1000.01, gbp: 500.01, wholeGbp: 1000.01 });
    expect(engine.balanceOn('mine', today())).not.toHaveProperty('wholeGbp');
    expect(estateOn(store, engine, today()).total).toBe(600.01);
    expect(accountSummary(store, engine, store.account('ours')!)).toMatchObject({ balance: 1000.01, balanceGBP: 500.01, ownershipShare: 0.5 });
    expect(accountSummary(store, engine, store.account('mine')!)).not.toHaveProperty('ownershipShare');
    expect(fscsExposure(store, engine)[0]!.total).toBe(500.01);
  });

  it('a share of 1 is as none', async () => {
    const rows = [tx('a', '2026-08-01', -10.01, { category: 'groceries' }), tx('a', '2026-08-02', 3.33, { category: 'interest' })];
    const of = async (extra: Partial<Account>) => {
      const s = await open();
      await s.setAccounts([acct('a', 'savings', extra)]);
      await s.addTransactions(rows, 'test');
      const { createdAt: _c, ...balance } = new BalanceEngine(s).balanceOn('a', '2026-08-31') as never as Record<string, unknown>;
      return { flow: cashflow(s, '2026-08-01', '2026-08-31'), balance, lines: allowances(s, '2026/27', NOW).savings.lines };
    };
    expect(await of({ ownershipShare: 1 })).toEqual(await of({}));
  });

  it('interest and dividends are taxed by share, and say so on the return; pay, Gift Aid and a pension contribution are yours alone', async () => {
    await store.setAccounts([acct('ours', 'savings', { ownershipShare: 0.5 }), acct('joint-broker', 'gia', { ownershipShare: 0.5 }), acct('sipp', 'sipp')]);
    await store.addTransactions(
      [
        tx('ours', '2025-07-01', 300, { category: 'interest' }),
        tx('ours', '2025-07-02', 2000, { category: 'salary', description: 'EXAMPLE EMPLOYER' }),
        tx('ours', '2025-07-03', -80, { category: 'charity', tags: ['gift-aid'] }),
        tx('ours', '2025-07-04', -400, { category: 'investment-transfer', counterpartyAccountId: 'sipp' }),
        tx('joint-broker', '2025-08-01', 90, { category: 'investment-income', description: 'DIVIDEND EXAMPLE PLC' }),
        tx('joint-broker', '2025-09-01', 120_000, { category: 'trade', description: 'Sale 100 EXAMPLE FUND' }),
      ],
      'test',
    );
    await store.addFigures([fig('capital_gain', 10_000, { accountId: 'joint-broker' }), fig('gross_pay', 30_000, { payer: 'Example Employer', accountId: 'ours' })], 'test');
    const a = allowances(store, '2025/26', NOW);
    expect(a.savings).toMatchObject({ interest: 150, lines: [{ label: 'ours (50% share of joint account)', amount: 150 }] });
    expect(a.dividends).toMatchObject({ amount: 45, lines: [{ label: 'joint-broker (50% share of joint account)' }] });
    expect(a.pension.personal).toBe(400);
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    const box = (key: string) => r.pages.flatMap((p) => p.boxes).find((b) => b.key === key)!;
    expect(box('TR3:2')).toMatchObject({ value: 150, trace: [{ label: 'ours (50% share of joint account)', amount: 150 }] });
    expect(box('TR3:4')).toMatchObject({ value: 45 });
    expect(box('TR4:5')).toMatchObject({ value: 80 });
    expect(box('SA108:24')).toMatchObject({ value: 60_000, trace: [{ label: 'Sale 100 EXAMPLE FUND (50% share of joint account)', amount: 60_000 }] });
    expect(box('SA108:26')).toMatchObject({ value: 5000, trace: [{ label: 'capital_gain (50% share of joint account)', amount: 5000 }] });
    expect(r.pages.find((p) => p.form === 'SA102')!.boxes.find((b) => b.box === '1')).toMatchObject({ value: 30_000 });
    expect(selfAssessment(store, '2025/26').sections.flatMap((s) => s.items).find((i) => i.id === 'interest')).toMatchObject({ amount: 150 });
  });

  describe('a certificate for a joint account', () => {
    const taxed = async (rows: number[], certificates: Partial<Figure>[], accounts: Account[] = [acct('ours', 'savings', { ownershipShare: 0.5, institutionId: 'example-bank' })]) => {
      await store.setInstitutions([{ id: 'example-bank', name: 'Example Bank', kind: 'bank' }]);
      await store.setAccounts(accounts);
      if (rows.length) await store.addTransactions(rows.map((v, i) => tx('ours', `2025-0${7 + i}-01`, v, { category: 'interest' })), 'test');
      await store.addFigures(certificates.map((f) => fig('interest_paid', f.amount!, { payer: 'Example Bank', label: 'Interest paid', accountId: 'ours', ...f })), 'test');
      const b = taxReturn(store, '2025/26', undefined, '2026-11-25')!.pages.flatMap((p) => p.boxes).find((x) => x.key === 'TR3:2')!;
      const a = allowances(store, '2025/26', NOW).savings;
      expect(a.interest).toBe(b.value);
      return { value: b.value, check: b.check?.replace(/^Interest may be missing.*?reliable figure\. ?/, '') || undefined, notes: a.notes };
    };

    it('that gives all of the interest its payments come to is shared, and one that gives your half is not halved again', async () => {
      expect(await taxed([600, 400], [{ amount: 1000 }])).toMatchObject({ value: 500, check: undefined });
      store = await open();
      expect(await taxed([600, 400], [{ amount: 500 }])).toMatchObject({ value: 500, check: undefined });
      // To its own rounding.
      store = await open();
      expect(await taxed([601, 403.04], [{ amount: 502.05 }])).toMatchObject({ value: 502.05, check: undefined });
      // Two of them for one account add up to it.
      store = await open();
      expect(await taxed([600, 400], [{ amount: 300, label: 'Cash' }, { amount: 200, label: 'Lending' }])).toMatchObject({ value: 500, check: undefined });
    });

    it('that says it is your share is taken at its word, with payments or without', async () => {
      for (const label of ['Your 50% share of interest', 'Your share of the interest', '50% share']) {
        store = await open();
        expect(await taxed([], [{ amount: 500, label }]), label).toMatchObject({ value: 500, check: undefined });
      }
      expect(statesYourShare({ label: 'Interest paid' })).toBe(false);
      expect(statesYourShare({ label: 'Dividend on your shares, 5p per share of Example plc' })).toBe(false);
    });

    it('that could be either is counted one way and said, never halved unsaid', async () => {
      const none = await taxed([], [{ amount: 500 }]);
      expect(none).toMatchObject({ value: 250, check: 'Interest on ours: its document gives £500.00, and does not say if that is all of a joint account’s or your 50% of it. It is taken as all of it, so 50% of it is counted. Check it, and enter the year’s figure yourself if that is wrong.' });
      expect(none.notes).toContain(none.check);
      // Less than was paid cannot be all of it; more is neither.
      store = await open();
      expect(await taxed([600, 400], [{ amount: 700 }])).toMatchObject({ value: 700, check: expect.stringContaining('less than the £1,000.00 its payments come to, so not all of a joint account’s') as string });
      store = await open();
      expect(await taxed([600, 400], [{ amount: 1200 }])).toMatchObject({ value: 600, check: expect.stringContaining('neither what its payments come to (£1,000.00) nor your 50% of that') as string });
      expect(selfAssessment(store, '2025/26').sections.flatMap((s) => s.items).find((i) => i.id === 'interest')).toMatchObject({ status: 'check', notes: expect.arrayContaining([expect.stringContaining('neither what its payments come to') as string]) as string[] });
    });

    it('that names the bank and no account is that account’s, not added to its payments', async () => {
      const bank = { accountId: undefined };
      expect(await taxed([600, 400], [{ amount: 1000, ...bank }])).toMatchObject({ value: 500, check: undefined });
      store = await open();
      expect(await taxed([600, 400], [{ amount: 500, ...bank }])).toMatchObject({ value: 500, check: undefined });
      // With another account of yours there, by what the payments come to; else it is for you to check.
      const both = [acct('ours', 'savings', { ownershipShare: 0.5, institutionId: 'example-bank' }), acct('mine', 'savings', { institutionId: 'example-bank' })];
      store = await open();
      expect(await taxed([600, 400], [{ amount: 500, ...bank }], both)).toMatchObject({ value: 500, check: undefined });
      store = await open();
      expect(await taxed([600, 400], [{ amount: 550, ...bank }], both)).toMatchObject({ value: 500, check: expect.stringContaining('is not counted: it names no account, and your accounts with Example Bank (ours held jointly) have payments that count already') as string });
      store = await open();
      expect(await taxed([], [{ amount: 550, ...bank }], both)).toMatchObject({ value: 550, check: expect.stringContaining('names no account. It is counted as it is; if it is for ours, held jointly, only your share of it is yours.') as string });
    });

    it('changes nothing for a bank where none of your accounts is joint', async () => {
      expect(await taxed([600], [{ amount: 550, accountId: undefined }], [acct('ours', 'savings', { institutionId: 'example-bank' })])).toMatchObject({ value: 1150, check: undefined });
    });
  });

  it('a platform’s statement for a joint account is held against its payments whole, then shared, by country', async () => {
    const make = async (stated: 'whole' | 'yours', n: number) => {
      const s = await open();
      await s.setAccounts([acct('joint-broker', 'gia', { ownershipShare: 0.5 })]);
      // Odd pence, each of which rounds up when halved alone.
      const rows = Array.from({ length: n }, (_, i) => tx('joint-broker', `2025-${String(5 + (i % 8)).padStart(2, '0')}-${String(1 + i).padStart(2, '0')}`, fromMinor(20_001 + 2 * i), { category: 'investment-income', description: `Dividend · ${i % 3 ? 'US0000000002' : 'GB0000000009'}`, raw: { Action: 'Dividend (Dividend)', ISIN: i % 3 ? 'US0000000002' : 'GB0000000009' } }));
      await s.addTransactions(rows, 'test');
      const whole = rows.reduce((x, t) => x + toMinor(t.amount), 0);
      await s.addFigures([fig('dividends_paid', fromMinor(stated === 'whole' ? whole : Math.round(whole / 2)), { accountId: 'joint-broker', payer: 'Example Broker', periodStart: '2025-04-06', periodEnd: '2026-04-05' })], 'test');
      const r = taxReturn(s, '2025/26', undefined, '2026-11-25')!;
      const box = (key: string) => r.pages.flatMap((p) => p.boxes).find((b) => b.key === key)!;
      const [uk, us] = ['TR3:4', 'SA106:USA:B'].map((k) => toMinor(box(k).value as number));
      const trace = box('SA106:USA:B').trace.reduce((x, t) => x + toMinor(t.amount!), 0);
      return { whole, uk: uk!, us: us!, trace, wholeUs: rows.filter((_, i) => i % 3).reduce((x, t) => x + toMinor(t.amount), 0), check: box('TR3:4').check, matches: r.checks.find((c) => c.label === 'Dividends match Tax → Allowances')!.ok };
    };
    for (const stated of ['whole', 'yours'] as const) {
      for (const n of [8, 14, 25]) {
        const x = await make(stated, n);
        expect(x.uk + x.us, `${stated} ${n}`).toBe(Math.round(x.whole / 2));
        expect(Math.abs(x.us - x.wholeUs / 2)).toBeLessThanOrEqual(1);
        expect(x).toMatchObject({ trace: x.us, check: undefined, matches: true });
      }
    }
  });

  it('a platform’s statement that names no account, with one of yours there joint and no payments, is to check in its box', async () => {
    await store.setInstitutions([{ id: 'example-broker', name: 'Example Broker', kind: 'investment_platform' }]);
    await store.setAccounts([acct('joint-broker', 'gia', { ownershipShare: 0.5, institutionId: 'example-broker' }), acct('mine', 'gia', { institutionId: 'example-broker' })]);
    await store.addFigures([fig('dividends_paid', 2000, { label: 'Dividends', payer: 'Example Broker', periodStart: '2025-04-06', periodEnd: '2026-04-05' })], 'test');
    const seen = () => {
      const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
      return { box: r.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:4')!, blocks: r.readiness.blockers.some((b) => b.key === 'TR3:4'), notes: allowances(store, '2025/26', NOW).savings.notes.filter((x) => x.includes('names no account')) };
    };
    const doubt = 'Dividends from Example Broker (£2,000.00) names no account. It is counted as it is; if it is for joint-broker, held jointly, only your share of it is yours.';
    expect(seen()).toMatchObject({ box: { value: 2000, state: 'check', check: doubt }, blocks: true, notes: [doubt] });
    // Your own figure settles it.
    await store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: { 'TR3:4': { value: 1000, updatedAt: stamp } }, updatedAt: stamp }]);
    expect(seen()).toMatchObject({ box: { value: 1000 }, blocks: false });
  });

  it('a statement from a provider you added is its one general account’s, as from one in the list: its dividends count once', async () => {
    const statement = (payer: string) => fig('dividends_paid', 2000, { label: 'Dividends', payer, periodStart: '2025-04-06', periodEnd: '2026-04-05' });
    const at = async (institution: { id: string; name: string }, payer: string, extra: Partial<Account> = {}, others: Account[] = []) => {
      const s = await open();
      await s.setInstitutions([{ ...institution, kind: 'investment_platform' }]);
      await s.setAccounts([acct('broker', 'gia', { institutionId: institution.id, ...extra }), ...others]);
      await s.addTransactions([tx('broker', '2025-09-01', 2000, { category: 'investment-income', description: 'DIVIDEND EXAMPLE PLC' })], 'test');
      await s.addFigures([statement(payer)], 'test');
      const box = taxReturn(s, '2025/26', undefined, '2026-11-25')!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:4')!;
      return [dividendsOf(s, parseTaxYear('2025/26')!).minor, allowances(s, '2025/26', NOW).dividends.amount, box.value];
    };
    const mine = { id: 'my-broker', name: 'My Broker' };
    expect(await at({ id: 'vanguard', name: 'Vanguard' }, 'Vanguard')).toEqual([200_000, 2000, 2000]);
    for (const payer of ['My Broker', 'MY BROKER LTD']) expect(await at(mine, payer), payer).toEqual([200_000, 2000, 2000]);
    // The whole name of one you added comes before a name in the list that is part of it.
    expect(await at({ id: 'vanguard-friends-broker', name: 'Vanguard Friends Broker' }, 'Vanguard Friends Broker')).toEqual([200_000, 2000, 2000]);
    // Your share of a joint one, once.
    expect(await at(mine, 'My Broker', { ownershipShare: 0.5 })).toEqual([100_000, 1000, 1000]);
    // Nothing says which of two it is for, nor that another provider's is this one's.
    expect((await at(mine, 'My Broker', {}, [acct('second', 'gia', { institutionId: 'my-broker' })]))[0]).toBe(400_000);
    expect((await at(mine, 'Other Broker'))[0]).toBe(400_000);
  });

  it('a statement is your general account’s at the provider in the list when one you added with that name in its own has only an ISA', async () => {
    const at = async (type: Account['type'], name: string, payer: string) => {
      const s = await open();
      await s.setInstitutions([{ id: 'vanguard', name: 'Vanguard', kind: 'investment_platform' }, { id: 'vanguard-2', name, kind: 'investment_platform' }]);
      await s.setAccounts([acct('broker', 'gia', { institutionId: 'vanguard' }), acct('mine', type, { institutionId: 'vanguard-2' })]);
      await s.addTransactions([tx('broker', '2025-09-01', 2000, { category: 'investment-income', description: 'DIVIDEND EXAMPLE PLC' })], 'test');
      await s.addFigures([fig('dividends_paid', 2000, { label: 'Dividends', payer, periodStart: '2025-04-06', periodEnd: '2026-04-05' })], 'test');
      const box = taxReturn(s, '2025/26', undefined, '2026-11-25')!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:4')!;
      return [dividendsOf(s, parseTaxYear('2025/26')!).minor, allowances(s, '2025/26', NOW).dividends.amount, box.value];
    };
    for (const type of ['stocks_isa', 'sipp'] as const) expect(await at(type, 'Vanguard Investor', 'Vanguard Investor'), type).toEqual([200_000, 2000, 2000]);
    // One with an account taxed there keeps its own, and a payer in neither name is neither’s.
    expect((await at('savings', 'Vanguard Investor', 'Vanguard Investor'))[0]).toBe(400_000);
    expect((await at('stocks_isa', 'Vanguard Investor', 'Other Broker'))[0]).toBe(400_000);
  });

  describe('a dividend statement that gives a tax year and no days', () => {
    const YEAR = parseTaxYear('2025/26')!;
    const undated = (amount: number, extra: Partial<Figure> = {}) => fig('dividends_paid', amount, { label: 'Dividends', ...extra });
    const paid = (accountId: string, date: string, amount: number) => tx(accountId, date, amount, { category: 'investment-income', description: 'DIVIDEND EXAMPLE PLC' });
    const at = async (documents: Figure[], accounts: Account[] = [acct('broker', 'gia', { institutionId: 'vanguard' })], added: { id: string; name: string }[] = []) => {
      const s = await open();
      await s.setInstitutions([{ id: 'vanguard', name: 'Vanguard', kind: 'investment_platform' }, ...added.map((i) => ({ ...i, kind: 'investment_platform' as const }))]);
      await s.setAccounts(accounts);
      await s.addTransactions([paid('broker', '2025-09-01', 1500), paid('broker', '2026-03-01', 500)], 'test');
      await s.addFigures(documents, 'test');
      const box = taxReturn(s, '2025/26', undefined, '2026-11-25')!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:4')!;
      return [dividendsOf(s, YEAR).minor, allowances(s, '2025/26', NOW).dividends.amount, box.value];
    };

    it('stands for its account’s own dividends all that year, so they count once', async () => {
      expect(await at([undated(2000, { payer: 'Vanguard' })])).toEqual([200_000, 2000, 2000]);
      expect(await at([undated(2000, { accountId: 'broker' })])).toEqual([200_000, 2000, 2000]);
      expect(await at([undated(2000, { accountId: 'broker', payer: 'Vanguard' })])).toEqual([200_000, 2000, 2000]);
      // The statement's figure is the one that counts, and two parts of it are both in it.
      expect(await at([undated(2100, { payer: 'Vanguard' })])).toEqual([210_000, 2100, 2100]);
      expect(await at([undated(1500, { payer: 'Vanguard', label: 'UK dividends' }), undated(500, { payer: 'Vanguard', label: 'Other dividends' })])).toEqual([200_000, 2000, 2000]);
      // Named for the provider, the account or the year, it is still the whole statement.
      for (const label of ['Vanguard dividends', 'Total dividends 2025/26', 'UK dividend income', 'Annual dividend summary', 'Dividends and distributions received in the tax year'])
        expect((await at([undated(2000, { payer: 'Vanguard', label })]))[0]).toBe(200_000);
      // Your share of a joint account's, once.
      expect(await at([undated(2000, { payer: 'Vanguard' })], [acct('broker', 'gia', { institutionId: 'vanguard', ownershipShare: 0.5 })])).toEqual([100_000, 1000, 1000]);
    });

    it('is not one company’s voucher, nor a payment on a day: those are one dividend beside the others', async () => {
      const [all] = await at([undated(300, { accountId: 'broker', payer: 'Example Widgets plc' })]);
      expect(all).toBe(230_000);
      expect((await at([undated(300, { accountId: 'broker', label: 'Dividend, GB00B03MLX29' })]))[0]).toBe(230_000);
      expect((await at([undated(300, { accountId: 'broker', label: 'Example Widgets plc dividend' })]))[0]).toBe(230_000);
      expect((await at([undated(300, { payer: 'Vanguard', date: '2025-07-01' })]))[0]).toBe(230_000);
      // Its label says so whoever the payer is: a platform is given as the payer of a share it holds for you.
      for (const label of ['Example Widgets plc dividend', 'Tesco dividend', 'Dividend: Tesco', 'Dividend voucher']) {
        expect((await at([undated(300, { payer: 'Vanguard', label })]))[0]).toBe(230_000);
        expect((await at([undated(300, { accountId: 'broker', label })]))[0]).toBe(230_000);
      }
      // Three of them are three more dividends.
      expect(await at([1, 2, 3].map((i) => undated(300, { payer: 'Vanguard', label: `Example Widgets ${i} plc dividend` })))).toEqual([290_000, 2900, 2900]);
      // One that takes some back is an adjustment to the others.
      expect((await at([undated(-300, { payer: 'Vanguard' })]))[0]).toBe(170_000);
      // Another year's says nothing of this one.
      expect((await at([undated(300, { payer: 'Vanguard', taxYear: '2024/25' })]))[0]).toBe(200_000);
    });

    /** TR 3 box 4 with an account's rows of £2,000 (on UK shares, by their ISINs) and these documents. */
    const box4 = async (documents: Figure[], name: string, institutionId: string) => {
      const s = await open();
      await s.setInstitutions([{ id: institutionId, name, kind: 'investment_platform' }]);
      await s.setAccounts([acct('broker', 'gia', { institutionId })]);
      await s.addTransactions([paid('broker', '2025-09-01', 1500), paid('broker', '2026-03-01', 500)].map((t) => ({ ...t, raw: { ISIN: 'GB00B03MLX29' } })), 'test');
      await s.addFigures(documents, 'test');
      const box = taxReturn(s, '2025/26', undefined, '2026-11-25')!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:4')!;
      return [box.value, box.state === 'check'];
    };

    it.each([
      'Total dividends for the tax year ended 5 April 2026',
      'Total Dividends Paid GBP',
      'Dividends paid to you',
      'Dividends received (6 Apr 2025 - 5 Apr 2026)',
      'Gross dividend amount',
      'Dividends (box 4)',
      'SA100 TR3 box 4: dividends from UK companies, 06/04/2025 to 05/04/2026',
      'Total dividends £2,000.00',
      'Income from your holdings: dividends',
      'Consolidated tax voucher',
      'Vanguard Investor annual tax certificate',
    ])('knows a whole year’s by its title: %s', async (label) => {
      for (const whose of [{ payer: 'Vanguard' }, { payer: 'Vanguard', accountId: 'broker' }, { accountId: 'broker' }]) expect(await box4([undated(2000, { ...whose, label })], 'Vanguard', 'vanguard')).toEqual([2000, false]);
    });

    it('knows it by the provider’s other names too, or its company’s, beside a tax certificate’s wording', async () => {
      expect(await box4([undated(2000, { payer: 'AJ Bell', label: 'AJ Bell Youinvest consolidated tax certificate' })], 'AJ Bell', 'aj-bell')).toEqual([2000, false]);
      expect(await box4([undated(2000, { payer: 'AJ Bell Securities Limited', label: 'AJ Bell Securities Limited consolidated tax certificate' })], 'AJ Bell', 'aj-bell')).toEqual([2000, false]);
      // A share in the provider, and another company's certificate, are not.
      expect((await box4([undated(300, { payer: 'AJ Bell plc', label: 'AJ Bell plc dividend' })], 'AJ Bell', 'aj-bell'))[0]).toBe(2300);
      expect((await box4([undated(300, { payer: 'AJ Bell', label: 'Example Widgets plc tax certificate' })], 'AJ Bell', 'aj-bell'))[0]).toBe(2300);
    });

    it.each(['Example Widgets plc dividend', 'Tesco dividend', 'BP dividend', '3i dividend', '888 dividend', 'Tesco dividend tax voucher', 'Tesco tax certificate', 'Final dividend', 'Example Tracker ETF dividend', 'Example Investment Trust dividend', 'Vanguard UK Equity Income Fund dividend', 'Example Holdings dividend', 'Example Group dividend'])('is not one share’s: %s', async (label) => {
      for (const whose of [{ payer: 'Vanguard' }, { payer: 'Vanguard', accountId: 'broker' }, { accountId: 'broker' }]) {
        expect(await box4([undated(300, { ...whose, label })], 'Vanguard', 'vanguard')).toEqual([2300, false]);
        expect((await box4([1, 2].map((i) => undated(300, { ...whose, label, id: `fig_00000000000000${i}0` })), 'Vanguard', 'vanguard'))[0]).toBe(2600);
      }
    });

    it('with a title that settles nothing, is told by its amount, and is to check', async () => {
      // The same as all the payments: the same money.
      expect(await box4([undated(2000, { payer: 'Vanguard', label: 'Oakleaf dividends' })], 'Vanguard', 'vanguard')).toEqual([2000, true]);
      // Not the same, but as much as a year's: counted beside them, and said.
      expect(await box4([undated(1700, { payer: 'Vanguard', label: 'Oakleaf dividends' })], 'Vanguard', 'vanguard')).toEqual([3700, true]);
      // One that says it is a company's is one more dividend whatever it comes to, and said.
      expect(await box4([undated(2000, { payer: 'Vanguard', label: 'Example Widgets plc dividend' })], 'Vanguard', 'vanguard')).toEqual([4000, true]);
    });

    it('does not take the place of payments that come to far more: they count, and it is to check', async () => {
      const s = await open();
      await s.setInstitutions([{ id: 'vanguard', name: 'Vanguard', kind: 'investment_platform' }]);
      const total = async (accounts: Account[], documents: Figure[]) => {
        await s.setAccounts(accounts);
        await s.addFigures(documents, 'test');
        const box = taxReturn(s, '2025/26', undefined, '2026-11-25')!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:4')!;
        return [dividendsOf(s, YEAR).minor, box.value, box.state, box.check];
      };
      const broker = acct('broker', 'gia', { institutionId: 'vanguard' });
      await s.setAccounts([broker]);
      await s.addTransactions([paid('broker', '2025-09-01', 1500), paid('broker', '2026-03-01', 500)], 'test');
      const few = undated(300, { payer: 'Vanguard' });
      const [minor, value, state, check] = await total([broker], [few]);
      expect([minor, value, state]).toEqual([200_000, 2000, 'check']);
      expect(check).toContain('£300.00 (Dividends, Vanguard, for 2025/26) is not counted');
      expect(check).toContain('£2,000.00');
      // Your half of a joint account's £2,000 is £1,000: £300 is far less than that too.
      expect((await total([{ ...broker, ownershipShare: 0.5 }], []))[0]).toBe(100_000);
      // With another part of the same statement they come to enough, so both stand, and what they are short by is said.
      const both = await total([broker], [undated(1500, { payer: 'Vanguard', label: 'UK dividends' })]);
      expect(both.slice(0, 3)).toEqual([180_000, 1800, 'check']);
      expect(both[3]).toContain('£200.00 more');
    });
  });

  it('nor is one surer in a currency with no rate, counted at what it paid into an account in pounds', async () => {
    await store.setInstitutions([{ id: 'example-broker', name: 'Example Broker', kind: 'investment_platform' }]);
    await store.setAccounts([acct('joint-broker', 'gia', { ownershipShare: 0.5, institutionId: 'example-broker' }), acct('mine', 'gia', { institutionId: 'example-broker' }), acct('everyday', 'current')]);
    await store.addFigures([fig('dividends_paid', 2000, { label: 'Dividends', payer: 'Example Broker', periodStart: '2025-04-06', periodEnd: '2026-04-05', currency: 'EUR' })], 'test');
    await store.addTransactions([tx('everyday', '2026-04-03', 1700, { category: 'dividends', description: 'EXAMPLE BROKER' })], 'test');
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    expect(r.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:4')).toMatchObject({ value: 1700, state: 'check', check: expect.stringContaining('names no account') as string });
    expect(r.readiness.blockers.map((b) => b.key)).toContain('TR3:4');
  });

  it('365 pennies of interest are £1.83 of yours at half and £1.22 at a third, wherever they are added up', async () => {
    for (const [ownershipShare, mine] of [[0.5, 1.83], [0.3333, 1.22]] as const) {
      const s = await open();
      await s.setAccounts([acct('ours', 'savings', { ownershipShare })]);
      await s.addTransactions(Array.from({ length: 365 }, (_, i) => tx('ours', addDays('2025-04-06', i), 0.01, { category: 'interest', description: `INT ${i}` })), 'test');
      expect(allowances(s, '2025/26', NOW).savings.interest).toBe(mine);
      expect(cashflow(s, '2025-04-06', '2026-04-05').totals.income).toBe(mine);
      expect(estateOn(s, new BalanceEngine(s), '2026-04-05').total).toBe(mine);
      // A month at a time comes to the same as the year.
      const months = cashflow(s, '2025-04-06', '2026-04-05').months.reduce((x, m) => x + toMinor(m.income), 0);
      expect(fromMinor(months)).toBe(mine);
    }
  });

  it('any stretch of rows is your share of it to a penny, a row the same in each, and a split adds up to its row', async () => {
    const row = fc.record({ day: fc.integer({ min: 0, max: 300 }), minor: fc.integer({ min: -999, max: 999 }).filter((v) => v !== 0), split: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(row, { minLength: 1, maxLength: 40 }), fc.constantFrom(0.5, 0.3333, 0.75, 0.01), fc.tuple(fc.integer({ min: 0, max: 300 }), fc.integer({ min: 0, max: 300 })), async (rows, ownershipShare, [a, b]) => {
        const s = await open();
        await s.setAccounts([acct('ours', 'current', { ownershipShare })]);
        await s.addTransactions(rows.map((r) => tx('ours', addDays('2025-04-06', r.day), fromMinor(r.minor), { category: 'groceries', ...(r.split && Math.abs(r.minor) > 2 ? { splits: [{ amount: fromMinor(Math.trunc(r.minor / 3)), category: 'groceries' }, { amount: fromMinor(r.minor - Math.trunc(r.minor / 3)), category: 'eating-out' }] } : {}) })), 'test');
        const [from, to] = [addDays('2025-04-06', Math.min(a, b)), addDays('2025-04-06', Math.max(a, b))];
        const found = flows(s, from, to);
        const whole = s.transactions('ours').filter((t) => t.date >= from && t.date <= to);
        const mine = found.reduce((x, f) => x - f.minor, 0);
        // Money out and in are each rounded on their own running total.
        expect(Math.abs(mine - whole.reduce((x, t) => x + toMinor(t.amount), 0) * ownershipShare)).toBeLessThanOrEqual(2.00001);
        for (const t of whole) expect(found.filter((f) => f.t.id === t.id).reduce((x, f) => x - f.minor, 0)).toBe(myRowGbp(s, t));
      }),
      { numRuns: 20 },
    );
  }, 60_000);

  it('a share that comes to nothing in pence is still counted, not taken for money with no exchange rate', async () => {
    await store.setAccounts([acct('ours', 'savings', { ownershipShare: 0.3333 }), acct('joint-broker', 'gia', { ownershipShare: 0.3333 })]);
    await store.addTransactions([tx('ours', '2025-07-01', 0.01, { category: 'interest' }), tx('joint-broker', '2025-07-02', 0.01, { category: 'investment-income', description: 'DIVIDEND EXAMPLE PLC' })], 'test');
    const ty = parseTaxYear('2025/26')!;
    const [interest, dividends] = [interestOf(store, ty), dividendsOf(store, ty)];
    expect([interest.left.rows, interest.counted.rows.length, dividends.left.rows]).toEqual([[], 1, []]);
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    expect(r.pages.flatMap((p) => p.boxes).filter((b) => b.nilRefused && ['TR3:2', 'TR3:4'].includes(b.key))).toEqual([]);
  });

  it('PATCH and POST take a share, refuse one that cannot be, and null or 1 makes the account all yours again', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-joint-api-'));
    dirs.push(dir);
    const app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    try {
      const send = async (method: string, p: string, body: unknown) => {
        const res = await app.app.request(`http://127.0.0.1/api${p}`, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, body: (await res.json()) as { id?: string; ownershipShare?: number; error?: string } };
      };
      const s = app.ctx.store;
      await s.setCompanies([{ id: 'example-ltd', name: 'Example Ltd', holdings: [], valuations: [], createdAt: stamp, updatedAt: stamp } as never]);
      const made = await send('POST', '/accounts', { name: 'Ours', type: 'savings', ownershipShare: 0.5 });
      expect(made).toMatchObject({ status: 201, body: { ownershipShare: 0.5 } });
      const at = `/accounts/${made.body.id}`;
      expect(await send('PATCH', at, { ownershipShare: 0.25 })).toMatchObject({ status: 200, body: { ownershipShare: 0.25 } });
      expect(s.account(made.body.id!)?.ownershipShare).toBe(0.25);
      // Another change leaves it as it is.
      expect((await send('PATCH', at, { name: 'Ours still' })).body.ownershipShare).toBe(0.25);
      for (const bad of [0, -0.5, 1.5, '0.5']) expect((await send('PATCH', at, { ownershipShare: bad })).status, String(bad)).toBe(400);
      expect(s.account(made.body.id!)?.ownershipShare).toBe(0.25);
      // A company's account is none of yours.
      expect((await send('PATCH', at, { companyId: 'example-ltd', includeInNetWorth: false })).status).toBe(400);
      expect((await send('POST', '/accounts', { name: 'Theirs', type: 'current', companyId: 'example-ltd', ownershipShare: 0.5 })).status).toBe(400);
      for (const all of [null, 1]) {
        await send('PATCH', at, { ownershipShare: 0.5 });
        expect(await send('PATCH', at, { ownershipShare: all })).toMatchObject({ status: 200 });
        expect(s.account(made.body.id!)).not.toHaveProperty('ownershipShare');
      }
    } finally {
      await app.close();
    }
  });

  it('a bank’s certificate for a joint account is all its interest, of which half is yours; a voucher in your name is all yours', async () => {
    await store.setAccounts([acct('ours', 'savings', { ownershipShare: 0.5 })]);
    await store.addTransactions([tx('ours', '2025-07-01', 300, { category: 'interest' }), tx('ours', '2025-08-05', 70, { category: 'dividends', description: 'EXAMPLE HOLDINGS DIV' })], 'test');
    await store.addFigures([fig('interest_paid', 301, { accountId: 'ours', payer: 'Example Bank' }), fig('dividends_paid', 70, { payer: 'Example Holdings', date: '2025-08-05' })], 'test');
    const a = allowances(store, '2025/26', NOW);
    expect(a.savings).toMatchObject({ interest: 150.5, lines: [{ label: 'ours (interest statement) (50% share of joint account)' }] });
    expect(a.dividends.amount).toBe(70);
  });

  it('a platform’s foreign dividends and the tax taken off them are split by share as well as by country', async () => {
    await store.setAccounts([acct('joint-broker', 'gia', { ownershipShare: 0.5 })]);
    await store.addTransactions([tx('joint-broker', '2025-07-01', 1700, { category: 'investment-income', description: 'Dividend · US0000000002', raw: { Action: 'Dividend (Dividend)', ISIN: 'US0000000002', 'Withholding tax': '300', 'Currency (Withholding tax)': 'GBP' } })], 'test');
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    const box = (key: string) => r.pages.flatMap((p) => p.boxes).find((b) => b.key === key)!;
    expect(box('SA106:USA:B')).toMatchObject({ value: 1000, trace: [{ label: 'US0000000002: £850.00 paid in + £150.00 tax (50% share of joint account)', amount: 1000 }] });
    expect(box('SA106:USA:C')).toMatchObject({ value: 150 });
  });

  it('money moved into a joint account leaves half of itself with the other owner, and the month says so', async () => {
    await store.setAccounts([acct('mine', 'current'), acct('ours', 'current', { ownershipShare: 0.5 })]);
    await store.addBalances([bal('mine', '2026-07-31', 5000), bal('ours', '2026-07-31', 200)], 'test');
    const pair = (id: string, date: string, from: string, to: string, amount: number) => [tx(from, date, -amount, { category: 'savings-transfer', counterpartyAccountId: to, transferGroup: id }), tx(to, date, amount, { category: 'savings-transfer', counterpartyAccountId: from, transferGroup: id })];
    await store.addTransactions([...pair('tg_in', '2026-08-03', 'mine', 'ours', 1000), ...pair('tg_out', '2026-08-20', 'ours', 'mine', 300), tx('ours', '2026-08-10', -120, { category: 'groceries' })], 'test');
    const m = new Analytics(store).month('2026-08');
    expect(m.spending.total).toBe(60);
    // £1,000 in, £500 of it theirs; £300 back, £150 of it from them.
    expect(m.whereItWent.items.map((i) => [i.id, i.amount])).toEqual([['cash', -410], ['unknown', 350]]);
    expect(m.whereItWent.items[1]!.parts).toEqual([{ id: 'joint:ours', name: 'The other owner’s share of ours', amount: 350, count: 2 }]);
    expect(m.whereItWent.total).toBe(-60);
    expect(m.worth.change).toBe(-410);
  });

  it('so does money moved into a joint investment account or onto a joint mortgage, and out of a joint account into yours', async () => {
    const move = async (from: Account, to: Account, category: string) => {
      const s = await open();
      await s.setAccounts([from, to]);
      await s.addBalances([bal(from.id, '2026-06-30', 5000), bal(to.id, '2026-06-30', to.type === 'mortgage' ? -100_000 : 10_000), ...(to.type === 'mortgage' ? [] : [bal(to.id, '2026-07-31', 11_000)])], 'test');
      await s.addTransactions([tx(from.id, '2026-07-10', -1000, { category, counterpartyAccountId: to.id, transferGroup: 'tg_1' }), tx(to.id, '2026-07-10', 1000, { category: to.type === 'mortgage' ? category : 'contribution', counterpartyAccountId: from.id, transferGroup: 'tg_1' })], 'test');
      const m = new Analytics(s).month('2026-07');
      const { other, otherOwners } = m.worth.split;
      return { items: Object.fromEntries(m.whereItWent.items.map((i) => [i.id, i.amount])), theirs: m.whereItWent.items.find((i) => i.id === 'unknown')?.parts[0], other, otherOwners, change: m.worth.change };
    };
    const [half, mine] = [{ ownershipShare: 0.5 }, acct('mine', 'current')];
    expect(await move(mine, acct('broker', 'gia', half), 'investment-transfer')).toEqual({ items: { cash: -1000, invested: 500, unknown: 500 }, theirs: { id: 'joint:broker', name: 'The other owner’s share of broker', amount: 500, count: 1 }, other: -500, otherOwners: -500, change: -500 });
    expect(await move(mine, acct('home', 'mortgage', half), 'loan-repayment')).toMatchObject({ items: { cash: -1000, loans: 500, unknown: 500 }, theirs: { id: 'joint:home' }, other: -500, otherOwners: -500, change: -500 });
    // Out of a joint account into one of yours: half of what arrives is from its other owner.
    expect(await move(acct('ours', 'current', half), acct('isa', 'stocks_isa'), 'investment-transfer')).toMatchObject({ items: { cash: -500, invested: 1000, unknown: -500 }, theirs: { id: 'joint:ours', amount: -500 }, other: 500, otherOwners: 500, change: 500 });
    // Between two accounts of yours, none.
    const own = await move(mine, acct('broker', 'gia'), 'investment-transfer');
    expect(own).toMatchObject({ items: { cash: -1000, invested: 1000 }, change: 0 });
    expect(own.otherOwners).toBeUndefined();
  });

  it('a joint investment account gives your share of its value, growth, history, holdings and allocation, at the same return', async () => {
    const start = addYears(today(), -1);
    const make = async (extra: Partial<Account>) => {
      const s = await open();
      await s.setAccounts([acct('gia', 'gia', { openedOn: start, ...extra })]);
      await s.addTransactions([tx('gia', start, 8000, { category: 'contribution' })], 'test');
      await s.addBalances([bal('gia', start, 8000), bal('gia', today(), 10_000)], 'test');
      const snapshot: HoldingsSnapshot = { id: `hld_${hex()}`, accountId: 'gia', date: today(), holdings: [{ name: 'Example World Fund', units: 100, price: 95, value: 9500, currency: 'GBP', costBasis: 7600, gain: 1900, fxImpact: -40, assetClass: 'equity' }], cash: 500, totalValue: 10_000, source: {}, createdAt: stamp };
      await s.addHoldings([snapshot], 'test');
      const engine = new BalanceEngine(s);
      return { stored: s.holdings('gia')[0]!, snapshot, ...investments(s, engine), xirr: investments(s, engine).accounts[0]!.xirr };
    };
    const [half, whole] = [await make({ ownershipShare: 0.5 }), await make({})];
    const [a, b] = [half.accounts[0]!, whole.accounts[0]!];
    expect(a).toMatchObject({ value: 5000, contributions: 4000, growth: 1000, growthPct: 0.25, ownershipShare: 0.5, history: [{ value: 4000, contributions: 4000 }, { value: 5000, contributions: 4000 }] });
    expect(half.xirr).toBe(whole.xirr);
    expect(a.holdings).toMatchObject({ totalValue: 5000, cash: 250, holdings: [{ units: 50, price: 95, value: 4750, costBasis: 3800, gain: 950, fxImpact: -20 }] });
    expect(half.allocation.map((x) => [x.assetClass, x.share])).toEqual(whole.allocation.map((x) => [x.assetClass, x.share]));
    expect(half.totals).toMatchObject({ value: 5000, growth: 1000 });
    // What the document said is kept as it said it, and an account that is all yours gives the snapshot itself.
    expect(half.stored.holdings[0]!.value).toBe(9500);
    expect(b.holdings).toEqual(whole.stored);
    expect(b).not.toHaveProperty('ownershipShare');
  });

  it('a goal counts your share of what its account holds and what goes into it', async () => {
    await store.setAccounts([acct('ours', 'savings', { ownershipShare: 0.5, interestRate: 0 })]);
    await store.addBalances([bal('ours', NOW, 6000)], 'test');
    await store.setGoals([{ id: 'boiler', name: 'New boiler', targetAmount: 4000, accountIds: ['ours'], createdAt: stamp, updatedAt: stamp }]);
    expect(goalsProgress(store, new BalanceEngine(store), NOW).goals[0]).toMatchObject({ current: 3000, accounts: [{ value: 3000 }] });
  });

  it('a share and an exchange rate go together: the pounds first, then your part of them', async () => {
    const usd: Research = { id: `res_${hex()}`, kind: 'fx.rates', subject: { topic: 'fx:USD' }, asOf: '2026-08-01', sources: [{ title: 'Example' }], confidence: 'high', data: { base: 'USD', quote: 'GBP', points: [{ date: '2026-08-01', rate: 0.75 }] }, provenance: { setBy: 'agent' }, createdAt: stamp };
    await store.setAccounts([acct('ours', 'savings', { currency: 'USD', ownershipShare: 0.5 })]);
    await store.appendRecords('research', [usd], 'test: rates');
    await store.addTransactions([tx('ours', '2026-08-01', 0.02, { category: 'interest', currency: 'USD' }), tx('ours', '2026-08-02', 640.06, { category: 'interest', currency: 'USD' })], 'test');
    // 2 cents are 2p (1.5 rounded), half of them 1p; $640.06 is £480.05 (480.045), half of it £240.03.
    expect(toMinor(cashflow(store, '2026-08-01', '2026-08-31').totals.income)).toBe(1 + 24_003);
  });
});
