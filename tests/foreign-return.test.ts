// What settles money in another currency on a Self Assessment return, and what does not (docs/FORMULAS.md
// §20, "Other currencies"): each thing by its own box or question only, never by a neighbour's; and Self
// Assessment prep, whose figures are the records' alone, by nothing on the return. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, dividendsOf, interestOf, otherIncomeOf } from '../src/server/analytics/allowances';
import { grossOf } from '../src/server/analytics/foreign-dividends';
import { selfAssessment, selfAssessmentAlerts } from '../src/server/analytics/selfassessment';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { markFigures } from '../src/server/ask-figures';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';
import { isIsin } from '../src/shared/isin';
import { ResearchSchema, type Account, type Figure, type ReturnEntry, type Transaction } from '../src/shared/schema';
import { readTrade } from '../src/shared/trades';
import { parseTaxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
const ty = parseTaxYear(YEAR)!;
const whole = { periodStart: ty.start, periodEnd: ty.end };
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, type: Account['type'], currency = 'GBP', extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency, status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const tx = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount, currency: 'GBP', description: 'PAYMENT', source: {}, ...extra });
const usd = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}) => tx(accountId, date, amount, { currency: 'USD', ...extra });
const fig = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'USD', taxYear: YEAR, source: {}, createdAt: stamp, ...extra });
/** The same with no tax year named, only days. */
const dated = (kind: Figure['kind'], amount: number, extra: Partial<Figure>): Figure => {
  const { taxYear: _named, ...rest } = fig(kind, amount, extra);
  return rest;
};
const p60 = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}) => fig(kind, amount, { payer: 'Example Inc', label: 'P60', ...whole, ...extra });
/** A platform's dividend, with the ISIN of the share that paid it and any tax taken off, in dollars. */
const platformDividend = (isin: string, date: string, amount: number, tax = 0) => usd('broker', date, amount, { category: 'investment-income', description: `Dividend · ${isin}`, raw: { Action: 'Dividend (Dividend)', ISIN: isin, 'Withholding tax': String(tax), 'Currency (Withholding tax)': 'USD', 'Exchange rate': '1' } });

let dir: string;
let app: App;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-foreign-return-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.setAccounts([acct('current', 'current'), acct('dollars', 'savings', 'USD'), acct('broker', 'gia', 'USD'), acct('platform', 'gia'), acct('isa', 'stocks_isa'), acct('sipp', 'sipp')]);
  // The taxable accounts' records are whole, so no sale can be missing from them: what is left open is the money's alone.
  await store.addCoverageConfirmations(['broker', 'platform', 'euro'].map((accountId, i) => ({ id: `cov_00000000000${i}`, accountId, from: ty.start, to: ty.end, confirmedAt: stamp })));
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const ret = () => taxReturn(store, YEAR, undefined, NOW)!;
const box = (key: string) => ret().pages.flatMap((p) => p.boxes).find((b) => b.key === key);
/** What is in no figure, by thing: "interest", "dividends", "pay:…". */
const leftOut = () => ret().readiness.blockers.filter((b) => b.key.startsWith('currency:')).map((b) => b.key.split(':').slice(1, -1).join(':'));
const rateAsked = () => ret().questions.some((q) => q.key.startsWith('q:exchange-rate'));
const send = async (key: string, value: unknown) => (await app.app.request('http://127.0.0.1/api/self-assessment/entry', { method: 'PUT', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ taxYear: YEAR, key, value }) })).status;
const put = async (key: string, value: unknown) => expect(await send(key, value), key).toBe(200);
const rate = (USD: number) => store.setSettings({ ...store.settings, fx: { USD } });
const sa = () => selfAssessment(store, YEAR);
const item = (id: string) => sa().sections.flatMap((s) => s.items).find((i) => i.id === id)!;
const notices = () => sa().mayNeedToFile.map((m) => [m.reason, m.requiresNotice]);
const alerts = () => selfAssessmentAlerts(sa(), '2026-09-25');
/** Every question, but the exchange rate's: the first choice, or No. */
const answerAll = async () => {
  for (let k = 0; k < 40; k++) {
    const q = ret().questions.find((x) => x.state === 'unanswered' && !x.key.startsWith('q:exchange-rate'));
    if (!q) return;
    await put(q.key, q.choices ? q.choices[0]!.value : false);
  }
};

describe('a figure in one box settles that box’s money only', () => {
  it('£20 in TR 3 box 1, £30 in box 3 and £50 in box 5 leave $9,000 of interest and $700 of dividends to give', async () => {
    await store.addFigures([fig('dividends_paid', 700, { payer: 'Example Holdings', date: '2025-07-01' }), fig('interest_paid', 9000, { payer: 'Example Bank US' })], 'test');
    expect(leftOut()).toEqual(['interest', 'dividends']);
    for (const [key, value] of [['TR3:1', 20], ['TR3:3', 30], ['TR3:5', 50]] as const) {
      await put(key, value);
      expect(leftOut(), key).toEqual(['interest', 'dividends']);
    }
    expect(box('TR3:2')).toMatchObject({ state: 'check', value: null, check: expect.stringContaining('US$9,000.00') as string });
    expect(box('TR3:4')).toMatchObject({ state: 'check', value: null, check: expect.stringContaining('US$700.00') as string });
    // Each by its own box.
    await put('TR3:4', 525);
    expect(leftOut()).toEqual(['interest']);
    await put('TR3:2', 6750);
    expect(leftOut()).toEqual([]);
  });

  it('with a rate, the question about it stays until box 2 and box 4 are both yours', async () => {
    await store.addFigures([fig('dividends_paid', 700, { payer: 'Example Holdings', date: '2025-07-01' }), fig('interest_paid', 9000, { payer: 'Example Bank US' })], 'test');
    await rate(0.75);
    for (const [key, value] of [['TR3:1', 20], ['TR3:3', 30], ['TR3:5', 50], ['TR3:2', 6700]] as const) {
      await put(key, value);
      expect(rateAsked(), key).toBe(true);
    }
    expect(box('TR3:4')).toMatchObject({ state: 'records', value: 525 });
    await put('TR3:4', 520);
    expect(rateAsked()).toBe(false);
  });

  it('$20,000 of dividends keep a return from being ready, whatever is in box 5', async () => {
    await store.setAccounts([acct('saver', 'savings', 'GBP', { openedOn: ty.start })]);
    await store.addFigures([fig('interest_paid', 60, { currency: 'GBP', accountId: 'saver', ...whole }), fig('dividends_paid', 20_000, { payer: 'Example Holdings', date: '2025-07-01' })], 'test');
    await answerAll();
    await put('TR3:5', 50);
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['currency:dividends:USD']);
    expect(ret().readiness.ready).toBe(false);
    expect(notices()).toEqual([['Income in USD not counted', true]]);
    // At a rate, the rate is asked about instead.
    await rate(0.75);
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['q:exchange-rate:USD:0.75']);
    await put('q:exchange-rate:USD:0.75', true);
    expect(ret().readiness.ready).toBe(true);
  });

  it('a country’s row on the Foreign page settles its own dividends, and box 4 only the UK ones', async () => {
    await rate(0.75);
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 850, 150), platformDividend('CA0000000004', '2025-08-01', 400), platformDividend('GB0000000009', '2025-09-01', 200)], 'test');
    expect([box('SA106:USA:B')!.value, box('SA106:USA:C')!.value, box('SA106:CAN:B')!.value, box('TR3:4')!.value]).toEqual([750, 112.5, 300, 150]);
    // None of these is the last of it, in whatever order: the tax taken off is at the rate too.
    for (const [key, value] of [['TR3:4', 148], ['TR3:5', 10], ['SA106:USA:B', 741], ['SA106:CAN:B', 296]] as const) {
      await put(key, value);
      expect(rateAsked(), key).toBe(true);
    }
    await put('SA106:USA:C', 111);
    expect(rateAsked()).toBe(false);
  });

  it('one country’s row leaves another’s, and UK dividends, resting on the rate', async () => {
    await rate(0.75);
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 900), platformDividend('CA0000000004', '2025-08-01', 400), platformDividend('GB0000000009', '2025-09-01', 200)], 'test');
    await put('SA106:USA:B', 670);
    await put('TR3:4', 148);
    expect(rateAsked()).toBe(true);
    await put('SA106:CAN:B', 296);
    expect(rateAsked()).toBe(false);
  });

  it('small foreign dividends are settled in TR 3 boxes 6 and 7, where they are', async () => {
    await rate(0.75);
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 85, 15)], 'test');
    expect([box('TR3:6')!.value, box('TR3:7')!.value]).toEqual([63.75, 11.25]);
    await put('TR3:4', null);
    expect(rateAsked()).toBe(true);
    await put('TR3:6', 63);
    expect(rateAsked()).toBe(true);
    await put('TR3:7', 11);
    expect(rateAsked()).toBe(false);
  });

  it('a country’s row takes all of that country’s dividends, on a platform in pounds and one in dollars, and no other’s', async () => {
    await store.addTransactions([tx('platform', '2025-07-01', 600, { category: 'investment-income', description: 'Dividend · US0000000002', raw: { Action: 'Dividend (Dividend)', ISIN: 'US0000000002', 'Withholding tax': '0' } }), platformDividend('US0000000010', '2025-07-02', 20_000), platformDividend('CA0000000004', '2025-07-02', 300)], 'test');
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: 600, check: expect.stringContaining('US$20,000.00 in, broker: not in this box') as string });
    await put('SA106:USA:B', 15_600);
    expect(leftOut()).toEqual(['dividends:CAN']);
  });
});

describe('two statements of one account', () => {
  const statements = () => [fig('interest_paid', 50, { currency: 'GBP', accountId: 'platform', label: 'Interest on cash', ...whole }), fig('interest_paid', 3000, { accountId: 'platform', label: 'Interest in dollars', ...whole })];

  it('£50 and $3,000 with no rate: £50 counts, and the $3,000 is said not to', async () => {
    await store.addFigures(statements(), 'test');
    const i = interestOf(store, ty);
    expect([i.minor, i.left.figures.map((f) => f.amount)]).toEqual([5000, [3000]]);
    expect(leftOut()).toEqual(['interest']);
    expect(box('TR3:2')).toMatchObject({ state: 'check', value: 50, check: expect.stringContaining('US$3,000.00 in, Interest in dollars: not in this box') as string });
    expect(allowances(store, YEAR, NOW).savings.notes).toContain('Not counted: US$3,000.00 in, Interest in dollars. USD has no exchange rate in Settings.');
    expect(notices()).toEqual([['Income in USD not counted', false]]);
    await rate(0.75);
    expect(interestOf(store, ty)).toMatchObject({ minor: 230_000, left: { rows: [], figures: [] } });
  });

  it('keep the return from being ready with £50 in box 2', async () => {
    await store.setAccounts([acct('platform', 'gia', 'GBP', { openedOn: ty.start })]);
    await store.addFigures(statements(), 'test');
    await answerAll();
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['currency:interest:USD']);
    await put('TR3:2', 2300);
    expect(ret().readiness.ready).toBe(true);
  });

  it('but a dollar statement of an account whose own payments are counted is not missing', async () => {
    await store.addTransactions([tx('current', '2025-07-01', 78, { category: 'interest' })], 'test');
    await store.addFigures([fig('interest_paid', 100, { accountId: 'current' })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 7800, left: { rows: [], figures: [] } });
    expect(leftOut()).toEqual([]);
  });
});

