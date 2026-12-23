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
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { computeBaseline } from '../src/server/analytics/baseline';
import { budgets } from '../src/server/analytics/budgets';
import { cashflow } from '../src/server/analytics/cashflow';
import { Coverage } from '../src/server/analytics/coverage';
import { accountSummary, estateOn } from '../src/server/analytics/estate';
import { goalsProgress } from '../src/server/analytics/goals';
import { fscsExposure } from '../src/server/analytics/health';
import { investments } from '../src/server/analytics/investments';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { spending } from '../src/server/analytics/spending';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { Store } from '../src/server/store';
import { AssumptionSet } from '../src/shared/assumptions';
import { defaultCategories } from '../src/shared/categories';
import { addYears, today } from '../src/shared/dates';
import { fromMinor, toMinor } from '../src/shared/money';
import { applyShareMinor, shareOf, shareText } from '../src/shared/ownership';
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
    fc.assert(
      fc.property(fc.integer({ min: -1e10, max: 1e10 }), fc.integer({ min: 1, max: 1000 }).map((x) => x / 1000), (minor, ownershipShare) => {
        const mine = applyShareMinor(minor, { ownershipShare });
        expect(Number.isInteger(mine)).toBe(true);
        expect(Math.abs(mine - minor * ownershipShare)).toBeLessThanOrEqual(0.500001);
        expect(applyShareMinor(-minor, { ownershipShare })).toBe(mine === 0 ? 0 : -mine);
        if (ownershipShare === 1) expect(mine).toBe(minor);
      }),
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
