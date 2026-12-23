// A company's papers for its directors (docs/FORMULAS.md §22, "Dividends declared" and "Salary and
// dividends"; analytics/director-pack.ts): a dividend against the reserves on its day (CA 2006 s830), its
// vouchers and minutes, and the salary and dividend model, checked against sums worked by hand and as a
// property. Every name and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompanyDividendsResponse, DividendDocument, DividendView, LedgerPosting, SalaryDividendModel, SalaryDividendRow } from '../src/shared/api';
import { boardMinutes, dividendReserves, dividendVouchers, dividendViews, documentHtml, documentText, salaryDividendModel } from '../src/server/analytics/director-pack';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { transactionId } from '../src/server/ids';
import { dividendProblems } from '../src/shared/company-books';
import { SALARY_DIVIDEND_LABEL } from '../src/shared/disclaimers';
import { toMinor } from '../src/shared/money';
import { SalaryDividendInputSchema, type Account, type Company, type CompanyDividend, type SalaryDividendInput, type Transaction } from '../src/shared/schema';
import { directorNiLimitsFor, employerNiFor, taxYear } from '../src/shared/uk';

const posting = (date: string, ledger: string, amount: number, id: string): LedgerPosting => ({ id: `row:${id}:${ledger}`, date, ledger, amount, source: { kind: 'row', id }, memo: '' });
/** £5,000 of profit by March 2025, £1,000 more in June. */
const PROFIT = [posting('2025-03-01', 'turnover', -500_000, 'tx_1'), posting('2025-06-01', 'turnover', -100_000, 'tx_2')];
const dividend = (extra: Partial<CompanyDividend> = {}): CompanyDividend => ({ id: 'div_000000000001', declaredOn: '2025-04-10', shareClass: 'Ordinary', sharesHeld: 100, ratePerShare: 30, totalAmount: 3_000, shareholders: [{ name: 'Jo Example', shares: 75, amount: 2_250 }, { name: 'Sam Example', shares: 25, amount: 750 }], directorName: 'Jo Example', interimOrFinal: 'interim', ...extra });

describe('a dividend against the reserves on its day', () => {
  it('is covered by the profit the books show then, and no later profit', () => {
    const d = dividend();
    expect(dividendReserves(d, [d], PROFIT)).toEqual({ on: '2025-04-10', available: 500_000, committed: 0, after: 200_000, sufficient: true });
    const big = dividend({ totalAmount: 5_500, ratePerShare: 55 });
    const r = dividendReserves(big, [big], PROFIT);
    expect(r).toMatchObject({ available: 500_000, after: -50_000, sufficient: false });
    expect(r.warning).toMatch(/only £5,000\.00 available.*£500\.00 less.*s830.*unlawful.*s847/);
    const later = dividend({ totalAmount: 5_500, ratePerShare: 55, declaredOn: '2025-06-02' });
    expect(dividendReserves(later, [later], PROFIT).sufficient).toBe(true);
    // To the penny: exactly what there is may be paid.
    const all = dividend({ totalAmount: 5_000, ratePerShare: 50 });
    expect(dividendReserves(all, [all], PROFIT)).toMatchObject({ after: 0, sufficient: true });
  });
  it('is measured before itself, and after those declared before it whether or not they are paid', () => {
    const first = dividend({ id: 'div_00000000000a', declaredOn: '2025-03-20', totalAmount: 1_500, ratePerShare: 15 });
    const second = dividend();
    // Neither paid: £1,500 is spoken for.
    expect(dividendReserves(second, [second, first], PROFIT)).toMatchObject({ available: 350_000, committed: 150_000, after: 50_000 });
    // Both paid, the second on its own day: the same.
    const paid = [...PROFIT, posting('2025-03-25', 'dividends', 150_000, 'tx_3'), posting('2025-04-10', 'dividends', 300_000, 'tx_4')];
    expect(dividendReserves(second, [first, second], paid)).toMatchObject({ available: 350_000, committed: 0, after: 50_000 });
    expect(dividendViews({ books: { dividends: [first, second] } as Company['books'] }, paid).map((d) => [d.id, d.paid])).toEqual([['div_000000000001', { amount: 3_000, on: '2025-04-10' }], ['div_00000000000a', { amount: 1_500, on: '2025-03-25' }]]);
  });
  it('is paid by the rows it names, and otherwise by the first payment of its amount from then on', () => {
    const paid = [...PROFIT, posting('2025-04-20', 'dividends', 100_000, 'tx_5'), posting('2025-05-20', 'dividends', 200_000, 'tx_6')];
    const named = dividend({ transactionIds: ['tx_5', 'tx_6'] });
    expect(dividendViews({ books: { dividends: [named] } as Company['books'] }, paid)[0]!.paid).toEqual({ amount: 3_000, on: '2025-05-20' });
    expect(dividendViews({ books: { dividends: [dividend()] } as Company['books'] }, paid)[0]!.paid).toEqual({ amount: 0 });
  });
  it('says there are no profits when there are losses', () => {
    const d = dividend();
    expect(dividendReserves(d, [d], [posting('2025-01-01', 'rent', 20_000, 'tx_1')]).warning).toMatch(/no profits available/);
  });
});