describe('Self Assessment prep, once the return has your own figures', () => {
  it('pay in dollars is never £0.00 and ready, and still something to tell HMRC of', async () => {
    await store.addFigures([p60('gross_pay', 50_000), p60('tax_deducted', 9000)], 'test');
    const before = [item('pay'), item('paye-tax'), sa().mayNeedToFile, alerts()];
    expect(before[0]).toMatchObject({ amount: null, status: 'check' });
    const page = ret().pages.find((p) => p.id === 'SA102')!.keyPrefix;
    await put(`${page}:1`, 38_000);
    await put(`${page}:2`, 6900);
    expect(leftOut()).toEqual([]);
    expect([item('pay'), item('paye-tax'), sa().mayNeedToFile, alerts()]).toEqual(before);
    expect(item('pay').notes.join(' ')).not.toContain('£0.00');
    expect(alerts()).toHaveLength(1);
  });

  it('a Yes to work for yourself and £67,500 of sales take neither from what HMRC may need to hear of', async () => {
    await store.addTransactions([usd('dollars', '2025-09-01', 9000, { category: 'side-income' }), usd('broker', '2025-10-01', 90_000, { category: 'trade', description: 'Sale 100 EXAMPLE FUND' })], 'test');
    const both = [['Income in USD not counted', true], ['Sales in USD not counted', true]];
    expect(notices()).toEqual(both);
    const before = alerts();
    await put('q:self-employment', true);
    await put('SA108:24', 67_500);
    expect(notices()).toEqual(both);
    expect(item('self-employment')).toMatchObject({ amount: null, status: 'check' });
    expect(item('capital-gains').notes.join(' ')).toContain('US$90,000.00');
    expect(alerts()).toEqual(before);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.detail).toContain('US$90,000.00');
  });

  it('interest and dividends stay to check there too, whatever boxes 2 and 4 say', async () => {
    await store.addFigures([fig('dividends_paid', 700, { payer: 'Example Holdings', date: '2025-07-01' }), fig('interest_paid', 9000, { payer: 'Example Bank US' })], 'test');
    await put('TR3:2', 6750);
    await put('TR3:4', 525);
    expect(leftOut()).toEqual([]);
    for (const id of ['interest', 'dividends']) expect(item(id), id).toMatchObject({ amount: null, status: 'check' });
    expect(notices()).toEqual([['Income in USD not counted', true]]);
  });

  it('its rate is checked once you say so, or once nothing on the return rests on it', async () => {
    await rate(0.75);
    await store.addTransactions([usd('dollars', '2025-07-01', 60, { category: 'interest' })], 'test');
    const done = () => sa().checklist.find((c) => c.id === 'exchange-rate-usd')!.done;
    expect(done()).toBe(false);
    await put('TR3:2', 47.1);
    expect(done()).toBe(true);
  });
});

describe('gains and losses with no sales in the records', () => {
  it('$50,000 of gains open the Capital Gains page, and TR 2 does not say there were no disposals', async () => {
    await store.addFigures([fig('capital_gain', 50_000, { payer: 'Example Broker' })], 'test');
    expect(leftOut()).toEqual(['gains']);
    expect(box('SA108:26')).toMatchObject({ state: 'check', value: null, check: expect.stringContaining('US$50,000.00') as string });
    expect(box('TR2:Q7')).toMatchObject({ state: 'missing', value: null, basis: 'Not known: no exchange rate in Settings for gains (US$50,000.00 in, Example Broker)' });
    expect(ret().questions.find((q) => q.key === 'q:capital-gains')).toMatchObject({ help: expect.not.stringContaining('no disposals') as string, inferred: { why: 'Only the disposals already in your records' } });
    await put('SA108:26', 40_000);
    expect(leftOut()).toEqual([]);
    expect(box('TR2:Q7')).toMatchObject({ value: true });
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(expect.arrayContaining(['SA108', 'SA108:23', 'SA108:24']));
  });

  it('under the limits, your figure is all it needs', async () => {
    await store.setAccounts([]);
    await store.addFigures([fig('capital_gain', 500, { payer: 'Example Broker' })], 'test');
    await answerAll();
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['currency:gains:USD']);
    await put('SA108:26', 390);
    expect(box('TR2:Q7')).toMatchObject({ value: false, basis: 'Not needed: gains £390.00 are under the limits' });
    expect(ret().readiness.ready).toBe(true);
  });

  it('a loss in dollars is there to give, and to claim once given', async () => {
    await store.addFigures([fig('capital_loss', 800, { payer: 'Example Broker' })], 'test');
    expect(leftOut()).toEqual(['losses']);
    expect(box('TR2:Q7')).toMatchObject({ state: 'missing', basis: expect.stringContaining('losses (US$800.00') as string });
    await put('SA108:27', 620);
    expect(leftOut()).toEqual([]);
    expect(box('TR2:Q7')).toMatchObject({ value: true });
  });

  it('a loss under the gains your records have in pounds needs no page', async () => {
    await store.addFigures([fig('capital_gain', 900, { currency: 'GBP', payer: 'Example Platform' }), fig('capital_loss', 800, { payer: 'Example Broker' })], 'test');
    await put('SA108:27', 620);
    expect(box('TR2:Q7')).toMatchObject({ value: false, basis: 'Not needed: gains £900.00 are under the limits' });
  });

  it('“None” is no answer to what $90,000 of sales raised', async () => {
    await store.addTransactions([usd('broker', '2025-10-01', 90_000, { category: 'trade', description: 'Sale 100 EXAMPLE FUND' })], 'test');
    await store.addFigures([fig('capital_gain', 100, { currency: 'GBP', payer: 'Example Broker' })], 'test');
    expect(await send('SA108:24', null)).toBe(400);
    expect(leftOut()).toEqual(['sales']);
    expect(box('TR2:Q7')).toMatchObject({ state: 'missing' });
  });
});

describe('your return’s figures in pounds settle what its income was', () => {
  const pensionNotes = () => allowances(store, YEAR, NOW).pension.notes.filter((x) => x.includes('exchange rate'));
  const inUsd = [{ what: 'income in USD, which has no exchange rate' }];

  it('SA102 box 1 for a job paid in dollars, as the pension note says it will', async () => {
    await store.addFigures([p60('gross_pay', 50_000)], 'test');
    expect(otherIncomeOf(store, ty).unknown).toEqual(inUsd);
    expect(pensionNotes()[0]).toContain('Give the rest in pounds on its return');
    await put(`${ret().pages.find((p) => p.id === 'SA102')!.keyPrefix}:1`, 38_000);
    expect(otherIncomeOf(store, ty).unknown).toEqual([]);
    expect(pensionNotes()).toEqual([]);
    // It counts, in the band as well: not £0.00 of pay.
    const a = allowances(store, YEAR, NOW);
    expect(a.taxBand).toMatchObject({ total: 38_000, basis: 'documents', lines: [{ label: 'Pay from Example Inc (from your return)', amount: 38_000, kind: 'pay' }] });
    expect(a.savings.notes.join(' ')).not.toContain('Not counted');
  });

  it('gives back what the year left to carry forward, or tapers it by the pay you gave', async () => {
    await store.addFigures([p60('gross_pay', 300_000), fig('pension_contribution_employer', 10_000, { currency: 'GBP', accountId: 'sipp', payer: 'Example Pensions' })], 'test');
    const left = () => allowances(store, '2026/27', NOW).pension.carryForward.find((c) => c.taxYear === YEAR)!.unused;
    expect(left()).toBeNull();
    const pay = `${ret().pages.find((p) => p.id === 'SA102')!.keyPrefix}:1`;
    await put(pay, 120_000);
    expect(left()).toBe(50_000);
    // £300,000 with £10,000 from the employer is £50,000 over: £25,000 off the allowance.
    await put(pay, 300_000);
    expect(left()).toBe(25_000);
  });

  it('leaves another job’s pay in dollars unknown', async () => {
    await store.addFigures([p60('gross_pay', 50_000), p60('gross_pay', 70_000, { payer: 'Sample Corp' })], 'test');
    await put(`${ret().pages.find((p) => p.instance === 'Example Inc')!.keyPrefix}:1`, 38_000);
    expect(otherIncomeOf(store, ty).unknown).toEqual(inUsd);
    expect(allowances(store, YEAR, NOW).savings.notes.join(' ')).toContain('Not counted: US$70,000.00 in, Sample Corp.');
  });

  it('box 17 for other income in dollars, or an answer that there was none', async () => {
    await store.addFigures([fig('other_income', 9000)], 'test');
    expect(otherIncomeOf(store, ty)).toMatchObject({ lines: [], unknown: inUsd });
    // A Yes alone gives no amount.
    await put('q:other-income', true);
    expect(otherIncomeOf(store, ty).unknown).toEqual(inUsd);
    await put('TR3:17', 7000);
    expect(otherIncomeOf(store, ty)).toMatchObject({ lines: [{ label: 'Other income (from your return)', amount: 7000 }], unknown: [] });
    expect(leftOut()).toEqual([]);
    await put('q:other-income', false);
    expect(otherIncomeOf(store, ty)).toMatchObject({ lines: [], unknown: [] });
    expect(pensionNotes()).toEqual([]);
  });

  it('a document in pounds does not hide other income paid in dollars', async () => {
    await store.addFigures([fig('other_income', 100, { currency: 'GBP' })], 'test');
    await store.addTransactions([usd('dollars', '2025-07-01', 9000, { category: 'other-income' })], 'test');
    expect(otherIncomeOf(store, ty).unknown).toEqual(inUsd);
  });
});

