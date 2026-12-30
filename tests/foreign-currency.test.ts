// Accounts in another currency (docs/FORMULAS.md §2, "Accounts in another currency"; analytics/fx.ts).
//
// The invariant: a store kept in a currency X at a fixed rate r gives, for every figure in pounds,
// exactly what the same store kept in pounds gives, each row there being the X row at r. Every name and
// figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Analytics } from '../src/server/analytics';
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine, type BalanceSource } from '../src/server/analytics/balances';
import { computeBaseline } from '../src/server/analytics/baseline';
import { budgets } from '../src/server/analytics/budgets';
import { cashflow } from '../src/server/analytics/cashflow';
import { Coverage } from '../src/server/analytics/coverage';
import { gbpMinor, gbpParts } from '../src/server/analytics/fx';
import { investments } from '../src/server/analytics/investments';
import { PriceBook } from '../src/server/analytics/prices';
import { companiesView } from '../src/server/analytics/companies';
import { selfAssessment, selfAssessmentAlerts } from '../src/server/analytics/selfassessment';
import { spending } from '../src/server/analytics/spending';
import { taxDocuments } from '../src/server/analytics/taxdocuments';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { runTool } from '../src/server/ask-tools';
import { loadConfig } from '../src/server/config';
import { filterTransactions } from '../src/server/routes/data';
import { Store } from '../src/server/store';
import { AssumptionSet } from '../src/shared/assumptions';
import { defaultCategories } from '../src/shared/categories';
import { addMonths, addYears, today } from '../src/shared/dates';
import { fromMinor, toMinor } from '../src/shared/money';
import type { EnrichPreview } from '../src/shared/api';
import type { Account, BalanceSnapshot, Budget, Figure, Research, Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], currency = 'GBP', extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency, status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const tx = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount, currency: 'GBP', description: 'PAYMENT', source: {}, ...extra });
const bal = (accountId: string, date: string, balance: number, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: `bal_${hex()}`, accountId, date, balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp, ...extra });
const budget = (category: string | undefined, monthly: number): Budget => ({ ...(category ? { category } : {}), monthly, createdAt: stamp, updatedAt: stamp });

const dirs: string[] = [];
const stores: Store[] = [];
async function open(): Promise<Store> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-fx-'));
  dirs.push(dir);
  const store = await Store.open(path.join(dir, 'data'));
  stores.push(store);
  await store.setCategories(defaultCategories());
  return store;
}
afterEach(async () => {
  for (const s of stores.splice(0)) s.stopWatching();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5 });
});

/** The X amount at the rate, to the penny, half away from zero: worked out here, not by the code under test. */
const at = (amount: number, rate: number) => {
  const pence = Math.floor(Math.abs(toMinor(amount)) * rate + 0.5 + 1e-7);
  return (Math.sign(amount) * pence) / 100 || 0;
};

const NOW = '2026-09-29';
interface Row {
  account: 'current' | 'saver' | 'card' | 'gia' | 'isa' | 'sipp';
  date: string;
  amount: number;
  extra?: Partial<Transaction>;
}

/** The same data twice: in X with a rate, and in pounds with every amount at it. */
async function twins(rate: number, rows: Row[]): Promise<{ x: Store; gbp: Store }> {
  const x = await open();
  const gbp = await open();
  await x.setSettings({ ...x.settings, fx: { JPY: rate } });
  for (const [store, currency] of [[x, 'JPY'], [gbp, 'GBP']] as const) {
    const own = (amount: number) => (currency === 'GBP' ? at(amount, rate) : amount);
    await store.setAccounts([acct('current', 'current', currency), acct('saver', 'savings', currency), acct('card', 'credit_card', currency), acct('gia', 'gia', currency), acct('isa', 'stocks_isa', currency), acct('sipp', 'sipp', currency)]);
    await store.addTransactions(
      rows.map((r, i) => ({ ...tx(r.account, r.date, own(r.amount), r.extra), id: `tx_${i.toString(16).padStart(16, '0')}`, currency, ...(r.extra?.splits ? { splits: r.extra.splits.map((s) => ({ ...s, amount: own(s.amount) })) } : {}) })),
      'test: rows',
    );
    await store.setBudgets([budget(undefined, 300), budget('groceries', 60), budget('eating-out', 25)]);
  }
  return { x, gbp };
}

/**
 * Everything in pounds these stores add up from rows; the lists of raw rows (in their own currency) left
 * out, and what rests on balances: a balance turns into pounds whole, not row by row, so it may differ
 * from the rows' sum by the pennies they round.
 */
function figures(store: Store) {
  const coverage = new Coverage(store);
  const { largest, ...spent } = spending(store, '2026-06-01', '2026-08-31', coverage);
  const baseline = computeBaseline(store, coverage, '2026-04-01', '2026-08-31', new AssumptionSet([], NOW));
  const a = allowances(store, '2026/27', NOW);
  const { worth, runway, whereItWent, ...month } = new Analytics(store).month('2026-08');
  expect([worth, runway, whereItWent].every(Boolean)).toBe(true);
  return JSON.parse(
    JSON.stringify({
      cashflow: cashflow(store, '2026-03-01', '2026-09-20', coverage),
      spending: { ...spent, largest: largest.map((t) => t.id) },
      budgets: [budgets(store, '2026-08', NOW, coverage), budgets(store, '2026-09', NOW, coverage)],
      baseline: { ...baseline, flows: baseline.flows.map((f) => [f.t.id, f.cls, f.minor]) },
      allowances: a,
      month,
    }),
  ) as Record<string, unknown>;
}

