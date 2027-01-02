// A company's Corporation Tax computation from its books (docs/FORMULAS.md §22, "Corporation Tax";
// analytics/corporation-tax.ts, shared/corporation-tax.ts, shared/ct600.ts): the tax by financial year
// with marginal relief (HMRC's own worked examples), writing-down allowances at a hybrid rate, the
// accounts' profit shared out by days, adjustments, pre-trading expenditure and plant, capital
// allowances (the annual investment allowance, full expensing and its balancing charge, connected
// persons, small pools), losses and non-trading deficits carried forward, the CT600's boxes, readiness
// and the CSV. Pure functions over an in-memory source, and properties. Every name and figure is invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CompanyCtResponse, CtComputationView } from '../src/shared/api';
import { BalanceEngine, type BalanceSource } from '../src/server/analytics/balances';
import { companyCorporationTax, ctComputationCsv, loanIncome } from '../src/server/analytics/corporation-tax';
import { companyLedger, type LedgerSource } from '../src/server/analytics/ledger';
import { transactionId } from '../src/server/ids';
import { daysInFinancialYear, fyParts, taxOnProfits, wdaRateHundredths, writingDown } from '../src/shared/corporation-tax';
import { CT600_BOXES, profitBoxes } from '../src/shared/ct600';
import { CT_DISCLAIMER } from '../src/shared/disclaimers';
import { addDays } from '../src/shared/dates';
import { mulDivRound } from '../src/shared/money';
import { assetTaxProblems, codingProblems } from '../src/shared/ledger';
import { booksProblems } from '../src/shared/company-books';
import { SettingsSchema, type Account, type BalanceSnapshot, type BooksCoding, type Company, type Journal, type Transaction } from '../src/shared/schema';
import { WDA_RATES } from '../src/shared/uk';

const stamp = '2024-01-01T00:00:00+00:00';
const CO = 'example-loom';
const acct = (id: string, name: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
let n = 0;
const tx = (accountId: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({ id: transactionId(accountId, date, amount, description, n++), accountId, date, amount, currency: 'GBP', description, source: {}, createdAt: stamp, ...extra });
type Books = NonNullable<Company['books']>;
/** Incorporated on 1 January 2024, its year to 31 December, trading from the start, not registered for VAT. */
const booksOf = (extra: Partial<Books> = {}): Books => ({ incorporatedOn: '2024-01-01', accountingReferenceDate: '12-31', periods: [], ctPeriods: [], filings: [], setBy: 'owner', updatedAt: stamp, tradeStartedOn: '2024-01-01', withinChargeFrom: '2024-01-01', policies: [{ class: 'computer', months: 36 }], ...extra });
const companyOf = (books: Partial<Books> = {}): Company => ({ id: CO, name: 'Example Loom Ltd', number: '01234567', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, books: booksOf(books) });
const coded = (ledger: string, extra: Partial<BooksCoding> = {}): BooksCoding => ({ ledger, setBy: 'user', ...extra });
const ACCOUNTS: Account[] = [acct('current', 'Everyday', 'current'), acct('loom-bank', 'Loom Account', 'current', { companyId: CO, includeInNetWorth: false })];
const bank = (date: string, amount: number, description: string, books?: BooksCoding) => tx('loom-bank', date, amount, description, books ? { books } : {});

function memory(rows: Transaction[], company: Company, journals: Journal[] = []): LedgerSource {
  const sorted = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const byId = new Map(sorted.map((t) => [t.id, t]));
  const companyOfAccount = (id: string) => ACCOUNTS.find((a) => a.id === id)?.companyId;
  return {
    balances: () => [],
    transactions: (accountId?: string) => (accountId ? sorted.filter((t) => t.accountId === accountId) : sorted.filter((t) => !companyOfAccount(t.accountId))),
    transaction: (id) => byId.get(id),
    account: (id) => ACCOUNTS.find((a) => a.id === id),
    company: (id) => (id === CO ? company : undefined),
    companyAccounts: (id) => ACCOUNTS.filter((a) => a.companyId === id),
    companyTransactions: (id) => sorted.filter((t) => companyOfAccount(t.accountId) === id),
    companyJournals: (id) => journals.filter((j) => j.companyId === id),
    bookRules: () => [],
  };
}

/** The company's balance engine, with a statement balance at each day given (the books' own balance then, opening balance included), so its accounts reconcile. */
function engineOf(src: LedgerSource, days: string[], opening = 0): BalanceEngine {
  const rows = src.companyTransactions(CO);
  const snaps: BalanceSnapshot[] = days.map((d, i) => ({ id: `bal_${i.toString(16).padStart(16, '0')}`, accountId: 'loom-bank', date: d, balance: Math.round((opening + rows.filter((t) => t.date <= d).reduce((x, t) => x + t.amount, 0)) * 100) / 100, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp }));
  const source: BalanceSource = { accounts: src.companyAccounts(CO), settings: SettingsSchema.parse({}), transactions: (id?: string) => (id ? rows.filter((t) => t.accountId === id) : rows), balances: (id?: string) => snaps.filter((b) => !id || b.accountId === id) };
  return new BalanceEngine(source);
}

function ct(rows: Transaction[], books: Partial<Books>, opts: { today?: string; period?: string; journals?: Journal[]; statements?: string[]; opening?: number } = {}): CompanyCtResponse {
  const company = companyOf(books);
  const src = memory(rows, company, opts.journals);
  const today = opts.today ?? '2026-06-30';
  return companyCorporationTax({ src, company, engine: engineOf(src, opts.statements ?? ['2024-06-30', '2024-12-31', '2025-12-31', '2026-06-29'], opts.opening), today, period: opts.period })!;
}
const boxes = (v: CtComputationView) => Object.fromEntries(v.boxes.map((b) => [b.box, b.value]));
const kinds = (v: CtComputationView) => v.checks.map((c) => c.kind);

describe('the tax by financial year', () => {
  it('splits a period at 1 April by days', () => {
    expect(fyParts('2024-01-01', '2024-12-31')).toEqual([
      { fy: 2023, start: '2024-01-01', end: '2024-03-31', days: 91 },
      { fy: 2024, start: '2024-04-01', end: '2024-12-31', days: 275 },
    ]);
    expect(daysInFinancialYear(2023)).toBe(366);
    expect(daysInFinancialYear(2024)).toBe(365);
  });

  it('follows HMRC’s example of a period straddling 1 April 2023, where the limits change (CTM03955)', () => {
    // AP to 31 December 2023, profits £175,000, two associated companies: FY 2022 at 19% on 90/365, FY 2023
    // on 275/365 against limits of £50,000 and £250,000 × 275/366 ÷ 3, above the upper: the main rate.
    const t = taxOnProfits({ start: '2023-01-01', end: '2023-12-31', profit: 175_000, associated: 2, closeInvestmentHolding: false });
    expect(t.parts.map((p) => [p.fy, p.profit, p.rate, p.band, p.tax])).toEqual([
      [2022, 43_151, 19, 'single', 819_869],
      [2023, 131_849, 25, 'main', 3_296_225],
    ]);
    expect(t.parts[1]).toMatchObject({ lower: 1_252_277, upper: 6_261_384 });
    expect(t.parts.reduce((x, p) => x + p.net, 0)).toBe(4_116_094);
  });

  it('gives marginal relief on a short period, the limits reduced by the days of each financial year (CTM03930 by days, CTM03955’s year days)', () => {
    // 1 January to 30 September 2024: 91 days of FY 2023 (366 days) and 183 of FY 2024 (365), profits
    // £55,000: U = 250,000 × (91/366 + 183/365) = £187,500.94; relief 3/200 × (187,500.94 − 55,000) =
    // £1,987.51 (HMRC's example, by months, £1,987.50).
    const t = taxOnProfits({ start: '2024-01-01', end: '2024-09-30', profit: 55_000, associated: 0, closeInvestmentHolding: false });
    expect(t.parts.map((p) => p.band)).toEqual(['marginal', 'marginal']);
    expect(t.parts[0]!.upper).toBe(18_750_094);
    expect(t.parts.reduce((x, p) => x + p.tax, 0)).toBe(1_375_000);
    expect(t.parts.reduce((x, p) => x + p.marginalRelief, 0)).toBe(198_751);
    // A short period wholly in a leap financial year is reduced by its days over 366.
    expect(taxOnProfits({ start: '2023-04-01', end: '2023-09-30', profit: 100, associated: 0, closeInvestmentHolding: false }).parts[0]!.lower).toBe(mulDivRound(5_000_000, 183, 366));
  });

  it('counts associated companies by financial year, splitting the period where they differ (CTM03640)', () => {
    // To 31 December 2024, £40,000: with one associated company only in FY 2024, FY 2023's part keeps
    // the whole limits (£50,000 × 91/366 for its 91 days) and FY 2024's has them halved.
    const t = taxOnProfits({ start: '2024-01-01', end: '2024-12-31', profit: 40_000, associated: [0, 1], closeInvestmentHolding: false });
    expect(t.parts.map((p) => [p.fy, p.profit, p.band])).toEqual([
      [2023, 9_945, 'small'],
      [2024, 30_055, 'marginal'],
    ]);
    expect(t.parts[0]!.lower).toBe(mulDivRound(5_000_000, 91, 366));
    expect(t.parts[1]!.lower).toBe(mulDivRound(5_000_000, 275, 365 * 2));
    // The same number throughout: one period, the limits whole.
    expect(taxOnProfits({ start: '2024-01-01', end: '2024-12-31', profit: 40_000, associated: [0, 0], closeInvestmentHolding: false }).parts.map((p) => p.band)).toEqual(['small', 'small']);
  });

  it('charges the small profits rate up to the lower limit and the main rate above the upper, a close investment-holding company the main rate', () => {
    const at = (profit: number, extra: Partial<Parameters<typeof taxOnProfits>[0]> = {}) => taxOnProfits({ start: '2024-04-01', end: '2025-03-31', profit, associated: 0, closeInvestmentHolding: false, ...extra }).parts;
    expect(at(50_000).map((p) => [p.band, p.net])).toEqual([['small', 950_000]]);
    expect(at(50_001).map((p) => p.band)).toEqual(['marginal']);
    expect(at(250_000).map((p) => [p.band, p.marginalRelief, p.net])).toEqual([['marginal', 0, 6_250_000]]);
    expect(at(250_001).map((p) => p.band)).toEqual(['main']);
    expect(at(10_000, { closeInvestmentHolding: true }).map((p) => [p.band, p.net])).toEqual([['main', 250_000]]);
    // One associated company halves the limits.
    expect(at(30_000, { associated: 1 }).map((p) => p.band)).toEqual(['marginal']);
    expect(at(25_000, { associated: 1 }).map((p) => p.band)).toEqual(['small']);
    // Before FY 2015: not covered.
    expect(taxOnProfits({ start: '2014-01-01', end: '2014-12-31', profit: 100, associated: 0, closeInvestmentHolding: false }).unsupported).toMatch(/FY 2015/);
  });

  it('as a property: tax rises with profits, between the small profits rate and the main rate, continuous at the limits', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 400_000 }), fc.integer({ min: 0, max: 3 }), (profit, associated) => {
        const tax = (p: number) => taxOnProfits({ start: '2024-04-01', end: '2025-03-31', profit: p, associated, closeInvestmentHolding: false }).parts.reduce((x, y) => x + y.net, 0);
        const t = tax(profit);
        expect(t).toBeGreaterThanOrEqual(profit * 19);
        expect(t).toBeLessThanOrEqual(profit * 25);
        expect(tax(profit + 1)).toBeGreaterThanOrEqual(t);
        // One more pound never costs more than the marginal rate (26.5%), plus a penny of rounding.
        expect(tax(profit + 1) - t).toBeLessThanOrEqual(2_651);
      }),
    );
  });
});

describe('writing-down allowances', () => {
  it('takes the hybrid rate over 1 April 2026 for the main pool, rounded up (FA 2026 s28), and over 1 April 2019 for the special rate pool (FA 2019 s31)', () => {
    // 182 days at 18% and 183 at 14%: 5,838 ÷ 365 = 15.9945…, rounded up to 16.00%.
    expect(wdaRateHundredths(WDA_RATES, 'main', '2025-10-01', '2026-09-30')).toBe(1_600);
    expect(wdaRateHundredths(WDA_RATES, 'main', '2026-04-01', '2027-03-31')).toBe(1_400);
    expect(wdaRateHundredths(WDA_RATES, 'main', '2025-04-01', '2026-03-31')).toBe(1_800);
    // 90 days at 8% and 275 at 6%: 2,370 ÷ 365 = 6.4931…, rounded up to 6.50%.
    expect(wdaRateHundredths(WDA_RATES, 'special', '2019-01-01', '2019-12-31')).toBe(650);
    expect(wdaRateHundredths(WDA_RATES, 'special', '2025-01-01', '2025-12-31')).toBe(600);
  });
  it('is the rate on the pool, reduced for a period shorter than a year', () => {
    expect(writingDown(1_000_000, 1_800, '2024-01-01', '2024-12-31')).toBe(180_000);
    expect(writingDown(1_000_000, 1_800, '2024-07-01', '2024-12-31')).toBe(90_740); // × 184/365
    expect(writingDown(0, 1_800, '2024-01-01', '2024-12-31')).toBe(0);
  });
});

describe('the profit boxes in whole pounds', () => {
  it('rounds each figure to the pound and adds the totals from the rounded boxes, never below nothing', () => {
    const p = profitBoxes({ turnover: 6_000_049, tradingProfit: 10_040, lossesAgainstTrading: 0, nonTradingProfits: 40, deficitsAgainstNonTrading: 0, lossesAgainstTotal: 10_080, deficitsAgainstTotal: 0 });
    expect(p).toMatchObject({ b145: 60_000, b155: 100, b165: 100, b170: 0, b235: 100, b285: 100, b300: 0, b315: 0 });
    expect(profitBoxes({ turnover: null, tradingProfit: null, lossesAgainstTrading: 0, nonTradingProfits: 4_050, deficitsAgainstNonTrading: 0, lossesAgainstTotal: 0, deficitsAgainstTotal: 0 })).toMatchObject({ b145: null, b155: null, b165: null, b170: 41, b315: 41 });
  });
});