describe('what the records have with no tax year named, and bonuses', () => {
  it('flags a bonus in dollars no document covers, until the jobs listed are all of yours', async () => {
    await store.addTransactions([usd('dollars', '2025-11-01', 700, { category: 'bonus', description: 'BONUS' })], 'test');
    expect(ret().readiness.blockers.find((b) => b.key === 'currency:bonuses:USD')!.text).toContain('Bonuses in USD (US$700.00 in, dollars) are in none of these figures');
    expect(notices()).toEqual([['Income in USD not counted', true]]);
    expect(otherIncomeOf(store, ty).unknown).toHaveLength(1);
    await rate(0.75);
    expect(rateAsked()).toBe(true);
    await put('q:employment', false);
    expect([leftOut(), rateAsked()]).toEqual([[], false]);
  });

  it('a bonus of a job whose P60 counts is in its pay', async () => {
    await store.addFigures([p60('gross_pay', 50_000, { currency: 'GBP' })], 'test');
    await store.addTransactions([usd('dollars', '2025-11-01', 700, { category: 'bonus', description: 'EXAMPLE INC BONUS' })], 'test');
    expect(leftOut()).toEqual([]);
  });

  it('flags interest and dividend documents by their days, and once there is a rate counts the year’s and has you check the other', async () => {
    await store.addFigures([dated('interest_paid', 333, { ...whole, payer: 'Example Bank US' }), dated('dividends_paid', 800, { date: '2025-10-01', payer: 'Example Holdings' }), dated('interest_paid', 4000, { date: '2026-04-06', payer: 'Example Bank US' })], 'test');
    expect(ret().readiness.blockers.filter((b) => b.key.startsWith('currency:')).map((b) => /US\$[\d,.]+/.exec(b.text)![0])).toEqual(['US$333.00', 'US$800.00']);
    expect(notices()).toEqual([['Income in USD not counted', true]]);
    await rate(0.75);
    expect([interestOf(store, ty).minor, dividendsOf(store, ty).minor]).toEqual([24_975, 0]);
    expect(box('TR3:4')).toMatchObject({ state: 'check', value: null, check: expect.stringContaining('US$800.00 (dividends_paid, Example Holdings, 1 Oct 2025) is not counted: it names no tax year, only a date, and no payment of it is in your data') as string });
    // £600 is over the dividend allowance: no less to tell HMRC of than before.
    expect(notices()).toEqual([['Dividends to check', true]]);
    expect(rateAsked()).toBe(true);
  });

  it('one for some of the year replaces no payments, and is not added to its account’s statement for the year', async () => {
    const quarter = { periodStart: '2025-04-06', periodEnd: '2025-07-05', accountId: 'current', currency: 'GBP' };
    await store.addTransactions([tx('current', '2025-07-01', 20, { category: 'interest' }), tx('current', '2026-01-01', 30, { category: 'interest' })], 'test');
    await store.addFigures([dated('interest_paid', 20, quarter)], 'test');
    expect(interestOf(store, ty).minor).toBe(5000);
    await store.addFigures([fig('interest_paid', 55, { accountId: 'current', currency: 'GBP' })], 'test');
    expect(interestOf(store, ty).minor).toBe(5500);
    // In another currency it is another amount, and said.
    await store.addFigures([dated('interest_paid', 3000, { accountId: 'current', date: '2026-04-05' })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 5500, left: { figures: [{ amount: 3000 }] } });
  });

  it('a quarter’s dividends are in the year’s statement when there is one, and a lone voucher is not', async () => {
    const quarter = { periodStart: '2025-04-06', periodEnd: '2025-07-05', accountId: 'platform', currency: 'GBP' };
    await store.addFigures([dated('dividends_paid', 40, quarter), fig('dividends_paid', 10, { accountId: 'platform', currency: 'GBP', payer: 'Example Holdings', date: '2025-08-01' })], 'test');
    expect(dividendsOf(store, ty).minor).toBe(5000);
    await store.addFigures([fig('dividends_paid', 160, { accountId: 'platform', currency: 'GBP', ...whole })], 'test');
    expect(dividendsOf(store, ty).minor).toBe(17_000);
  });

  it('income of an ISA or a pension stays out, in pounds too', async () => {
    await store.addFigures([fig('interest_paid', 500, { currency: 'GBP', accountId: 'isa' }), fig('dividends_paid', 800, { currency: 'GBP', accountId: 'sipp', date: '2025-07-01' }), fig('interest_paid', 11, { currency: 'GBP', accountId: 'platform' }), fig('interest_paid', 7, { currency: 'GBP', accountId: 'gone' })], 'test');
    const a = allowances(store, YEAR, NOW);
    expect([a.savings.interest, a.dividends.amount, box('TR3:2')!.value, box('TR3:4')!.value]).toEqual([18, 0, 18, null]);
  });
});

const boxIn = (year: string, key: string) => taxReturn(store, year, undefined, NOW)!.pages.flatMap((p) => p.boxes).find((b) => b.key === key)!;
const NEXT = '2026/27';
const next = parseTaxYear(NEXT)!;

describe('dividends of foreign companies with no exchange rate', () => {
  const only = (...more: Account[]) => store.setAccounts([acct('saver', 'savings', 'GBP', { openedOn: ty.start }), ...more]);
  const interest = () => store.addFigures([fig('interest_paid', 60, { currency: 'GBP', accountId: 'saver', ...whole })], 'test');
  const euros = (isin: string, date: string, amount: number) => tx('euro', date, amount, { currency: 'EUR', category: 'investment-income', description: `Dividend · ${isin}`, raw: { Action: 'Dividend (Dividend)', ISIN: isin } });

  it('US$17,000 with US$3,000 taken off is settled by the USA’s row on the Foreign page, never by TR 3 box 4', async () => {
    await only(acct('broker', 'gia', 'USD', { openedOn: ty.start }));
    await interest();
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 17_000, 3000)], 'test');
    await answerAll();
    const open = ['dividends:USA', 'dividend-tax:USA'];
    expect(leftOut()).toEqual(open);
    // Before the tax was taken off, as column B asks; and never a nil or £0.00.
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: null, entered: '', check: 'US$20,000.00 in, broker: not in this box, as USD has no exchange rate in Settings.' });
    expect(box('SA106:USA:C')).toMatchObject({ state: 'check', value: null, check: expect.stringContaining('US$3,000.00') as string });
    for (const key of ['SA106:USA:F', 'SA106:6']) expect(box(key), key).toMatchObject({ state: 'check', value: null });
    expect(box('TR2:Q5')).toMatchObject({ value: true, basis: expect.stringContaining('no exchange rate') as string });
    expect(box('TR3:6')).toBeUndefined();
    for (const value of [null, 148, 15_000]) {
      await put('TR3:4', value);
      expect(leftOut(), String(value)).toEqual(open);
      expect(ret().readiness.ready).toBe(false);
    }
    await put('TR3:4', null);
    expect([await send('SA106:USA:B', null), await send('SA106:USA:C', null)]).toEqual([400, 400]);
    await put('SA106:USA:B', 15_000);
    expect(leftOut()).toEqual(['dividend-tax:USA']);
    await put('SA106:USA:C', 2250);
    expect(ret().readiness).toMatchObject({ ready: true, blockers: [] });
    expect(box('TR2:Q5')).toMatchObject({ value: true });
    expect(ret().calculation.reducers.some((r) => r.id === 'foreign-tax-credit')).toBe(true);
    // Prep, and what HMRC may need to hear of, say whose they are; and a rate changes none of your figures.
    expect(sa().mayNeedToFile[0]).toMatchObject({ detail: expect.stringContaining('Dividends from USA (US$20,000.00 in, broker)') as string, requiresNotice: true });
    await rate(0.75);
    expect([box('SA106:USA:B')!.value, rateAsked(), ret().readiness.ready]).toEqual([15_000, false, true]);
  });

  it('€10,000 of German dividends beside £75 of US ones: both on the Foreign page, whatever they come to', async () => {
    await only(acct('broker', 'gia', 'USD', { openedOn: ty.start }), acct('euro', 'gia', 'EUR', { openedOn: ty.start }));
    await interest();
    await rate(0.75);
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 85, 15), euros('DE0000000009', '2025-08-01', 10_000)], 'test');
    await answerAll();
    await put('q:exchange-rate:USD:0.75', true);
    // £75 is within £500, but not known to be with what the euros come to.
    expect([box('TR3:6'), box('SA106:USA:B')!.value, box('SA106:DEU:B')!.value]).toEqual([undefined, 75, null]);
    await put('TR3:4', null);
    await put('SA106:USA:B', 76);
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['currency:dividends:DEU:EUR']);
    await put('SA106:DEU:B', 200);
    expect(ret().readiness.ready).toBe(true);
    // £276 now, and the page stays: neither figure of yours is left behind in a box that is gone.
    expect([box('TR3:6'), box('SA106:USA:B')!.value, box('SA106:DEU:B')!.value, box('TR2:Q5')!.value]).toEqual([undefined, 76, 200, true]);
  });

  it('a statement in dollars is split by its payments: the UK part is box 4’s, and the rest each country’s', async () => {
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 850, 150), platformDividend('GB0000000009', '2025-08-01', 200)], 'test');
    await store.addFigures([fig('dividends_paid', 1200, { accountId: 'broker', ...whole })], 'test');
    expect(leftOut()).toEqual(['dividends', 'dividends:USA', 'dividend-tax:USA']);
    expect(box('TR3:4')!.check).toBe('US$200.00 in, broker: not in this box, as USD has no exchange rate in Settings.');
    await put('TR3:4', 150);
    expect(leftOut()).toEqual(['dividends:USA', 'dividend-tax:USA']);
  });

  it('a statement its payments do not explain is still said, beside the country they name', async () => {
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 1000)], 'test');
    await store.addFigures([fig('dividends_paid', 50_000, { accountId: 'broker', ...whole })], 'test');
    await put('SA106:USA:B', 750);
    expect(leftOut()).toEqual(['dividends']);
    expect(box('TR3:4')!.check).toContain('US$50,000.00');
  });

  it('a voucher that prints its share’s ISIN is that country’s, with a rate or without', async () => {
    await store.addFigures([fig('dividends_paid', 700, { payer: 'Example Holdings', label: 'Dividend on US0000000002', date: '2025-07-01' })], 'test');
    expect(leftOut()).toEqual(['dividends:USA']);
    await put('TR3:4', 525);
    expect(leftOut()).toEqual(['dividends:USA']);
    await rate(0.75);
    expect(box('SA106:USA:B')).toMatchObject({ state: 'records', value: 525 });
    expect(rateAsked()).toBe(true);
    await put('SA106:USA:B', 519);
    expect(rateAsked()).toBe(false);
  });

  it('UK dividends in dollars are box 4’s, and nothing foreign is in doubt', async () => {
    await store.addTransactions([platformDividend('GB0000000009', '2025-07-01', 200)], 'test');
    expect(leftOut()).toEqual(['dividends']);
    expect(box('TR2:Q5')).toMatchObject({ value: false, basis: 'No foreign income needing the Foreign pages' });
  });

  it('£75 of US dividends go on the Foreign page while a dividend of no known country has no rate', async () => {
    await store.addTransactions([tx('platform', '2025-07-01', 75, { category: 'investment-income', description: 'Dividend · US0000000002', raw: { Action: 'Dividend (Dividend)', ISIN: 'US0000000002' } })], 'test');
    expect(box('TR3:6')).toMatchObject({ value: 75 });
    await store.addFigures([fig('dividends_paid', 700, { payer: 'Example Holdings', date: '2025-07-01' })], 'test');
    expect([box('TR3:6'), box('SA106:USA:B')!.value]).toEqual([undefined, 75]);
    expect(box('TR2:Q5')).toMatchObject({ value: true, basis: expect.stringContaining('not known to be within the £500') as string });
  });

  it('one that names no country is box 4’s to give; TR 2 does not say there was no foreign income, and None is no answer', async () => {
    await store.addFigures([fig('dividends_paid', 700, { payer: 'Example Holdings', date: '2025-07-01' })], 'test');
    expect(box('TR2:Q5')).toMatchObject({ state: 'missing', value: null, basis: expect.stringContaining('US$700.00') as string });
    expect(await send('TR3:4', null)).toBe(400);
    // Once they are in box 5 it is.
    await put('TR3:5', 525);
    expect(leftOut()).toEqual(['dividends']);
    await put('TR3:4', null);
    expect(leftOut()).toEqual([]);
  });
});

