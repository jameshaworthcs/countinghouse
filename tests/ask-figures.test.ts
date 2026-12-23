// Ask's trust rules (docs/FORMULAS.md §19): which figures of an answer the app computed, how a long
// result is cut, and that a company's rows are never added up. Every name and figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Analytics } from '../src/server/analytics';
import { fitResult, markFigures } from '../src/server/ask-figures';
import { toAnswer } from '../src/server/ask';
import { runTool } from '../src/server/ask-tools';
import { Store } from '../src/server/store';
import type { AskStep } from '../src/shared/ask';
import { defaultCategories } from '../src/shared/categories';
import { addMonths } from '../src/shared/dates';
import type { Account, Transaction } from '../src/shared/schema';

const step = (n: number, result: unknown): AskStep => ({ n, at: '', why: '', tool: 'find_transactions', args: {}, ms: 0, said: '', resultText: `Result of step ${n} (find_transactions):\n${JSON.stringify(result)}` });
/** Whether the app takes a figure for its own, given one result. */
const computed = (value: string, result: unknown, label = 'Figure') => markFigures([{ label, value, step: 1 }], [step(1, result)])[0]!.computed;

describe('a figure is the app’s only as the app gave it', () => {
  const rows = { period: { from: '2026-03-01', to: '2026-03-30' }, count: 13, moneyIn: 0, moneyOut: -412.5, net: -412.5, rows: [{ id: 'tx_30000000000000a5', date: '2026-03-25', description: 'EXAMPLE SHOP 777', amount: -412.5 }] };

  it('£30 is not the 30th, nor digits of an id or a description', () => {
    expect(computed('£30', rows)).toBe(false);
    expect(computed('£25', rows)).toBe(false);
    expect(computed('£3', rows)).toBe(false);
    expect(computed('£777', rows)).toBe(false);
    expect(computed('£2,026', rows)).toBe(false);
    expect(computed('30', rows)).toBe(false);
  });

  it('+£412.50 is not money out of £412.50', () => {
    expect(computed('+£412.50', rows)).toBe(false);
    expect(computed('-£412.50', rows)).toBe(true);
    expect(computed('−£412.50', rows)).toBe(true);
    expect(computed('£-412.50', rows)).toBe(true);
    expect(computed('£412.50', rows, 'Money in')).toBe(false);
    // Money out said without its sign is money out only when the words say so.
    expect(computed('£412.50', { moneyOut: -412.5 })).toBe(false);
    expect(computed('£412.50', { moneyOut: -412.5 }, 'Money out')).toBe(true);
    expect(computed('£412.50 spent', rows)).toBe(true);
    // A net or a difference can be either way, so without a sign it says the opposite.
    expect(computed('£412.50', { net: -412.5 }, 'Net')).toBe(false);
    expect(computed('£412.50 less', { difference: -412.5 }, 'Difference')).toBe(true);
    expect(computed('-£50', { difference: 50 })).toBe(false);
    expect(computed('+£50', { difference: 50 })).toBe(true);
  });

  it('25% is not the 25th, nor £25', () => {
    expect(computed('25%', rows)).toBe(false);
    expect(computed('25%', { total: 25 })).toBe(false);
    expect(computed('25%', { changePercent: 25 })).toBe(true);
    expect(computed('25 per cent', { changePercent: 25 })).toBe(true);
    expect(computed('£25', { changePercent: 25 })).toBe(false);
    expect(computed('25%', { changePercent: -25 }, 'Change')).toBe(false);
    expect(computed('25% less', { changePercent: -25 }, 'Change')).toBe(true);
  });

  it('counts are counts, and money is in its currency', () => {
    expect(computed('13 payments', rows)).toBe(true);
    expect(computed('£13', rows)).toBe(false);
    expect(computed('13 payments', { total: 13 })).toBe(false);
    const abroad = { moneyOut: -8.4, byOriginalCurrency: [{ currency: 'MYR', amount: -50, payments: 2 }], rows: [{ amount: -4.2, original: '-25 MYR' }] };
    expect(computed('MYR 50', abroad, 'Spent')).toBe(true);
    expect(computed('50 MYR', abroad, 'Spent')).toBe(true);
    expect(computed('-25 MYR', abroad)).toBe(true);
    expect(computed('£50', abroad, 'Spent')).toBe(false);
    expect(computed('€50', abroad, 'Spent')).toBe(false);
    expect(computed('£8.40', abroad, 'Spent')).toBe(true);
  });

  it('a date in a figure is checked as a date, and only as one', () => {
    expect(computed('£412.50 on 25 March 2026', rows, 'Spent')).toBe(true);
    expect(computed('£412.50 on 26 March 2026', rows, 'Spent')).toBe(false);
    expect(computed('2026-03-25', rows)).toBe(true);
    expect(computed('25th', rows)).toBe(true);
    expect(computed('March 2026', rows)).toBe(true);
    expect(computed('April 2026', rows)).toBe(false);
    expect(computed('£412.50 in 2026', rows, 'Spent')).toBe(true);
    expect(computed('£412.50 in 2025', rows, 'Spent')).toBe(false);
    expect(computed('no figure', rows)).toBe(false);
  });

  it('an amount beside a month is an amount, not a day: “£25 March 2026” is no payment of 25 March', () => {
    for (const value of ['£25 March 2026', '£ 25 March 2026', '£25 Mar', 'GBP 25 March 2026', '-£25 March 2026', '€25 March 2026', '£1,025 March 2026', '£25th']) expect(computed(value, rows, 'Spent'), value).toBe(false);
    // The same words with the amount the app gave are its own.
    expect(computed('£25 March 2026', { ...rows, total: 25 })).toBe(true);
    expect(computed('25 March 2026', rows)).toBe(true);
    expect(computed('the 25 March 2026', rows)).toBe(true);
  });

  it('a figure is matched with the value it is called: a net is not money out of the same size', () => {
    const r = { moneyIn: 0, moneyOut: -412.5, net: -412.5, rows: [{ amount: 412.5 }] };
    expect(computed('£412.50', r, 'Net')).toBe(false);
    expect(computed('Net: £412.50', r)).toBe(false);
    expect(computed('-£412.50', r, 'Net')).toBe(true);
    // The balance, the change and the average each have their own.
    const more = { total: 80, averagePerMonth: 20, difference: -80, accounts: [{ balance: 500 }], netWorth: { start: 900, end: 1000, change: 100 }, spending: { total: 100 } };
    expect(computed('£80', more, 'Balance')).toBe(false);
    expect(computed('£500', more, 'Balance')).toBe(true);
    expect(computed('£80', more, 'Difference')).toBe(false);
    expect(computed('£80 less', more, 'Difference')).toBe(true);
    expect(computed('£80', more, 'Average a month')).toBe(false);
    expect(computed('£20', more, 'Average a month')).toBe(true);
    expect(computed('£100', more, 'Net worth')).toBe(true);
    expect(computed('£1,000', more, 'Change in net worth')).toBe(false);
    expect(computed('£100', more, 'Change in net worth')).toBe(true);
    expect(computed('£500', more, 'Net worth')).toBe(false);
  });

  it('money out is matched only with a minus, or words for money out: not as interest or wages', () => {
    const r = { moneyIn: 0, moneyOut: -412.5, rows: [{ amount: -412.5 }] };
    for (const label of ['Interest', 'Wages', 'Total', 'October', 'Interest received', 'Refund']) expect(computed('£412.50', r, label), label).toBe(false);
    for (const label of ['Money out', 'Spent at Example Shop', 'Interest charged', 'Paid to Example Shop', 'Fees']) expect(computed('£412.50', r, label), label).toBe(true);
    expect(computed('-£412.50', r, 'October')).toBe(true);
    // Nor the other way round: money in is not spending.
    expect(computed('£412.50', { moneyIn: 412.5, moneyOut: 0 }, 'Money out')).toBe(false);
    expect(computed('£412.50', { moneyIn: 412.5, moneyOut: 0 }, 'Wages')).toBe(true);
    expect(computed('£412.50', { spent: 412.5 }, 'Income')).toBe(false);
  });

  it('£2k is £2,000 and £2 million two million: neither is £2.00', () => {
    for (const value of ['£2k', '£2K', '£2 k', '£2m', '£2 million', '£2bn', '£2 thousand', '£2 billion', '2k', '£2x', '£2 hundred']) expect(computed(value, { total: 2 }), value).toBe(false);
    expect(computed('£2k', { total: 2000 })).toBe(true);
    expect(computed('£1.25 million', { total: 1_250_000 })).toBe(true);
    expect(computed('£2k', { total: 2000.01 })).toBe(false);
    expect(computed('50p', { total: 0.5 })).toBe(true);
    expect(computed('50p', { total: 50 })).toBe(false);
  });

  it('every number in it, from the one step it names, and never from a step that failed or text that is not whole', () => {
    const steps = [step(1, { total: 100 }), step(2, { total: 200 }), { ...step(3, { total: 300 }), error: 'It failed.' }, { ...step(4, {}), resultText: 'Result of step 4 (month):\n{"total":400,"lines":[{"am' }];
    const of = (value: string, n: number | null) => markFigures([{ label: 'x', value, step: n }], steps)[0]!.computed;
    expect([of('£100', 1), of('£100', 2), of('£100', null), of('£100 and £200', null), of('£300', 3), of('£400', 4)]).toEqual([true, false, true, false, false, false]);
  });

  it('a figure that only looked computed now lowers the answer’s confidence', () => {
    const out = toAnswer({ step: 'answer', why: '', tool: null, args: null, answer: 'You spent £30.', figures: [{ label: 'Spent', value: '£30', step: 1 }], confidence: 'high', caveats: null, cannotAnswer: false }, [step(1, rows)]);
    expect(out).toMatchObject({ confidence: 'low', modelConfidence: 'high' });
  });

  it('takes any amount a result gives, written the way the prompt asks', () => {
    const money = (v: number) => `${v < 0 ? '-' : ''}£${Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    fc.assert(
      fc.property(fc.integer({ min: -99_999_999, max: 99_999_999 }), fc.integer({ min: 1, max: 99_999 }), (pence, off) => {
        const v = pence / 100;
        expect(computed(money(v), { net: v })).toBe(true);
        if (v !== 0) expect(computed(money(-v), { net: v })).toBe(false);
        expect(computed(money((pence + off) / 100), { net: v })).toBe(pence + off === 0 && pence === 0);
      }),
    );
  });
});

describe('a result too long for the model', () => {
  it('loses whole entries of its longest list, says how many, and stays whole JSON', () => {
    const list = Array.from({ length: 500 }, (_, i) => ({ id: `tx_${i}`, amount: i }));
    const out = fitResult({ count: 500, total: 124_750, rows: list }, 4000);
    expect(out.length).toBeLessThanOrEqual(4000);
    const r = JSON.parse(out) as { cut: unknown[]; count: number; total: number; rows: unknown[] };
    expect(r).toMatchObject({ count: 500, total: 124_750, cut: [{ list: 'rows', listed: r.rows.length, of: 500, leftOut: `the last ${500 - r.rows.length}` }] });
    expect(r.rows).toEqual(list.slice(0, r.rows.length));
    expect(r.rows.length).toBeGreaterThan(80);
  });

  it('is given as it is when it fits, and always fits when lists are what makes it long', () => {
    expect(fitResult({ a: 1, rows: [1, 2] }, 100)).toBe('{"a":1,"rows":[1,2]}');
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 40 }), { maxLength: 200 }), fc.array(fc.record({ month: fc.string({ maxLength: 10 }), lines: fc.array(fc.integer(), { maxLength: 20 }) }), { maxLength: 60 }), (rows, months) => {
        const out = fitResult({ total: 12.34, rows, nested: { months } }, 1500);
        expect(out.length).toBeLessThanOrEqual(1500);
        expect((JSON.parse(out) as { total: number }).total).toBe(12.34);
      }),
    );
  });
});

describe('with a store', () => {
  let dir: string;
  let store: Store;
  const stamp = '2026-01-01T00:00:00+00:00';
  const acct = (id: string, extra: Partial<Account> = {}): Account => ({ id, name: id, type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
  let n = 0;
  const tx = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${(n++).toString(16).padStart(16, '0')}`, accountId, date, amount, currency: 'GBP', description: 'EXAMPLE SHOP', category: 'groceries', source: {}, ...extra });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-ask-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setCategories(defaultCategories());
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('sum adds up your rows only: a company’s are not found, and alone are refused', async () => {
    await store.setCompanies([{ id: 'studio', name: 'Example Studio Ltd', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    await store.setAccounts([acct('mine'), acct('studio-bank', { companyId: 'studio', includeInNetWorth: false })]);
    const [mine, theirs] = [tx('mine', '2026-05-01', -20), tx('studio-bank', '2026-05-02', -9000)];
    await store.addTransactions([mine, theirs], 'test');
    const analytics = new Analytics(store);
    // The lookup by id does find it, which is what leaked.
    expect(store.transaction(theirs.id)).toBeDefined();
    const r = runTool(store, analytics, 'sum', { ids: [mine.id, theirs.id] });
    expect(r.result).toEqual({ count: 1, moneyIn: 0, moneyOut: -20, net: -20, notFound: [theirs.id] });
    expect(JSON.stringify(r)).not.toContain('9000');
    expect(() => runTool(store, analytics, 'sum', { ids: [theirs.id] })).toThrow(/None of these ids/);
    expect(runTool(store, analytics, 'find_transactions', { text: 'example' }).result).toMatchObject({ count: 1, moneyOut: -20 });
  });

  it('gives a foreign account’s rows in pounds, with its own amount beside them', async () => {
    await store.setSettings({ ...store.settings, fx: { JPY: 0.005 } });
    await store.setAccounts([acct('mine'), acct('yen', { currency: 'JPY' }), acct('dollars', { currency: 'USD' })]);
    const list = [tx('mine', '2026-05-01', -20), tx('yen', '2026-05-02', -10_000, { currency: 'JPY' }), tx('dollars', '2026-05-03', -70, { currency: 'USD' })];
    await store.addTransactions(list, 'test');
    const r = runTool(store, new Analytics(store), 'find_transactions', { text: 'example' }).result as { count: number; moneyOut: number; notInPounds: number; rows: { amount: number | null; ownCurrency?: string }[] };
    expect(r).toMatchObject({ count: 3, moneyOut: -70, notInPounds: 1 });
    expect(r.rows.map((x) => [x.amount, x.ownCurrency])).toEqual([[null, '-70 USD'], [-50, '-10000 JPY'], [-20, undefined]]);
    expect(runTool(store, new Analytics(store), 'sum', { ids: list.map((t) => t.id) }).result).toMatchObject({ count: 3, moneyOut: -70, notInPounds: 1 });
  });

  it('ten years by month keeps every year’s totals whole, before the months', async () => {
    await store.setAccounts([acct('mine')]);
    const months = Array.from({ length: 121 }, (_, i) => addMonths('2016-01-10', i));
    await store.addTransactions(months.flatMap((d, i) => [tx('mine', d, -(1000 + i) / 10), tx('mine', d, 3.21, { category: 'refund' })]), 'test');
    const { result } = runTool(store, new Analytics(store), 'spending_by', { by: 'month', from: '2016-01-01', to: '2026-01-31' });
    const whole = JSON.stringify(result);
    // Long enough that cutting the text at 12,000 characters lost the end of it.
    expect(whole.length).toBeGreaterThan(12_000);
    const text = fitResult(result, 12_000);
    expect(text.length).toBeLessThanOrEqual(12_000);
    const r = JSON.parse(text) as { total: number; byYear: { year: string; spent: number; averagePerMonth: number }[]; months: { month: string }[]; cut: { list: string; listed: number; of: number; leftOut: string }[] };
    expect(r.byYear).toEqual((result as typeof r).byYear);
    expect(r.byYear.map((y) => y.year)).toEqual(['2016', '2017', '2018', '2019', '2020', '2021', '2022', '2023', '2024', '2025', '2026']);
    expect(text.indexOf('"byYear"')).toBeLessThan(text.indexOf('"months":['));
    expect(r.cut).toEqual([{ list: 'months', listed: r.months.length, of: 121, leftOut: `the earliest ${121 - r.months.length}` }]);
    // The latest months are the ones kept, whole.
    expect(r.months.at(-1)).toEqual((result as typeof r).months.at(-1));
    // A figure for an early year is still found to be the app's.
    const first = r.byYear[0]!;
    expect(markFigures([{ label: 'Spent in 2016', value: `£${first.spent.toFixed(2)}`, step: 1 }], [{ ...step(1, {}), resultText: `Result of step 1 (spending_by):\n${text}` }])[0]!.computed).toBe(true);
  });
});

describe('what a figure is called, against what a result is about', () => {
  it('net worth is the estate’s total, never its assets or its debts', () => {
    const balances = { on: '2026-03-31', accounts: [{ balance: 1500 }], estate: { total: 700, assets: 1000, liabilities: -300 } };
    expect(computed('£1,000', balances, 'Net worth')).toBe(false);
    expect(computed('-£300', balances, 'Net worth')).toBe(false);
    expect(computed('£700', balances, 'Net worth')).toBe(true);
    expect(computed('£1,000', balances, 'Assets')).toBe(true);
    expect(computed('£1,000', { netWorth: { start: 900, end: 1000, change: 100 }, spending: { total: 900 } }, 'Net worth')).toBe(true);
  });

  it('a total of spending is no income, nor wages, and a total of money in is no spending', () => {
    const by = { period: { from: '2026-01-01', to: '2026-03-31' }, by: 'category', total: 412.5, paid: 430, refunds: 17.5, groups: [{ label: 'Groceries', spent: 412.5 }] };
    const spent = { measure: 'spending', period: { total: 412.5, averagePerMonth: 137.5 }, comparedWith: { total: 300 }, difference: 112.5 };
    const earned = { ...spent, measure: 'money in' };
    for (const label of ['Income', 'Wages', 'Salary received']) {
      expect(computed('£412.50', by, label), label).toBe(false);
      expect(computed('£412.50', spent, label), label).toBe(false);
      expect(computed('£412.50', earned, label), label).toBe(true);
    }
    expect(computed('£412.50', earned, 'Spent')).toBe(false);
    for (const label of ['Spent', 'Groceries', 'Total', 'October']) expect(computed('£412.50', by, label), label).toBe(true);
    // A refund is one of spending's own figures, and "more" is about the change.
    expect(computed('£17.50', by, 'Refunds')).toBe(true);
    expect(computed('£112.50 more', spent, 'Difference')).toBe(true);
    // One row paid in is not money spent.
    expect(computed('£20', { rows: [{ amount: 20 }] }, 'Spent')).toBe(false);
  });

  it('“Spent, net of refunds” is what was spent, not what was paid before them', () => {
    const by = { by: 'month', total: 130, paid: 180, refunds: 50, byYear: [{ year: '2025', spent: 130, paid: 180 }] };
    for (const label of ['Spent, net of refunds', 'Net spending', 'Spending net of refunds']) {
      expect(computed('£130', by, label), label).toBe(true);
      expect(computed('£180', by, label), label).toBe(false);
    }
    expect(computed('£130', { net: 130 }, 'Net')).toBe(true);
  });
});