describe('what a dividend must say', () => {
  const b = { incorporatedOn: '2024-01-01' };
  it('adds up: shares, amounts, the rate a share and the days', () => {
    expect(dividendProblems(dividend(), b)).toEqual([]);
    expect(dividendProblems(dividend({ totalAmount: 3_001 }), b)[0]).toMatch(/add up to £3,000\.00, not £3,001\.00/);
    expect(dividendProblems(dividend({ sharesHeld: 90 }), b)[0]).toMatch(/hold 100 shares/);
    expect(dividendProblems(dividend({ shareholders: [{ name: 'Jo Example', shares: 75, amount: 2_000 }, { name: 'Sam Example', shares: 25, amount: 1_000 }] }), b)[0]).toMatch(/every share of a class carries the same dividend/);
    expect(dividendProblems(dividend({ paidOn: '2025-04-09' }), b)[0]).toMatch(/before it is declared/);
    expect(dividendProblems(dividend({ declaredOn: '2023-12-31' }), b)[0]).toMatch(/before the company was incorporated/);
    // £100 over 3 shares: a third of a penny out for one of them is no matter.
    expect(dividendProblems(dividend({ sharesHeld: 3, ratePerShare: 33.33333, totalAmount: 100, shareholders: [{ name: 'A', shares: 1, amount: 33.33 }, { name: 'B', shares: 1, amount: 33.33 }, { name: 'C', shares: 1, amount: 33.34 }] }), b)).toEqual([]);
  });
});