describe('documents that name no tax year', () => {
  // Each case in pounds, and in dollars before and after there is a rate: £1 for $2.
  for (const currency of ['GBP', 'USD'] as const) {
    describe(`in ${currency}`, () => {
      const worth = (pounds: number) => (currency === 'GBP' ? pounds : pounds / 2);
      const paid = (amount: number, extra: Partial<Figure>) => dated('interest_paid', amount, { currency, ...extra });
      const inYear = (amount: number, extra: Partial<Figure> = {}) => fig('interest_paid', amount, { currency, accountId: 'own', ...extra });
      beforeEach(() => store.setAccounts([acct('own', 'savings', currency, { openedOn: ty.start, institutionId: 'example-bank' })]));
      /** With no rate it is said and in nothing; then what it comes to in pounds, and what box 2 has you check. */
      const settle = async (pounds: number, check: string | undefined, year = YEAR) => {
        const y = parseTaxYear(year)!;
        if (currency === 'USD') {
          expect(interestOf(store, y).minor).toBe(0);
          expect(boxIn(year, 'TR3:2')).toMatchObject({ state: 'check', value: null });
          expect(boxIn(year, 'TR3:2').check).toContain('US$');
          await rate(0.5);
        }
        expect(interestOf(store, y).minor).toBe(worth(pounds) * 100);
        const b = boxIn(year, 'TR3:2');
        expect(b.value ?? 0).toBe(worth(pounds));
        if (check) {
          expect(b).toMatchObject({ state: 'check', check: expect.stringContaining(check) as string });
          expect(selfAssessment(store, year).sections.flatMap((x) => x.items).find((i) => i.id === 'interest')).toMatchObject({ status: 'check', notes: expect.arrayContaining([expect.stringContaining(check)]) as string[] });
          expect(allowances(store, year, NOW).savings.notes.join(' ')).toContain(check);
        } else expect(b).toMatchObject({ state: 'records' });
      };

      it('the same certificate twice, one of them naming the year, is one', async () => {
        await store.addFigures([inYear(1200), paid(1200, { accountId: 'own', date: '2026-04-05' })], 'test');
        await settle(1200, undefined);
        expect(interestOf(store, ty).unsure).toEqual([]);
      });

      it('and so is one given twice with its days and no year', async () => {
        await store.addFigures([paid(1200, { accountId: 'own', ...whole }), paid(1200, { accountId: 'own', ...whole })], 'test');
        await settle(1200, undefined);
      });

      it('a certificate with no account may be for payments that are counted', async () => {
        await store.addTransactions([tx('own', '2025-07-01', 100, { currency, category: 'interest' })], 'test');
        await store.addFigures([paid(100, { payer: 'Example Bank', ...whole })], 'test');
        await settle(100, 'it names no tax year and no account, and may be for payments on own that are in your data');
      });

      it('a quarter over the year’s end is not added to the year’s statement, nor to the next year', async () => {
        await store.addFigures([inYear(55, whole), paid(20, { accountId: 'own', periodStart: '2026-02-01', periodEnd: '2026-04-30' })], 'test');
        await settle(55, 'it names no tax year, and its days are in more than one');
        await store.setSettings({ ...store.settings, fx: {} });
        await settle(0, 'it names no tax year, and its days are in more than one', NEXT);
      });

      it('nor is a quarter within it', async () => {
        await store.addFigures([inYear(55, whole), paid(20, { accountId: 'own', periodStart: '2025-07-01', periodEnd: '2025-09-30' })], 'test');
        await settle(55, 'its days are also in another document’s (interest_paid');
      });

      it('two for the year so far are not added up', async () => {
        await store.addFigures([paid(50, { accountId: 'own', periodStart: ty.start, periodEnd: '2025-09-30' }), paid(80, { accountId: 'own', periodStart: ty.start, periodEnd: '2025-12-31' })], 'test');
        await settle(0, 'its days are also in another document’s');
        expect(interestOf(store, ty).unsure.map((u) => u.figure.amount).sort()).toEqual([50, 80]);
      });

      it('one with only the day it was issued is no year’s for certain', async () => {
        await store.addFigures([paid(1200, { accountId: 'own', periodEnd: '2026-05-20' })], 'test');
        await settle(0, 'it names no tax year, only a date, so it may be for the year before', NEXT);
        expect(ret().readiness.blockers.some((b) => b.text.includes('1,200'))).toBe(false);
      });

      it('one that comes to another amount than its account’s own payments is for you to check; the same amount is not', async () => {
        await store.addTransactions([tx('own', '2025-07-01', 40, { currency, category: 'interest' }), tx('own', '2025-12-01', 60, { currency, category: 'interest' })], 'test');
        await store.addFigures([paid(40, { accountId: 'own', periodStart: '2025-06-01', periodEnd: '2025-08-31' })], 'test');
        expect(interestOf(store, ty).unsure).toEqual([]);
        await store.addFigures([paid(75, { accountId: 'own', periodStart: '2025-10-01', periodEnd: '2025-12-31' })], 'test');
        await settle(100, 'it names no tax year, and may be for payments on own that are in your data');
      });
    });
  }

  const pounds = (amount: number, extra: Partial<Figure>) => dated('interest_paid', amount, { currency: 'GBP', ...extra });

  it('ones that can be nothing else count: other days, or another bank', async () => {
    await store.addFigures([pounds(30, { accountId: 'platform', periodStart: ty.start, periodEnd: '2025-09-30' }), pounds(40, { accountId: 'platform', periodStart: '2025-10-01', periodEnd: ty.end }), pounds(5, { payer: 'Example Bank', ...whole }), pounds(7, { payer: 'Sample Savings', ...whole })], 'test');
    // Neither bank’s is told apart from the platform’s, which says nothing of whose it is.
    expect(interestOf(store, ty)).toMatchObject({ minor: 0 });
    await store.setAccounts([]);
    for (const f of store.figures.filter((x) => x.accountId)) await store.deleteFigure(f.id, 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 1200, unsure: [] });
    await store.addFigures([pounds(30, { accountId: 'gone', periodStart: ty.start, periodEnd: '2025-09-30', payer: 'Example Trust' }), pounds(40, { accountId: 'gone', periodStart: '2025-10-01', periodEnd: ty.end, payer: 'Example Trust' })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 8200, unsure: [] });
  });

  it('the year is 6 April to 5 April exactly', async () => {
    await store.setAccounts([]);
    const only = async (extra: Partial<Figure>) => {
      for (const f of [...store.figures]) await store.deleteFigure(f.id, 'test');
      await store.addFigures([pounds(10, extra)], 'test');
      return [ty, next].map((y) => [interestOf(store, y).minor, interestOf(store, y).unsure.length]);
    };
    expect(await only({ periodStart: '2025-04-06', periodEnd: '2026-04-05' })).toEqual([[1000, 0], [0, 0]]);
    expect(await only({ periodStart: '2026-04-06', periodEnd: '2026-07-05' })).toEqual([[0, 0], [1000, 0]]);
    expect(await only({ periodStart: '2025-04-05', periodEnd: '2026-04-05' })).toEqual([[0, 1], [0, 0]]);
    expect(await only({ periodStart: '2025-04-06', periodEnd: '2026-04-06' })).toEqual([[0, 1], [0, 1]]);
    expect(await only({ date: '2026-04-05' })).toEqual([[0, 1], [0, 0]]);
    expect(await only({ date: '2026-04-06' })).toEqual([[0, 0], [0, 1]]);
  });

  it('your figure in box 2 answers it, and so does None when none of it is the year’s', async () => {
    await store.setAccounts([]);
    await store.addFigures([pounds(1200, { payer: 'Example Bank', date: '2026-03-31' })], 'test');
    await answerAll();
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['TR3:2']);
    await put('TR3:2', null);
    expect(ret().readiness.ready).toBe(true);
    await put('TR3:2', 1150);
    expect([ret().readiness.ready, box('TR3:2')!.value]).toEqual([true, 1150]);
  });

  it('dividends: a voucher counts by the credit that paid it, a copy once, and what overlaps is for you to check', async () => {
    const voucher = (amount: number, extra: Partial<Figure>) => dated('dividends_paid', amount, { currency: 'GBP', ...extra });
    await store.addTransactions([tx('current', '2025-07-03', 480, { category: 'dividends', description: 'EXAMPLE STUDIO LTD' })], 'test');
    await store.addFigures([voucher(480, { payer: 'Example Studio Ltd', date: '2025-07-01' })], 'test');
    expect(dividendsOf(store, ty)).toMatchObject({ minor: 48_000, unsure: [] });
    await store.addFigures([fig('dividends_paid', 90, { currency: 'GBP', payer: 'Example Holdings', date: '2025-08-01' }), voucher(90, { payer: 'Example Holdings', date: '2025-08-01' })], 'test');
    expect(dividendsOf(store, ty)).toMatchObject({ minor: 57_000, unsure: [] });
    const quarter = { accountId: 'platform', periodStart: ty.start, periodEnd: '2025-07-05' };
    await store.addFigures([voucher(40, quarter), voucher(15, { accountId: 'platform', periodStart: '2025-06-01', periodEnd: '2025-06-30' })], 'test');
    expect(dividendsOf(store, ty).minor).toBe(57_000);
    expect(box('TR3:4')).toMatchObject({ state: 'check', value: 570, check: expect.stringContaining('£40.00 (dividends_paid, 6 Apr – 5 Jul 2025) is not counted: it names no tax year, and its days are also in another document’s (dividends_paid, £15.00)') as string });
  });
});