describe('a store in another currency', () => {
  // Months of ordinary life in yen, so months are complete and a baseline, budgets and a pace exist.
  const months = ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'];
  const everyday: Row[] = months.flatMap((m) => [
    { account: 'current' as const, date: `${m}-01`, amount: 401_234, extra: { category: 'salary', description: 'EXAMPLE EMPLOYER' } },
    { account: 'current' as const, date: `${m}-02`, amount: -181_111.11, extra: { category: 'rent', description: 'EXAMPLE LETTINGS' } },
    { account: 'current' as const, date: `${m}-05`, amount: -10_001, extra: { category: 'groceries', description: 'EXAMPLE FOODS' } },
    { account: 'card' as const, date: `${m}-14`, amount: -3_333.33, extra: { category: 'eating-out', description: 'EXAMPLE CAFE' } },
    { account: 'card' as const, date: `${m}-20`, amount: 1_299, extra: { category: 'refund', description: 'EXAMPLE FOODS REFUND' } },
    // One payment split in two, in amounts exact at ¥2 to the penny.
    { account: 'current' as const, date: `${m}-22`, amount: -9_000, extra: { category: 'groceries', splits: [{ amount: -6_000, category: 'groceries' }, { amount: -3_000, category: 'eating-out' }] } },
    { account: 'saver' as const, date: `${m}-28`, amount: 1_777, extra: { category: 'interest', description: 'INTEREST' } },
  ]);
  const wrappers: Row[] = [
    { account: 'gia', date: '2026-06-10', amount: 25_555, extra: { category: 'investment-income', description: 'DIVIDEND EXAMPLE PLC' } },
    { account: 'gia', date: '2026-06-11', amount: 1_111, extra: { category: 'investment-income', description: 'GROSS INTEREST' } },
    { account: 'isa', date: '2026-07-01', amount: 100_001, extra: { category: 'contribution', transferGroup: 'tg_1' } },
    { account: 'sipp', date: '2026-07-03', amount: 80_000, extra: { category: 'contribution' } },
    { account: 'sipp', date: '2026-07-20', amount: 20_000, extra: { category: 'tax-relief' } },
    { account: 'sipp', date: '2026-07-21', amount: 50_000, extra: { category: 'employer-contribution' } },
    { account: 'current', date: '2026-06-30', amount: -100_001, extra: { category: 'investment-transfer', counterpartyAccountId: 'isa', transferGroup: 'tg_1' } },
    { account: 'current', date: '2026-08-08', amount: -4_000, extra: { category: 'charity', tags: ['gift-aid'] } },
    { account: 'current', date: '2026-08-09', amount: 300_000, extra: { category: 'side-income' } },
  ];

  it('¥10,000 at 0.005 is £50 of spending, not £10,000', async () => {
    const { x } = await twins(0.005, [{ account: 'current', date: '2026-08-05', amount: -10_000, extra: { category: 'groceries' } }]);
    expect(cashflow(x, '2026-08-01', '2026-08-31').totals).toMatchObject({ spending: 50, income: 0, net: -50 });
    expect(spending(x, '2026-08-01', '2026-08-31').total).toBe(50);
    expect(budgets(x, '2026-08', NOW).lines.find((l) => l.category === 'groceries')).toMatchObject({ spent: 50, status: 'ok' });
  });

  it('gives exactly the figures of the same store in pounds: cash flow, spending, budgets, baselines, allowances and the month', async () => {
    const { x, gbp } = await twins(0.005, [...everyday, ...wrappers]);
    const [a, b] = [figures(x), figures(gbp)];
    expect(a).toEqual(b);
    // And they are not empty.
    const allow = a.allowances as { savings: { interest: number }; dividends: { amount: number }; isa: { used: number }; pension: { total: number } };
    expect(allow).toMatchObject({ savings: { interest: expect.closeTo(6 * 8.89 + 5.56, 2) as number }, dividends: { amount: 127.78 }, isa: { used: 500.01 }, pension: { total: 750 } });
    expect((a.baseline as { available: boolean }).available).toBe(true);
  }, 60_000);

  it('holds for any rows and any rate', async () => {
    const categories = ['groceries', 'rent', 'eating-out', 'refund', 'salary', 'interest', 'dividends', 'side-income', 'savings-transfer', undefined] as const;
    const row = fc.record({
      account: fc.constantFrom('current' as const, 'saver' as const, 'card' as const),
      date: fc.record({ m: fc.integer({ min: 4, max: 9 }), d: fc.integer({ min: 1, max: 20 }) }).map(({ m, d }) => `2026-0${m}-${String(d).padStart(2, '0')}`),
      amount: fc.integer({ min: -9_000_000, max: 9_000_000 }).filter((v) => Math.abs(v) > 20_000).map(fromMinor),
      category: fc.constantFrom(...categories),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(row, { minLength: 1, maxLength: 25 }), fc.constantFrom(0.005, 0.0052317, 0.75, 1.17), async (rows, rate) => {
        const { x, gbp } = await twins(rate, rows.map((r) => ({ account: r.account, date: r.date, amount: r.amount, extra: { ...(r.category ? { category: r.category } : {}) } })));
        const [a, b] = [x, gbp].map((s) => ({ flow: cashflow(s, '2026-04-01', '2026-09-20'), a: allowances(s, '2026/27', NOW), b: budgets(s, '2026-09', NOW) }));
        expect(a).toEqual(b);
      }),
      { numRuns: 12 },
    );
  }, 60_000);

  it('leaves a card payment abroad on an account in pounds as it is: its amount is already in pounds', async () => {
    const store = await open();
    await store.setSettings({ ...store.settings, fx: { JPY: 0.005 } });
    await store.setAccounts([acct('card', 'credit_card')]);
    await store.addTransactions([tx('card', '2026-08-05', -42.1, { category: 'holidays', original: { amount: -8420, currency: 'JPY' } })], 'test');
    expect(cashflow(store, '2026-08-01', '2026-08-31').totals.spending).toBe(42.1);
  });

  it('counts nothing on an account whose currency has no rate, and says so', async () => {
    const store = await open();
    await store.setAccounts([acct('current', 'current'), acct('yen', 'savings', 'JPY')]);
    await store.addTransactions([tx('yen', '2026-08-05', 10_000, { category: 'interest', currency: 'JPY' }), tx('current', '2026-08-06', 5, { category: 'interest' })], 'test');
    expect(cashflow(store, '2026-08-01', '2026-08-31').totals.income).toBe(5);
    const { savings } = allowances(store, '2026/27', NOW);
    expect(savings.interest).toBe(5);
    expect(savings.notes).toContain('Not counted: JP¥10,000.00 in, yen. JPY has no exchange rate in Settings.');
  });

  it('puts yen side income and Child Benefit on the return in pounds', async () => {
    const { x, gbp } = await twins(0.005, [{ account: 'current', date: '2025-08-09', amount: 300_000, extra: { category: 'side-income' } }, { account: 'current', date: '2025-08-11', amount: 22_000, extra: { category: 'benefits', description: 'CHILD BENEFIT' } }]);
    const of = (s: Store) => {
      const r = taxReturn(s, '2025/26', undefined, '2026-11-25')!;
      return { side: r.questions.find((q) => q.key === 'q:self-employment'), childBenefit: r.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR5:CB1')?.value };
    };
    expect(of(x)).toEqual(of(gbp));
    expect(of(x).childBenefit).toBe(110);
  });
});

describe('the conversion', () => {
  const yen = { currency: 'JPY' };
  const fx = { fx: { JPY: 0.005 } };

  it('rounds half away from zero, so a refund is the payment’s mirror', () => {
    fc.assert(
      fc.property(fc.integer({ min: -100_000_000, max: 100_000_000 }), fc.constantFrom(0.005, 0.75, 1.234567), (minor, rate) => {
        const of = (m: number) => gbpMinor({ amount: fromMinor(m) }, yen, { fx: { JPY: rate } })!;
        expect(of(-minor)).toBe(of(minor) === 0 ? 0 : -of(minor));
      }),
    );
    expect(gbpMinor({ amount: 1 }, yen, fx)).toBe(1);
    expect(gbpMinor({ amount: -1 }, yen, fx)).toBe(-1);
  });

  it('gives a split’s lines that add up to the whole row, whatever they round to', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 5_000_000 }), { minLength: 1, maxLength: 8 }), fc.constantFrom(1, -1), fc.constantFrom(0.005, 0.0052317, 0.75), (parts, sign, rate) => {
        const rates = { fx: { JPY: rate } };
        const lines = parts.map((p) => ({ amount: fromMinor(sign * p) }));
        const whole = { amount: fromMinor(sign * parts.reduce((a, b) => a + b, 0)) };
        expect(gbpParts(lines, yen, rates)!.reduce((a, b) => a + b, 0)).toBe(gbpMinor(whole, yen, rates));
      }),
    );
  });

  it('is nothing at all with no rate, and the amount itself in pounds', () => {
    expect(gbpMinor({ amount: 10 }, { currency: 'USD' }, fx)).toBeNull();
    expect(gbpParts([{ amount: 10 }], { currency: 'USD' }, fx)).toBeNull();
    expect(gbpMinor({ amount: 10.01 }, { currency: 'GBP' }, { fx: {} })).toBe(1001);
  });
});