describe('its papers', () => {
  const company = { name: 'Example Studio Ltd', number: '12345678' };
  const d = dividend({ paidOn: '2025-04-12', meetingLocation: 'the registered office', note: 'The bank mandate was reviewed.' });
  const covered = dividendReserves(d, [d], PROFIT);
  it('a voucher for each shareholder', () => {
    const v = dividendVouchers(company, d, covered);
    expect(v.pages).toHaveLength(2);
    expect(Object.fromEntries(v.pages[0]!.rows)).toEqual({ Company: 'Example Studio Ltd (registered number 12345678)', 'Voucher number': '000000000001-1', Dividend: 'Interim dividend on its Ordinary shares', 'Declared on': '10 April 2025', 'Paid on': '12 April 2025', Shareholder: 'Jo Example', 'Shares held': '75 Ordinary', 'Dividend per share': '£30.00', 'Dividend payable': '£2,250.00' });
    expect(v.pages[1]!.rows).toContainEqual(['Shareholder', 'Sam Example']);
    expect(v.warning).toBeUndefined();
    expect(Object.fromEntries(dividendVouchers(company, dividend({ ratePerShare: 0.00125 }), covered).pages[0]!.rows)['Dividend per share']).toBe('£0.00125');
  });
  it('minutes that say the board was satisfied of the reserves only when the books show them (s830)', () => {
    const m = boardMinutes(company, d, covered);
    const words = m.pages[0]!.paragraphs.join('\n');
    expect(words).toContain('profits available for distribution of £5,000.00');
    expect(words).toContain('section 830 of the Companies Act 2006, the board was satisfied');
    expect(words).toContain('resolved to pay an interim dividend of £30.00 a share on the 100 Ordinary shares, £3,000.00 in all, to be paid on 12 April 2025');
    expect(words).toContain('The bank mandate was reviewed.');
    const short = dividend({ totalAmount: 5_500, ratePerShare: 55, shareholders: [{ name: 'Jo Example', shares: 100, amount: 5_500 }] });
    const not = boardMinutes(company, short, dividendReserves(short, [short], PROFIT));
    expect(not.warning).toMatch(/unlawful/);
    expect(not.pages[0]!.paragraphs.join('\n')).not.toContain('was satisfied');
    expect(not.pages[0]!.paragraphs.join('\n')).toMatch(/to settle this before the dividend is paid/);
  });
  it('a final dividend is recommended to the members, who declare it', () => {
    expect(boardMinutes(company, dividend({ interimOrFinal: 'final' }), covered).pages[0]!.paragraphs.join('\n')).toContain('resolved to recommend to the members that they declare a final dividend');
  });
  it('as text and as a page to print, the same every time, with nothing in a name read as markup', () => {
    const v = dividendVouchers({ name: 'Ember & <Ash> Ltd' }, dividend({ shareholders: [{ name: '<img src=x onerror=alert(1)>', shares: 100, amount: 3_000 }] }), covered);
    const html = documentHtml(v);
    expect(html).toBe(documentHtml(v));
    expect(html).toContain('Ember &amp; &lt;Ash&gt; Ltd');
    expect(html).not.toMatch(/<img|<script|https?:/);
    const text = documentText(boardMinutes(company, d, covered));
    expect(text).toContain('MINUTES OF A MEETING OF THE BOARD OF DIRECTORS');
    expect(text.trim().endsWith('(Companies Act 2006 s830).')).toBe(true);
    const warned = dividend({ totalAmount: 5_500, ratePerShare: 55, shareholders: [{ name: 'Jo Example', shares: 100, amount: 5_500 }] });
    const w = dividendVouchers(company, warned, dividendReserves(warned, [warned], PROFIT));
    expect(documentHtml(w)).toContain('<strong>Warning.</strong>');
    expect(documentText(w)).toMatch(/^WARNING: /);
  });
});

describe('employer’s National Insurance (GOV.UK, rates and thresholds for employers)', () => {
  it('by tax year: 13.8% over £9,100 in 2024/25, 15% over £5,000 from 2025/26 to 2027/28, and none not checked', () => {
    expect(employerNiFor(taxYear(2024))).toMatchObject({ secondaryThreshold: 9_100, rate: 0.138, employmentAllowance: 5_000, allowanceLiabilityLimit: 100_000 });
    for (const y of [2025, 2026, 2027]) expect(employerNiFor(taxYear(y))).toMatchObject({ secondaryThreshold: 5_000, rate: 0.15, employmentAllowance: 10_500, allowanceLiabilityLimit: null });
    expect(employerNiFor(taxYear(2023))).toBeUndefined();
    expect(employerNiFor(taxYear(2028))).toBeUndefined();
    expect(directorNiLimitsFor(taxYear(2026))).toMatchObject({ primaryThreshold: 12_570, upperEarningsLimit: 50_270 });
  });
});