describe('a statement with no exchange rate beside its account’s payments', () => {
  it('£50 of payments and US$3,000: £50 counts, and the statement is said, for you to check', async () => {
    await store.setAccounts([acct('platform', 'gia', 'GBP', { openedOn: ty.start })]);
    await store.addTransactions([tx('platform', '2025-07-01', 50, { category: 'investment-income', description: 'INTEREST ON CASH' })], 'test');
    await store.addFigures([fig('interest_paid', 3000, { accountId: 'platform', label: 'Interest in dollars', ...whole })], 'test');
    await answerAll();
    const said = 'US$3,000.00 (Interest in dollars, 6 Apr 2025 – 5 Apr 2026) is not counted: USD has no exchange rate in Settings, so the payments on platform count instead.';
    expect(box('TR3:2')).toMatchObject({ state: 'check', value: 50, check: expect.stringContaining(said) as string });
    expect(ret().readiness.blockers.map((b) => b.key)).toContain('TR3:2');
    expect(item('interest')).toMatchObject({ amount: 50, status: 'check', notes: expect.arrayContaining([expect.stringContaining(said)]) as string[] });
    expect(allowances(store, YEAR, NOW).savings.notes.join(' ')).toContain(said);
    expect(notices()).toEqual([['Interest to check', false]]);
    await rate(0.75);
    expect(interestOf(store, ty)).toMatchObject({ minor: 225_000, unsure: [] });
  });

  it('and the same for dividends', async () => {
    await store.addTransactions([tx('platform', '2025-07-01', 50, { category: 'investment-income', description: 'Dividend' })], 'test');
    await store.addFigures([fig('dividends_paid', 3000, { accountId: 'platform', ...whole })], 'test');
    expect(dividendsOf(store, ty)).toMatchObject({ minor: 5000, unsure: [{ figure: { amount: 3000 }, noRate: true }] });
    expect(box('TR3:4')!.check).toContain('US$3,000.00');
    expect(notices()).toEqual([['Dividends to check', true]]);
  });

  it('is said beside the box its payments are in: a country’s, not box 4', async () => {
    await store.addTransactions([tx('platform', '2025-07-01', 600, { category: 'investment-income', description: 'Dividend · US0000000002', raw: { Action: 'Dividend (Dividend)', ISIN: 'US0000000002' } })], 'test');
    await store.addFigures([fig('dividends_paid', 3000, { accountId: 'platform', ...whole })], 'test');
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: 600, check: expect.stringContaining('US$3,000.00') as string });
    expect(box('TR3:4')!.check).toBeUndefined();
  });
});

it('“None” in TR 3 box 2 is no answer to US$9,000 of interest, until box 1 or box 3 has it', async () => {
  await store.addFigures([fig('interest_paid', 9000, { payer: 'Example Bank US' })], 'test');
  expect(await send('TR3:2', null)).toBe(400);
  expect(leftOut()).toEqual(['interest']);
  for (const key of ['TR3:1', 'TR3:3']) {
    await put(key, 0);
    expect(await send('TR3:2', null), key).toBe(400);
    await put(key, 1800);
    await put('TR3:2', null);
    expect(leftOut(), key).toEqual([]);
    // Nor does it stay an answer once that box is empty again.
    await put(key, 0);
    expect(leftOut(), key).toEqual(['interest']);
    expect(box('TR3:2')).toMatchObject({ state: 'check', value: null });
  }
});

it('US$9,000 of sales given as £7,000, with £100 of gains, need no Capital Gains page and hold nothing back', async () => {
  await store.setAccounts([acct('broker', 'gia', 'USD', { openedOn: ty.start })]);
  await store.addTransactions([usd('broker', '2025-10-01', 9000, { category: 'trade', description: 'Sale 100 EXAMPLE FUND' })], 'test');
  await store.addFigures([fig('capital_gain', 100, { currency: 'GBP', payer: 'Example Broker' }), fig('interest_paid', 5, { currency: 'GBP', accountId: 'broker', ...whole })], 'test');
  await answerAll();
  expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['currency:sales:USD']);
  await put('SA108:24', 7000);
  expect(box('TR2:Q7')).toMatchObject({ value: false, basis: 'Not needed: proceeds £7,000.00 and gains £100.00 are under the limits' });
  expect(ret().readiness).toMatchObject({ ready: true, blockers: [] });
  // Over them, the platform’s gains are to check again.
  await put('SA108:24', 67_500);
  expect(box('SA108:26')).toMatchObject({ state: 'check', check: expect.stringContaining('A platform works out gains on its own account only') as string });
});

describe('the pension allowance and the band', () => {
  const pension = () => allowances(store, YEAR, NOW).pension;
  const taper = () => pension().notes.filter((x) => x.includes('The tapered annual allowance may apply'));
  const pay = () => store.addFigures([p60('gross_pay', 30_000, { currency: 'GBP' })], 'test');

  it('US$500,000 of dividends leave the allowance uncertain until there is a rate, or your figure', async () => {
    await pay();
    await store.addFigures([fig('dividends_paid', 500_000, { payer: 'Example Holdings', date: '2025-07-01' })], 'test');
    expect(taper()[0]).toContain('your income is not all known (at least £30,000, without dividends in USD, which has no exchange rate)');
    expect(allowances(store, YEAR, NOW).taxBand.notes.join(' ')).toContain('The band may be higher: there was more income than is counted here: dividends in USD, which has no exchange rate.');
    // What the year left is not said to the next one either.
    await store.addFigures([fig('pension_contribution_employer', 1000, { currency: 'GBP', accountId: 'sipp', payer: 'Example Pensions' })], 'test');
    expect(allowances(store, NEXT, NOW).pension.carryForward.find((c) => c.taxYear === YEAR)!.unused).toBeNull();
    await rate(0.75);
    expect([pension().annualAllowance, taper()]).toEqual([10_000, []]);
    await store.setSettings({ ...store.settings, fx: {} });
    await put('TR3:4', 375_000);
    expect([pension().annualAllowance, taper()]).toEqual([10_000, []]);
    expect(allowances(store, YEAR, NOW).taxBand.lines).toContainEqual({ label: 'Dividends outside ISAs (from your return)', amount: 375_000, kind: 'dividends' });
    await put('TR3:4', 900);
    expect([pension().annualAllowance, taper()]).toEqual([60_000, []]);
  });

  it('and so do those of a foreign company, until its country’s row has yours', async () => {
    await pay();
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 500_000)], 'test');
    await put('TR3:4', null);
    expect(taper()).toHaveLength(1);
    await put('SA106:USA:B', 375_000);
    expect([pension().annualAllowance, taper()]).toEqual([10_000, []]);
  });

  it('and interest, until box 2 has yours', async () => {
    await pay();
    await store.addFigures([fig('interest_paid', 500_000, { payer: 'Example Bank US' })], 'test');
    expect(taper()[0]).toContain('without interest in USD, which has no exchange rate');
    await put('TR3:2', 400);
    expect([pension().annualAllowance, taper()]).toEqual([60_000, []]);
    await put('TR3:2', 375_000);
    expect(pension().annualAllowance).toBe(10_000);
  });

  it('a document to check counts for what it could come to, and no more', async () => {
    await pay();
    await store.addFigures([dated('interest_paid', 900, { currency: 'GBP', payer: 'Example Bank', date: '2025-07-01' })], 'test');
    expect(taper()).toEqual([]);
    expect(allowances(store, YEAR, NOW).taxBand.notes.join(' ')).toContain('interest on a document to check');
    await store.addFigures([dated('interest_paid', 400_000, { currency: 'GBP', payer: 'Sample Savings', date: '2025-07-01' })], 'test');
    expect(taper()).toHaveLength(1);
  });

  it('a US$400,000 bonus is in the band once it has a rate, as one in pounds is, and HMRC may still need to hear of it', async () => {
    const lines = () => allowances(store, YEAR, NOW).taxBand.lines;
    await store.addTransactions([usd('dollars', '2025-09-02', 400_000, { category: 'bonus', description: 'SAMPLE CORP' })], 'test');
    expect(notices()).toEqual([['Income in USD not counted', true]]);
    expect(taper()).toHaveLength(1);
    await rate(0.75);
    expect(lines()).toEqual([{ label: 'Other pay (at least: 1 bonus received, after tax)', amount: 300_000, kind: 'pay' }]);
    expect(pension().annualAllowance).toBe(40_000);
    expect(notices()).toEqual([['Pay in another currency with no P60', true]]);
    expect(alerts()).toHaveLength(1);
    expect(item('pay')).toMatchObject({ status: 'missing', notes: [expect.stringContaining('1 salary and bonus payments were found')] });
    // In pounds, and beside salary.
    await store.addTransactions([tx('current', '2025-10-01', 2000, { category: 'bonus', description: 'EXAMPLE LTD' }), tx('current', '2025-10-31', 1500, { category: 'salary', description: 'EXAMPLE LTD' })], 'test');
    expect(lines()).toEqual([{ label: 'Other pay (at least: 1 salary payment and 2 bonuses received, after tax)', amount: 303_500, kind: 'pay' }]);
    // One a job’s P60 covers is in its pay, not beside it.
    await store.addFigures([p60('gross_pay', 40_000, { currency: 'GBP', payer: 'Example Ltd' })], 'test');
    expect(lines().map((l) => l.amount)).toEqual([40_000, 300_000]);
  });
});

describe('a country’s dividends with a document to check', () => {
  const alone = async () => {
    await store.setAccounts([acct('platform', 'gia', 'GBP', { openedOn: ty.start })]);
    await store.addFigures([dated('dividends_paid', 10_000, { currency: 'GBP', payer: 'Example Holdings Inc', label: 'Dividend US0000000002', date: '2025-07-01' })], 'test');
    await answerAll();
  };
  const blockers = () => ret().readiness.blockers.map((b) => b.key);
  const inPounds = (isin: string, date: string, amount: number) => tx('platform', date, amount, { category: 'investment-income', description: `Dividend · ${isin}`, raw: { Action: 'Dividend (Dividend)', ISIN: isin } });

  it('£10,000 of US dividends whose payment is not in the data hold the return back, said once', async () => {
    await alone();
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: null, check: expect.stringContaining('£10,000.00 (Dividend US0000000002, Example Holdings Inc, 1 Jul 2025) is not counted') as string });
    expect(ret().readiness.ready).toBe(false);
    expect(blockers()).toEqual(['SA106:USA:B']);
    await put('SA106:USA:B', 10_000);
    expect(ret().readiness.ready).toBe(true);
  });

  it('and beside £600 that is counted, or once another country’s is given', async () => {
    await alone();
    await store.addTransactions([inPounds('US0000000002', '2025-08-01', 600)], 'test');
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: 600 });
    expect(blockers()).toEqual(['SA106:USA:B']);
    await store.addFigures([dated('dividends_paid', 700, { currency: 'GBP', payer: 'Example AG', label: 'Dividend DE0000000009', date: '2025-07-01' })], 'test');
    expect(blockers()).toEqual(['SA106:USA:B', 'SA106:DEU:B']);
    await put('SA106:DEU:B', 700);
    expect(blockers()).toEqual(['SA106:USA:B']);
  });
});

