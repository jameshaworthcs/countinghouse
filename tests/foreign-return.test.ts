// What settles money in another currency on a Self Assessment return, and what does not (docs/FORMULAS.md
// §20, "Other currencies"): each thing by its own box or question only, never by a neighbour's; and Self
// Assessment prep, whose figures are the records' alone, by nothing on the return. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, dividendsOf, interestOf, otherIncomeOf } from '../src/server/analytics/allowances';
import { selfAssessment, selfAssessmentAlerts } from '../src/server/analytics/selfassessment';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { markFigures } from '../src/server/ask-figures';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';
import type { Account, Figure, Transaction } from '../src/shared/schema';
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
    await store.addTransactions([platformDividend('US0000000001', '2025-07-01', 850, 150), platformDividend('CA0000000001', '2025-08-01', 400), platformDividend('GB0000000001', '2025-09-01', 200)], 'test');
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
    await store.addTransactions([platformDividend('US0000000001', '2025-07-01', 900), platformDividend('CA0000000001', '2025-08-01', 400), platformDividend('GB0000000001', '2025-09-01', 200)], 'test');
    await put('SA106:USA:B', 670);
    await put('TR3:4', 148);
    expect(rateAsked()).toBe(true);
    await put('SA106:CAN:B', 296);
    expect(rateAsked()).toBe(false);
  });

  it('small foreign dividends are settled in TR 3 boxes 6 and 7, where they are', async () => {
    await rate(0.75);
    await store.addTransactions([platformDividend('US0000000001', '2025-07-01', 85, 15)], 'test');
    expect([box('TR3:6')!.value, box('TR3:7')!.value]).toEqual([63.75, 11.25]);
    await put('TR3:4', null);
    expect(rateAsked()).toBe(true);
    await put('TR3:6', 63);
    expect(rateAsked()).toBe(true);
    await put('TR3:7', 11);
    expect(rateAsked()).toBe(false);
  });

  it('a platform’s Foreign page row settles nothing of dividends in dollars paid elsewhere', async () => {
    await store.addTransactions([tx('platform', '2025-07-01', 600, { category: 'investment-income', description: 'Dividend · US0000000001', raw: { Action: 'Dividend (Dividend)', ISIN: 'US0000000001', 'Withholding tax': '0' } }), platformDividend('US0000000002', '2025-07-02', 20_000)], 'test');
    await put('SA106:USA:B', 590);
    expect(leftOut()).toEqual(['dividends']);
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
    // Box 26 has its own caution too: a platform works out gains on its own account only.
    expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['currency:gains:USD', 'SA108:26']);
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

  it('flags interest and dividend documents by their days, and counts them once there is a rate', async () => {
    await store.addFigures([dated('interest_paid', 333, { ...whole, payer: 'Example Bank US' }), dated('dividends_paid', 800, { date: '2025-10-01', payer: 'Example Holdings' }), dated('interest_paid', 4000, { date: '2026-04-06', payer: 'Example Bank US' })], 'test');
    expect(ret().readiness.blockers.filter((b) => b.key.startsWith('currency:')).map((b) => /US\$[\d,.]+/.exec(b.text)![0])).toEqual(['US$333.00', 'US$800.00']);
    expect(notices()).toEqual([['Income in USD not counted', true]]);
    await rate(0.75);
    expect([interestOf(store, ty).minor, dividendsOf(store, ty).minor]).toEqual([24_975, 60_000]);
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