describe('the salary and dividend model', () => {
  const input = (extra: Partial<SalaryDividendInput> = {}): SalaryDividendInput => SalaryDividendInputSchema.parse({ companyProfitBeforeSalary: 50_000, taxYear: '2026/27', directorSalary: 12_570, ...extra });
  const model = (extra: Partial<SalaryDividendInput> = {}) => {
    const m = salaryDividendModel(input(extra));
    if ('problem' in m) throw new Error(m.problem);
    return m;
  };

  it('worked by hand for 2026/27: £50,000 of profit, a salary of £12,570, the rest as dividends', () => {
    // Employer NI (12,570 − 5,000) × 15% = 1,135.50. Taxable 36,294.50, at 19% on £36,294 = 6,895.86.
    // Dividend 29,398.64: £500 at nothing, 28,898.64 at 10.75% = 3,106.60.
    expect(model().result).toMatchObject({ employerNi: 1_135.5, employmentAllowance: 0, taxableProfit: 36_294.5, corporationTax: 6_895.86, availableForDividend: 29_398.64, dividend: 29_398.64, retained: 0, employeeNi: 0, incomeTax: 3_106.6, dividendTax: 3_106.6, totalTax: 11_137.96, takeHome: 38_862.04, effectiveRate: 22.28 });
  });
  it('takes each year’s own rates: dividends 2 points less in 2025/26, employer’s NI at 13.8% over £9,100 in 2024/25', () => {
    expect(model({ taxYear: '2025/26' }).result).toMatchObject({ employerNi: 1_135.5, incomeTax: 2_528.63 });
    // (12,570 − 9,100) × 13.8% = 478.86.
    expect(model({ taxYear: '2024/25' }).result.employerNi).toBe(478.86);
    expect(model().rates).toMatchObject({ dividendRates: { basic: 0.1075, higher: 0.3575, additional: 0.3935 } });
  });
  it('works a higher salary through both National Insurances and the bands, and marginal relief', () => {
    // Profit 150,000, salary 60,000: employer NI 55,000 × 15% = 8,250; taxable 81,750.
    // CT 81,750 × 25% − 3/200 × (250,000 − 81,750) = 20,437.50 − 2,523.75 = 17,913.75.
    // Employee NI 37,700 × 8% + 9,730 × 2% = 3,016 + 194.60 = 3,210.60. No dividend: income tax 7,540 + 9,730 × 40% = 11,432.
    expect(model({ companyProfitBeforeSalary: 150_000, directorSalary: 60_000, dividendDrawn: 0 }).result).toMatchObject({ employerNi: 8_250, taxableProfit: 81_750, corporationTax: 17_913.75, marginalRelief: 2_523.75, employeeNi: 3_210.6, incomeTax: 11_432, dividend: 0, retained: 63_836.25, takeHome: 45_357.4 });
    // One associated company halves the limits: 81,750 is over £25,000 and under £125,000.
    expect(model({ companyProfitBeforeSalary: 150_000, directorSalary: 60_000, dividendDrawn: 0, associatedCompanies: 1 }).result.marginalRelief).toBe(648.75);
  });
  it('sets the Employment Allowance against the employer’s National Insurance, never beyond it', () => {
    expect(model({ employmentAllowanceEligible: true }).result).toMatchObject({ employerNi: 1_135.5, employmentAllowance: 1_135.5, taxableProfit: 37_430 });
    // (100,000 − 5,000) × 15% = 14,250, less £10,500.
    expect(model({ companyProfitBeforeSalary: 200_000, directorSalary: 100_000, employmentAllowanceEligible: true }).result).toMatchObject({ employerNi: 14_250, employmentAllowance: 10_500, taxableProfit: 96_250 });
  });
  it('says who cannot claim it: a liability of £100,000 or more the year before, for 2024/25 alone', () => {
    const said = (taxYear: string) => model({ taxYear, employmentAllowanceEligible: true }).assumptions.find((a) => a.startsWith('The Employment Allowance'))!;
    expect(said('2024/25')).toContain('was £100,000 or more the year before');
    expect(said('2025/26')).toContain('only director is its only employee');
    expect(said('2025/26')).not.toContain('the year before');
  });
  it('leaves out a halfpenny or less of National Insurance (SI 2001/1004 reg 12)', () => {
    // 10p at 15% is 1.5p: a penny. 11p is 1.65p: 2p.
    expect(model({ directorSalary: 5_000.1 }).result.employerNi).toBe(0.01);
    expect(model({ directorSalary: 5_000.11 }).result.employerNi).toBe(0.02);
  });
  it('charges only what the salary and dividend add to the tax on your other income', () => {
    const alone = model({ directorSalary: 0, dividendDrawn: 0, otherPersonalIncome: 80_000 }).result;
    expect(alone).toMatchObject({ incomeTax: 0, takeHome: 0 });
    // All in the higher rate: £500 free, 9,500 × 35.75%.
    expect(model({ directorSalary: 0, dividendDrawn: 10_000, otherPersonalIncome: 80_000 }).result).toMatchObject({ incomeTax: 3_396.25, takeHome: 6_603.75 });
  });
  it('works out a student loan as Self Assessment does, apart from the tax', () => {
    // 41,968.64 − 29,385 = 12,583.64 at 9%, whole pounds down.
    const r = model({ studentLoanPlan: 'plan2' }).result;
    expect(r).toMatchObject({ studentLoan: 1_132, takeHome: 37_730.04, totalTax: 11_137.96 });
    // Scottish rates are for the salary, not the dividends.
    expect(model({ scottish: true, companyProfitBeforeSalary: 150_000, directorSalary: 60_000, dividendDrawn: 0 }).result.incomeTax).toBeGreaterThan(11_432);
    expect(model({ scottish: true }).result.incomeTax).toBe(3_106.6);
  });
  it('compares no salary, the secondary threshold and the personal allowance with yours, in order', () => {
    const m = model({ directorSalary: 30_000 });
    expect(m.comparison.map((r) => [r.salary, Boolean(r.yours)])).toEqual([[0, false], [5_000, false], [12_570, false], [30_000, true]]);
    expect(m.comparison.find((r) => r.salary === 5_000)).toMatchObject({ employerNi: 0, employeeNi: 0 });
    // A salary that is one of them is not listed twice.
    expect(model().comparison.map((r) => [r.salary, Boolean(r.yours)])).toEqual([[0, false], [5_000, false], [12_570, true]]);
    expect(model({ taxYear: '2024/25' }).comparison.map((r) => r.salary)).toEqual([0, 9_100, 12_570]);
    expect(m.label).toBe('arithmetic on your inputs, not tax advice');
    expect(SALARY_DIVIDEND_LABEL).toBe(m.label);
  });
  it('says when the dividend asked for is more than there is, and when the salary makes a loss', () => {
    expect(model({ dividendDrawn: 40_000 }).result).toMatchObject({ dividend: 29_398.64, dividendCapped: true });
    expect(model({ companyProfitBeforeSalary: 10_000 }).result).toMatchObject({ loss: true, corporationTax: 0, dividend: 0, retained: -3_705.5 });
  });
  it('refuses a year whose rates are not covered', () => {
    for (const taxYear of ['2023/24', '2028/29', '2026/28']) expect(salaryDividendModel(input({ taxYear }))).toEqual({ problem: expect.stringMatching(/2024\/25 to 2027\/28/) as string });
  });

  it('as a property: every pound of profit is taken home, taxed, repaid on a loan, in the pension or left in the company', () => {
    const pounds = (max: number) => fc.integer({ min: 0, max: max * 100 }).map((p) => p / 100);
    const drawn = fc.record({
      companyProfitBeforeSalary: pounds(400_000),
      taxYear: fc.constantFrom('2024/25', '2025/26', '2026/27', '2027/28'),
      directorSalary: pounds(150_000),
      dividendDrawn: fc.option(pounds(300_000), { nil: undefined }),
      otherPersonalIncome: pounds(150_000),
      scottish: fc.boolean(),
      studentLoanPlan: fc.option(fc.constantFrom('plan1' as const, 'plan2' as const, 'plan4' as const, 'postgraduate' as const), { nil: undefined }),
      employmentAllowanceEligible: fc.boolean(),
      employerPensionContribution: pounds(60_000),
      associatedCompanies: fc.integer({ min: 0, max: 3 }),
    });
    const balances = (r: SalaryDividendRow, profit: number) => expect(toMinor(r.takeHome) + toMinor(r.totalTax) + toMinor(r.studentLoan) + toMinor(r.employerPension) + toMinor(r.retained)).toBe(toMinor(profit));
    fc.assert(
      fc.property(drawn, (d) => {
        const { dividendDrawn, studentLoanPlan, ...rest } = d;
        const m = model({ ...rest, ...(dividendDrawn === undefined ? {} : { dividendDrawn }), ...(studentLoanPlan === undefined ? {} : { studentLoanPlan }) });
        for (const r of m.comparison) {
          balances(r, d.companyProfitBeforeSalary);
          expect(r.employmentAllowance).toBeLessThanOrEqual(r.employerNi);
          expect(r.dividend).toBeLessThanOrEqual(r.availableForDividend);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('takes its typed inputs and nothing else: a record passed in is refused', () => {
    for (const extra of [{ store: {} }, { companyId: 'example-studio' }, { profile: { name: 'Jo Example' } }, { employmentId: 'job' }]) expect(SalaryDividendInputSchema.safeParse({ companyProfitBeforeSalary: 1, taxYear: '2026/27', directorSalary: 0, ...extra }).success).toBe(false);
    expect(SalaryDividendInputSchema.safeParse({ companyProfitBeforeSalary: -1, taxYear: '2026/27', directorSalary: 0 }).success).toBe(false);
  });
});

// ─── Through the app ─────────────────────────────────────────────────────────────────────────────────

describe('through the app', () => {
  const stamp = '2024-01-01T00:00:00+00:00';
  let app: App;
  let dir: string;
  const headers = { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' };
  const call = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) => app.app.request(`http://localhost${url}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const url = '/api/company-books/example-studio/dividends';
  const row = (accountId: string, date: string, amount: number, description: string, books?: Transaction['books']): Transaction => ({ id: transactionId(accountId, date, amount, description, 0), accountId, date, amount, currency: 'GBP', description, source: {}, createdAt: stamp, ...(books ? { books } : {}) });
  const PAID = row('studio-bank', '2025-04-12', -3_000, 'DIVIDEND', { ledger: 'dividends', setBy: 'user' });
  const MINE = row('current', '2025-04-12', 2_250, 'EXAMPLE STUDIO DIVIDEND');
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-pack-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
    const acct = (id: string, extra: Partial<Account> = {}): Account => ({ id, name: id, type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
    await app.ctx.store.setCompanies([{ id: 'example-studio', name: 'Example Studio Ltd', number: '12345678', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, books: { incorporatedOn: '2024-01-01', periods: [], ctPeriods: [], filings: [], setBy: 'owner', updatedAt: stamp } }]);
    await app.ctx.store.setAccounts([acct('current'), acct('studio-bank', { companyId: 'example-studio', includeInNetWorth: false })]);
    await app.ctx.store.addTransactions([row('studio-bank', '2025-03-01', 5_000, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', setBy: 'user' }), PAID, MINE], 'test');
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { id: _i, ...input } = dividend({ paidOn: '2025-04-12' });

  it('records a dividend, gives its papers, changes it and takes it away', async () => {
    const made = await call('POST', url, { ...input, transactionIds: [PAID.id] });
    expect(made.status).toBe(201);
    const d = (await made.json()) as DividendView;
    expect(d.id).toMatch(/^div_[0-9a-f]{12}$/);
    expect(d).toMatchObject({ reserves: { available: 500_000, after: 200_000, sufficient: true }, paid: { amount: 3_000 } });
    const list = (await (await call('GET', url)).json()) as CompanyDividendsResponse;
    expect(list).toMatchObject({ availableToday: 200_000, dividends: [{ id: d.id }] });
    expect(((await (await call('GET', `${url}/${d.id}/voucher`)).json()) as DividendDocument).pages).toHaveLength(2);
    const html = await call('GET', `${url}/${d.id}/voucher?format=html`);
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await html.text()).toContain('Dividend voucher');
    const minutes = await call('GET', `${url}/${d.id}/minutes?format=text`);
    expect(minutes.headers.get('content-disposition')).toBe('attachment; filename="board-minutes-example-studio-2025-04-10.txt"');
    expect(await minutes.text()).toContain('section 830');
    // Saving the books' settings keeps it.
    expect((await call('PUT', '/api/companies/example-studio/books', { books: { incorporatedOn: '2024-01-01', periods: [], ctPeriods: [] } })).status).toBe(200);
    expect(app.ctx.store.company('example-studio')!.books!.dividends).toHaveLength(1);
    expect(await (await call('PUT', `${url}/${d.id}`, { ...input, declaredOn: '2025-04-11' })).json()).toMatchObject({ id: d.id, declaredOn: '2025-04-11' });
    expect((await call('DELETE', `${url}/${d.id}`)).status).toBe(200);
    expect(app.ctx.store.company('example-studio')!.books!.dividends).toBeUndefined();
    expect((await call('GET', `${url}/${d.id}`)).status).toBe(404);
  });
  it('records one the reserves do not cover, with the warning, and refuses one that does not add up or names a row of yours', async () => {
    const big = await call('POST', url, { ...input, totalAmount: 6_000, ratePerShare: 60, shareholders: [{ name: 'Jo Example', shares: 100, amount: 6_000 }] });
    expect(big.status).toBe(201);
    const d = (await big.json()) as DividendView;
    expect(d.reserves).toMatchObject({ sufficient: false, warning: expect.stringMatching(/unlawful/) as string });
    await call('DELETE', `${url}/${d.id}`);
    expect((await call('POST', url, { ...input, totalAmount: 1 })).status).toBe(422);
    const mine = await call('POST', url, { ...input, transactionIds: [MINE.id] });
    expect(mine.status).toBe(422);
    expect(((await mine.json()) as { error: string }).error).toMatch(/not a row of Example Studio Ltd’s own accounts/);
    const { token } = await app.ctx.tokens.create({ name: 'Reader', scopes: ['records'], days: 7 });
    expect((await call('POST', url, input, { authorization: `Bearer ${token}` })).status).toBe(403);
  });
  it('the model reads the body and nothing of yours or the company’s', async () => {
    const at = '/api/company-books/example-studio/salary-dividend-model';
    const body = { companyProfitBeforeSalary: 50_000, taxYear: '2026/27', directorSalary: 12_570 };
    const before = (await (await call('POST', at, body)).json()) as SalaryDividendModel;
    expect(before.result.takeHome).toBe(38_862.04);
    await app.ctx.store.setProfile({ ...app.ctx.store.profile, name: 'Jo Example', dateOfBirth: '1990-05-14' });
    await app.ctx.store.addTransactions([row('current', '2026-05-01', 9_999, 'EXAMPLE EMPLOYER SALARY')], 'test');
    expect(await (await call('POST', at, body)).json()).toEqual(before);
    expect((await call('POST', at, { ...body, employmentId: 'job' })).status).toBe(400);
    expect((await call('POST', at, { ...body, taxYear: '2022/23' })).status).toBe(422);
  });
});