describe('whose dividend a voucher is', () => {
  const voucher = async (extra: Partial<Figure>) => {
    for (const f of [...store.figures]) await store.deleteFigure(f.id, 'test');
    await store.addFigures([fig('dividends_paid', 10_000, { currency: 'GBP', payer: 'Example Studio Ltd', date: '2025-07-01', ...extra })], 'test');
    return { uk: box('TR3:4')!.value, foreign: ret().pages.flatMap((p) => p.boxes).filter((b) => /^SA106:.*:B$/.test(b.key)).map((b) => b.key), q5: box('TR2:Q5')!.value };
  };
  const uk = { uk: 10_000, foreign: [], q5: false };

  it('its number is no ISIN, wherever it is printed: the dividend stays in TR 3 box 4', async () => {
    // INV202507009 has a right check digit, by chance, and IN is India.
    for (const ref of ['DIV202507001', 'INV202507001', 'INV202507009', 'EXAMPLE-07']) {
      expect(await voucher({ payerReference: ref }), ref).toEqual(uk);
      expect(await voucher({ label: `Dividend voucher ${ref}` }), ref).toEqual(uk);
      expect(await voucher({ attributes: { voucher: ref } }), ref).toEqual(uk);
    }
    // Nor is a code of the right shape with a wrong check digit, or two letters that are no country's.
    for (const code of ['US0000000001', 'ZZ0000000004']) expect(await voucher({ label: `Dividend ${code}` }), code).toEqual(uk);
  });

  it('an ISIN is: the one it gives as that, over any other printed', async () => {
    const of = (country: string) => ({ uk: null, foreign: [`SA106:${country}:B`], q5: true });
    expect(await voucher({ label: 'Dividend US0000000002', payerReference: 'INV202507001' })).toEqual(of('USA'));
    expect(await voucher({ payerReference: 'CA0000000004' })).toEqual(of('CAN'));
    expect(await voucher({ label: 'Dividend US0000000002', attributes: { isin: 'DE0000000009' } })).toEqual(of('DEU'));
    expect(await voucher({ label: 'Dividend GB0000000009' })).toEqual(uk);
    // One on an account, for some days, is about its share all the same.
    expect(await voucher({ label: 'Dividend US0000000002', accountId: 'platform', periodStart: '2025-04-06', periodEnd: '2025-07-01' })).toEqual(of('USA'));
    // Two, and neither given as the share’s own: it does not say.
    expect(await voucher({ label: 'US0000000002 and DE0000000009' })).toEqual(uk);
  });

  it('isIsin takes a country, nine letters or digits, and the check digit they give', () => {
    // The standard’s own worked example has letters throughout.
    for (const good of ['AU0000XVGZA3', 'US0000000002', 'CA0000000004', 'DE0000000009', 'GB0000000009']) expect(isIsin(good), good).toBe(true);
    for (const bad of ['AU0000XVGZA4', 'US0000000001', 'DIV202507001', 'DIV202507000', 'us0000000002', 'US000000002', 'US00000000022', '']) expect(isIsin(bad), bad).toBe(false);
    fc.assert(
      fc.property(fc.constantFrom('US', 'FR', 'JP', 'KY'), fc.stringMatching(/^[A-Z0-9]{9}$/), (country, body) => {
        expect([...'0123456789'].filter((d) => isIsin(country + body + d))).toHaveLength(1);
      }),
      { seed: 20261223 },
    );
  });
});

it('a certificate in dollars may be for interest paid in pounds: it is not added to it', async () => {
  await store.setAccounts([acct('saver', 'savings', 'GBP', { openedOn: ty.start })]);
  await store.addTransactions([tx('saver', '2025-07-01', 75, { category: 'interest' })], 'test');
  await store.addFigures([dated('interest_paid', 100, { payer: 'Example Bank', ...whole })], 'test');
  // With no rate it is in no figure, and said as that.
  expect(interestOf(store, ty)).toMatchObject({ minor: 7500, unsure: [], left: { figures: [{ amount: 100 }] } });
  expect(leftOut()).toEqual(['interest']);
  await rate(0.75);
  expect(interestOf(store, ty).minor).toBe(7500);
  expect(box('TR3:2')).toMatchObject({ state: 'check', value: 75, check: expect.stringContaining('US$100.00 (interest_paid, Example Bank, 6 Apr 2025 – 5 Apr 2026) is not counted: it names no tax year and no account, and may be for payments on saver that are in your data') as string });
  // Beside a statement in pounds that may be the same account’s, too.
  await store.addFigures([fig('interest_paid', 75, { currency: 'GBP', accountId: 'saver', ...whole })], 'test');
  expect(interestOf(store, ty)).toMatchObject({ minor: 7500, unsure: [{ figure: { amount: 100 } }] });
});

it('dollar payments a statement in pounds stands for are said to be counted with it, not left out', async () => {
  await store.setAccounts([acct('broker', 'gia', 'USD', { openedOn: ty.start })]);
  await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 2000), platformDividend('GB0000000009', '2025-07-02', 100)], 'test');
  await store.addFigures([fig('dividends_paid', 1050, { currency: 'GBP', accountId: 'broker', label: 'Dividends for the year', ...whole })], 'test');
  await answerAll();
  expect(box('TR3:4')).toMatchObject({ state: 'check', value: 1050 });
  const text = ret().readiness.blockers.find((b) => b.key.startsWith('currency:'))!.text;
  expect(text).toBe('Dividends from USA in USD (US$2,000.00 in, broker) are counted in TR 3 box 4, with the rest of the statement they are in (Dividends for the year, £1,050.00), and belong on the Foreign page. USD has no exchange rate in Settings to say how much of it they are. Add one, or enter them, before the tax taken off, in pounds in column B for USA on the Foreign page, and take them out of TR 3 box 4.');
  expect(box('SA106:USA:B')!.check).toBe('US$2,000.00 in, broker: not in this box but in TR 3 box 4, with the rest of the statement they are in (Dividends for the year, £1,050.00), as USD has no exchange rate in Settings.');
  // They are in the year’s dividends: nothing else is not counted, here or in the band.
  expect(sa().mayNeedToFile.map((m) => m.reason)).toEqual(['Dividends over the dividend allowance']);
  expect(allowances(store, YEAR, NOW).taxBand.notes.join(' ')).not.toContain('dividends in USD');
  expect(JSON.stringify([ret().readiness, sa().sections, sa().checklist])).not.toContain('none of these figures');
  await put('SA106:USA:B', 1000);
  expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['TR3:4']);
  await put('TR3:4', 50);
  expect(ret().readiness.ready).toBe(true);
});

it('the pension note says what is not counted and how to settle it, in whole sentences', async () => {
  const note = () => allowances(store, YEAR, NOW).pension.notes.find((x) => x.includes('The tapered annual allowance may apply'))!;
  const start = 'The tapered annual allowance may apply (down to £10,000) if the rest of your income takes you over the £200,000 threshold: your income is';
  await store.addFigures([p60('gross_pay', 190_000, { currency: 'GBP' }), dated('interest_paid', 90_000, { currency: 'GBP', payer: 'Example Bank', date: '2025-07-01' })], 'test');
  expect(note()).toBe(`${start} not all known (at least £190,000, without interest on a document to check). Give the rest in pounds on its return to settle it.`);
  await store.addFigures([fig('other_income', 500)], 'test');
  expect(note()).toBe(`${start} not all known (at least £190,000, without income in USD, which has no exchange rate; interest on a document to check). Give the rest in pounds on its return, or add its exchange rate, to settle it.`);
});