describe('an investment account in another currency', () => {
  let store: Store;
  beforeEach(async () => {
    store = await open();
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
  });

  it('$800 paid in and $1,000 now, at 0.75, is £150 of growth and a positive return, not −£50 and −72%', async () => {
    const start = addYears(today(), -1);
    await store.setAccounts([acct('us', 'gia', 'USD', { openedOn: start })]);
    await store.addTransactions([tx('us', start, 800, { category: 'contribution', currency: 'USD' })], 'test');
    await store.addBalances([bal('us', start, 800, { currency: 'USD' }), bal('us', today(), 1000, { currency: 'USD' })], 'test');
    const r = investments(store, new BalanceEngine(store));
    const [a] = r.accounts;
    expect(a).toMatchObject({ value: 750, contributions: 600, growth: 150, growthPct: 0.25 });
    expect(a!.xirr!).toBeCloseTo(0.25, 2);
    expect(r.totals).toMatchObject({ value: 750, contributions: 600, growth: 150, growthPct: 0.25 });
    // The chart's lines are in pounds too.
    expect(a!.history).toEqual([
      { date: start, value: 600, contributions: 600 },
      { date: today(), value: 750, contributions: 600 },
    ]);
  });

  it('gives the return of the same account in pounds: a fixed rate changes no percentage', async () => {
    const [d0, d1, d2] = [addYears(today(), -2), addMonths(today(), -14), addMonths(today(), -5)];
    const make = async (currency: string) => {
      const s = await open();
      await s.setSettings({ ...s.settings, fx: { USD: 0.75 } });
      await s.setAccounts([acct('a', 'gia', currency, { openedOn: d0 })]);
      await s.addTransactions([tx('a', d0, 1000, { category: 'contribution', currency }), tx('a', d1, 500, { category: 'contribution', currency }), tx('a', d2, -200, { category: 'withdrawal', currency })], 'test');
      await s.addBalances([bal('a', d0, 1000, { currency }), bal('a', today(), 1700, { currency })], 'test');
      return investments(s, new BalanceEngine(s)).accounts[0]!;
    };
    const [usd, gbp] = [await make('USD'), await make('GBP')];
    expect(usd.xirr).toBe(gbp.xirr);
    expect(usd.growthPct).toBe(gbp.growthPct);
    expect(usd.growth).toBe(gbp.growth! * 0.75);
    expect(usd.contributions).toBe(gbp.contributions! * 0.75);
  });

  it('with no rate says nothing in pounds', async () => {
    await store.setSettings({ ...store.settings, fx: {} });
    await store.setAccounts([acct('us', 'gia', 'USD', { openedOn: addYears(today(), -1) })]);
    await store.addTransactions([tx('us', addYears(today(), -1), 800, { category: 'contribution', currency: 'USD' })], 'test');
    await store.addBalances([bal('us', today(), 1000, { currency: 'USD' })], 'test');
    expect(investments(store, new BalanceEngine(store)).accounts[0]).toMatchObject({ value: null, contributions: null, contributionsSource: null, growth: null, history: [] });
  });
});