/** A trading year: sales, software, entertaining, a laptop, interest; the year to 31 December 2024. */
const YEAR = [
  bank('2024-02-01', 10_000, 'SHARES PAID', coded('share-capital')),
  bank('2024-03-15', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
  bank('2024-09-15', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
  bank('2024-04-10', -2_000, 'EXAMPLE SOFTWARE LTD', coded('software-hosting')),
  bank('2024-05-20', -300, 'EXAMPLE RESTAURANT', coded('entertainment')),
  bank('2024-06-03', -1_500, 'EXAMPLE COMPUTERS LTD', coded('fixed-assets:computer:cost', { asset: { class: 'computer' } })),
  bank('2024-12-31', 120, 'INTEREST', coded('interest-receivable')),
];

describe('a trading year', () => {
  const r = ct(YEAR, { closeInvestmentHolding: false }, { period: '2024-12-31' });
  const v = r.computation!;

  it('starts from the accounts’ profit and adds back what is not deductible, takes interest out to non-trading profits', () => {
    // Depreciation: £1,500 over 36 months, June to December counted (7 months): £291.67.
    const byCode = Object.fromEntries(v.accounts.lines.map((l) => [l.ledger, [l.amount, l.basis]]));
    expect(byCode).toMatchObject({ turnover: [6_000_000, 'days'], 'software-hosting': [-200_000, 'days'], entertainment: [-30_000, 'days'], depreciation: [-29_167, 'days'], 'interest-receivable': [12_000, 'days'] });
    expect(v.accounts.profit).toBe(6_000_000 - 200_000 - 30_000 - 29_167 + 12_000);
    expect(v.adjustments.map((a) => [a.kind, a.ledger, a.amount])).toEqual([
      ['non-trading', 'interest-receivable', -12_000],
      ['disallowable', 'depreciation', 29_167],
      ['disallowable', 'entertainment', 30_000],
    ]);
    expect(v.beforeAllowances).toBe(5_800_000);
  });

  it('gives the laptop the annual investment allowance, and charges the profits with marginal relief', () => {
    expect(v.capitalAllowances.assets.map((a) => [a.treatment, a.qualifying, a.aia, a.toPool])).toEqual([['aia', 150_000, 150_000, 0]]);
    expect(v.capitalAllowances.net).toBe(150_000);
    expect(v.tradingResult).toBe(5_650_000);
    expect(v.nonTrading).toMatchObject({ credits: 12_000, net: 12_000 });
    expect(v.chargeable).toEqual({ exact: 5_662_000, whole: 56_620 });
    // 12 months (366 days), the limits whole: 25% of £56,620 = £14,155, less 3/200 × (£250,000 − £56,620) = £2,900.70.
    expect(v.tax).toMatchObject({ atRates: 1_415_500, marginalRelief: 290_070, chargeable: 1_125_430 });
    expect(v.tax.parts.map((p) => [p.fy, p.profit, p.marginalRelief])).toEqual([
      [2023, 14_078, 72_121],
      [2024, 42_542, 217_949],
    ]);
    expect(v.payable).toBe(1_125_430);
  });

  it('fills the CT600’s boxes, with labels from the form and working for each', () => {
    expect(boxes(v)).toMatchObject({ 1: 'Example Loom Ltd', 2: '01234567', 3: null, 4: 0, 30: '2024-01-01', 35: '2024-12-31', 145: 60_000, 155: 56_500, 165: 56_500, 170: 120, 235: 56_620, 295: 0, 300: 56_620, 315: 56_620, 326: 0, 327: null, 328: null, 329: true, 330: 2023, 335: 14_078, 340: 25, 345: 351_950, 380: 2024, 385: 42_542, 390: 25, 395: 1_063_550, 430: 1_415_500, 435: 290_070, 440: 1_125_430, 475: 1_125_430, 480: null, 528: 1_125_430, 690: 1_500, 705: 1_500, 775: 1_500 });
    for (const b of v.boxes) {
      expect(b.working.length).toBeGreaterThan(3);
      expect(CT600_BOXES.find((d) => d.box === b.box)?.label).toBe(b.label);
    }
    expect(v.boxes.find((b) => b.box === '690')).toMatchObject({ column: 'Capital allowances', label: 'Annual investment allowance' });
  });

  it('is ready once its accounts are, and offers nothing to pay only when there is nothing', () => {
    expect(v.checks).toEqual([]);
    expect(v.ready).toBe(true);
    expect(r.periods.find((p) => p.end === '2024-12-31')).toMatchObject({ status: 'ready', payable: 1_125_430 });
    expect(v.period.offerNothingToPay).toBeUndefined();
    // Its accounts not reconciled to a statement: not ready.
    const unreconciled = ct(YEAR, { closeInvestmentHolding: false }, { period: '2024-12-31', statements: [] }).computation!;
    expect(kinds(unreconciled)).toContain('accounts-not-ready');
  });

  it('exports the boxes as CSV ending with the disclaimer', () => {
    const csv = ctComputationCsv(companyOf(), { form: r.form, disclaimer: r.disclaimer, computation: v }, (x) => (/[",\n]/.test(String(x)) ? `"${String(x).replace(/"/g, '""')}"` : String(x)));
    expect(csv).toContain('528,');
    expect(csv).toContain('11254.30');
    expect(csv.trim().split('\n').at(-1)).toBe(`"${CT_DISCLAIMER.replace(/"/g, '""')}"`);
    expect(r.disclaimer).toBe(CT_DISCLAIMER);
    // Box 480 is worked out, so the disclaimer never lists s455 tax among what is not covered.
    expect(/not covered here \(([^)]*)\)/.exec(CT_DISCLAIMER)![1]).not.toMatch(/s455|participator/);
    expect(CT_DISCLAIMER).toContain('s455, box 480');
    expect(r.form.version).toMatch(/CT600 \(2026\) Version 3/);
  });
});

describe('before the trade starts', () => {
  // Within the charge from incorporation (its bank interest), trading from 1 July 2024: two CT periods in the year to 31 December.
  const rows = [
    bank('2024-01-05', 5_000, 'SHARES PAID', coded('share-capital')),
    bank('2024-01-10', -50, 'COMPANIES HOUSE', coded('formation-costs')),
    bank('2024-02-12', -1_200, 'EXAMPLE SOFTWARE LTD', coded('software-hosting')),
    bank('2024-03-01', -900, 'EXAMPLE COMPUTERS LTD', coded('fixed-assets:computer:cost', { asset: { class: 'computer' } })),
    bank('2024-05-31', 40, 'INTEREST', coded('interest-receivable')),
    bank('2024-08-20', 20_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
    bank('2024-09-02', -600, 'EXAMPLE SOFTWARE LTD', coded('software-hosting')),
    bank('2024-11-30', 60, 'INTEREST', coded('interest-receivable')),
  ];
  const books = { tradeStartedOn: '2024-07-01' };

  it('ends a CT period the day before the trade starts; nothing trades before it, interest is still taxed, and expenses wait', () => {
    const r = ct(rows, { ...books, closeInvestmentHolding: false }, { period: '2024-06-30' });
    const v = r.computation!;
    expect(r.periods.map((p) => [p.start, p.end, p.phase])).toEqual([
      ['2024-01-01', '2024-06-30', 'pre-trading'],
      ['2024-07-01', '2024-12-31', 'trading'],
      ['2025-01-01', '2025-12-31', 'trading'],
      ['2026-01-01', '2026-12-31', 'trading'],
    ]);
    expect(v.tradingResult).toBe(0);
    expect(v.beforeAllowances).toBe(0);
    // The year's interest (£100) is shared between the two CT periods by days (CTA 2009 s307(2A)): 182 of 366 days, £49.73.
    expect(v.accounts.lines.find((l) => l.ledger === 'interest-receivable')).toMatchObject({ amount: 4_973, basis: 'days' });
    expect(v.adjustments.map((a) => [a.kind, a.ledger, a.amount])).toEqual([
      ['non-trading', 'interest-receivable', -4_973],
      ['pre-trading', 'software-hosting', 120_000],
      ['disallowable', 'formation-costs', 5_000],
    ]);
    expect(v.preTrading).toMatchObject({ broughtForward: 0, added: 120_000, released: 0, carriedForward: 120_000 });
    // The laptop waits for the trade's first day (CAA 2001 s12).
    expect(v.capitalAllowances.deferred.map((a) => [a.acquired, a.incurred])).toEqual([['2024-03-01', '2024-07-01']]);
    expect(v.capitalAllowances.net).toBe(0);
    // Only the interest is taxed: £50 at 19%.
    expect(v.chargeable.whole).toBe(50);
    expect(v.payable).toBe(950);
    expect(boxes(v)).toMatchObject({ 145: null, 155: null, 165: null, 170: 50, 315: 50 });
    expect(v.notes.map((x) => x.text).join(' ')).toMatch(/s1218B.*CTM08070/);
  });

  it('asks whether a pre-trading company with profits is a close investment-holding company, and charges the main rate if it is', () => {
    const asked = ct(rows, books, { period: '2024-06-30' }).computation!;
    expect(kinds(asked)).toEqual(['close-investment-holding']);
    const cihc = ct(rows, { ...books, closeInvestmentHolding: true }, { period: '2024-06-30' }).computation!;
    expect(cihc.payable).toBe(1_250);
    expect(boxes(cihc)[4]).toBe(2);
  });

  it('releases pre-trading expenditure and the plant on the trade’s first day', () => {
    const v = ct(rows, { ...books, closeInvestmentHolding: false }, { period: '2024-12-31' }).computation!;
    expect(v.preTrading).toMatchObject({ broughtForward: 120_000, released: 120_000, carriedForward: 0 });
    expect(v.adjustments.find((a) => a.kind === 'pre-trading-released')?.amount).toBe(-120_000);
    // Depreciation (£900 over 36 months from March: 10 months, £250) is added back; the laptop takes the AIA from 1 July.
    expect(v.capitalAllowances.assets.map((a) => [a.incurred, a.aia])).toEqual([['2024-07-01', 90_000]]);
    expect(v.beforeAllowances).toBe(2_000_000 - 60_000 - 120_000);
    expect(v.tradingResult).toBe(2_000_000 - 60_000 - 120_000 - 90_000);
    // Its share of the year's interest: £50.27.
    expect(v.chargeable.whole).toBe(17_300 + 50);
    // A 184-day period in FY 2024: the lower limit £50,000 × 184/365 = £25,205.48, so 19%.
    expect(v.tax.parts.map((p) => [p.band, p.lower])).toEqual([['small', 2_520_548]]);
    expect(v.payable).toBe(17_350 * 19);
  });

  it('gives plant sold before the trade started no allowances, and plant sold on its first day all of them (CAA 2001 ss51A, 52, 58)', () => {
    const sold = (disposedOn: string, allowance?: 'none' | 'first-year') => [
      ...rows,
      bank('2024-03-01', -4_000, 'EXAMPLE PRESS LTD', coded('fixed-assets:office:cost', { asset: { class: 'office', disposedOn, proceeds: 3_000, ...(allowance ? { allowance } : {}) } })),
      bank(disposedOn, 3_000, 'EXAMPLE PRESS SOLD', coded('disposals')),
    ];
    const at = (r: Transaction[], period: string) => ct(r, { ...books, closeInvestmentHolding: false }, { period }).computation!;
    const without = at(rows, '2024-12-31');
    for (const allowance of [undefined, 'none', 'first-year'] as const) {
      // Not owned at any time in the trade's first period: only the laptop (£900) counts, and the profits are as if it was never bought.
      const v = at(sold('2024-05-31', allowance), '2024-12-31');
      expect(v.capitalAllowances).toMatchObject({ aia: 90_000, firstYear: 0, wda: 0, net: 90_000 });
      expect(v.capitalAllowances.assets.map((a) => a.qualifying)).toEqual([90_000]);
      expect(v.chargeable.whole).toBe(without.chargeable.whole);
      // Nor does it wait for the trade in the period it left in, which lists it as leaving with nothing brought in.
      const before = at(sold('2024-05-31', allowance), '2024-06-30').capitalAllowances;
      expect(before.deferred.map((a) => a.qualifying)).toEqual([90_000]);
      expect(before.disposals.map((d) => [d.proceeds, d.disposalValue])).toEqual([[300_000, 0]]);
    }
    // Owned on the first day: it counts, and so does what it fetched (£4,900 less a £3,000 balancing charge).
    expect(at(sold('2024-07-01'), '2024-12-31').capitalAllowances).toMatchObject({ aia: 490_000, balancingCharges: 300_000, net: 190_000 });
  });

  it('shares a period of account’s pre-trading expenses between its CT periods by days, so a prepayment carried at its end leaves no negative line', () => {
    // A 13-month first period of account (1 January 2024 to 31 January 2025), no trade yet: two CT periods.
    // The registered office paid on 1 March 2024 for a year: £9.21 (28 of 365 days) is prepaid at 31 January 2025.
    const rows = [bank('2024-03-01', -120, 'EXAMPLE OFFICE LTD', coded('registered-office', { covers: { from: '2024-03-01', to: '2025-02-28' } }))];
    const books = { accountingReferenceDate: '01-31', tradeStartedOn: null, closeInvestmentHolding: false };
    const at = (end: string) => ct(rows, books, { period: end, statements: ['2025-01-31', '2026-01-31'] }).computation!;
    const [one, two] = [at('2024-12-31'), at('2025-01-31')];
    expect(two.period.periodOfAccount).toEqual({ start: '2024-01-01', end: '2025-01-31' });
    // £110.79 for the period of account, 366 and 31 of its 397 days.
    expect([one.preTrading.added, two.preTrading.added]).toEqual([10_214, 865]);
    for (const v of [one, two]) {
      expect(v.preTrading.added).toBeGreaterThan(0);
      expect(v.accounts.lines.find((l) => l.ledger === 'registered-office')).toMatchObject({ basis: 'days' });
      expect(v.accounts.lines.every((l) => l.amount <= 0)).toBe(true);
      expect(v.preTrading.dayShare).toBe(true);
    }
    // The dated postings are the working: the payment in the first, the prepayment carried in the second.
    expect(one.preTrading.items.map((i) => i.amount)).toEqual([12_000]);
    expect(two.preTrading.items.map((i) => i.amount)).toEqual([-921]);
    expect(two.preTrading.carriedForward).toBe(11_079);
  });

  it('gives expenses incurred more than 7 years before the trade started nothing (CTA 2009 s61)', () => {
    const old = [bank('2024-02-12', -400, 'EXAMPLE SOFTWARE LTD', coded('software-hosting')), bank('2024-06-12', -100, 'EXAMPLE SOFTWARE LTD', coded('software-hosting')), bank('2032-03-01', 1_000, 'EXAMPLE CLIENT LTD', coded('turnover'))];
    const v = ct(old, { tradeStartedOn: '2031-04-01', closeInvestmentHolding: false }, { today: '2032-06-30', period: '2031-12-31', statements: ['2031-12-31'] }).computation!;
    expect(v.preTrading).toMatchObject({ released: 10_000, lapsed: 40_000 });
  });
});

describe('losses and deficits', () => {
  it('carries a trading loss forward and claims it against the next year’s total profits (CTA 2010 s45A)', () => {
    const rows = [
      bank('2024-02-01', 20_000, 'SHARES PAID', coded('share-capital')),
      bank('2024-06-01', 2_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
      bank('2024-07-01', -5_000, 'EXAMPLE AGENCY', coded('advertising')),
      bank('2025-06-01', 10_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
      bank('2025-12-31', 500, 'INTEREST', coded('interest-receivable')),
    ];
    const r = ct(rows, { closeInvestmentHolding: false });
    const y1 = companyCorporationTax({ src: memory(rows, companyOf({ closeInvestmentHolding: false })), company: companyOf({ closeInvestmentHolding: false }), engine: engineOf(memory(rows, companyOf()), ['2024-12-31', '2025-12-31']), today: '2026-06-30', period: '2024-12-31' })!.computation!;
    expect(y1.tradingResult).toBe(-300_000);
    expect(y1.losses.trading).toMatchObject({ arising: 300_000, carriedForward: 300_000 });
    expect(boxes(y1)).toMatchObject({ 155: 0, 780: 3_000, 315: 0 });
    expect(y1.notes.map((x) => x.text).join(' ')).toMatch(/s37/);
    const y2 = r.computation!.period.end === '2025-12-31' ? r.computation! : ct(rows, { closeInvestmentHolding: false }, { period: '2025-12-31' }).computation!;
    expect(y2.losses.trading).toMatchObject({ broughtForward: 300_000, usedAgainstTotal: 300_000, carriedForward: 0 });
    expect(boxes(y2)).toMatchObject({ 155: 10_000, 160: null, 170: 500, 235: 10_500, 285: 3_000, 295: 3_000, 315: 7_500 });
    expect(y2.notes.some((x) => /deductions allowance/.test(x.text))).toBe(true);
  });

  it('carries a non-trading deficit forward and sets it against later total profits (CTA 2009 s463G)', () => {
    const rows = [bank('2024-02-01', 20_000, 'LOAN IN', coded('creditors:other')), bank('2024-06-01', -800, 'INTEREST PAID', coded('interest-payable')), bank('2025-06-01', 5_000, 'EXAMPLE CLIENT LTD', coded('turnover'))];
    const books = { tradeStartedOn: '2025-01-01', closeInvestmentHolding: false };
    const y1 = ct(rows, books, { period: '2024-12-31' }).computation!;
    expect(y1.nonTrading).toMatchObject({ debits: 80_000, net: -80_000 });
    expect(boxes(y1)).toMatchObject({ 170: 0, 795: 800, 315: 0 });
    const y2 = ct(rows, books, { period: '2025-12-31' }).computation!;
    expect(y2.losses.nonTrading).toMatchObject({ broughtForward: 80_000, used: 80_000, carriedForward: 0 });
    expect(boxes(y2)).toMatchObject({ 155: 5_000, 263: 800, 315: 4_200 });
  });
});

describe('capital allowances', () => {
  it('gives full expensing when chosen, and brings its disposal value in as a balancing charge (CAA 2001 s45S, s59A)', () => {
    const rows = [
      bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
      bank('2024-03-01', -4_000, 'EXAMPLE PRESS LTD', coded('fixed-assets:office:cost', { asset: { class: 'office', months: 60, allowance: 'first-year', disposedOn: '2025-06-30', proceeds: 1_500 } })),
      bank('2025-06-30', 1_500, 'EXAMPLE PRESS SOLD', coded('disposals')),
      bank('2025-07-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
    ];
    const y1 = ct(rows, { closeInvestmentHolding: false }, { period: '2024-12-31' }).computation!;
    expect(y1.capitalAllowances.assets.map((a) => [a.treatment, a.firstYear, a.aia, a.toPool])).toEqual([['full-expensing', 400_000, 0, 0]]);
    expect(boxes(y1)).toMatchObject({ 688: 4_000, 760: 4_000 });
    const y2 = ct(rows, { closeInvestmentHolding: false }, { period: '2025-12-31' }).computation!;
    expect(y2.capitalAllowances.disposals.map((d) => [d.treatment, d.disposalValue, d.balancingCharge, d.fromPool])).toEqual([['full-expensing', 150_000, 150_000, 0]]);
    expect(y2.capitalAllowances.net).toBe(-150_000);
    expect(boxes(y2)[689]).toBe(1_500);
    // The disposal's accounting loss is taken out: capital (the balancing charge instead).
    expect(y2.adjustments.find((a) => a.ledger === 'disposals')?.kind).toBe('capital');
  });

  it('goes by the day plant was bought, not the trade’s first day, for a first-year allowance (CAA 2001 s50)', () => {
    // Trading from 1 July 2023, with presses bought before it on either side of 1 April 2023.
    const books: Partial<Books> = { incorporatedOn: '2023-01-01', withinChargeFrom: '2023-07-01', tradeStartedOn: '2023-07-01', closeInvestmentHolding: false };
    const plant = (on: string, asset: Partial<NonNullable<BooksCoding['asset']>> = {}, extra: Partial<Books> = {}) =>
      ct(
        [bank(on, -20_000, 'EXAMPLE PRESS LTD', coded('fixed-assets:office:cost', { asset: { class: 'office', months: 60, ...asset } })), bank('2023-08-01', 60_000, 'EXAMPLE CLIENT LTD', coded('turnover'))],
        { ...books, ...extra },
        { period: '2023-12-31', statements: ['2023-12-31'] },
      ).computation!;
    const got = (v: CtComputationView) => v.capitalAllowances.assets.map((a) => [a.incurred, a.treatment, a.aia, a.firstYear, a.toPool]);

    // Chosen: none for 31 March, full expensing for 1 April. Both count from the trade's first day (s12).
    const before = plant('2023-03-31', { allowance: 'first-year' });
    expect.soft(got(before)).toEqual([['2023-07-01', 'pool', 0, 0, 2_000_000]]);
    expect.soft(before.capitalAllowances.assets[0]!.notes.join(' ')).toMatch(/not available for it \(only for expenditure from 1 Apr 2023/);
    // The main pool's 18% for 184 days of 365: £1,814.79.
    expect.soft(before.capitalAllowances.net).toBe(181_479);
    expect.soft(got(plant('2023-04-01', { allowance: 'first-year' }))).toEqual([['2023-07-01', 'full-expensing', 0, 2_000_000, 0]]);

    // Not chosen: what the annual investment allowance leaves goes to the pool, main or special, and the allowance itself is as it was.
    const little = { aiaAllocated: [{ periodEnd: '2023-12-31', amount: 5_000 }] };
    expect.soft(got(plant('2023-03-31', {}, little))).toEqual([['2023-07-01', 'aia', 500_000, 0, 1_500_000]]);
    expect.soft(got(plant('2023-03-31', { pool: 'special' }, little))).toEqual([['2023-07-01', 'aia', 500_000, 0, 1_500_000]]);
    expect.soft(got(plant('2023-04-01', { pool: 'special' }, little))).toEqual([['2023-07-01', 'fya-50', 500_000, 750_000, 750_000]]);
    expect(got(plant('2023-03-31'))).toEqual([['2023-07-01', 'aia', 2_000_000, 0, 0]]);
  });

  it('gives special rate plant over the AIA the 50% allowance, half its disposal value a balancing charge (CAA 2001 s45S, s59B)', () => {
    const rows = [
      bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
      bank('2024-03-01', -10_000, 'EXAMPLE HEATING LTD', coded('fixed-assets:office:cost', { asset: { class: 'office', months: 120, pool: 'special', disposedOn: '2025-06-30', proceeds: 2_000 } })),
      bank('2025-07-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
    ];
    // Only £4,000 of the allowance is this company's: the other £6,000 takes 50%, the rest to the special rate pool.
    const books = { closeInvestmentHolding: false, aiaAllocated: [{ periodEnd: '2024-12-31', amount: 4_000 }] };
    const y1 = ct(rows, books, { period: '2024-12-31' }).computation!;
    expect(y1.capitalAllowances.aiaLimit).toMatchObject({ period: 400_000, allocated: true, used: 400_000 });
    expect(y1.capitalAllowances.assets.map((a) => [a.treatment, a.aia, a.firstYear, a.toPool])).toEqual([['fya-50', 400_000, 300_000, 300_000]]);
    // The £3,000 left joins the special rate pool after this period's writing-down allowance (CAA 2001 s58): none this period.
    expect(y1.capitalAllowances.pools.map((p) => [p.pool, p.afterAllowance, p.wda, p.carriedForward])).toEqual([['special', 300_000, 0, 300_000]]);
    // The AIA's part is in 770, only what took 50% in 760 and 773.
    expect(boxes(y1)).toMatchObject({ 690: 4_000, 693: 3_000, 695: 4_000, 760: 6_000, 770: 4_000, 773: 6_000 });
    // Its disposal value £2,000: the relevant proportion is half of the £6,000 that took 50% over £10,000, so £600 is a balancing charge.
    const y2 = ct(rows, books, { period: '2025-12-31' }).computation!;
    expect(y2.capitalAllowances.disposals.map((d) => [d.treatment, d.balancingCharge, d.fromPool])).toEqual([['fya-50', 60_000, 140_000]]);
    expect(boxes(y2)[694]).toBe(600);
    // The pool brought forward (£3,000) less £1,400 at 6%.
    expect(y2.capitalAllowances.pools.map((p) => [p.broughtForward, p.wda])).toEqual([[300_000, 9_600]]);
  });

  it('takes an AIA’d asset’s disposal value off the main pool, a balancing charge when it goes below nothing', () => {
    const rows = [
      bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
      bank('2024-03-01', -2_000, 'EXAMPLE DESKS LTD', coded('fixed-assets:furniture:cost', { asset: { class: 'furniture', months: 60, disposedOn: '2025-03-31' } })),
      bank('2025-03-31', 600, 'DESKS SOLD', coded('disposals')),
    ];
    const y2 = ct(rows, { closeInvestmentHolding: false }, { period: '2025-12-31' }).computation!;
    // What it fetched is what was coded to disposals, as it alone left then.
    expect(y2.capitalAllowances.disposals.map((d) => [d.treatment, d.proceeds, d.fromPool])).toEqual([['pool', 60_000, 60_000]]);
    expect(y2.capitalAllowances.pools.map((p) => [p.pool, p.available, p.balancingCharge, p.wda])).toEqual([['main', -60_000, 60_000, 0]]);
    expect(boxes(y2)[710]).toBe(600);
  });

  it('gives plant from a connected person no AIA or first-year allowance, its cost capped at its market value (CAA 2001 ss217–218)', () => {
    const rows = [bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-03-01', -3_000, 'J BLOGGS OLD PRINTER', coded('fixed-assets:office:cost', { asset: { class: 'office', months: 60, connected: true, marketValue: 2_000 } }))];
    const v = ct(rows, { closeInvestmentHolding: false }, { period: '2024-12-31' }).computation!;
    expect(v.capitalAllowances.assets.map((a) => [a.treatment, a.qualifying, a.aia, a.firstYear])).toEqual([['pool', 200_000, 0, 0]]);
    expect(v.capitalAllowances.pools.map((p) => [p.available, p.rate, p.wda, p.carriedForward])).toEqual([[200_000, 18, 36_000, 164_000]]);
    // Without a market value its cost is used, and the row asks for it.
    const unsure = ct([rows[0]!, bank('2024-03-01', -3_000, 'J BLOGGS OLD PRINTER', coded('fixed-assets:office:cost', { asset: { class: 'office', months: 60, connected: true } }))], { closeInvestmentHolding: false }, { period: '2024-12-31' }).computation!;
    expect(unsure.capitalAllowances.assets[0]!.notes.join(' ')).toMatch(/confirm its market value/);
  });

  it('writes a small pool off in full, and gives small equipment the AIA as plant (CTA 2009 s53)', () => {
    const rows = [bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-03-01', -80, 'EXAMPLE CABLES', coded('small-equipment'))];
    const v = ct(rows, { closeInvestmentHolding: false, ledgerFrom: '2024-01-01', taxBroughtForward: { mainPool: 900 } }, { period: '2024-12-31' }).computation!;
    expect(v.adjustments.find((a) => a.ledger === 'small-equipment')).toMatchObject({ kind: 'capital', amount: 8_000 });
    expect(v.capitalAllowances.assets.map((a) => [a.smallEquipment, a.aia])).toEqual([[true, 8_000]]);
    expect(v.capitalAllowances.pools.map((p) => [p.broughtForward, p.smallPool, p.wda, p.carriedForward])).toEqual([[90_000, true, 90_000, 0]]);
  });

  it('asks what each asset fetched when two leave in one period with nothing said', () => {
    const rows = [
      bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')),
      bank('2024-03-01', -2_000, 'EXAMPLE DESK', coded('fixed-assets:furniture:cost', { asset: { class: 'furniture', months: 60, disposedOn: '2025-03-31' } })),
      bank('2024-03-02', -2_000, 'EXAMPLE CHAIR', coded('fixed-assets:furniture:cost', { asset: { class: 'furniture', months: 60, disposedOn: '2025-04-30' } })),
      bank('2025-04-30', 700, 'SOLD BOTH', coded('disposals')),
    ];
    expect(kinds(ct(rows, { closeInvestmentHolding: false }, { period: '2025-12-31' }).computation!)).toContain('disposal-proceeds');
  });

  it('refuses a car or an intangible asset as not supported, and asset fields for tax that do not fit', () => {
    const rows = [bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-03-01', -9_000, 'EXAMPLE CARS', coded('fixed-assets:motor:cost', { asset: { class: 'motor', months: 48 } }))];
    const v = ct(rows, { closeInvestmentHolding: false, policies: [{ class: 'motor', months: 48 }] }, { period: '2024-12-31' }).computation!;
    expect(v.checks.some((c) => c.kind === 'unsupported' && /a car/.test(c.what))).toBe(true);
    expect(assetTaxProblems({ class: 'office', marketValue: 10 })).toEqual([expect.stringMatching(/connected person/)]);
    expect(assetTaxProblems({ class: 'office', connected: true, allowance: 'aia' })).toEqual([expect.stringMatching(/s217/)]);
    expect(assetTaxProblems({ class: 'office', used: true, allowance: 'first-year' })).toEqual([expect.stringMatching(/unused/)]);
    expect(assetTaxProblems({ class: 'intangible', pool: 'special' })).toHaveLength(1);
    expect(assetTaxProblems({ class: 'office', proceeds: 5 })).toEqual([expect.stringMatching(/left the company/)]);
  });
});

describe('the settings for Corporation Tax', () => {
  it('refuses two figures for one period, and figures brought forward for books that start at the beginning', () => {
    const problems = booksProblems({ ...booksOf(), associatedCompanies: [{ periodEnd: '2024-12-31', count: 1 }, { periodEnd: '2024-12-31', count: 2 }], aiaAllocated: [{ periodEnd: '2024-12-31', amount: 1 }, { periodEnd: '2024-12-31', amount: 2 }], taxBroughtForward: { mainPool: 1 } });
    expect(problems).toEqual([expect.stringMatching(/associated companies .* given twice/), expect.stringMatching(/annual investment allowance allocated .* given twice/), expect.stringMatching(/start mid-life/)]);
    // A coding's asset fields for tax are checked with the rest of it.
    expect(codingProblems(-100, { ledger: 'fixed-assets:office:cost', asset: { class: 'office', connected: true, allowance: 'first-year' } }, 'company')).toEqual([expect.stringMatching(/s217/)]);
  });
});

describe('books taken over mid-life', () => {
  const opening: Journal = { id: 'jnl_00000000ab01', companyId: CO, date: '2025-09-30', memo: 'Opening balances', lines: [{ ledger: 'bank:loom-bank', amount: 10_000 }, { ledger: 'retained-earnings', amount: -10_000 }], opening: true, createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
  const rows = [bank('2025-11-01', 40_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2026-04-01', -900, 'EXAMPLE SOFTWARE LTD', coded('software-hosting'))];
  const books = { incorporatedOn: '2023-01-10', accountingReferenceDate: '09-30', tradeStartedOn: '2023-01-10', withinChargeFrom: '2023-01-10', ledgerFrom: '2025-10-01', closeInvestmentHolding: false };
  const run = (extra: Partial<Books>) => ct(rows, { ...books, ...extra }, { today: '2026-11-27', period: '2026-09-30', journals: [opening], statements: ['2026-09-30'], opening: 10_000 });

  it('leaves the periods before the books out, and asks for the tax figures brought forward', () => {
    const r = run({});
    expect(r.periods.filter((p) => p.status === 'before-books').length).toBeGreaterThan(0);
    expect(kinds(r.computation!)).toEqual(['brought-forward']);
  });

  it('brings the pools and losses forward, writing the main pool down at the hybrid rate over 1 April 2026', () => {
    const v = run({ taxBroughtForward: { mainPool: 5_000, tradingLosses: 1_000 } }).computation!;
    expect(v.checks).toEqual([]);
    expect(v.capitalAllowances.pools.map((p) => [p.broughtForward, p.rate, p.wda])).toEqual([[500_000, 16, 80_000]]);
    expect(v.losses.trading).toMatchObject({ broughtForward: 100_000, usedAgainstTotal: 100_000 });
    expect(boxes(v)).toMatchObject({ 705: 800, 155: 40_000 - 900 - 800, 285: 1_000 });
  });
});

describe('after review', () => {
  it('splits an asset the AIA covered in part between boxes 775 and 760, and shows both allowances', () => {
    const rows = [bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-03-01', -5_000, 'EXAMPLE PRESS LTD', coded('fixed-assets:office:cost', { asset: { class: 'office', months: 60 } }))];
    const v = ct(rows, { closeInvestmentHolding: false, aiaAllocated: [{ periodEnd: '2024-12-31', amount: 2_000 }] }, { period: '2024-12-31' }).computation!;
    expect(v.capitalAllowances.assets.map((a) => [a.treatment, a.aia, a.firstYear])).toEqual([['full-expensing', 200_000, 300_000]]);
    expect(boxes(v)).toMatchObject({ 688: 3_000, 690: 2_000, 705: 2_000, 760: 3_000, 775: 2_000 });
  });

  it('takes an asset on an opening journal as brought in, whatever its day, and says the journal is misdated', () => {
    const opening: Journal = { id: 'jnl_00000000ab02', companyId: CO, date: '2024-02-10', memo: 'Opening balances', lines: [{ ledger: 'fixed-assets:computer:cost', amount: 900, asset: { class: 'computer', months: 36 } }, { ledger: 'retained-earnings', amount: -900 }], opening: true, createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
    const rows = [bank('2024-03-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover'))];
    const v = ct(rows, { closeInvestmentHolding: false, ledgerFrom: '2024-01-01', taxBroughtForward: {} }, { period: '2024-12-31', journals: [opening] }).computation!;
    expect(v.capitalAllowances.assets).toEqual([]);
    expect(v.checks).toContainEqual({ kind: 'opening-journal', date: '2024-02-10', ledgerFrom: '2024-01-01' });
  });

  it('nets money back on small equipment before the trade started against it on the trade’s first day', () => {
    const rows = [bank('2024-03-01', -300, 'EXAMPLE CABLES', coded('small-equipment')), bank('2024-04-01', 100, 'EXAMPLE CABLES REFUND', coded('small-equipment')), bank('2024-08-01', 5_000, 'EXAMPLE CLIENT LTD', coded('turnover'))];
    const v = ct(rows, { tradeStartedOn: '2024-07-01', closeInvestmentHolding: false }, { period: '2024-12-31' }).computation!;
    expect(v.capitalAllowances.assets.map((a) => [a.incurred, a.qualifying, a.aia])).toEqual([['2024-07-01', 20_000, 20_000]]);
  });

  it('stops a period with sales or interest paid before it came within the charge', () => {
    const rows = [bank('2024-02-01', 500, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-02-15', -20, 'INTEREST PAID', coded('interest-payable')), bank('2024-05-01', 5_000, 'EXAMPLE CLIENT LTD', coded('turnover'))];
    const v = ct(rows, { withinChargeFrom: '2024-03-01', tradeStartedOn: '2024-03-01', closeInvestmentHolding: false }, { period: '2024-12-31' }).computation!;
    const before = v.checks.filter((c) => c.kind === 'income-before-charge');
    expect(before.map((c) => c.kind === 'income-before-charge' && c.ledger).sort()).toEqual(['interest-payable', 'turnover']);
  });

  it('gives a connected asset no AIA even when chosen, naming the s230 exception', () => {
    // A coding that says so is refused on every write (assetTaxProblems); one a hand edit left reaches the computation through the register.
    const rows = [bank('2024-02-01', 30_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-03-01', -1_000, 'J BLOGGS DESK', coded('fixed-assets:furniture:cost', { asset: { class: 'furniture', months: 60, connected: true, marketValue: 1_000 } }))];
    const company = companyOf({ closeInvestmentHolding: false });
    const src = memory(rows, company);
    const ledger = companyLedger(src, CO, { until: '2026-06-30' });
    for (const x of ledger.assets) x.tax = { ...x.tax, allowance: 'aia' };
    const a = companyCorporationTax({ src, company, engine: engineOf(src, ['2024-12-31']), today: '2026-06-30', period: '2024-12-31', ledger })!.computation!.capitalAllowances.assets[0]!;
    expect([a.treatment, a.aia]).toEqual(['pool', 0]);
    expect(a.notes.join(' ')).toMatch(/s217.*s230/);
  });

  it('says the hybrid rate by whether the period runs over a change of rate, from the table', () => {
    const rows = [bank('2025-11-01', 40_000, 'EXAMPLE CLIENT LTD', coded('turnover'))];
    const over = ct(rows, { incorporatedOn: '2025-04-01', accountingReferenceDate: '03-31', tradeStartedOn: '2025-04-01', withinChargeFrom: '2025-04-01', closeInvestmentHolding: false, ledgerFrom: '2025-04-01', taxBroughtForward: { mainPool: 5_000 } }, { today: '2026-06-30', period: '2026-03-31', statements: ['2026-03-31'] }).computation!;
    expect(over.notes.some((n) => /hybrid|runs over/.test(n.text))).toBe(false);
    const straddle = ct(rows, { incorporatedOn: '2025-01-01', accountingReferenceDate: '12-31', tradeStartedOn: '2025-01-01', withinChargeFrom: '2025-01-01', closeInvestmentHolding: false, ledgerFrom: '2025-01-01', taxBroughtForward: { mainPool: 5_000 } }, { today: '2027-06-30', period: '2026-12-31', statements: ['2025-12-31', '2026-12-31'] }).computation!;
    expect(straddle.notes.find((n) => /runs over 1 Apr 2026/.test(n.text))?.text).toMatch(/18% to 14%.*FA 2026 s28/);
  });

  it('shares interest by days across the period of account by default, or as accrued to each CT period (CTA 2009 s307(2C))', () => {
    const rows = [bank('2024-08-01', 5_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-12-31', 120, 'INTEREST', coded('interest-receivable', { covers: { from: '2024-07-01', to: '2024-12-31' } }))];
    const books = { tradeStartedOn: '2024-07-01', closeInvestmentHolding: false };
    // By days: 182 of 366 days fall in the CT period to 30 June: £59.67.
    expect(ct(rows, books, { period: '2024-06-30' }).computation!.nonTrading.credits).toBe(5_967);
    // As accrued: all of it is for July to December.
    const accrued = ct(rows, { ...books, loanRelationshipBasis: 'accrued' }, { period: '2024-06-30' }).computation!;
    expect(accrued.nonTrading.credits).toBe(0);
    expect(ct(rows, { ...books, loanRelationshipBasis: 'accrued' }, { period: '2024-12-31' }).computation!.accounts.lines.find((l) => l.ledger === 'interest-receivable')).toMatchObject({ amount: 12_000, basis: 'accrued' });
  });

  it('says a first trading period’s loss cannot be carried back, and a later one only to periods of the trade (CTA 2010 s37(6))', () => {
    const first = ct([bank('2024-06-01', -2_000, 'EXAMPLE AGENCY', coded('advertising'))], { closeInvestmentHolding: false }, { period: '2024-12-31' }).computation!;
    expect(first.notes.find((n) => /s37/.test(n.text))?.text).toMatch(/not carried back.*s37\(6\)/);
    const later = ct([bank('2024-06-01', 3_000, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2025-06-01', -2_000, 'EXAMPLE AGENCY', coded('advertising'))], { closeInvestmentHolding: false }, { period: '2025-12-31' }).computation!;
    expect(later.notes.find((n) => /s37/.test(n.text))?.text).toMatch(/previous 12 months/);
  });

  it('relieves losses and deficits from before 1 April 2017 narrowly: against the trade’s profits (box 160) and non-trading profits (box 230)', () => {
    const rows = [bank('2024-06-01', 600, 'EXAMPLE CLIENT LTD', coded('turnover')), bank('2024-12-31', 500, 'INTEREST', coded('interest-receivable'))];
    const v = ct(rows, { closeInvestmentHolding: false, ledgerFrom: '2024-01-01', taxBroughtForward: { tradingLossesBefore2017: 1_000, nonTradingDeficitsBefore2017: 300 } }, { period: '2024-12-31' }).computation!;
    expect(boxes(v)).toMatchObject({ 155: 600, 160: 600, 165: 0, 170: 500, 230: 300, 235: 200, 285: null, 315: 200 });
    expect(v.carriedForward.tradingLosses).toBe(40_000);
  });

  it('uses boxes 327 and 328 only when the number of associated companies differs between the financial years', () => {
    const v = ct(YEAR, { closeInvestmentHolding: false, associatedCompanies: [{ periodEnd: '2024-12-31', count: 0, secondYear: 1 }] }, { period: '2024-12-31' }).computation!;
    expect(boxes(v)).toMatchObject({ 326: null, 327: 0, 328: 1 });
    expect(v.tax.parts.map((p) => [p.band, p.upper])).toEqual([['marginal', mulDivRound(25_000_000, 91, 366)], ['marginal', mulDivRound(25_000_000, 275, 365 * 2)]]);
  });

  it('repays the opening loan first without charging it again on the first day of the books', () => {
    const opening: Journal = { id: 'jnl_00000000ab03', companyId: CO, date: '2024-01-01', memo: 'Opening balances', lines: [{ ledger: 'directors-loan', amount: 2_000 }, { ledger: 'retained-earnings', amount: -2_000 }], opening: true, createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
    const rows = [...YEAR, bank('2024-06-01', -1_000, 'LOAN', coded('directors-loan')), bank('2025-02-01', 500, 'REPAYMENT', coded('directors-loan'))];
    const v = ct(rows, { closeInvestmentHolding: false, ledgerFrom: '2024-01-01', taxBroughtForward: {} }, { period: '2024-12-31', journals: [opening] }).computation!;
    expect(v.s455).toMatchObject({ owedAtEnd: 300_000, outstanding: 100_000, relief: 0, tax: 33_750 });
    expect(boxes(v)[480]).toBe(33_750);
  });

  it('works out s455 tax on what was lent in the period and owed at its end, less relief for repayments (box 480)', () => {
    const rows = [...YEAR, bank('2024-06-01', -2_000, 'TO J BLOGGS', coded('directors-loan')), bank('2025-02-01', 500, 'FROM J BLOGGS', coded('directors-loan'))];
    const v = ct(rows, { closeInvestmentHolding: false }, { period: '2024-12-31', statements: ['2024-12-31', '2025-12-31', '2026-06-29'] }).computation!;
    // £2,000 lent in 2024/25 at 33.75% = £675; £500 repaid within 9 months relieves £168.75.
    expect(v.s455).toMatchObject({ owedAtEnd: 200_000, outstanding: 200_000, charge: 67_500, relief: 50_000, reliefTax: 16_875, tax: 50_625, provisional: false });
    expect(boxes(v)).toMatchObject({ 440: 1_125_430, 480: 50_625, 510: 1_176_055, 528: 1_176_055 });
    expect(v.payable).toBe(1_176_055);
  });

  describe('repaying and borrowing again (CTA 2010 s464ZA)', () => {
    const lent = (date: string, amount: number) => bank(date, -amount, 'TO J BLOGGS', coded('directors-loan'));
    const back = (date: string, amount: number) => bank(date, amount, 'FROM J BLOGGS', coded('directors-loan'));
    const year = (rows: Transaction[], end = '2024-12-31', opts: { today?: string; journals?: Journal[] } = {}) => ct([...YEAR, ...rows], { closeInvestmentHolding: false }, { period: end, ...opts }).computation!;
    const journal = (date: string, lines: Journal['lines']): Journal => ({ id: `jnl_${(++n).toString(16).padStart(12, '0')}`, companyId: CO, date, memo: 'To the director’s loan', lines, createdBy: 'owner', createdAt: stamp, updatedAt: stamp });
    const text = (v: CtComputationView) => v.notes.map((x) => x.text).join(' ');
    const loan = lent('2024-06-01', 20_000);

    it('gives no relief for a repayment just before the 9 months are up, borrowed again after them', () => {
      const v = year([loan, back('2025-09-20', 20_000), lent('2025-10-05', 20_000)]);
      expect(v.s455).toMatchObject({ owedAtEnd: 2_000_000, outstanding: 2_000_000, charge: 675_000, relief: 0, tax: 675_000, reborrowed: 2_000_000, provisional: false });
      expect(boxes(v)[480]).toBe(675_000);
      expect(text(v)).toMatch(/£20,000\.00 of them\. Within 30 days you repaid £5,000\.00 or more, and borrowed £5,000\.00 or more in a later accounting period.*s464ZA\(1\)/);
    });

    it('nor when the new borrowing comes first', () => {
      expect(year([loan, lent('2025-09-01', 20_000), back('2025-09-20', 20_000)]).s455).toMatchObject({ relief: 0, tax: 675_000, reborrowed: 2_000_000 });
    });

    it('charges a loan cleared for the year end and borrowed again in the next period, though nothing was owed at the end', () => {
      const rows = [loan, back('2024-12-30', 20_000), lent('2025-01-02', 20_000)];
      const v = year(rows);
      expect(v.s455).toMatchObject({ owedAtEnd: 0, outstanding: 2_000_000, charge: 675_000, tax: 675_000, reborrowed: 2_000_000 });
      expect(v.payable).toBe(1_125_430 + 675_000);
      expect(text(v)).toContain('but £20,000.00 lent in this period counts as still owed then');
      // The new loan is what was repaid: the next period has no tax on it as well.
      expect(year(rows, '2025-12-31').s455).toBeUndefined();
    });

    it('counts both ends of the 30 days: borrowing on the 30th day is in, on the 31st out', () => {
      expect(year([loan, back('2025-09-20', 20_000), lent('2025-10-19', 20_000)]).s455!.tax).toBe(675_000);
      expect(year([loan, back('2025-09-20', 20_000), lent('2025-10-20', 20_000)]).s455!.tax).toBe(0);
      // On the last day relief is given for: 29 days more are read.
      expect(year([loan, back('2025-09-30', 20_000), lent('2025-10-29', 20_000)]).s455!.tax).toBe(675_000);
      expect(year([loan, back('2025-09-30', 20_000), lent('2025-10-30', 20_000)]).s455!.tax).toBe(0);
    });

    it('is so far until those 30 days are up', () => {
      const rows = [loan, back('2025-09-20', 20_000)];
      // The 30th day too: borrowing on it still counts.
      expect(year(rows, '2024-12-31', { today: '2025-10-19' }).s455).toMatchObject({ tax: 0, provisional: true });
      expect(year([...rows, lent('2025-10-19', 20_000)], '2024-12-31', { today: '2025-10-19' }).s455!.tax).toBe(675_000);
      expect(year(rows, '2024-12-31', { today: '2025-10-20' }).s455).toMatchObject({ tax: 0, provisional: false });
    });

    it('leaves out under £5,000 on either side, and adds up several of each', () => {
      expect(year([loan, back('2025-09-20', 20_000), lent('2025-10-05', 4_999.99)]).s455!.tax).toBe(0);
      expect(year([loan, back('2025-09-20', 4_999.99), lent('2025-10-05', 20_000)]).s455!.relief).toBe(499_999);
      expect(year([loan, back('2025-09-20', 20_000), lent('2025-10-05', 5_000)]).s455).toMatchObject({ relief: 1_500_000, tax: 168_750 });
      expect(year([loan, back('2025-09-18', 2_500), back('2025-09-20', 2_500), lent('2025-10-01', 3_000), lent('2025-10-05', 3_000)]).s455).toMatchObject({ relief: 0, reborrowed: 500_000 });
    });

    it('leaves borrowing again in the same period to its own rules', () => {
      const v = year([loan, back('2024-11-20', 20_000), lent('2024-12-05', 20_000)]);
      expect(v.s455).toMatchObject({ outstanding: 2_000_000, tax: 675_000, reborrowed: 0 });
    });

    it('leaves out a repayment that is your income: a dividend or pay put to the loan (s464ZA(6))', () => {
      const again = lent('2025-10-05', 20_000);
      const dividend = journal('2025-09-20', [{ ledger: 'dividends', amount: 20_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
      const pay = journal('2025-09-20', [{ ledger: 'directors-salaries', amount: 25_000 }, { ledger: 'paye', amount: -5_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
      for (const j of [dividend, pay]) expect(year([loan, again], '2024-12-31', { journals: [j] }).s455).toMatchObject({ relief: 2_000_000, tax: 0, reborrowed: 0 });
      // Rent the company owes you is not (CTM61642), nor a dividend paid to your bank and paid back in.
      const rent = journal('2025-09-20', [{ ledger: 'rent', amount: 20_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
      expect(year([loan, again], '2024-12-31', { journals: [rent] }).s455!.tax).toBe(675_000);
      expect(year([loan, bank('2025-09-19', -20_000, 'DIVIDEND', coded('dividends')), back('2025-09-20', 20_000), again]).s455!.tax).toBe(675_000);
      // A credit that is part dividend: the rest is under the rule.
      const part = journal('2025-09-20', [{ ledger: 'dividends', amount: 12_000 }, { ledger: 'rent', amount: 8_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
      expect(year([loan, again], '2024-12-31', { journals: [part] }).s455).toMatchObject({ relief: 1_200_000, reborrowed: 800_000 });
    });

    it('takes pay after its PAYE: a journal of pay and rent is taxed as the two apart', () => {
      const day = '2025-09-20';
      const again = lent('2025-10-05', 20_000);
      const tax = (...lines: Journal['lines'][]) => year([loan, again], '2024-12-31', { journals: lines.map((l) => journal(day, l)) }).s455;
      const together = tax([{ ledger: 'directors-salaries', amount: 20_000 }, { ledger: 'paye', amount: -5_000 }, { ledger: 'rent', amount: 5_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
      const apart = tax([{ ledger: 'directors-salaries', amount: 20_000 }, { ledger: 'paye', amount: -5_000 }, { ledger: 'directors-loan', amount: -15_000 }], [{ ledger: 'rent', amount: 5_000 }, { ledger: 'directors-loan', amount: -5_000 }]);
      expect(together).toMatchObject({ relief: 1_500_000, tax: 168_750, reborrowed: 500_000 });
      expect(apart).toEqual(together);
      // The employer's own National Insurance is in what is owed for PAYE, and comes off no pay.
      expect(tax([{ ledger: 'directors-salaries', amount: 25_000 }, { ledger: 'employer-ni', amount: 2_000 }, { ledger: 'paye', amount: -7_000 }, { ledger: 'directors-loan', amount: -20_000 }])).toMatchObject({ tax: 0, reborrowed: 0 });
      // PAYE you paid for the company is money back to it, not your income.
      expect(tax([{ ledger: 'paye', amount: 20_000 }, { ledger: 'directors-loan', amount: -20_000 }])).toMatchObject({ tax: 675_000 });
    });

    describe('pay in one journal with other things', () => {
      type Lines = [string, number][];
      const again = lent('2025-10-05', 20_000);
      const view = (...lines: Lines[]) => year([loan, again], '2024-12-31', { journals: lines.map((l) => journal('2025-09-20', l.map(([ledger, amount]) => ({ ledger, amount })))) });
      /** What the tax could be read another way, as the page says it: undefined when it says nothing. */
      const could = (v: ReturnType<typeof view>) => v.notes.find((x) => x.level === 'warn' && x.text.includes('give your pay or dividend a journal with only its own lines'))?.text.match(/this period could be (.*?), and not (£[\d,]+\.\d\d)/)?.slice(1);
      const PAY: Lines = [['directors-salaries', 20_000], ['paye', -5_000]];
      // £15,000 of pay repays the old loan, and £5,000 back to the company is set against the new one: 33.75% of it.
      const DUE = { relief: 1_500_000, tax: 168_750, reborrowed: 500_000 };
      const NONE = { relief: 2_000_000, tax: 0, reborrowed: 0 };

      it('PAYE held back is not cancelled by PAYE you paid for the company', () => {
        const together = view([...PAY, ['paye', 5_000], ['directors-loan', -20_000]]);
        expect(together.s455).toMatchObject(DUE);
        expect(together.s455).toEqual(view([...PAY, ['directors-loan', -15_000]], [['paye', 5_000], ['directors-loan', -5_000]]).s455);
        // The two could be a slip and its correction, which only you know.
        expect(could(together)).toEqual(['£0.00', '£1,687.50']);
        // With the employer's own National Insurance in both.
        expect(view([['directors-salaries', 20_000], ['employer-ni', 2_000], ['paye', -7_000], ['paye', 5_000], ['directors-loan', -20_000]]).s455).toMatchObject(DUE);
      });

      it.each<[string, Lines]>([
        ['held back for someone else', [['directors-salaries', 20_000], ['creditors:other', -5_000], ['rent', 5_000]]],
        ['not paid yet', [['directors-salaries', 20_000], ['net-wages', -5_000], ['rent', 5_000]]],
        ['held back to repay something else you owed', [['directors-salaries', 20_000], ['debtors:other', -5_000], ['rent', 5_000]]],
        ['a dividend partly someone else’s', [['dividends', 20_000], ['creditors:other', -5_000], ['rent', 5_000]]],
        ['a pension contribution of yours beside the company’s', [['directors-salaries', 20_000], ['staff-pensions', 1_000], ['creditors:other', -6_000], ['rent', 5_000]]],
        ['pay that was a dividend', [['directors-salaries', 20_000], ['dividends', -5_000], ['rent', 5_000]]],
        ['a dividend that was pay', [['dividends', 20_000], ['directors-salaries', -5_000], ['rent', 5_000]]],
      ])('takes off what was %s, and says what else it could be', (_, lines) => {
        const v = view([...lines, ['directors-loan', -20_000]]);
        expect(v.s455).toMatchObject(DUE);
        // It could be for the rent, and then no tax is due. And you could have paid the company's £1,000 yourself.
        expect(could(v)).toEqual([lines.some(([l]) => l === 'staff-pensions') ? 'from £0.00 to £2,025.00' : '£0.00', '£1,687.50']);
      });

      it.each<[string, Lines]>([
        ['the employer’s National Insurance, which you could have paid', [['directors-salaries', 20_000], ['employer-ni', 5_000], ['paye', -5_000]]],
        ['the company’s pension contribution', [['directors-salaries', 20_000], ['staff-pensions', 5_000], ['creditors:other', -5_000]]],
        ['pay put off, beside rent', [['directors-salaries', 20_000], ['accruals', -5_000], ['rent', 5_000]]],
        ['a private cost taken out of pay, beside rent', [['directors-salaries', 20_000], ['travel', -5_000], ['rent', 5_000]]],
        ['a bill owed, beside rent', [['directors-salaries', 20_000], ['creditors:trade', -5_000], ['rent', 5_000]]],
      ])('takes off nothing for %s, and says what else it could be', (_, lines) => {
        const v = view([...lines, ['directors-loan', -20_000]]);
        expect(v.s455).toMatchObject(NONE);
        expect(could(v)).toEqual(['£1,687.50', '£0.00']);
      });

      it('has no doubt of pay alone with what was held back from it', () => {
        for (const lines of [
          [['directors-salaries', 25_000], ['paye', -5_000], ['net-wages', -20_000], ['net-wages', 20_000]],
          [['directors-salaries', 25_000], ['creditors:other', -5_000]],
          [['directors-salaries', 26_000], ['paye', -5_000], ['travel', -1_000]],
          // Under £5,000 that is not pay is not matched, whichever way it is read.
          [['directors-salaries', 25_000], ['employer-ni', 2_000], ['paye', -7_000]],
        ] as Lines[]) {
          const v = view([...lines, ['directors-loan', -20_000]]);
          expect(v.s455, JSON.stringify(lines)).toMatchObject(NONE);
          expect(could(v), JSON.stringify(lines)).toBeUndefined();
        }
      });

      it('takes the Employment Allowance, and a pay journal undone and done again, as their net', () => {
        const net = view([['directors-salaries', 30_000], ['paye', -10_000], ['directors-loan', -20_000]]);
        expect(net.s455).toMatchObject(NONE);
        expect(view([['directors-salaries', 30_000], ['employer-ni', 6_000], ['paye', -16_000], ['paye', 6_000], ['employer-ni', -6_000], ['directors-loan', -20_000]]).s455).toEqual(net.s455);
        const redone = view([['directors-salaries', -20_000], ['paye', 5_000], ['directors-loan', 15_000], ['directors-salaries', 30_000], ['paye', -7_000], ['directors-loan', -23_000]]);
        // Its loan lines go both ways, so it cannot say. The net entry's £4,050 is within what it says it could be.
        expect(could(redone)).toEqual(['from £0.00 to £6,750.00', '£5,062.50']);
      });

      it('takes pay waiting to be paid as yours only when it can be nobody else’s', () => {
        const mixed: Lines = [['directors-salaries', 20_000], ['paye', -5_000], ['net-wages', 5_000], ['directors-loan', -20_000]];
        // Yours from before, and nothing in the books is staff's.
        const before: Lines = [['directors-salaries', 5_000], ['net-wages', -5_000]];
        expect([view(before, mixed).s455!, could(view(before, mixed))]).toEqual([expect.objectContaining(NONE), undefined]);
        // With no pay ever put there, nothing says whose it is; and with £1 of yours, under £5,000 may not be, which the rule leaves out.
        expect(could(view(mixed))).toEqual(['£0.00', '£1,687.50']);
        const some = view([['directors-salaries', 1], ['net-wages', -1]], mixed);
        expect([some.s455, could(some)]).toEqual([expect.objectContaining(NONE), undefined]);
        // Staff's pay put there, and £5,000 of it paid by you.
        const staff: Lines = [['cost-of-sales', 6_000], ['paye', -1_000], ['net-wages', -5_000]];
        expect(view(mixed, staff).s455).toMatchObject(DUE);
        expect(could(view(mixed, staff))).toEqual(['£0.00', '£1,687.50']);
        // Put there from the cost of sales, it is staff's, as it is when that goes to the loan at once: in one journal or two.
        const wages: Lines = [['cost-of-sales', 25_000], ['paye', -5_000], ['net-wages', -20_000]];
        const paid: Lines = [['net-wages', 20_000], ['directors-loan', -20_000]];
        for (const v of [view([...wages, ...paid]), view(wages, paid)]) {
          expect(v.s455!.tax).toBe(675_000);
          expect(could(v)).toBeUndefined();
        }
        // Taken back to its cost, and that put to the loan, it is the same, and the cost is counted once.
        const at = (end: string, ...lines: Lines[]) => year([loan, again], end, { journals: lines.map((l) => journal('2025-09-20', l.map(([ledger, amount]) => ({ ledger, amount })))) });
        const way: Lines[] = [wages, [['net-wages', 20_000], ['cost-of-sales', -20_000]], [['cost-of-sales', 20_000], ['directors-loan', -20_000]]];
        expect([at('2024-12-31', ...way).s455!.tax, could(at('2024-12-31', ...way))]).toEqual([675_000, undefined]);
        expect(boxes(at('2025-12-31', ...way))[430]).toBe(boxes(at('2025-12-31', wages, paid))[430]);
      });

      it.each<[string, Lines, unknown, string[] | undefined]>([
        ['PAYE you paid for the company', [['directors-salaries', 15_000], ['paye', 5_000]], DUE, undefined],
        ['the employer’s National Insurance', [['directors-salaries', 15_000], ['employer-ni', 5_000]], DUE, undefined],
        ['the company’s pension contribution', [['directors-salaries', 15_000], ['staff-pensions', 5_000]], DUE, undefined],
        ['a bill', [['directors-salaries', 15_000], ['rent', 5_000]], DUE, undefined],
        ['PAYE held back, and PAYE you paid', [['directors-salaries', 20_000], ['paye', -5_000], ['paye', 5_000]], DUE, ['£0.00', '£1,687.50']],
        ['the National Insurance in what is owed for PAYE', [['directors-salaries', 20_000], ['employer-ni', 5_000], ['paye', -5_000]], NONE, ['£1,687.50', '£0.00']],
        ['staff’s pay', [['directors-salaries', 15_000], ['cost-of-sales', 5_000]], DUE, undefined],
      ])('reads a journal to net wages as one to the loan: with %s', (_, lines, s455, other) => {
        const there: Lines = [...lines, ['net-wages', -20_000]];
        const paid: Lines = [['net-wages', 20_000], ['directors-loan', -20_000]];
        for (const v of [view([...lines, ['directors-loan', -20_000]]), view(there, paid), view([...there, ...paid])]) {
          expect(v.s455).toMatchObject(s455 as object);
          expect(could(v)).toEqual(other);
        }
      });

      it('pays what waited longest first, and says when it could have been the other', () => {
        const staff: Lines = [['cost-of-sales', 20_000], ['net-wages', -20_000]];
        const own: Lines = [['directors-salaries', 20_000], ['net-wages', -20_000]];
        const on = (date: string, lines: Lines) => journal(date, lines.map(([ledger, amount]) => ({ ledger, amount })));
        const at = (...journals: Journal[]) => year([loan, again], '2024-12-31', { journals });
        const paid = on('2025-09-20', [['net-wages', 20_000], ['directors-loan', -20_000]]);
        // Staff were paid from the bank before yours was put there: most likely yours, but the books do not say.
        const staffPaid = bank('2025-08-05', -20_000, 'WAGES', coded('net-wages'));
        const settled = year([loan, again, staffPaid], '2024-12-31', { journals: [on('2025-08-01', staff), on('2025-08-31', own), paid] });
        expect([settled.s455, could(settled)]).toEqual([expect.objectContaining(NONE), ['from £1,687.50 to £6,750.00', '£0.00']]);
        // Still owed to them, it was most likely theirs that was paid.
        const owed = at(on('2025-08-01', staff), on('2025-08-31', own), paid);
        expect([owed.s455!.tax, could(owed)]).toEqual([675_000, ['from £0.00 to £1,687.50', '£6,750.00']]);
      });

      it('a payment in the books before its payroll leaves the next one in doubt, never yours with nothing said', () => {
        const on = (date: string, lines: Lines) => journal(date, lines.map(([ledger, amount]) => ({ ledger, amount })));
        const own: Lines = [['directors-salaries', 20_000], ['net-wages', -20_000]];
        const paid = on('2025-09-25', [['net-wages', 20_000], ['directors-loan', -20_000]]);
        const at = (then: Lines, next: Lines) => year([loan, again, bank('2025-08-25', -20_000, 'WAGES', coded('net-wages'))], '2024-12-31', { journals: [on('2025-08-31', then), paid, on('2025-09-30', next)] });
        for (const [next, tax] of [[[['directors-salaries', 15_000], ['paye', 5_000], ['net-wages', -20_000]], 168_750], [[['cost-of-sales', 20_000], ['net-wages', -20_000]], 675_000]] as [Lines, number][]) {
          const v = at(own, next);
          expect(v.s455!.tax).toBe(tax);
          expect(could(v)).toBeDefined();
        }
        // All of it yours, whenever each was put in the books.
        const all = at(own, own);
        expect([all.s455!.tax, could(all)]).toEqual([0, undefined]);
      });

      it('new pay put there by the journal that pays older wages can be what waited', () => {
        const staff: Lines = [['cost-of-sales', 20_000], ['net-wages', -20_000]];
        const v = view(staff, [['directors-salaries', 20_000], ['net-wages', -20_000], ['net-wages', 20_000], ['directors-loan', -20_000]]);
        expect([v.s455!.tax, could(v)?.[0]]).toEqual([0, 'from £1,687.50 to £6,750.00']);
      });

      it('a plain payroll says nothing of its National Insurance', () => {
        const months = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}-25`);
        const pay = (through: boolean) => months.flatMap((d) => {
          const put = (lines: Lines) => journal(d, lines.map(([ledger, amount]) => ({ ledger, amount })));
          const to = through ? 'net-wages' : 'directors-loan';
          return [put([['directors-salaries', 1_047.5], ['employer-ni', 94.62], ['paye', -94.62], [to, -1_047.5]]), ...(through ? [put([['net-wages', 1_047.5], ['directors-loan', -1_047.5]])] : [])];
        });
        for (const through of [false, true]) expect(year([loan, lent('2026-02-05', 6_000)], '2024-12-31', { today: '2026-12-31', journals: pay(through) }).notes.filter((x) => /own lines|s464ZA\(3\)/.test(x.text)).map((x) => x.text), String(through)).toEqual([]);
      });

      it('takes what opening journals say as one balance, no part of which repaid another', () => {
        const open = (...lines: Lines): Journal => ({ ...journal('2024-01-01', lines.map(([ledger, amount]) => ({ ledger, amount }))), opening: true });
        const at = (...journals: Journal[]) => year([lent('2024-01-05', 20_000)], '2024-12-31', { journals, today: '2026-12-31' }).s455;
        const charged = at();
        expect(charged!.tax).toBe(675_000);
        const [debt, paid]: [Lines, Lines] = [[['directors-loan', 20_000], ['retained-earnings', -20_000]], [['dividends', 20_000], ['directors-loan', -20_000]]];
        for (const journals of [[open(...debt, ...paid)], [open(...debt), open(...paid)], [open(...debt), open(['retained-earnings', 20_000], ['net-wages', -20_000]), open(['net-wages', 20_000], ['directors-loan', -20_000])], [open(['directors-loan', 20_000], ['directors-loan', -20_000])]]) expect(at(...journals)).toEqual(charged);
      });

      it('takes lines that cancel out in net wages as not there, in a journal of their own or in the payroll', () => {
        const on = (date: string, lines: Lines) => journal(date, lines.map(([ledger, amount]) => ({ ledger, amount })));
        const cancel: Lines = [['net-wages', 20_000], ['net-wages', -20_000]];
        const at = (payroll: Lines, ...more: Journal[]) => year([loan, again], '2024-12-31', { journals: [on('2025-08-31', payroll), on('2025-09-01', [['cost-of-sales', 20_000], ['net-wages', -20_000]]), on('2025-09-20', [['net-wages', 10_000], ['directors-loan', -10_000]]), ...more] });
        const payroll: Lines = [['directors-salaries', 10_000], ['net-wages', -10_000]];
        const plain = at(payroll);
        expect(plain.s455!.tax).toBe(337_500);
        expect(at(payroll, on('2025-09-02', cancel)).s455).toEqual(plain.s455);
        expect(at([...payroll, ...cancel]).s455).toEqual(plain.s455);
      });

      it('settles pay that waited with no other tax changed, on the day of the journal it replaces', () => {
        const at = (end: string, ...lines: Lines[]) => year([loan, again], end, { journals: lines.map((l) => journal('2025-09-20', l.map(([ledger, amount]) => ({ ledger, amount })))) });
        const put: Lines = [['directors-salaries', 20_000], ['cost-of-sales', 8_000], ['net-wages', -28_000]];
        const paid: Lines[] = [[['net-wages', 20_000], ['directors-loan', -20_000]]];
        const settled: Lines[] = [[['net-wages', 20_000], ['directors-salaries', -20_000]], [['directors-salaries', 20_000], ['directors-loan', -20_000]]];
        const before = at('2024-12-31', put, ...paid);
        expect(could(before)).toBeDefined();
        expect(before.notes.some((x) => x.text.includes('Date every one of these the day of the journal it replaces, not today'))).toBe(true);
        expect([at('2024-12-31', put, ...settled).s455, could(at('2024-12-31', put, ...settled))]).toEqual([expect.objectContaining(NONE), undefined]);
        expect(boxes(at('2025-12-31', put, ...settled))[430]).toBe(boxes(at('2025-12-31', put, ...paid))[430]);
      });

      it('settles what was not your pay with no other tax changed', () => {
        const at = (end: string, ...lines: Lines[]) => year([loan, again], end, { journals: lines.map((l) => journal('2025-09-20', l.map(([ledger, amount]) => ({ ledger, amount })))) });
        // A bill for equipment, a pension contribution held back from pay, and staff's pay: each paid by you, for £20,000 in all.
        const put: Lines = [['directors-salaries', 20_000], ['cost-of-sales', 6_000], ['creditors:other', -26_000]];
        const paid: Lines[] = [[['creditors:other', 20_000], ['directors-loan', -20_000]]];
        const through: Lines[] = [[['creditors:other', 20_000], ['general-expenses', -20_000]], [['general-expenses', 20_000], ['directors-loan', -20_000]]];
        expect(could(at('2024-12-31', put, ...paid))).toBeDefined();
        const v = at('2024-12-31', put, ...through);
        expect([v.s455!.tax, could(v)]).toEqual([675_000, undefined]);
        expect({ ...boxes(at('2025-12-31', put, ...through)) }).toEqual(boxes(at('2025-12-31', put, ...paid)));
      });

      it('takes no more from where pay was put aside than was ever put there', () => {
        const put: Lines = [['directors-salaries', 4_999], ['creditors:other', -4_999]];
        const v = view(put, [['creditors:other', 20_000], ['directors-loan', -20_000]]);
        // £4,999 may be yours, so at least £15,001 is not.
        expect([v.s455!.tax, could(v)?.[0]]).toEqual([675_000, '£5,062.84']);
      });

      it('says when PAYE credited may be no one’s pay, and that a bonus accrued may be yours', () => {
        expect(could(view([['dividends', 20_000], ['penalties', 5_000], ['paye', -5_000], ['directors-loan', -20_000]]))).toEqual(['£0.00', '£1,687.50']);
        const bonus = view([['accruals', 25_000], ['paye', -5_000], ['directors-loan', -20_000]]);
        expect([bonus.s455!.tax, could(bonus)?.[0]]).toEqual([675_000, expect.stringContaining('from £0.00')]);
        // A company bill you paid is not, unless your own pay was put there too.
        const owed: Lines = [['creditors:other', 20_000], ['directors-loan', -20_000]];
        expect(could(view(owed))).toBeUndefined();
        const put: Lines = [['directors-salaries', 25_000], ['paye', -5_000], ['creditors:other', -20_000]];
        expect(could(view(put, owed))?.[0]).toContain('from £0.00');
        // As it says: back to salaries first, and then a journal of the pay alone.
        const settled = view(put, [['creditors:other', 20_000], ['directors-salaries', -20_000]], [['directors-salaries', 20_000], ['directors-loan', -20_000]]);
        expect([settled.s455, could(settled)]).toEqual([expect.objectContaining(NONE), undefined]);
        // Moved on from there, it still may be.
        expect(could(view(put, [['creditors:other', 20_000], ['creditors:trade', -20_000]], [['creditors:trade', 20_000], ['directors-loan', -20_000]]))?.[0]).toContain('from £0.00');
        // A dividend put aside is left there, to check, as taken back and paid again the Dividends tab would take it for another's payment.
        expect(view([['dividends', 20_000], ['creditors:other', -20_000]], owed).notes.some((x) => x.text.includes('Leave a dividend that was waiting as it is'))).toBe(true);
        const dividend: Lines = [['dividends', 20_000], ['creditors:other', -20_000]];
        expect(could(view(dividend, owed))?.[0]).toContain('from £0.00');
        const back2: Lines[] = [dividend, [['creditors:other', 20_000], ['dividends', -20_000]], [['dividends', 20_000], ['directors-loan', -20_000]]];
        expect([view(...back2).s455, could(view(...back2))]).toEqual([expect.objectContaining(NONE), undefined]);
        const accrued = view([['accruals', 25_000], ['directors-salaries', -25_000]], [['directors-salaries', 25_000], ['paye', -5_000], ['directors-loan', -20_000]]);
        expect([accrued.s455, could(accrued)]).toEqual([expect.objectContaining(NONE), undefined]);
      });

      it('goes on saying so however many journals are unclear', () => {
        const rows = [lent('2024-06-01', 10_000), lent('2024-12-20', 12_000), lent('2025-10-05', 14_000), lent('2026-01-08', 16_000)];
        const put = (date: string, lines: Lines) => journal(date, lines.map(([ledger, amount]) => ({ ledger, amount })));
        const two = [put('2025-09-20', [['directors-salaries', 13_000], ['creditors:other', -5_000], ['rent', 5_000], ['directors-loan', -13_000]]), put('2026-01-08', [['directors-salaries', 17_000], ['accruals', -11_000], ['rent', 11_000], ['directors-loan', -17_000]])];
        const payrolls = ['01', '02', '03', '04', '05', '06', '07'].map((m) => put(`2027-${m}-25`, [['directors-salaries', 1_000], ['employer-ni', 50], ['paye', -150], ['directors-loan', -900]]));
        for (const journals of [two, [...two, ...payrolls]]) {
          const v = year(rows, '2025-12-31', { today: '2027-12-31', journals });
          expect(v.notes.some((x) => x.text.includes('give your pay or dividend a journal with only its own lines') && x.text.includes('20 Sep 2025')), String(journals.length)).toBe(true);
        }
      });

      it('says nothing of a journal with nothing borrowed or repaid about then to match', () => {
        const payroll = (date: string) => journal(date, [{ ledger: 'directors-salaries', amount: 1_000 }, { ledger: 'employer-ni', amount: 100 }, { ledger: 'paye', amount: -250 }, { ledger: 'directors-loan', amount: -850 }]);
        const rows = [lent('2024-06-01', 20_000), back('2024-12-20', 20_000), lent('2025-01-05', 20_000), lent('2026-02-01', 900)];
        for (const end of ['2024-12-31', '2025-12-31', '2026-12-31']) expect(year(rows, end, { today: '2026-12-31', journals: [payroll('2026-07-25'), payroll('2026-08-25')] }).notes.filter((x) => x.text.includes('only its own lines'))).toEqual([]);
      });

      it('warns of arrangements to borrow again for what may be no income too (s464ZA(3))', () => {
        const mixed = journal('2025-09-20', [{ ledger: 'directors-salaries', amount: 20_000 }, { ledger: 'employer-ni', amount: 5_000 }, { ledger: 'paye', amount: -5_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
        const v = year([loan, lent('2026-02-05', 20_000)], '2024-12-31', { today: '2026-12-31', journals: [mixed] });
        expect(v.notes.find((x) => /s464ZA\(3\)/.test(x.text))).toMatchObject({ level: 'warn', text: expect.stringContaining('If not all that your journal of 20 Sep 2025 put to your director’s loan was your pay') as string });
        // A later repayment in cash, with nothing borrowed since, does not hide it.
        const early = journal('2025-02-20', [{ ledger: 'directors-salaries', amount: 20_000 }, { ledger: 'employer-ni', amount: 5_000 }, { ledger: 'paye', amount: -5_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
        const hidden = year([lent('2024-06-01', 40_000), lent('2025-05-05', 10_000), back('2025-07-20', 100)], '2024-12-31', { today: '2026-12-31', journals: [early] });
        expect(hidden.notes.find((x) => /s464ZA\(3\)/.test(x.text))!.level).toBe('warn');
        // £1 of National Insurance beside ordinary pay says nothing of it.
        const plain = journal('2025-09-20', [{ ledger: 'directors-salaries', amount: 25_000 }, { ledger: 'employer-ni', amount: 1 }, { ledger: 'paye', amount: -5_001 }, { ledger: 'directors-loan', amount: -20_000 }]);
        expect(year([loan, lent('2026-02-05', 20_000)], '2024-12-31', { today: '2026-12-31', journals: [plain] }).notes.some((x) => /s464ZA\(3\)/.test(x.text))).toBe(false);
      });

      it('says nothing of a loan made long after all was repaid', () => {
        const mixed = journal('2025-09-20', [{ ledger: 'directors-salaries', amount: 20_000 }, { ledger: 'creditors:other', amount: -5_000 }, { ledger: 'rent', amount: 5_000 }, { ledger: 'directors-loan', amount: -20_000 }]);
        const v = year([loan, again, back('2025-12-15', 20_000), lent('2026-06-01', 1_000)], '2026-12-31', { today: '2026-12-31', journals: [mixed] });
        expect(v.notes.filter((x) => x.text.includes('only its own lines'))).toEqual([]);
      });

      it('tries each day’s credits the other way round apart', () => {
        const dividend = (date: string, amount: number) => journal(date, [{ ledger: 'dividends', amount }, { ledger: 'directors-loan', amount: -amount }]);
        const rows = [lent('2024-06-01', 5_000), lent('2025-10-05', 19_000), back('2025-10-05', 14_000), lent('2026-01-06', 21_000), back('2026-01-06', 8_000)];
        const v = year(rows, '2025-12-31', { today: '2026-12-31', journals: [dividend('2025-10-05', 5_000), dividend('2026-01-06', 3_000)] });
        expect(v.notes.find((x) => x.text.includes('on the same day'))!.text).toContain('£1,687.50');
      });

      it('says when which of a day’s credits came first changes the tax', () => {
        const v = year([lent('2024-06-01', 10_000), lent('2025-10-05', 16_000), back('2025-09-20', 10_000)], '2024-12-31', { journals: [journal('2025-09-20', [{ ledger: 'dividends', amount: 6_000 }, { ledger: 'directors-loan', amount: -6_000 }])] });
        expect(v.s455!.tax).toBe(337_500);
        expect(v.notes.find((x) => x.text.includes('same day'))?.text).toContain('could be £0.00, and not £3,375.00');
      });

      it('gives every way that several unclear journals can be read together', () => {
        // Each year's pay has an amount owed beside rent. The second's reading can cancel the first's in 2025.
        const mixed = (date: string, pay: number, owed: number) => journal(date, [{ ledger: 'directors-salaries', amount: pay }, { ledger: 'creditors:other', amount: -owed }, { ledger: 'rent', amount: owed }, { ledger: 'directors-loan', amount: -pay }]);
        const rows = [lent('2024-06-01', 30_000), lent('2025-10-05', 30_000), lent('2026-10-05', 5_000)];
        const v = year(rows, '2025-12-31', { today: '2027-12-31', journals: [mixed('2025-09-20', 30_000, 5_000), mixed('2026-09-20', 10_000, 10_000)] });
        expect(could(v)?.[0]).toContain('£8,437.50');
      });

      it('over any journals put into one, gives the tax of each apart, or says that it could be', () => {
        const KINDS: ((x: number, y: number) => Lines)[] = [
          (x, y) => [['directors-salaries', x + y], ['paye', -y], ['directors-loan', -x]],
          (x, y) => [['directors-salaries', x + y], ['creditors:other', -y], ['directors-loan', -x]],
          (x, y) => [['directors-salaries', x + y], ['accruals', -y], ['directors-loan', -x]],
          (x, y) => [['dividends', x + y], ['creditors:other', -y], ['directors-loan', -x]],
          (x) => [['paye', x], ['directors-loan', -x]],
          (x) => [['employer-ni', x], ['directors-loan', -x]],
          (x) => [['staff-pensions', x], ['directors-loan', -x]],
          (x, y) => [['rent', x + y], ['creditors:trade', -y], ['directors-loan', -x]],
          (x) => [['employer-ni', x], ['paye', -x]],
          (x, y) => [['cost-of-sales', x + y], ['paye', -y], ['net-wages', -x]],
          (x) => [['depreciation', x], ['fixed-assets:office:depreciation', -x]],
        ];
        const amount = fc.integer({ min: 1, max: 16 }).map((x) => x * 1_000);
        let said = 0;
        fc.assert(
          fc.property(fc.array(fc.tuple(fc.nat(KINDS.length - 1), amount, amount), { minLength: 2, maxLength: 4 }), (list) => {
            const apart = list.map(([k, x, y]) => KINDS[k]!(x, y));
            const [one, several] = [view(apart.flat()), view(...apart)];
            const [tax, truth] = [one.s455?.tax ?? 0, several.s455?.tax ?? 0];
            if (Math.abs(tax - truth) < 100) return;
            // With no range it says that other shares could give another.
            if (one.notes.some((x) => x.level === 'info' && x.text.includes('other shares could give another'))) return;
            const range = could(one)?.[0]?.match(/[\d,]+\.\d\d/g)?.map((x) => Math.round(Number(x.replace(/,/g, '')) * 100));
            expect(range, `${tax} for ${truth}`).toBeDefined();
            expect(Math.min(tax, ...range!) - 100).toBeLessThanOrEqual(truth);
            expect(Math.max(tax, ...range!) + 100).toBeGreaterThanOrEqual(truth);
            said++;
          }),
          { numRuns: 800 },
        );
        expect(said).toBeGreaterThan(10);
      });
    });

    it('never says less could be income than the least, nor more than the most, in any mix of journals put into one', () => {
      const amount = fc.integer({ min: 0, max: 30 }).map((x) => x * 1_000);
      fc.assert(
        fc.property(fc.record({ pay: amount, tax: amount, ni: amount, kept: amount, unpaid: amount, dividend: amount, theirs: amount, payePaid: amount, rent: amount, pension: amount, bill: amount }), (x) => {
          // Each of these balances alone, with what it puts to the loan last.
          const held = Math.min(x.tax, x.pay);
          const kept = Math.min(x.kept, x.pay - held);
          const unpaid = Math.min(x.unpaid, x.pay - held - kept);
          const theirs = Math.min(x.theirs, x.dividend);
          const pay = x.pay - held - kept - unpaid;
          const mine = x.dividend - theirs;
          const lines = [
            { ledger: 'directors-salaries', amount: x.pay }, { ledger: 'employer-ni', amount: x.ni }, { ledger: 'paye', amount: -held - x.ni }, { ledger: 'creditors:other', amount: -kept }, { ledger: 'net-wages', amount: -unpaid }, { ledger: 'directors-loan', amount: -pay },
            { ledger: 'dividends', amount: x.dividend }, { ledger: 'creditors:other', amount: -theirs }, { ledger: 'directors-loan', amount: -mine },
            { ledger: 'paye', amount: x.payePaid }, { ledger: 'directors-loan', amount: -x.payePaid },
            { ledger: 'rent', amount: x.rent }, { ledger: 'directors-loan', amount: -x.rent },
            { ledger: 'staff-pensions', amount: x.pension }, { ledger: 'creditors:other', amount: -x.pension },
            { ledger: 'telephone-internet', amount: x.bill }, { ledger: 'creditors:trade', amount: -x.bill },
          ].filter((l) => l.amount);
          expect(lines.reduce((s, l) => s + l.amount, 0)).toBe(0);
          const { least, likely, most } = loanIncome(lines);
          expect(likely).toBe(pay + mine);
          expect(least).toBeLessThanOrEqual(likely);
          expect(most).toBeGreaterThanOrEqual(likely);
          if (!x.ni && !x.payePaid && !x.rent && !x.pension && !x.bill) expect([least, most]).toEqual([likely, likely]);
          // Nor a credit more than could be there.
          expect(most).toBeLessThanOrEqual(-lines.reduce((s, l) => (l.ledger === 'directors-loan' ? s + l.amount : s), 0));
        }),
      );
    });

    it('leaves out new borrowing itself repaid in the same 30 days (s464ZA(2)), and not what is repaid after some 30 days with both', () => {
      // One repayment clears the old loan and the new: every 30 days with it has the new loan repaid.
      expect(year([loan, lent('2025-09-01', 10_000), back('2025-09-20', 30_000)]).s455).toMatchObject({ tax: 0, reborrowed: 0 });
      // The 30 days to 15 September hold the repayment and the new loan, and not that loan's own repayment.
      expect(year([loan, back('2025-09-10', 20_000), lent('2025-09-15', 20_000), back('2025-10-05', 20_000)]).s455).toMatchObject({ relief: 0, tax: 675_000, reborrowed: 2_000_000 });
      // Repaid within the 9 months, that second repayment is then of the old loan: charged, and relieved.
      expect(year([loan, back('2024-12-30', 20_000), lent('2025-01-02', 20_000), back('2025-01-10', 20_000)]).s455).toMatchObject({ owedAtEnd: 0, charge: 675_000, relief: 2_000_000, tax: 0 });
    });

    it('gives the same tax the day before that second repayment and the day after, and with £1 borrowed besides', () => {
      const rows = [loan, back('2025-09-10', 20_000), lent('2025-09-15', 20_000), back('2025-10-05', 20_000)];
      const on = (today: string, more: Transaction[] = []) => year([...rows, ...more], '2024-12-31', { today }).s455;
      expect(on('2025-10-04')).toMatchObject({ tax: 675_000, provisional: false });
      expect(on('2025-10-05')).toEqual(on('2025-10-04'));
      expect(on('2026-06-30', [lent('2025-08-20', 1)])).toEqual(on('2026-06-30'));
    });

    describe('takes each 30 days on what earlier ones left (s464ZA(4) and (5)), the earliest first (CTM61630)', () => {
      const ENDS = ['2024-12-31', '2025-12-31', '2026-12-31'];
      const views = (...rows: Transaction[]) => ENDS.map((end) => year(rows, end, { today: '2027-12-31' }));
      const taxes = (...rows: Transaction[]) => views(...rows).map((v) => v.s455?.tax ?? 0);
      /** Where the law leaves open what the tax is: with other figures a warning, and with none found a note. */
      const orders = (v: CtComputationView) => v.notes.find((x) => x.level === 'warn' && x.text.includes('does not say which 30 days to take first'));
      const open = (v: CtComputationView) => v.notes.find((x) => x.level === 'info' && x.text.includes('does not say which 30 days to take first'));
      const narrow = (v: CtComputationView) => v.notes.find((x) => x.text.includes('Taking only 30 days that begin or end on a repayment'));

      it('£4,000 left of a repayment is under £5,000, and is matched no more', () => {
        // £10,000 lent, £6,000 on 12 August, £10,000 repaid on 10 September, £6,000 on 9 October. No 30 days hold both of the last loans.
        const rows = [lent('2024-06-01', 10_000), lent('2025-08-12', 6_000), back('2025-09-10', 10_000), lent('2025-10-09', 6_000)];
        expect(taxes(...rows)).toEqual([202_500, 202_500, 0]);
        // October's loan could be matched first, and August's not: the same tax, as both are 2025's.
        for (const v of views(...rows).slice(0, 2)) {
          expect(orders(v)).toBeUndefined();
          expect(open(v)!.text).toContain('The other ways tried give this period the same s455 tax, £2,025.00');
        }
        // With one reading there is no other to say. Nor with two matches that have nothing to do with each other.
        const yearly = [lent('2024-06-01', 32_000), back('2024-12-25', 8_000), lent('2025-01-13', 8_000), back('2025-12-30', 8_000), lent('2026-01-03', 8_000)];
        for (const rows of [[loan, back('2025-09-20', 20_000), lent('2025-10-05', 20_000)], yearly]) {
          for (const v of views(...rows)) expect([orders(v), open(v)]).toEqual([undefined, undefined]);
          expect(views(...rows)[0]!.notes.some((x) => x.level === 'info' && x.text.includes('The law does not say that either'))).toBe(true);
        }
        expect(views(...rows)[0]!.notes.find((x) => x.text.includes('but for £6,000.00 of them'))!.text).toContain('Within 30 days you repaid £5,000.00 or more, and borrowed £5,000.00 or more in a later accounting period, so that part counts as repaying the later loan');
      });

      it('matches all that one 30 days holds, and says what another order would give', () => {
        const rows = [loan, back('2025-09-10', 10_000), lent('2025-09-15', 6_000), lent('2025-09-30', 6_000)];
        // 10 September to 9 October hold both loans: £20,000 is owed of 2024's and £2,000 of 2025's.
        expect(taxes(...rows)).toEqual([675_000, 67_500, 0]);
        // The 30 days to the 15th first would leave £4,000, and that is then the old loan's.
        expect(orders(views(...rows)[0]!)).toMatchObject({ level: 'warn', text: expect.stringContaining('could be £5,400.00, and not £6,750.00') as string });
        expect(orders(views(...rows)[1]!)!.text).toContain('could be £2,025.00, and not £675.00');
        expect(orders(views(...rows)[2]!)).toBeUndefined();
      });

      it('never moves a repayment already matched on to a later loan', () => {
        const rows = [loan, lent('2025-12-09', 20_000), back('2025-12-31', 20_000), lent('2026-01-20', 20_000)];
        // It repays the December loan, so January's is owed: not December's, with January's repaid.
        expect(taxes(...rows)).toEqual([675_000, 0, 675_000]);
        expect(views(...rows).map((v) => orders(v)?.text.match(/could be (.*?)\. Not every way/)?.[1])).toEqual([undefined, '£6,750.00, and not £0.00', '£0.00, and not £6,750.00']);
      });

      it('says when only 30 days that begin or end on a repayment would leave a new loan out, and why that is not used', () => {
        // The new loan is itself repaid within 30 days of the first repayment.
        const [v] = views(loan, back('2025-09-10', 20_000), lent('2025-09-15', 20_000), back('2025-10-05', 20_000));
        expect(v!.s455!.tax).toBe(675_000);
        // No order of any 30 days gives it, so it is not said that one does.
        expect(orders(v!)).toBeUndefined();
        expect(narrow(v!)!.text).toContain('would make the s455 tax for this period £0.00. The law says any 30 days');
      });

      it('never counts a loan as repaid more than it was', () => {
        // The £5,000 repaid on the 30th was of September's loan. Once the rule has repaid all of that, it is of 2024's.
        const rows = [loan, lent('2025-09-16', 10_000), back('2025-09-28', 20_000), back('2025-09-30', 5_000)];
        expect(taxes(...rows, lent('2025-10-05', 6_000))[0]).toBe(371_250);
        // £5,000 or £10,000 of 2024's can be owed by then, and never what neither leaves.
        const [v] = views(...rows);
        expect(v!.s455!.tax).toBe(168_750);
        expect(orders(v!)).toBeUndefined();
      });

      it('takes what one 30 days holds for the loan first matched, and for those after it', () => {
        // £6,000 borrowed on 25 December is matched, and £4,000 of January's, with 2024's £10,000. Then the rest of January's.
        const rows = [lent('2024-06-01', 10_000), lent('2025-06-01', 20_000), back('2025-12-20', 30_000), lent('2025-12-25', 6_000), lent('2026-01-05', 30_000)];
        expect(taxes(...rows)).toEqual([337_500, 675_000, 202_500]);
      });

      it('says when it matters which loan’s repayment is matched', () => {
        const rows = [lent('2024-06-01', 50_000), lent('2025-06-01', 50_000), back('2026-02-20', 100_000), lent('2026-03-05', 50_000)];
        expect(taxes(...rows)).toEqual([0, 0, 0].map((_, i) => (i === 0 ? 1_687_500 : 0)));
        expect(orders(views(...rows)[1]!)!.text).toContain('could be from £8,437.50 to £16,875.00, and not £0.00');
      });

      it('never says that it tried every way: a repayment can be split in any shares', () => {
        // £12,000 of 2024's loan and £5,000 of 2025's repaid at once, and £6,000 borrowed in two. £2,000 or £4,000 of it from 2025's leaves that owed.
        const rows = [lent('2024-06-01', 12_000), lent('2025-12-20', 5_000), back('2026-01-02', 17_000), lent('2026-01-25', 4_000), lent('2026-01-26', 2_000)];
        const v = year(rows, '2025-12-31', { today: '2027-12-31' });
        expect(v.s455?.tax ?? 0).toBe(0);
        expect((orders(v) ?? open(v))!.text).toMatch(/Not every way is tried|Counting other shares of a repayment could give another/);
        // In proportion: outside what either loan's first gives.
        const half = [loan, lent('2025-08-12', 8_000), back('2025-09-10', 10_000), lent('2025-09-15', 12_000), back('2025-09-20', 10_000), lent('2025-10-15', 8_000)];
        expect(orders(views(...half)[0]!)!.text).toContain('could be from £4,050.00 to £6,075.00, and not £6,750.00');
        // A loan settled long before is out of its reach, and one the rule leaves no choice of has nothing to say.
        const old = [lent('2024-06-01', 9_000), back('2024-08-01', 9_000), lent('2025-06-01', 12_000), lent('2025-12-20', 5_000), back('2026-01-02', 17_000), lent('2026-01-25', 4_000), lent('2026-01-26', 2_000)];
        const [first, second] = ['2024-12-31', '2025-12-31'].map((end) => year(old, end, { today: '2027-12-31' }));
        expect([orders(first!), open(first!)]).toEqual([undefined, undefined]);
        expect(orders(second!) ?? open(second!)).toBeDefined();
      });

      it('says what each period’s loans alone would give, where two periods’ repayments only come to £5,000 together', () => {
        const rows = [lent('2024-06-01', 4_000), lent('2025-04-06', 1_500), back('2025-12-23', 5_500), lent('2026-01-21', 6_000)];
        const [, second, third] = views(...rows);
        expect([second!.s455!.tax, third!.s455!.tax]).toEqual([50_625, 16_875]);
        expect(orders(second!)!.text).toContain('could be £0.00, and not £506.25');
        expect(orders(third!)!.text).toContain('£2,025.00, and not £168.75');
      });

      it('says what each later period’s new loans alone would give', () => {
        const rows = [lent('2024-06-01', 6_000), back('2025-12-20', 6_000), lent('2025-12-28', 3_000), lent('2026-01-05', 3_000)];
        expect(taxes(...rows)).toEqual([202_500, 0, 0]);
        for (const v of views(...rows).slice(1)) expect(orders(v)!.text).toContain('£1,012.50, and not £0.00');
      });

      it('says nothing of loans made once all was repaid, long after', () => {
        const rows = [lent('2024-06-01', 6_000), lent('2024-07-01', 20_000), back('2025-01-02', 8_000), lent('2025-01-13', 5_000), back('2025-03-20', 23_000), lent('2026-06-01', 1_000)];
        const v = views(...rows)[2]!;
        expect([orders(v), open(v)]).toEqual([undefined, undefined]);
      });

      it('says what the rule repaid of a period with nothing due', () => {
        const rows = [loan, back('2025-09-10', 10_000), lent('2025-09-15', 10_000)];
        const v = views(...rows)[1]!;
        expect([v.s455, v.notes.some((x) => x.text.startsWith('£10,000.00 of your repayments count against this period’s director’s loans'))]).toEqual([undefined, true]);
      });

      it('says so in a period with nothing due, and with too many ways to go through', () => {
        const busy = Array.from({ length: 280 }, (_, i) => (i % 2 ? back : lent)(addDays('2026-02-01', Math.floor(i / 2)), 6_000 + (i % 7) * 100));
        const rows = [loan, lent('2025-12-09', 20_000), back('2025-12-31', 20_000), lent('2026-01-20', 20_000), ...busy];
        for (const v of views(...rows)) expect(orders(v) ?? open(v), v.period.end).toBeDefined();
        // With too many for even one to be tried, it does not say that others agree.
        const small = Array.from({ length: 1_200 }, (_, i) => (i % 2 ? back : lent)(addDays('2024-06-02', Math.floor((i * 5) / 6)), 20));
        const all = [...rows.slice(0, 4), ...small].sort((a, b) => a.date.localeCompare(b.date));
        for (const v of views(...all)) expect((orders(v) ?? open(v))!.text).not.toContain('The other ways tried');
      });

      it('says how HMRC’s example takes a repayment of more than was owed (CTM61630, example 2)', () => {
        // £6,000 lent, £10,000 repaid two days before the year ends, and £6,000 on the third day of the next: HMRC leaves £2,000 in the first.
        const rows = [lent('2024-06-01', 6_000), back('2024-12-29', 10_000), lent('2025-01-03', 6_000)];
        const [first, second] = ['2024-12-31', '2025-12-31'].map((end) => year(rows, end, { today: '2026-12-31' }));
        const over = (v: CtComputationView) => v.notes.find((x) => x.text.includes('repaid more than you owed'));
        expect([first!.s455?.tax ?? 0, second!.s455!.tax]).toEqual([0, 67_500]);
        expect([over(first!)?.level, over(second!)]).toEqual(['warn', undefined]);
        // In two parts it is the same. With little borrowed again, or both loans covered, or after the 9 months, the example leaves nothing of it owed.
        const at = (...list: Transaction[]) => over(year([lent('2024-06-01', 6_000), ...list], '2024-12-31', { today: '2026-12-31' }))?.level;
        expect(at(back('2024-12-28', 6_000), back('2024-12-29', 4_000), lent('2025-01-03', 6_000))).toBe('warn');
        expect(at(back('2024-12-29', 10_000), lent('2025-01-03', 100))).toBeUndefined();
        expect(at(back('2024-12-29', 20_000), lent('2025-01-03', 6_000))).toBeUndefined();
        expect(at(back('2025-10-29', 10_000), lent('2025-11-03', 6_000))).toBeUndefined();
        // Some of what was over lent again before the year ends is one of the old loans by that example: £2,000 left again.
        expect(at(back('2024-12-20', 14_000), lent('2024-12-27', 4_000), lent('2025-01-05', 6_000))).toBe('warn');
        // What was borrowed before all was repaid is no new loan, nor is less than £5,000 after it.
        expect(at(lent('2025-01-05', 6_000), back('2025-01-20', 13_000))).toBeUndefined();
        expect(at(lent('2025-01-16', 1_500), back('2025-01-19', 8_000), lent('2025-02-11', 4_500))).toBeUndefined();
        // Nor where no one 30 days hold enough repaid and the new loan, or all that it would take is matched already.
        const other = (...list: Transaction[]) => over(year(list, '2024-12-31', { today: '2026-12-31' }))?.level;
        expect(other(lent('2024-07-27', 5_000), back('2024-12-10', 8_000), lent('2024-12-26', 14_500), lent('2025-01-06', 9_000))).toBe('warn');
        expect(other(lent('2024-06-01', 5_000), back('2025-01-01', 4_500), back('2025-01-24', 4_900), lent('2025-02-14', 8_500))).toBeUndefined();
        expect(other(lent('2024-06-01', 19_000), back('2024-12-31', 11_000), back('2025-01-27', 9_500), lent('2025-02-03', 15_500))).toBeUndefined();
      });

      it('says what of a later period’s loans the rule has repaid', () => {
        const rows = [loan, back('2025-09-10', 10_000), lent('2025-09-15', 6_000), lent('2025-09-30', 6_000)];
        expect(views(...rows)[1]!.notes.some((x) => x.text.includes('£10,000.00 of repayments count against this period’s loans by that rule'))).toBe(true);
      });

      it('says nothing of another order where the rule cannot apply, however many small loans there are', () => {
        const rows = Array.from({ length: 300 }, (_, i) => [lent(addDays('2025-01-02', i), 1.01), back(addDays('2025-01-02', i), 1)]).flat();
        expect(year(rows, '2025-12-31', { today: '2026-12-31' }).notes.filter((x) => x.text.includes('s464ZA'))).toEqual([]);
      });

      describe('says that borrowing again can still add tax', () => {
        const soon = (rows: Transaction[], today: string, end = '2024-12-31') => year(rows, end, { today }).notes.find((x) => x.text.includes('in the last 29 days') || x.text.includes('in the last 30 days'))?.text.match(/Borrowing again by (.*?) can still add/)?.[1];
        it('to the last day it can, and not after', () => {
          const rows = [lent('2024-06-01', 20_000), back('2024-12-20', 20_000)];
          expect([soon(rows, '2025-01-10'), soon(rows, '2025-01-18'), soon(rows, '2025-01-19')]).toEqual(['18 Jan 2025', '18 Jan 2025', undefined]);
          // Cleared in the last days of a period with no later one in the books yet.
          expect(soon(rows, '2024-12-28')).toBe('18 Jan 2025');
        });
        it('while relief has brought it to nothing, and not for borrowing in the same period', () => {
          expect(soon([loan, back('2025-09-20', 20_000)], '2025-10-05')).toBe('19 Oct 2025');
          expect(soon([lent('2026-02-01', 10_000), back('2026-06-01', 10_000)], '2026-06-10', '2026-12-31')).toBeUndefined();
        });
        it('by both repayments when neither is £5,000 alone', () => {
          const rows = [lent('2025-06-01', 6_000), back('2025-12-05', 3_000), back('2025-12-28', 3_000)];
          expect(soon(rows, '2025-12-30', '2025-12-31')).toBe('3 Jan 2026');
        });
        it('with what was borrowed again already, and for a period whose loans one repayment shares with another’s', () => {
          expect(soon([lent('2025-06-01', 6_000), back('2025-12-20', 6_000), lent('2026-01-03', 4_000)], '2026-01-04', '2025-12-31')).toBe('18 Jan 2026');
          expect(soon([lent('2024-12-01', 3_000), lent('2025-01-10', 3_000), back('2025-12-20', 6_000)], '2025-12-30', '2025-12-31')).toBe('18 Jan 2026');
        });
      });
    });

    it('leaves the rest of a repayment on the loans it paid', () => {
      // £40,000 clears both years' loans; £20,000 borrowed in the third is matched with the oldest's half, and 2025's stays repaid.
      const rows = [loan, lent('2025-11-20', 20_000), back('2025-12-10', 40_000), lent('2026-01-05', 20_000)];
      const at = (end: string) => year(rows, end, { today: '2027-12-31' }).s455?.tax ?? 0;
      expect(['2024-12-31', '2025-12-31', '2026-12-31'].map(at)).toEqual([675_000, 0, 0]);
    });

    it('works out the same with £1 borrowed between, when the repayment cleared two years’ loans', () => {
      const rows = [loan, lent('2025-11-20', 20_000), back('2025-12-10', 40_000), lent('2026-01-05', 23_000)];
      const at = (more: Transaction[]) => ['2024-12-31', '2025-12-31', '2026-12-31'].map((end) => year([...rows, ...more], end, { today: '2027-12-31' }).s455?.tax ?? 0);
      // £23,000 is matched with all of 2024's £20,000, and £3,000 of 2025's.
      expect(at([])).toEqual([675_000, 101_250, 0]);
      // The £1 is a loan of 2025's own, at 33.75%.
      expect(at([lent('2025-12-15', 1)])).toEqual([675_000, 101_284, 0]);
    });

    describe('takes the £5,000 of all in the 30 days, however it is split', () => {
      const half = back('2025-09-10', 10_000);
      const of = (...rows: Transaction[]) => year([loan, ...rows]).s455;

      it('two loans, the second needing what the first left', () => {
        expect(of(half, lent('2025-09-15', 6_000), lent('2025-09-30', 6_000))).toMatchObject({ relief: 0, tax: 675_000, reborrowed: 1_000_000 });
      });

      it('and more borrowed is never less tax', () => {
        expect(of(half, lent('2025-09-30', 7_000))!.tax).toBe(573_750);
        expect(of(half, lent('2025-09-15', 6_000), lent('2025-09-30', 7_000))!.tax).toBe(675_000);
      });

      it('nor does £1 move it', () => {
        const rows = [half, lent('2025-09-15', 4_999.5), lent('2025-09-30', 7_000)];
        expect(of(...rows)!.tax).toBe(675_000);
        expect(of(...rows, lent('2025-09-12', 1))!.tax).toBe(675_000);
      });

      it('one loan, and two repayments after it', () => {
        expect(of(lent('2025-09-10', 10_000), back('2025-09-15', 6_000), back('2025-09-30', 4_000))).toMatchObject({ relief: 0, tax: 675_000, reborrowed: 1_000_000 });
      });
    });

    it('takes the £5,000 of all lent since, though each later period’s part is less or uneven', () => {
      // £4,000 lent in 2025 and £16,000 in 2026 are both after 2024's loan: 2025's is repaid, and has no tax.
      const rows = [loan, back('2025-12-10', 20_000), lent('2025-12-15', 4_000), lent('2026-01-05', 16_000)];
      expect(['2024-12-31', '2025-12-31', '2026-12-31'].map((end) => year(rows, end, { today: '2027-12-31' }).s455?.tax ?? 0)).toEqual([675_000, 0, 0]);
    });

    it('taxes the year’s return and not the 17-day one after it, in first accounts longer than a year', () => {
      const books = { incorporatedOn: '2024-03-15', tradeStartedOn: '2024-03-15', withinChargeFrom: '2024-03-15', accountingReferenceDate: '03-31', closeInvestmentHolding: false };
      const rows = [loan, lent('2025-03-15', 20_000), back('2025-04-13', 40_000), lent('2025-05-01', 20_000)];
      const at = (period: string) => ct(rows, books, { period, today: '2027-06-30' }).computation!;
      expect([at('2025-03-14'), at('2025-03-31')].map((v) => [v.period.start, v.period.end, v.s455?.tax])).toEqual([
        ['2024-03-15', '2025-03-14', 675_000],
        ['2025-03-15', '2025-03-31', 0],
      ]);
    });

    it('keeps each loan at the rate of the year it was lent in: 33.75% to 5 April 2026, 35.75% from the 6th', () => {
      const rows = (day: string) => [lent(day, 20_000), back('2026-12-30', 20_000), lent('2027-01-02', 20_000)];
      expect(year(rows('2026-04-05'), '2026-12-31', { today: '2027-06-30' }).s455).toMatchObject({ owedAtEnd: 0, tax: 675_000 });
      expect(year(rows('2026-04-06'), '2026-12-31', { today: '2027-06-30' }).s455).toMatchObject({ owedAtEnd: 0, tax: 715_000 });
      // The oldest loan is what the repayments had paid, so it is what is left owed.
      const both = year([lent('2026-04-05', 10_000), lent('2026-04-06', 10_000), back('2026-12-30', 20_000), lent('2027-01-02', 20_000)], '2026-12-31', { today: '2027-06-30' });
      expect(both.s455).toMatchObject({ tax: 337_500 + 357_500 });
    });

    it('says what it cannot work out: borrowing again that was arranged when £15,000 or more was owed (s464ZA(3))', () => {
      const v = year([loan, back('2025-08-01', 20_000), lent('2025-11-01', 20_000)]);
      expect(v.s455!.tax).toBe(0);
      const note = v.notes.find((x) => /s464ZA\(3\)/.test(x.text))!;
      expect(note.level).toBe('warn');
      expect(note.text).toMatch(/borrowed £20,000\.00 since, from 1 Nov 2025/);
      // The loan cleared for the year end, and nothing owed or charged: said all the same.
      const cleared = year([loan, back('2024-10-01', 20_000), lent('2025-02-01', 20_000)]);
      expect(cleared.s455).toBeUndefined();
      expect(cleared.notes.find((x) => /s464ZA\(3\)/.test(x.text))?.level).toBe('warn');
      expect(year([loan, back('2025-08-01', 20_000)]).notes.find((x) => /s464ZA\(3\)/.test(x.text))?.level).toBe('info');
      // Under £15,000 owed, or all of it matched already.
      expect(text(year([lent('2024-06-01', 14_999), back('2025-08-01', 14_999), lent('2025-11-01', 20_000)]))).not.toMatch(/s464ZA\(3\)/);
      expect(text(year([loan, back('2025-09-20', 20_000), lent('2025-10-05', 20_000)]))).not.toMatch(/s464ZA\(3\)/);
    });
  });

  it('says what to know beside every computation: dormant companies and iXBRL filing', () => {
    const r = ct(YEAR, { closeInvestmentHolding: false });
    expect(r.guidance.join(' ')).toMatch(/3 months.*iXBRL/s);
  });
});

describe('the period’s state', () => {
  it('offers to record nothing to pay for an ended, ready period with no tax, and stops when a CT600 says so', () => {
    const rows = [bank('2024-02-01', 1_000, 'SHARES PAID', coded('share-capital')), bank('2024-06-01', -300, 'EXAMPLE SOFTWARE LTD', coded('software-hosting'))];
    const r = ct(rows, { closeInvestmentHolding: false }, { period: '2024-12-31' });
    expect(r.computation!.payable).toBe(0);
    expect(r.computation!.period.offerNothingToPay).toBe(true);
    const filed = ct(rows, { closeInvestmentHolding: false, filings: [{ id: 'fil_000000000001', kind: 'ct600', periodStart: '2024-01-01', periodEnd: '2024-12-31', filedOn: '2025-03-01', figures: { taxPayable: 0 }, addedBy: 'owner' }] }, { period: '2024-12-31' });
    expect(filed.computation!.period).toMatchObject({ status: 'filed' });
    expect(filed.computation!.period.offerNothingToPay).toBeUndefined();
  });

  it('marks a CT600 whose tax differs from the books, and a later period not ready while an earlier one is not', () => {
    const r = ct(YEAR, { closeInvestmentHolding: false, filings: [{ id: 'fil_000000000002', kind: 'ct600', periodStart: '2024-01-01', periodEnd: '2024-12-31', filedOn: '2025-03-01', figures: { taxPayable: 10_000 }, addedBy: 'owner' }] }, { period: '2024-12-31' });
    expect(r.periods[0]).toMatchObject({ differs: true, status: 'filed' });
    const unready = ct(YEAR, { closeInvestmentHolding: false }, { period: '2025-12-31', statements: ['2025-12-31'] }).computation!;
    expect(kinds(unready)).toContain('earlier-not-ready');
  });

  it('works on the earliest ended period with no CT600 next', () => {
    const r = ct(YEAR, { closeInvestmentHolding: false });
    expect(r.next).toBe('2024-12-31');
    expect(r.computation!.period.end).toBe('2024-12-31');
  });
});

describe('as properties over generated plant and sales', () => {
  it('never leaves a pool below nothing, and relieves no more than was spent and brought forward', () => {
    fc.assert(
      fc.property(fc.array(fc.record({ month: fc.integer({ min: 1, max: 30 }), cost: fc.integer({ min: 50, max: 400_000 }), cls: fc.constantFrom('computer' as const, 'office' as const), choice: fc.constantFrom(undefined, 'aia' as const, 'first-year' as const, 'none' as const), connected: fc.boolean() }), { maxLength: 6 }), (items) => {
        const rows = [bank('2024-01-15', 2_000_000, 'EXAMPLE CLIENT LTD', coded('turnover')), ...items.map((it, i) => {
          const d = `${2024 + Math.floor((it.month - 1) / 12)}-${String(((it.month - 1) % 12) + 1).padStart(2, '0')}-1${i}`;
          return bank(d, -it.cost, `EXAMPLE KIT ${i}`, coded(`fixed-assets:${it.cls}:cost`, { asset: { class: it.cls, months: 36, ...(it.choice && !(it.connected && it.choice !== 'none') ? { allowance: it.choice } : {}), ...(it.connected ? { connected: true } : {}) } }));
        })];
        const company = companyOf({ closeInvestmentHolding: false });
        const src = memory(rows, company);
        const r = companyCorporationTax({ src, company, engine: engineOf(src, ['2024-12-31', '2025-12-31', '2026-06-29']), today: '2026-06-30' })!;
        const all = r.periods.map((p) => companyCorporationTax({ src, company, engine: engineOf(src, ['2024-12-31', '2025-12-31', '2026-06-29']), today: '2026-06-30', period: p.end })!.computation!);
        let relieved = 0;
        for (const v of all) {
          for (const p of v.capitalAllowances.pools) expect(p.carriedForward).toBeGreaterThanOrEqual(0);
          relieved += v.capitalAllowances.net;
        }
        const spent = companyLedger(src, CO).assets.reduce((x, a) => x + a.cost, 0);
        expect(relieved).toBeLessThanOrEqual(spent);
        const last = all.at(-1)!;
        expect(relieved + last.carriedForward.mainPool + last.carriedForward.specialPool).toBe(spent);
      }),
      { numRuns: 40 },
    );
  });
});