describe('whatever documents and payments there are', () => {
  /** The store with other figures, payments, rates and answers, in memory. */
  const scene = (x: { figures: Figure[]; rows: Transaction[]; fx: Record<string, number>; entries: Record<string, ReturnEntry> }): Store =>
    new Proxy(store, {
      get(target, key) {
        if (key === 'figures') return x.figures;
        if (key === 'transactions') return (id?: string) => (id ? x.rows.filter((t) => t.accountId === id) : x.rows);
        if (key === 'settings') return { ...target.settings, fx: x.fx };
        if (key === 'taxReturn') return (label: string) => (label === YEAR ? { id: '2025-26', taxYear: YEAR, entries: x.entries, updatedAt: stamp } : undefined);
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
  const mine = (value: ReturnEntry['value']): ReturnEntry => ({ value, updatedAt: stamp });
  const COUNTRY: Record<string, string> = { US0000000002: 'USA', DE0000000009: 'DEU' };
  const dividendBox = (isin: string | undefined) => (COUNTRY[isin ?? ''] ? `SA106:${COUNTRY[isin!]}:B` : 'TR3:4');
  const homeOfRow = (t: Transaction) => dividendBox(String(t.raw?.['ISIN']));
  const homeOf = (f: Figure) => (f.kind === 'interest_paid' ? 'TR3:2' : dividendBox(/[A-Z]{2}\d{10}/.exec(f.label)?.[0]));

  const day = fc.constantFrom('2025-03-01', '2025-04-05', '2025-04-06', '2025-06-30', '2025-07-01', '2025-09-30', '2025-12-31', '2026-04-05', '2026-04-06', '2026-06-30');
  const days = fc.oneof(
    { weight: 2, arbitrary: day.map((date): Partial<Figure> => ({ date })) },
    { weight: 3, arbitrary: fc.tuple(day, day).map(([a, b]): Partial<Figure> => (a === b ? { date: a } : { periodStart: a < b ? a : b, periodEnd: a < b ? b : a })) },
    { weight: 1, arbitrary: fc.constant<Partial<Figure>>(whole) },
  );
  const currency = fc.constantFrom('GBP', 'GBP', 'USD');
  const document = fc.record({ kind: fc.constantFrom('interest_paid' as const, 'dividends_paid' as const, 'dividends_paid' as const), amount: fc.constantFrom(600, 900, 1300, 10_000), currency, isin: fc.constantFrom('US0000000002', 'DE0000000009', 'GB0000000009', 'INV202507009', ''), account: fc.constantFrom(undefined, undefined, 'platform', 'broker'), payer: fc.constantFrom('Example Alpha', 'Example Beta'), named: fc.boolean(), days }).map(
    (d) => (d.named ? fig : dated)(d.kind, d.amount, { currency: d.currency, payer: d.payer, label: d.kind === 'interest_paid' ? 'Interest' : `Dividend ${d.isin}`, ...(d.account ? { accountId: d.account } : {}), ...d.days }),
  );
  const payment = fc.record({ dollars: fc.boolean(), interest: fc.boolean(), date: fc.constantFrom('2025-04-06', '2025-07-01', '2025-12-31', '2026-04-05'), amount: fc.constantFrom(600, 900), isin: fc.constantFrom('US0000000002', 'GB0000000009') }).map((r) =>
    tx(r.dollars ? 'broker' : 'platform', r.date, r.amount, { currency: r.dollars ? 'USD' : 'GBP', category: 'investment-income', ...(r.interest ? { description: 'INTEREST ON CASH' } : { description: `Dividend · ${r.isin}`, raw: { Action: 'Dividend (Dividend)', ISIN: r.isin } }) }),
  );
  const given = fc.uniqueArray(fc.constantFrom('TR3:2', 'TR3:4', 'TR3:5', 'SA106:USA:B', 'SA106:USA:C', 'SA106:DEU:B'), { maxLength: 6 });

  it('no return is ready with a document to check, or money with no rate, that no box of its own has your figure for', async () => {
    await store.setAccounts([acct('platform', 'gia', 'GBP', { openedOn: ty.start }), acct('broker', 'gia', 'USD', { openedOn: ty.start })]);
    const seen = { held: 0, settled: 0, clear: 0 };
    fc.assert(
      fc.property(fc.array(document, { minLength: 1, maxLength: 3 }), fc.array(payment, { maxLength: 3 }), fc.boolean(), given, (figures, rows, hasRate, boxes) => {
        const entries: Record<string, ReturnEntry> = Object.fromEntries(boxes.map((k) => [k, mine(250)]));
        const s = scene({ figures, rows, fx: hasRate ? { USD: 0.75 } : {}, entries });
        const view = () => taxReturn(s, YEAR, undefined, NOW)!;
        for (let k = 0; k < 3; k++) for (const q of view().questions) if (q.state === 'unanswered') entries[q.key] = mine(q.choices ? q.choices[0]!.value : q.key.startsWith('q:exchange-rate'));
        const r = view();
        const [interest, dividends] = [interestOf(s, ty), dividendsOf(s, ty)];
        const open = [
          ...interest.unsure.map((u) => homeOf(u.figure)),
          // One passed over for its payments is wherever they are.
          ...dividends.unsure.flatMap((u) => dividends.held.get(u.figure)?.map(homeOfRow) ?? [homeOf(u.figure)]),
          ...interest.left.figures.map(homeOf),
          ...interest.left.rows.map(() => 'TR3:2'),
          // A statement whose payments say whose it is is theirs.
          ...dividends.left.figures.filter((f) => !dividends.held.has(f)).map(homeOf),
          ...dividends.left.rows.map(homeOfRow),
        ];
        const waiting = open.filter((k) => !boxes.includes(k as (typeof boxes)[number]));
        if (waiting.length) {
          seen.held++;
          expect(r.readiness.ready, `waiting for ${waiting.join(', ')}`).toBe(false);
        }
        if (r.readiness.ready) {
          seen[open.length ? 'settled' : 'clear']++;
          expect(r.pages.filter((p) => p.id !== 'TR2').flatMap((p) => p.boxes).filter((b) => b.state === 'check' || b.state === 'missing').map((b) => b.key)).toEqual([]);
        }
      }),
      { seed: 20261223, numRuns: 600 },
    );
    // Each outcome was tried, so none of this holds for want of a case.
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(20);
  });
});

it('any rate has a question that can be answered', async () => {
  await store.addTransactions([usd('dollars', '2025-07-01', 6_000_000, { category: 'interest' })], 'test');
  for (const r of [0.0000005, 0.00003, 1.1]) {
    await rate(r);
    const asked = () => ret().questions.find((q) => q.key.startsWith('q:exchange-rate'))!;
    expect(asked()).toMatchObject({ key: `q:exchange-rate:USD:${r}`, state: 'unanswered' });
    await put(asked().key, true);
    expect(asked().state).toBe('answered');
  }
});

it('Ask marks a figure as computed only by the name its value has', () => {
  const computed = (value: string, label: string, result: unknown) => markFigures([{ label, value, step: 1 }], [{ n: 1, at: '', why: '', tool: 'x', args: {}, ms: 0, said: '', resultText: `Result of step 1 (x):\n${JSON.stringify(result)}` }])[0]!.computed;
  const by = { by: 'category', total: 412.5, paid: 430, refunds: 17.5, groups: [{ label: 'Income tax', spent: 412.5 }], monthsComplete: 3 };
  const worth = { estate: { total: 700, assets: 1000, liabilities: -300 } };
  // A category called Income tax loses its mark to that strictness: it reads as income, which this is not.
  expect([computed('£412.50', 'Income tax', by), computed('£412.50', 'Wages', by), computed('£412.50', 'Up on last year', by), computed('£412.50', 'Spent, net of refunds', by)]).toEqual([false, false, false, true]);
  expect([computed('£1,000', 'Net worth', worth), computed('£700', 'Net worth', worth)]).toEqual([false, true]);
});

describe('a period statement that prints an ISIN still defers to its payment’s ISIN and tax', () => {
  it('keeps foreign tax credit relief when a sterling statement prints a US ISIN over one US payment', async () => {
    await store.setAccounts([acct('platform', 'gia', 'GBP', { openedOn: ty.start })]);
    await store.addTransactions(
      [tx('platform', '2025-07-01', 8500, { category: 'investment-income', description: 'Dividend · US0000000002', raw: { Action: 'Dividend (Dividend)', ISIN: 'US0000000002', 'Withholding tax': '1500', 'Currency (Withholding tax)': 'GBP', 'Exchange rate': '1' } })],
      'test',
    );
    await store.addFigures([fig('dividends_paid', 10_000, { currency: 'GBP', accountId: 'platform', label: 'Annual statement US0000000002', ...whole })], 'test');
    await answerAll();
    expect(box('SA106:USA:B')).toMatchObject({ state: 'records', value: 10_000 });
    expect(box('SA106:USA:C')).toMatchObject({ state: 'records', value: 1500 });
    expect(box('SA106:USA:E')).toMatchObject({ state: 'records', value: true });
    expect(ret().readiness.ready).toBe(true);
  });

  it('holds back a sterling statement printing a US ISIN over one unrated dollar payment with tax', async () => {
    await store.setAccounts([acct('broker', 'gia', 'USD', { openedOn: ty.start })]);
    await store.addTransactions([platformDividend('US0000000002', '2025-07-01', 8500, 1500)], 'test');
    await store.addFigures([fig('dividends_paid', 7500, { currency: 'GBP', accountId: 'broker', label: 'Annual statement US0000000002', ...whole })], 'test');
    await answerAll();
    expect(ret().readiness.ready).toBe(false);
    expect(box('SA106:USA:C')).toMatchObject({ state: 'check', check: expect.stringContaining('US$1,500.00') as string });
  });

  it('holds back a £10,000 statement printing a US ISIN when its payment is £400 GB (does not add up)', async () => {
    await store.setAccounts([acct('platform', 'gia', 'GBP', { openedOn: ty.start })]);
    await store.addTransactions(
      [tx('platform', '2025-07-01', 400, { category: 'investment-income', description: 'Dividend · GB0000000009', raw: { Action: 'Dividend (Dividend)', ISIN: 'GB0000000009', 'Withholding tax': '0', 'Currency (Withholding tax)': 'GBP', 'Exchange rate': '1' } })],
      'test',
    );
    await store.addFigures([fig('dividends_paid', 10_000, { currency: 'GBP', accountId: 'platform', label: 'Annual statement US0000000002', ...whole })], 'test');
    await answerAll();
    expect(ret().readiness.ready).toBe(false);
    expect(box('SA106:USA:B')).toBeUndefined();
    expect(box('TR3:4')).toMatchObject({ state: 'check', value: 10_000 });
  });

  it('puts a skipped unrated US-ISIN statement’s note on SA106:USA:B rather than TR3:4 when its payment has no ISIN', async () => {
    await store.setAccounts([acct('platform', 'gia', 'GBP', { openedOn: ty.start })]);
    await store.addTransactions([tx('platform', '2025-07-01', 600, { category: 'investment-income', description: 'DIVIDEND PAYMENT' })], 'test');
    await store.addFigures([fig('dividends_paid', 1000, { currency: 'USD', accountId: 'platform', label: 'Annual statement US0000000002', ...whole })], 'test');
    await answerAll();
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: 600, check: expect.stringContaining('US$1,000.00') as string });
    expect(box('TR3:4')).toMatchObject({ state: 'nil', value: null });
    await put('SA106:USA:B', 600);
    expect(ret().readiness.ready).toBe(true);
  });
});

describe('the tax taken off a platform’s dividends', () => {
  const paidIn = (amount: number, raw: Record<string, string>, description = 'Dividend (Dividend) · Example Widgets') => tx('platform', '2025-07-01', amount, { category: 'investment-income', description, raw: { ISIN: 'US0000000002', ...raw } });
  const trading212 = (amount: number, raw: Record<string, string>) => paidIn(amount, { Action: 'Dividend (Dividend)', ...raw });
  const freetrade = (amount: number, raw: Record<string, string>) => paidIn(amount, { Type: 'DIVIDEND', 'Account Currency': 'GBP', 'Total Amount': String(amount), ...raw }, 'Dividend · Example Widgets');
  /** Columns B and C of the Foreign page. */
  const columns = () => [box('SA106:USA:B')?.value, box('SA106:USA:C')?.value];

  // $1,000 less $150 is $850: £680 at $1.25 to the pound, printed as 0.80 or as 1.25.
  it.each(['0.80', '1.25'])('takes a rate printed as %s the way round that comes to the money', async (printed) => {
    await store.addTransactions([trading212(680, { 'No. of shares': '1000', 'Price / share': '1', 'Currency (Price / share)': 'USD', 'Withholding tax': '150', 'Currency (Withholding tax)': 'USD', 'Exchange rate': printed })], 'test');
    expect(columns()).toEqual([800, 120]);
  });

  it('reads tax in pence, and an amount with a comma in it', async () => {
    await store.addTransactions([trading212(8500, { 'Withholding tax': '150,000.00', 'Currency (Withholding tax)': 'GBX', 'Exchange rate': 'Not available' })], 'test');
    expect(columns()).toEqual([10_000, 1500]);
  });

  it('takes the rate for the day when the payment has none, and says so when there is none', async () => {
    await store.addTransactions([trading212(680, { 'Withholding tax': '150', 'Currency (Withholding tax)': 'USD', 'Exchange rate': 'Not available' })], 'test');
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: 680, check: expect.stringContaining('US$150.00') as string });
    await rate(0.8);
    expect(columns()).toEqual([800, 120]);
    expect(box('SA106:USA:B')?.check).toBeUndefined();
  });

  it('counts what Freetrade says was withheld, in the currency the money came in', async () => {
    // $1,000 less $150 is $850, paid in as £680.
    await store.addTransactions([freetrade(680, { 'Instrument Currency': 'USD', 'Dividend Gross Distribution Amount': '1000.00', 'Dividend Net Distribution Amount': '850.00', 'Dividend Withheld Tax Amount': '150.00' })], 'test');
    expect(columns()).toEqual([800, 120]);
  });

  /** One payment in pounds: the dividend before tax, and the tax. */
  const gross = (t: Transaction) => {
    const { pounds, taxPounds, taxLeft } = grossOf(store, t, store.account('platform')!);
    return { gross: pounds / 100, tax: taxPounds / 100, ...(taxLeft ? { taxLeft } : {}) };
  };

  // A share in euros, with tax withheld in dollars: the rate printed is the euro's, whichever way round.
  it.each(['0.9', '1.1111'])('never turns tax into pounds at the rate of a share in another currency (%s)', async (printed) => {
    const euros = (amount: number, units: string, tax: string) => trading212(amount, { 'No. of shares': units, 'Price / share': '1', 'Currency (Price / share)': 'EUR', 'Withholding tax': tax, 'Currency (Withholding tax)': 'USD', 'Exchange rate': printed });
    const one = euros(6.8, '10', '1.50');
    expect(gross(one)).toEqual({ gross: 6.8, tax: 0, taxLeft: { amount: 1.5, currency: 'USD' } });
    await store.addTransactions([euros(680, '1000', '150')], 'test');
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: 680, check: expect.stringContaining('US$150.00') as string });
    await rate(0.8);
    expect(gross(one)).toEqual({ gross: 8, tax: 1.2 });
    expect(columns()).toEqual([800, 120]);
    expect(box('SA106:USA:B')?.check).toBeUndefined();
  });

  // 30p withheld from £2.00.
  it.each([['GBp', '30'], ['GBX', '30'], ['GBx', '30'], ['GBP', '0.30']])('reads tax in %s as what it is, on either platform’s list', (currency, tax) => {
    expect(gross(freetrade(1.7, { 'Instrument Currency': currency, 'Dividend Withheld Tax Amount': tax }))).toEqual({ gross: 2, tax: 0.3 });
    expect(gross(trading212(1.7, { 'Withholding tax': tax, 'Currency (Withholding tax)': currency }))).toEqual({ gross: 2, tax: 0.3 });
    expect(gross(trading212(1.7, { [`Withholding tax (${currency})`]: tax }))).toEqual({ gross: 2, tax: 0.3 });
  });

  it.each([['$1.50', '8.50'], ['$1.50', '$8.50'], ['-$1.50', '$ 8.50'], ['€1.50', '€8.50'], ['£1.50', '8.50'], ['1.50', '8.50']])('reads Freetrade’s tax printed as %s, with %s left', (tax, left) => {
    expect(gross(freetrade(6.8, { 'Instrument Currency': 'USD', 'Dividend Net Distribution Amount': left, 'Dividend Withheld Tax Amount': tax }))).toEqual({ gross: 8, tax: 1.2 });
  });

  it('reads Trading 212’s amounts with a currency sign, and the rate the right way round by them', () => {
    expect(gross(trading212(6.8, { 'No. of shares': '10', 'Price / share': '$1.00', 'Currency (Price / share)': 'USD', 'Withholding tax': '$1.50', 'Currency (Withholding tax)': 'USD', 'Exchange rate': '1.25' }))).toEqual({ gross: 8, tax: 1.2 });
  });

  // As it was once kept, in dollars, and as it is kept in pounds.
  it.each([1.5, 1.2])('takes the tax from Freetrade’s own columns, once, with %s kept beside them', (kept) => {
    const row = freetrade(6.8, { 'Instrument Currency': 'USD', 'Dividend Net Distribution Amount': '8.50', 'Dividend Withheld Tax Amount': '1.50' });
    expect(gross({ ...row, attributes: { tradeType: 'dividend', taxWithheld: kept } })).toEqual({ gross: 8, tax: 1.2 });
  });

  /** The currencies a return asks you to check the exchange rate of. */
  const asked = () => ret().questions.flatMap((q) => (q.key.startsWith('q:exchange-rate') ? [q.key.split(':')[2]] : []));
  const noRate = (amount: number, tax: string, currency = 'USD') => trading212(amount, { 'Withholding tax': tax, 'Currency (Withholding tax)': currency, 'Exchange rate': 'Not available' });

  it.each([[490, '50', 530, 40], [400, '150', 520, 120]])('£%d with US$%s of tax and no rate for it is not known to be within £500', async (paid, tax, gross, inPounds) => {
    await store.addTransactions([noRate(paid, tax)], 'test');
    expect(box('TR3:6')).toBeUndefined();
    expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: paid, check: expect.stringContaining(`US$${tax}.00`) as string });
    expect(box('SA106:USA:C')).toMatchObject({ state: 'check', value: null, check: expect.stringContaining(`US$${tax}.00`) as string });
    expect(leftOut()).toEqual(['dividend-tax:USA']);
    // A nil is no answer to tax that was taken.
    expect(await send('SA106:USA:C', null)).toBe(400);
    await rate(0.8);
    // All of the tax, as this is of its rate: tests/foreign-tax-treaty.test.ts has what a treaty lets column C take.
    await put('q:treaty-rate:USA', 'all');
    expect(columns()).toEqual([gross, inPounds]);
    expect(leftOut()).toEqual([]);
  });

  it('is settled by your own figures in columns B and C', async () => {
    await store.addTransactions([noRate(490, '50')], 'test');
    await put('SA106:USA:C', 40);
    expect(leftOut()).toEqual([]);
    expect(ret().readiness.blockers.map((b) => b.key)).toContain('SA106:USA:B');
    await put('SA106:USA:B', 530);
    expect(ret().readiness.blockers.map((b) => b.key)).not.toContain('SA106:USA:B');
    expect(columns()).toEqual([530, 40]);
  });

  it('says tax with no rate beside box 4 when the company is a UK one', async () => {
    await store.addTransactions([noRate(400, '10'), { ...noRate(300, '150'), raw: { ...noRate(300, '150').raw, ISIN: 'GB0000000009' } }], 'test');
    expect(box('TR3:6')).toBeUndefined();
    expect(box('TR3:4')).toMatchObject({ state: 'check', value: 300, check: expect.stringContaining('US$150.00') as string });
    await rate(0.8);
    expect(box('TR3:4')).toMatchObject({ state: 'records', value: 420 });
    await put('SA106:USA:B', 408);
    await put('SA106:USA:C', 8);
    expect(asked()).toEqual(['USD']);
  });

  // 1.25 dollars to the pound: £120, never £187.50.
  it.each<Record<string, string>>([{}, { 'Currency (Price / share)': 'USD' }, { 'No. of shares': '1000', 'Currency (Price / share)': 'USD' }, { 'Price / share': '1', 'Currency (Price / share)': 'USD' }])('never takes a printed rate with nothing to say which way round it is (%j)', async (raw) => {
    const row = trading212(680, { 'Withholding tax': '150', 'Currency (Withholding tax)': 'USD', 'Exchange rate': '1.25', ...raw });
    expect(readTrade({ ...row, currency: 'GBP' })?.fxRate).toBeUndefined();
    expect(grossOf(store, row, store.account('platform')!).taxLeft).toEqual({ amount: 150, currency: 'USD' });
    await rate(0.8);
    // Nor one kept on the row before that was so.
    const kept = { side: 'dividend' as const, isin: 'US0000000002', priceCurrency: 'USD', fxRate: 1.25 };
    for (const t of [row, { ...row, trade: kept }]) expect(gross(t)).toEqual({ gross: 800, tax: 120 });
    await store.addTransactions([row], 'test');
    expect(columns()).toEqual([800, 120]);
  });

  describe('in a third currency, on an account with no rate', () => {
    const euros = () => usd('broker', '2025-07-01', 850, { category: 'investment-income', description: 'Dividend · Example Widgets', raw: { Action: 'Dividend (Dividend)', ISIN: 'US0000000002', 'Withholding tax': '150', 'Currency (Withholding tax)': 'EUR', 'Exchange rate': 'Not available' } });

    it('is in pounds when it has a rate itself, which is then to check', async () => {
      await store.addTransactions([euros()], 'test');
      await store.setSettings({ ...store.settings, fx: { EUR: 0.9 } });
      expect(leftOut()).toEqual(['dividends:USA']);
      expect(columns()).toEqual([null, 135]);
      expect(asked()).toEqual(['EUR']);
      await put('SA106:USA:C', 130);
      await put('SA106:USA:B', 800);
      expect(asked()).toEqual([]);
    });

    it('is left in its own currency when it has none', async () => {
      await store.addTransactions([euros()], 'test');
      expect(leftOut()).toEqual(['dividends:USA', 'dividend-tax:USA']);
      expect(box('SA106:USA:B')).toMatchObject({ state: 'check', value: null, check: expect.stringMatching(/US\$850\.00.*€150\.00/) as string });
      expect(box('SA106:USA:C')).toMatchObject({ state: 'check', value: null, check: '€150.00 in, broker: not in this box, as EUR has no exchange rate in Settings.' });
      expect(await send('SA106:USA:C', null)).toBe(400);
    });

    it('is your share of it on a joint account', async () => {
      await store.setAccounts([acct('broker', 'gia', 'USD', { ownershipShare: 0.5 })]);
      await store.addTransactions([euros()], 'test');
      await store.setSettings({ ...store.settings, fx: { EUR: 0.9 } });
      expect(columns()).toEqual([null, 67.5]);
    });
  });

  it('asks about the rate foreign tax was turned into pounds at, on an account in pounds', async () => {
    await rate(0.8);
    await store.addTransactions([noRate(680, '150')], 'test');
    expect(asked()).toEqual(['USD']);
    // Column B has the tax in it too, so each is settled by its own figure.
    await put('SA106:USA:C', 120);
    expect(asked()).toEqual(['USD']);
    await put('SA106:USA:B', 800);
    expect(asked()).toEqual([]);
  });

  it('asks about the published rate for the day the tax was taken', async () => {
    const points = [{ date: '2025-07-01', rate: 0.8 }, { date: '2025-08-01', rate: 0.5 }];
    await store.appendRecords('research', [ResearchSchema.parse({ id: `res_${hex()}`, kind: 'fx.rates', subject: { topic: 'fx:USD' }, asOf: '2026-01-01', sources: [{ title: 'Example published series' }], confidence: 'high', data: { base: 'USD', quote: 'GBP', points }, provenance: { setBy: 'agent' }, createdAt: stamp })], 'test');
    await store.addTransactions([noRate(680, '150')], 'test');
    expect(columns()).toEqual([800, 120]);
    expect(ret().questions.find((q) => q.key.startsWith('q:exchange-rate'))).toMatchObject({ help: expect.stringContaining('(0.8)') as string });
  });

  it('asks about no rate for tax in pounds, or at the payment’s own rate', async () => {
    await rate(0.8);
    await store.addTransactions([noRate(680, '150', 'GBP'), trading212(680, { 'No. of shares': '1000', 'Price / share': '1', 'Currency (Price / share)': 'USD', 'Withholding tax': '150', 'Currency (Withholding tax)': 'USD', 'Exchange rate': '0.8' })], 'test');
    await put('q:treaty-rate:USA', 'all');
    expect(columns()).toEqual([1630, 270]);
    expect(asked()).toEqual([]);
  });
});