describe('published prices', () => {
  const series = (currency: string, instrumentId: string, points: [string, number][], createdAt = stamp): Research => ({
    id: `res_${hex()}`,
    kind: 'instrument.prices',
    subject: { instrumentId },
    asOf: points.at(-1)![0],
    sources: [{ title: 'Example price history' }],
    confidence: 'high',
    data: { currency, points: points.map(([date, price]) => ({ date, price })) },
    provenance: { setBy: 'agent' },
    createdAt,
  });

  it('in another currency are left out, never read as pounds', () => {
    const book = new PriceBook([series('USD', 'us-fund', [['2026-01-01', 100]]), series('GBP', 'uk-fund', [['2026-01-01', 80]])]);
    expect(book.has('us-fund')).toBe(false);
    expect(book.on('us-fund', '2026-01-02')).toBeUndefined();
    expect(book.on('uk-fund', '2026-01-02')).toBe(80);
    // A newer series in dollars does not replace the one in pounds, nor mix with it.
    const both = new PriceBook([series('GBP', 'fund', [['2026-01-01', 80], ['2026-02-01', 82]]), series('USD', 'fund', [['2026-02-01', 110], ['2026-03-01', 115]], '2026-04-01T00:00:00+00:00')]);
    expect(both.on('fund', '2026-02-01')).toBe(82);
    expect(both.span('fund')).toEqual({ from: '2026-01-01', to: '2026-02-01' });
  });

  it('in pounds do not value a dollar account’s units: its value between valuations moves by their weights', () => {
    const snapshots = [bal('us', '2026-01-01', 1000, { currency: 'USD' }), bal('us', '2026-03-01', 1000, { currency: 'USD' })];
    const engine = new BalanceEngine({
      accounts: [acct('us', 'gia', 'USD')],
      transactions: () => [],
      balances: () => snapshots,
      settings: { fx: { USD: 0.75 } },
      holdings: () => [{ id: `hld_${hex()}`, accountId: 'us', date: '2026-01-01', holdings: [{ name: 'Example World Fund', units: 10, value: 1000, currency: 'USD' }], totalValue: 1000, source: {}, createdAt: stamp }],
      instruments: [{ id: 'fund', name: 'Example World Fund', aliases: [], createdAt: stamp, updatedAt: stamp }],
      research: [series('GBP', 'fund', [['2026-01-01', 75], ['2026-02-01', 90], ['2026-03-01', 75]])],
    } as unknown as BalanceSource);
    // A fifth up on the day: $1,200. Not 10 units at £90 with £900 taken for dollars.
    expect(engine.balanceOn('us', '2026-02-01')).toMatchObject({ value: 1200, gbp: 900 });
  });
});

/** Money in a currency Settings has no rate for: left out of every total in pounds, and always said to be. */
describe('money with no exchange rate is never shown as nothing', () => {
  let dir: string;
  let app: App;
  const get = async <T,>(p: string) => (await (await app.app.request(`http://127.0.0.1/api${p}`, { headers: { host: '127.0.0.1' } })).json()) as T;
  const post = async <T,>(p: string, body: unknown = {}) => (await (await app.app.request(`http://127.0.0.1/api${p}`, { method: 'POST', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as T;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-norate-'));
    dirs.push(dir);
    app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    await app.ctx.store.setAccounts([acct('current', 'current'), acct('dollars', 'savings', 'USD', { name: 'Example Dollars' }), acct('broker', 'gia', 'USD', { name: 'Example Broker' }), acct('yen', 'savings', 'JPY')]);
  });
  afterEach(async () => {
    await app.close();
  });
  const usd = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}) => tx(accountId, date, amount, { currency: 'USD', ...extra });
  const fig = (kind: Figure['kind'], amount: number, currency: string, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency, taxYear: '2025/26', source: {}, createdAt: stamp, ...extra });

  it('$9,000 of side income and $90,000 of share sales stop the return being ready, and may mean one is needed', async () => {
    const { store } = app.ctx;
    await store.addTransactions([usd('dollars', '2025-09-01', 9000, { category: 'side-income' }), usd('broker', '2025-10-01', 90_000, { category: 'trade', description: 'Sale 100 EXAMPLE FUND' })], 'test');
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    expect(r.readiness.ready).toBe(false);
    const text = (key: string) => r.readiness.blockers.find((b) => b.key === key);
    expect(text('currency:side-income:USD')).toMatchObject({ kind: 'missing', text: 'Side income in USD (US$9,000.00 in, Example Dollars) is in none of these figures: USD has no exchange rate in Settings. Add one, or answer the question on work for yourself.' });
    expect(text('currency:sales:USD')!.text).toBe('Sales of investments in USD (US$90,000.00 in, Example Broker) are in none of these figures: USD has no exchange rate in Settings. Add one, or enter what they raised in pounds in box 24 of the Capital Gains page.');
    expect(text('q:capital-gains')!.text).toContain('on US$90,000.00 in, Example Broker of sales');
    // Asked about, not taken for none; and the page's own question is open, not "No".
    expect(r.questions.find((q) => q.key === 'q:self-employment')!.inferred).toMatchObject({ answer: true, why: 'US$9,000.00 in, Example Dollars of side income in your records' });
    expect(r.questions.find((q) => q.key === 'q:capital-gains')!.help).toContain('1 disposals worth US$90,000.00 in, Example Broker');
    expect(r.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR2:Q7')).toMatchObject({ state: 'missing', value: null });

    const sa = selfAssessment(store, '2025/26');
    expect(sa.mayNeedToFile.filter((m) => m.requiresNotice).map((m) => m.reason)).toEqual(['Income in USD not counted', 'Sales in USD not counted']);
    expect(sa.sections.flatMap((s) => s.items).find((i) => i.id === 'self-employment')).toMatchObject({ amount: null, status: 'check', notes: expect.arrayContaining(['Side income: not counted: US$9,000.00 in, Example Dollars. USD has no exchange rate in Settings.']) as string[] });
    expect(sa.checklist.find((c) => c.id === 'currency')).toMatchObject({ done: false, label: 'Exchange rate for USD set' });
    // So the Overview warns, as it would for the same money in pounds.
    expect(selfAssessmentAlerts(sa, '2026-09-25')[0]).toMatchObject({ level: 'warning', detail: expect.stringContaining('US$9,000.00') as string });
    // Allowances says it too, and does not take low pay for granted.
    expect(allowances(store, '2025/26', NOW).taxBand.notes.join(' ')).toContain('income in USD, which has no exchange rate');
  });

  it('a document’s figure in dollars is never read as pounds, nor dropped unsaid', async () => {
    const { store } = app.ctx;
    await store.addFigures([fig('dividends_paid', 700, 'USD', { payer: 'Example Holdings', date: '2025-07-01' }), fig('interest_paid', 400, 'USD', { payer: 'Example Bank US' }), fig('capital_gain', 5000, 'USD', { payer: 'Example Broker' })], 'test');
    const a = allowances(store, '2025/26', NOW);
    expect([a.dividends.amount, a.savings.interest]).toEqual([0, 0]);
    // The accounts are all in pounds or empty: the notes come from the figures alone.
    const said = a.savings.notes.find((x) => x.startsWith('Not counted: US$1,100.00 in, '))!;
    expect(said).toContain('Example Holdings');
    expect(said).toContain('Example Bank US');
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    const box = (key: string) => r.pages.flatMap((p) => p.boxes).find((b) => b.key === key)!;
    expect(box('TR3:2')).toMatchObject({ state: 'check', check: expect.stringContaining('US$400.00') as string });
    expect(box('TR3:4')).toMatchObject({ state: 'check', check: expect.stringContaining('US$700.00') as string });
    // Each thing by itself: a gain is no income.
    expect(r.readiness.blockers.filter((b) => b.key.startsWith('currency:')).map((b) => [b.key, /US\$[\d,.]+/.exec(b.text)![0]])).toEqual([['currency:interest:USD', 'US$400.00'], ['currency:dividends:USD', 'US$700.00'], ['currency:gains:USD', 'US$5,000.00']]);
    // With a rate they count, in pounds.
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    const b = allowances(store, '2025/26', NOW);
    expect([b.dividends.amount, b.savings.interest]).toEqual([525, 300]);
    expect(b.savings.notes.join(' ')).not.toContain('Not counted');
  });

  it('converted at Settings’ one rate, the return says to check it', async () => {
    const { store } = app.ctx;
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    await store.addTransactions([usd('dollars', '2025-09-01', 9000, { category: 'side-income' }), usd('broker', '2025-10-01', 90_000, { category: 'trade', description: 'Sale 100 EXAMPLE FUND' })], 'test');
    const note = 'Check the exchange rate: amounts in USD are turned into pounds at the one rate in Settings (0.75), whatever their day. A return needs the rate for the day each was paid, or HMRC’s average for the year where its notes allow that. For what you sold, it needs two: what it cost at the rate on the day you bought it, and what it raised at the rate on the day you sold it (HMRC’s CG78310).';
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    const key = 'q:exchange-rate:USD:0.75';
    expect(r.readiness.blockers.find((b) => b.key === key)).toMatchObject({ kind: 'question' });
    expect(r.questions.find((q) => q.key === key)).toMatchObject({ state: 'unanswered', help: note });
    expect(r.readiness.blockers.some((b) => b.key.startsWith('currency:'))).toBe(false);
    expect(r.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR2:Q7')).toMatchObject({ value: true });
    const sa = selfAssessment(store, '2025/26');
    expect(sa.checklist.find((c) => c.id === 'exchange-rate-usd')).toMatchObject({ done: false, detail: note });
    const notes = (id: string) => sa.sections.flatMap((s) => s.items).find((i) => i.id === id)!.notes;
    expect(notes('capital-gains')).toContain(note);
    // Only sales have two rates.
    expect(notes('self-employment').find((x) => x.startsWith('Check the exchange rate'))).not.toContain('CG78310');
    // A year all in pounds has neither.
    expect(taxReturn(store, '2024/25', undefined, '2026-11-25')?.readiness.blockers.some((b) => /exchange/.test(b.key)) ?? false).toBe(false);
  });

  it('cash flow, spending, the month, budgets and the transaction totals each say what they leave out', async () => {
    const { store } = app.ctx;
    await store.addTransactions([tx('current', '2026-08-03', -20, { category: 'groceries' }), usd('dollars', '2026-08-04', -70, { category: 'groceries' }), usd('dollars', '2026-08-05', 9000, { category: 'side-income' }), usd('dollars', '2026-08-06', -500, { category: 'savings-transfer' })], 'test');
    const left = [{ currency: 'USD', count: 2, in: 9000, out: -70, where: ['Example Dollars'] }];
    const cf = await get<{ totals: unknown; notCounted: unknown }>('/cashflow?from=2026-08-01&to=2026-08-31');
    expect(cf).toMatchObject({ totals: { income: 0, spending: 20 }, notCounted: left });
    expect(await get('/spending?from=2026-08-01&to=2026-08-31')).toMatchObject({ total: 20, notCounted: left });
    expect(await get('/month/2026-08')).toMatchObject({ spending: { total: 20 }, notCounted: left });
    expect(budgets(store, '2026-08', NOW).note).toContain('Not counted: US$9,000.00 in and US$70.00 out, Example Dollars.');
    // The list's totals are of every row listed, the transfer too.
    expect(await get('/transactions')).toMatchObject({ total: 4, sum: { in: 0, out: -20, net: -20 }, notCounted: [{ currency: 'USD', count: 3, in: 9000, out: -570 }] });
    // Ask is told the same.
    expect(runTool(store, app.ctx.analytics, 'spending_by', { by: 'category', from: '2026-08-01', to: '2026-08-31' }).result).toMatchObject({ total: 20, notInPounds: 1 });
    expect(runTool(store, app.ctx.analytics, 'compare', { from: '2026-08-01', to: '2026-08-31' }).result).toMatchObject({ period: { total: 20, notInPounds: 1 } });
    expect(runTool(store, app.ctx.analytics, 'month', { month: '2026-08' }).result).toMatchObject({ notInPounds: 2 });
    // With nothing left out, nothing is said.
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    expect(await get('/cashflow?from=2026-08-01&to=2026-08-31')).not.toHaveProperty('notCounted');
    expect(await get('/transactions')).not.toHaveProperty('notCounted');
  });

  it('a row left behind on an account that is gone breaks nothing', async () => {
    const { store } = app.ctx;
    await store.addTransactions([usd('dollars', '2025-09-01', 9000, { category: 'interest' })], 'test');
    await store.setAccounts(store.accounts.filter((a) => a.id !== 'dollars'));
    for (const route of ['/self-assessment?taxYear=2025/26', '/allowances?taxYear=2025/26', '/cashflow?from=2025-08-01&to=2025-09-30', '/transactions', '/month/2025-09', '/spending?from=2025-08-01&to=2025-09-30']) expect((await app.app.request(`http://127.0.0.1/api${route}`, { headers: { host: '127.0.0.1' } })).status, route).toBe(200);
  });

  it.each([
    [{ min: 33.333 }, '33.33', 3],
    [{ max: 33.333 }, '33.33', 3],
    [{ min: 99.995 }, '100', 1],
    [{ min: 0.1 + 0.2 }, '0.3', 4],
    [{ min: 1e21 }, null, 0],
    [{ max: 1e21 }, null, 5],
    [{ max: -0.3 }, '0.3', 2],
  ] as const)('Ask applies %j in pence and counts the missing rate once', async (args, limit, count) => {
    const { store, analytics } = app.ctx;
    const payments = [0.29, 0.3, 33.33, 99.99, 100].map((amount, i) => tx('current', `2026-08-0${i + 1}`, -amount));
    await store.addTransactions([...payments, usd('dollars', '2026-08-06', -50)], 'test');
    const { result, href } = runTool(store, analytics, 'find_transactions', args);
    expect(result).toMatchObject({ count, notInPounds: 1 });
    if (limit === null) {
      expect(href).toBeUndefined();
    } else {
      const url = new URL(href!, 'https://example.org');
      expect(url.pathname).toBe('/transactions');
      expect(url.searchParams.get('min' in args ? 'min' : 'max')).toBe(limit);
      const matches = filterTransactions({ store }, Object.fromEntries(url.searchParams));
      expect(result).toMatchObject({ rows: matches.reverse().map(({ id }) => ({ id })) });
    }
  });

  it('min and max are pounds: ¥1,000 is £5, not over £100', async () => {
    const { store, analytics } = app.ctx;
    await store.setSettings({ ...store.settings, fx: { JPY: 0.005 } });
    const rows = [tx('yen', '2026-08-01', -1000, { currency: 'JPY' }), tx('yen', '2026-08-02', -30_000, { currency: 'JPY' }), tx('current', '2026-08-03', -120), usd('dollars', '2026-08-04', -500)];
    await store.addTransactions(rows, 'test');
    const ids = (q: Record<string, string>) => filterTransactions({ store }, q).map((t) => t.date.slice(-2)).sort();
    expect(ids({ min: '100' })).toEqual(['02', '03']);
    expect(ids({ max: '100' })).toEqual(['01']);
    expect(ids({ min: '5', max: '5' })).toEqual(['01']);
    // An invalid bound must not exclude payments with no exchange rate.
    expect(ids({ min: 'abc', max: 'Infinity' })).toEqual(['01', '02', '03', '04']);
    // The dollars have no rate, so they are in no range of pounds, and Ask is told there were some.
    expect(runTool(store, analytics, 'find_transactions', { min: 100 }).result).toMatchObject({ count: 2, moneyOut: -270, notInPounds: 1 });
  });

  it('the previews of rules and of re-applying categories, a proposed rule and a company’s dividends add up in pounds', async () => {
    const { store, proposals } = app.ctx;
    await store.setSettings({ ...store.settings, fx: { JPY: 0.005, USD: 0.75 } });
    await store.addTransactions([tx('yen', '2026-08-01', -10_000, { currency: 'JPY', description: 'EXAMPLE CAFE', payee: 'Example Cafe', category: 'coffee' }), tx('current', '2026-08-02', -4, { description: 'EXAMPLE CAFE', payee: 'Example Cafe', category: 'coffee' })], 'test');
    const match = { field: 'payee' as const, op: 'equals' as const, value: 'Example Cafe', caseSensitive: false };
    const preview = await post<{ moves: { amount: number; count: number }[] }>('/rules/preview', { match, set: { category: 'eating-out' } });
    expect(preview.moves).toEqual([{ category: 'coffee', count: 2, amount: -54 }]);
    const proposed = await proposals.create({ title: 'Cafes', summary: 'Cafes are eating out.', changes: [{ kind: 'add_rule', why: 'Most weeks.', rule: { match, category: 'eating-out' } }] }, { setBy: 'agent' }, { dryRun: true });
    expect(proposed.changes[0]!.rule).toMatchObject({ count: 2, amount: -54 });
    await store.setRules([{ id: 'rule_cafes', enabled: true, priority: 100, match: { field: 'payee', op: 'equals', value: 'Example Cafe', caseSensitive: false }, set: { category: 'eating-out' }, createdAt: stamp, updatedAt: stamp }]);
    const again = await post<EnrichPreview>('/enrich/preview');
    expect(again.groups).toMatchObject([{ from: 'coffee', to: 'eating-out', count: 2, amount: 54, payees: [{ payee: 'Example Cafe', amount: 54 }] }]);

    // A dollar dividend, and its voucher in dollars, paid into a sterling account.
    await store.setCompanies([{ id: 'example-inc', name: 'Example Holdings', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    await store.addFigures([fig('dividends_paid', 100, 'USD', { payer: 'Example Holdings', date: '2025-07-01', periodEnd: '2025-07-01' })], 'test');
    await store.addTransactions([tx('current', '2025-07-04', 68.4, { description: 'EXAMPLE HOLDINGS DIVIDEND', category: 'dividends' })], 'test');
    const [c] = companiesView(store);
    expect(c).toMatchObject({ dividendsTotal: 75, dividends: [{ amount: 75, paidIn: { accountId: 'current' } }] });
  });

  it('a dollar voucher paid into a sterling account is one dividend, not two', async () => {
    const { store } = app.ctx;
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    await store.addFigures([fig('dividends_paid', 100, 'USD', { payer: 'Example Holdings', date: '2025-07-01', periodEnd: '2025-07-01' })], 'test');
    // The bank's rate that day, after tax taken off abroad: near £75, not it.
    await store.addTransactions([tx('current', '2025-07-04', 68.4, { description: 'EXAMPLE HOLDINGS DIVIDEND', category: 'dividends' })], 'test');
    expect(allowances(store, '2025/26', NOW).dividends).toMatchObject({ amount: 75, lines: [{ amount: 75, label: 'Example Holdings (voucher, paid into current on 4 Jul 2025)' }] });
    // One far from it is another dividend, and so is a second of the same size.
    await store.addTransactions([tx('current', '2025-07-05', 300, { description: 'EXAMPLE HOLDINGS DIVIDEND', category: 'dividends' }), tx('current', '2025-07-06', 70, { description: 'EXAMPLE HOLDINGS DIVIDEND', category: 'dividends' })], 'test');
    expect(allowances(store, '2025/26', NOW).dividends.amount).toBe(75 + 300 + 68.4);
    // In one currency it is still to the penny.
    await store.addFigures([fig('dividends_paid', 200, 'GBP', { payer: 'Example Second', date: '2025-08-01' })], 'test');
    await store.addTransactions([tx('current', '2025-08-01', 199, { description: 'EXAMPLE SECOND DIVIDEND', category: 'dividends' })], 'test');
    expect(allowances(store, '2025/26', NOW).dividends.amount).toBe(75 + 300 + 68.4 + 200 + 199);
  });

  it('with no rate the voucher is worth what was paid in, not nothing', async () => {
    const { store } = app.ctx;
    await store.addFigures([fig('dividends_paid', 100, 'USD', { payer: 'Example Holdings', date: '2025-07-01', periodEnd: '2025-07-01' })], 'test');
    await store.addTransactions([tx('current', '2025-07-04', 68.4, { description: 'EXAMPLE HOLDINGS DIVIDEND', category: 'dividends' })], 'test');
    expect(allowances(store, '2025/26', NOW).dividends.amount).toBe(68.4);
  });
});

/** Each thing a return asks about, by itself: what it is, whether it is counted another way, and what settles it. */
describe('a return with money in dollars', () => {
  let dir: string;
  let app: App;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-dollars-'));
    dirs.push(dir);
    app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    store = app.ctx.store;
    await store.setAccounts([acct('current', 'current'), acct('dollars', 'savings', 'USD', { name: 'Example Dollars' }), acct('broker', 'gia', 'USD', { name: 'Example Broker' }), acct('isa', 'stocks_isa', 'USD', { name: 'Example ISA' }), acct('sipp', 'sipp', 'USD', { name: 'Example SIPP' })]);
  });
  afterEach(async () => {
    await app.close();
  });
  const usd = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}) => tx(accountId, date, amount, { currency: 'USD', ...extra });
  const fig = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'USD', taxYear: '2025/26', source: {}, createdAt: stamp, ...extra });
  const w2 = (kind: Figure['kind'], amount: number) => fig(kind, amount, { payer: 'Example Inc', label: 'P60', periodStart: '2025-04-06', periodEnd: '2026-04-05' });
  const ret = () => taxReturn(store, '2025/26', undefined, '2026-11-25')!;
  const box = (key: string) => ret().pages.flatMap((p) => p.boxes).find((b) => b.key === key)!;
  const currency = () => ret().readiness.blockers.filter((b) => b.key.startsWith('currency:')).map((b) => b.key);
  const sa = () => selfAssessment(store, '2025/26');
  const item = (id: string) => sa().sections.flatMap((s) => s.items).find((i) => i.id === id)!;
  const put = async (key: string, value: unknown) => expect((await app.app.request('http://127.0.0.1/api/self-assessment/entry', { method: 'PUT', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ taxYear: '2025/26', key, value }) })).status, key).toBe(200);
  const rate = (USD: number) => store.setSettings({ ...store.settings, fx: { USD } });

  it('checks the rate for tagged Gift Aid payments as well as donation certificates', async () => {
    await store.addTransactions([usd('dollars', '2025-10-01', -800, { category: 'charity', tags: ['gift-aid'] }), usd('dollars', '2025-10-02', -50, { category: 'charity' })], 'test');
    await put('q:gift-aid', true);
    expect(currency()).toEqual(['currency:gift-aid:USD']);
    expect(ret().readiness.blockers.find((b) => b.key === 'currency:gift-aid:USD')!.text).toContain('US$800.00 out');
    await rate(0.75);
    expect(currency()).toEqual([]);
    expect(box('TR4:5').value).toBe(600);
    expect(ret().readiness.blockers.map((b) => b.key)).toContain('q:exchange-rate:USD:0.75');
    await put('TR4:5', 620);
    expect(ret().readiness.blockers.map((b) => b.key)).not.toContain('q:exchange-rate:USD:0.75');
  });

  it('pay and tax from a P60 in dollars are to check, never £0.00', async () => {
    await store.addFigures([w2('gross_pay', 50_000), w2('tax_deducted', 9000)], 'test');
    const slug = ret().pages.find((p) => p.id === 'SA102')!.keyPrefix;
    expect(box(`${slug}:1`)).toMatchObject({ state: 'check', value: null, entered: '', check: 'US$50,000.00 in, Example Inc: not in this box, as USD has no exchange rate in Settings.' });
    expect(box(`${slug}:2`)).toMatchObject({ state: 'check', value: null, entered: '', check: expect.stringContaining('US$9,000.00') as string });
    expect(item('pay')).toMatchObject({ amount: null, status: 'check' });
    expect(item('pay').notes.join(' ')).toContain('Pay from Example Inc: not counted: US$50,000.00 in, Example Inc.');
    expect(item('pay').notes.join(' ')).toContain('pay not in pounds, from your figure; tax not in pounds.');
    expect(item('paye-tax')).toMatchObject({ amount: null, status: 'check' });
    // The tax is not income, and is not added to the pay.
    expect(sa().mayNeedToFile.find((m) => m.reason === 'Income in USD not counted')!.detail).toContain('Pay from Example Inc (US$50,000.00 in, Example Inc).');
    // Your own figures settle each.
    expect(currency()).toEqual([`currency:${slug.replace('SA102:', 'pay:')}:USD`, `currency:${slug.replace('SA102:', 'tax:')}:USD`]);
    // Each is listed once: as what is missing, not as its box to check too.
    expect(ret().readiness.blockers.some((b) => b.key === `${slug}:1` || b.key === `${slug}:2`)).toBe(false);
    await put(`${slug}:1`, 38_000);
    await put(`${slug}:2`, 6900);
    expect(currency()).toEqual([]);
    expect(box(`${slug}:1`)).toMatchObject({ state: 'yours', value: 38_000 });
  });

  it('proceeds of sales in dollars are to check in box 24, on a page there to enter them, and your figure answers TR 2', async () => {
    await store.addTransactions([usd('broker', '2025-10-01', 9000, { category: 'trade', description: 'Sale 100 EXAMPLE FUND' })], 'test');
    expect(box('SA108:24')).toMatchObject({ state: 'check', value: null, entered: '', check: expect.stringContaining('US$9,000.00 in, Example Broker: not in this box') as string });
    expect(box('TR2:Q7')).toMatchObject({ state: 'missing' });
    // The page is there for the figure alone: nothing says yet that it must be sent.
    expect(ret().readiness.blockers.some((b) => b.key === 'SA108')).toBe(false);
    await put('SA108:24', 6750);
    await put('SA108:26', 500);
    expect(currency()).toEqual([]);
    expect(box('TR2:Q7')).toMatchObject({ value: false, basis: expect.stringContaining('proceeds £6,750.00') as string });
    // Over the reporting limit, it must be.
    await put('SA108:24', 67_500);
    expect(box('TR2:Q7')).toMatchObject({ value: true });
    expect(ret().readiness.blockers.some((b) => b.key === 'SA108')).toBe(true);
  });

  it('reliefs, losses and tax taken off are not income to tell HMRC of, and an ISA’s or a pension’s own income holds nothing back', async () => {
    await store.addFigures([fig('gift_aid_donation', 200, { payer: 'Example Charity' }), fig('capital_loss', 800, { payer: 'Example Broker' }), fig('pension_contribution_employee', 4000, { payer: 'Example SIPP', accountId: 'sipp' }), fig('pension_contribution_employer', 3000, { payer: 'Example SIPP', accountId: 'sipp' }), fig('interest_tax_deducted', 40, { payer: 'Example Bank US' }), fig('dividends_paid', 900, { payer: 'Example ISA', accountId: 'isa' }), fig('interest_paid', 70, { payer: 'Example SIPP', accountId: 'sipp' })], 'test');
    await store.addTransactions([usd('isa', '2025-07-01', 55, { category: 'investment-income', description: 'DIVIDEND EXAMPLE' })], 'test');
    expect(sa().mayNeedToFile).toEqual([]);
    expect(selfAssessmentAlerts(sa(), '2026-09-25')).toEqual([]);
    // Each is said for what it is, where it goes; the employer's contributions and the sheltered income go nowhere.
    expect(currency()).toEqual(['currency:interest-tax:USD', 'currency:losses:USD', 'currency:pension:USD', 'currency:gift-aid:USD']);
    expect(ret().readiness.blockers.find((b) => b.key === 'currency:gift-aid:USD')!.text).toBe('Gift Aid donations in USD (US$200.00 in, Example Charity) are in none of these figures: USD has no exchange rate in Settings. Add one, or enter them in pounds in TR 4 box 5.');
    expect([box('TR3:2').check ?? '', box('TR3:4').check ?? ''].join(' ')).not.toContain('USD');
    // Nor are the sheltered ones taxed once they have a rate.
    await rate(0.75);
    const a = allowances(store, '2025/26', NOW);
    expect([a.savings.interest, a.dividends.amount]).toEqual([0, 0]);
  });

  it('a dollar voucher that a sterling credit paid is counted, and nothing says it is not', async () => {
    await store.addFigures([fig('dividends_paid', 100, { payer: 'Example Holdings', date: '2025-07-01', periodEnd: '2025-07-01' })], 'test');
    await store.addTransactions([tx('current', '2025-07-04', 78, { description: 'EXAMPLE HOLDINGS DIVIDEND', category: 'dividends' })], 'test');
    expect(box('TR3:4')).toMatchObject({ state: 'records', value: 78 });
    expect(box('TR3:4').check).toBeUndefined();
    expect(currency()).toEqual([]);
    expect(sa().mayNeedToFile).toEqual([]);
    expect(allowances(store, '2025/26', NOW).savings.notes.join(' ')).not.toContain('Not counted');
  });

  it('an account’s payments and its certificate are one amount, not two', async () => {
    await store.addTransactions([usd('dollars', '2025-07-01', 60, { category: 'interest' }), usd('dollars', '2026-01-01', 40, { category: 'interest' })], 'test');
    await store.addFigures([fig('interest_paid', 100, { payer: 'Example Bank US', accountId: 'dollars' })], 'test');
    const text = ret().readiness.blockers.find((b) => b.key === 'currency:interest:USD')!.text;
    expect(text).toContain('Interest in USD (US$100.00 in, Example Bank US) is in none of these figures');
    expect(box('TR3:2').check).toContain('US$100.00 in');
    await put('TR3:2', 78);
    expect(currency()).toEqual([]);
  });

  it('the rate is yours to check: a Yes settles it for that rate, and a new rate is asked about again', async () => {
    await rate(0.75);
    await store.addTransactions([usd('dollars', '2025-07-01', 60, { category: 'interest' })], 'test');
    const about = () => ret().readiness.blockers.filter((b) => b.key.startsWith('q:exchange-rate')).map((b) => [b.key, b.kind]);
    expect(about()).toEqual([['q:exchange-rate:USD:0.75', 'question']]);
    await put('q:exchange-rate:USD:0.75', false);
    expect(about()).toEqual([['q:exchange-rate:USD:0.75', 'check']]);
    await put('q:exchange-rate:USD:0.75', true);
    expect(about()).toEqual([]);
    expect(sa().checklist.find((c) => c.id === 'exchange-rate-usd')).toMatchObject({ done: true });
    await rate(0.8);
    expect(about()).toEqual([['q:exchange-rate:USD:0.8', 'question']]);
    // Your own figure in pounds rests on no rate at all.
    await put('TR3:2', 47.1);
    expect(about()).toEqual([]);
  });

  it('a year with foreign interest reaches ready once its questions are answered and the rate is checked', async () => {
    await store.setAccounts([acct('dollars', 'savings', 'USD', { name: 'Example Dollars', openedOn: '2025-04-06' })]);
    await rate(0.75);
    await store.addTransactions([usd('dollars', '2025-07-01', 60, { category: 'interest' })], 'test');
    // The bank's statement covers the whole year, so nothing is missing.
    await store.addFigures([fig('interest_paid', 60, { payer: 'Example Bank US', accountId: 'dollars', periodStart: '2025-04-06', periodEnd: '2026-04-05' })], 'test');
    for (let n = 0; n < 40; n++) {
      const q = ret().questions.find((x) => x.state === 'unanswered');
      if (!q) break;
      await put(q.key, q.key.startsWith('q:exchange-rate') ? true : q.choices ? q.choices[0]!.value : false);
    }
    expect(ret().readiness.blockers).toEqual([]);
    expect(ret().readiness.ready).toBe(true);
  });

  it('Settings → Tax documents adds up in pounds, and says what it leaves out', async () => {
    await store.addFigures([fig('dividends_paid', 100, { payer: 'Example Holdings' }), fig('dividends_paid', 100, { payer: 'Example UK', currency: 'GBP' })], 'test');
    const group = () => taxDocuments(store, '2025/26').other.find((o) => o.kind === 'dividends_paid')!;
    expect(group()).toMatchObject({ total: 100, notCounted: [{ currency: 'USD', count: 1, in: 100 }] });
    await rate(0.75);
    expect(group().total).toBe(175);
    expect(group()).not.toHaveProperty('notCounted');
  });
});
