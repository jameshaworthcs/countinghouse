// The pension annual allowance (docs/FORMULAS.md §11): carried forward earliest year first and used
// once, tapered by the year's income, and capped once flexible income is taken; and the interest low
// pay leaves tax-free on Tax → Allowances. Every figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { Store } from '../src/server/store';
import { defaultCategories } from '../src/shared/categories';
import { PayslipRecordSchema, type Account, type Employment, type Figure, type PayslipRecord, type Transaction } from '../src/shared/schema';
import { computeTax } from '../src/shared/taxcalc';
import { PENSION_CARRY_FORWARD_YEARS, pensionAnnualAllowance, pensionCarryForward, taxYear, type PensionLedgerYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-12-20';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const tx = (accountId: string, date: string, amount: number, category: string, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount, currency: 'GBP', description: 'PAYMENT', category, source: {}, ...extra });
const fig = (kind: Figure['kind'], amount: number, year: string, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'GBP', taxYear: year, source: {}, createdAt: stamp, ...extra });
/** A year's employer contributions, as a pension statement gives them. */
const paid = (amount: number, year: string) => fig('pension_contribution_employer', amount, year, { accountId: 'pension', payer: 'Example Pensions' });

const K = 100_000; // £1,000 in pence
const year = (startYear: number, used: number | null, allowance = 60): PensionLedgerYear => ({ startYear, allowance: allowance * K, used: used === null ? null : used * K });
const unused = (years: PensionLedgerYear[]) => Object.fromEntries(pensionCarryForward(years).map((r) => [r.startYear, r.unused === null ? null : r.unused / K]));

describe('the carry-forward ledger', () => {
  it('£40,000 in 2024/25 and £80,000 in 2025/26 leave nothing of 2024/25, not £20,000', () => {
    expect(unused([year(2024, 40), year(2025, 80)])).toEqual({ 2024: 0, 2025: 0 });
    expect(pensionCarryForward([year(2024, 40), year(2025, 80)])[0]!.drawnBy).toEqual([{ startYear: 2025, amount: 20 * K }]);
  });

  it('draws on the earliest year first, so a later one keeps what it left', () => {
    expect(unused([year(2022, 25, 40), year(2023, 50), year(2024, 40), year(2025, 80)])).toEqual({ 2022: 0, 2023: 5, 2024: 20, 2025: 0 });
  });

  it('reaches back three years and no further', () => {
    expect(unused([year(2021, 0, 40), year(2025, 80)])).toEqual({ 2021: 40, 2025: 0 });
    expect(pensionCarryForward([year(2021, 0, 40), year(2025, 80)]).at(-1)!.uncovered).toBe(20 * K);
    expect(unused([year(2022, 0, 40), year(2025, 80)])).toEqual({ 2022: 20, 2025: 0 });
  });

  it('chains: an excess two years back changes what a later one finds', () => {
    // 2023/24's excess takes 2020/21's, so 2024/25's falls on 2021/22, and so on.
    expect(unused([year(2020, 30, 40), year(2021, 30, 40), year(2022, 30, 40), year(2023, 70), year(2024, 65), year(2025, 50)])).toEqual({ 2020: 0, 2021: 5, 2022: 10, 2023: 0, 2024: 0, 2025: 10 });
  });

  it('counts nothing from a year that is not known, so the years after bear its part', () => {
    expect(unused([year(2023, null), year(2024, 40), year(2025, 80)])).toEqual({ 2023: null, 2024: 0, 2025: 0 });
  });

  it('never makes allowance: what is used, left and drawn adds up, for any years', () => {
    fc.assert(
      fc.property(fc.array(fc.record({ used: fc.option(fc.integer({ min: 0, max: 150 * K }), { nil: null }), allowance: fc.integer({ min: 10 * K, max: 60 * K }) }), { minLength: 1, maxLength: 9 }), (list) => {
        const years = list.map((y, i) => ({ startYear: 2016 + i, ...y }));
        const out = pensionCarryForward(years);
        for (const [i, r] of out.entries()) {
          const y = years[i]!;
          const sum = (l: { amount: number }[]) => l.reduce((s, d) => s + d.amount, 0);
          if (y.used === null) expect([r.unused, r.drew, r.uncovered]).toEqual([null, [], 0]);
          else {
            expect(r.unused! + sum(r.drawnBy)).toBe(Math.max(0, y.allowance - y.used));
            expect(sum(r.drew) + r.uncovered).toBe(Math.max(0, y.used - y.allowance));
          }
          for (const d of r.drew) {
            expect(r.startYear - d.startYear).toBeGreaterThan(0);
            expect(r.startYear - d.startYear).toBeLessThanOrEqual(PENSION_CARRY_FORWARD_YEARS);
          }
          // Earliest first: a year is drawn on only once the ones before it in the window have nothing left.
          expect(r.drew.map((d) => d.startYear)).toEqual([...r.drew.map((d) => d.startYear)].sort((a, b) => a - b));
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe('on Tax → Allowances', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-aa-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setCategories(defaultCategories());
    await store.setAccounts([acct('pension', 'workplace_pension'), acct('saver', 'savings')]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const pension = (label = '2026/27', inputs?: Parameters<typeof allowances>[4]) => allowances(store, label, NOW, undefined, inputs).pension;
  const left = (p: ReturnType<typeof pension>) => Object.fromEntries(p.carryForward.map((c) => [c.taxYear, c.unused]));

  it('£40,000 then £80,000 leaves £0 of 2024/25 to carry into 2026/27, and says who used it', async () => {
    await store.addFigures([paid(40_000, '2024/25'), paid(80_000, '2025/26')], 'test');
    const p = pension();
    expect(left(p)).toEqual({ '2023/24': null, '2024/25': 0, '2025/26': 0 });
    expect(p.carryForward[1]!.basis).toBe('From pension statement totals; its income is not all known, and a high income would make it less; £20,000.00 of it used by 2025/26');
    expect(p.notes).toContain('2025/26 went over its own allowance and used £20,000.00 of 2024/25’s. 2022/23 and 2023/24 would be used first, but what they left is not known, so none is counted.');
    // Seen from 2025/26 itself, nothing had been used yet.
    expect(left(pension('2025/26'))).toEqual({ '2022/23': null, '2023/24': null, '2024/25': 20_000 });
  });

  it('with the earlier years known, the earliest pays first and 2024/25 keeps its £20,000', async () => {
    await store.addFigures([paid(15_000, '2022/23'), paid(60_000, '2023/24'), paid(40_000, '2024/25'), paid(80_000, '2025/26')], 'test');
    expect(left(pension())).toEqual({ '2023/24': 0, '2024/25': 20_000, '2025/26': 0 });
  });

  it('says what covers a year over its own allowance, and what nothing does', async () => {
    await store.addFigures([paid(50_000, '2023/24'), paid(55_000, '2024/25'), paid(60_000, '2025/26'), paid(80_000, '2026/27')], 'test');
    const p = pension();
    expect(p).toMatchObject({ annualAllowance: 60_000, total: 80_000, remaining: 0 });
    expect(p.notes).toContain('What was paid in is £20,000.00 over the year’s allowance: unused allowance covers £10,000.00 of 2023/24’s and £5,000.00 of 2024/25’s, and £5,000.00 is not covered. A tax charge may be due on what is not covered.');
  });

  describe('a payslip whose year to date covers payslips that are not here', () => {
    const job = (id: string, extra: Partial<Employment> = {}): Employment => ({ id, employer: `Example ${id}`, aliases: [], pensionAccountId: 'pension', payrollNumbers: [], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, ...extra });
    /** £2,000 a month, and no pension line unless given: only the year to date says what went in. */
    const payslip = (payDate: string, pension: number, extra: Partial<PayslipRecord> = {}) =>
      PayslipRecordSchema.parse({ id: `pay_${hex()}`, employmentId: 'job', employer: 'Example job', payDate, taxYear: '2026/27', payments: [{ label: 'Salary', amount: 2000 }], deductions: [], totals: { payments: 2000, deductions: 0, net: 2000 }, yearToDate: { gross: 8000, pension }, employerCosts: {}, createdAt: stamp, ...extra });
    const setUp = async (payslips: PayslipRecord[], jobs = [job('job')]) => {
      await store.setEmployments(jobs);
      await store.upsertRecords('payslips', payslips, 'test');
    };
    const came = (amount: number, category: 'contribution' | 'employer-contribution', ...dates: string[]) => store.addTransactions(dates.map((d) => tx('pension', d, amount, category)), 'test');
    const [april, may, june, july, august, september] = ['2026-04-28', '2026-05-28', '2026-06-28', '2026-07-28', '2026-08-28', '2026-09-28'] as const;

    it('counts once what the account shows came in for them', async () => {
      await setUp([payslip('2026-07-25', 800)]);
      expect(pension()).toMatchObject({ personal: 800, total: 800 });
      // July's own money has not arrived yet; then it has; then another payment of your own.
      await came(200, 'contribution', april, may, june);
      expect(pension()).toMatchObject({ personal: 800, total: 800 });
      await came(200, 'contribution', july);
      expect(pension()).toMatchObject({ personal: 800, total: 800, remaining: 59_200 });
      await came(1000, 'contribution', '2026-11-10');
      expect(pension()).toMatchObject({ personal: 1800, total: 1800 });
    });

    it('takes none of the employer’s money for yours', async () => {
      await setUp([payslip('2026-07-25', 320)]);
      await came(80, 'contribution', april, may, june);
      await came(120, 'employer-contribution', april, may, june);
      expect(pension()).toMatchObject({ personal: 320, employer: 360, total: 680 });
    });

    it('counts the employer’s money on the payslip once, when it arrives apart from yours', async () => {
      await setUp([payslip('2026-07-25', 800, { employerCosts: { pension: 300 } })]);
      await came(200, 'contribution', april, may, june, july);
      await came(300, 'employer-contribution', april, may, june, july);
      expect(pension()).toMatchObject({ personal: 800, employer: 1200, total: 2000 });
    });

    it('leaves what came after the pay date to count: later months, and a payment of your own', async () => {
      await setUp([payslip('2026-07-25', 800)]);
      await came(1000, 'contribution', '2026-08-10');
      expect(pension()).toMatchObject({ personal: 1800 });
    });

    it('counts too much, never too little, when the rows do not add up to it', async () => {
      await setUp([payslip('2026-07-25', 800)]);
      // £1,200 at the least: April to June are not in the account, and July's could be any of these.
      await came(200, 'contribution', july, august, september);
      expect(pension().personal).toBe(1400);
    });

    it.each([
      ['a month missing from the account', [[200, 'contribution', [april, may]]], 1200],
      ['a payment of your own among them', [[200, 'contribution', [april, may, june]], [1000, 'contribution', ['2026-05-10']]], 2400],
      ['only rows that are both together', [[300, 'employer-contribution', [april, may, june, july]]], 2000],
    ] as const)('counts in full with %s', async (_what, rows, total) => {
      await setUp([payslip('2026-07-25', 800)]);
      for (const [amount, category, dates] of rows) await came(amount, category, ...dates);
      expect(pension().total).toBe(total);
    });

    it('does not take the next month’s money for the payslip’s own, when its own can have come before its pay date', async () => {
      await setUp([payslip('2026-07-25', 800)]);
      // April's is not in the account and July's is. August's, on top of the £800 to July, looks just like July's.
      await came(200, 'contribution', '2026-05-20', '2026-06-20', '2026-07-20', '2026-08-20');
      expect(pension()).toMatchObject({ personal: 1000, total: 1000 });
    });

    it('knows of a gap when the payslip before does not print its pay to date', async () => {
      const first = payslip('2026-04-25', 200, { deductions: [{ label: 'Pension', amount: 200 }], yearToDate: { pension: 200 } });
      await setUp([first, payslip('2026-07-25', 800)]);
      await came(200, 'contribution', april, may, june, july);
      expect(pension()).toMatchObject({ personal: 800, total: 800 });
    });

    it('looks no further back than the job, and at no account another job pays into at the time', async () => {
      const before = job('before', { startedOn: '2024-01-01', endedOn: '2026-08-31' });
      const slip = payslip('2026-11-25', 600, { yearToDate: { gross: 6000, pension: 600 } });
      await setUp([slip], [before, job('job', { startedOn: '2026-09-01' })]);
      await came(200, 'contribution', april, may, june, july, august, september, '2026-10-28', '2026-11-28');
      // £1,000 of the job before, and £600 of this one.
      expect(pension()).toMatchObject({ personal: 1600, total: 1600 });
      // Both at once: whose money it is cannot be told, so none is taken off.
      await store.setEmployments([job('before', { startedOn: '2024-01-01' }), job('job', { startedOn: '2026-09-01' })]);
      expect(pension().personal).toBe(2200);
    });
  });

  it('£300,000 of salary tapers the allowance to £40,000', async () => {
    await store.setProfile({ ...store.profile, grossSalary: 300_000 });
    const p = pension();
    expect(p.annualAllowance).toBe(40_000);
    expect(p.remaining).toBe(40_000);
    expect(p.notes[0]).toBe('Your annual allowance is tapered from £60,000 to £40,000: your adjusted income (with your employer’s contributions) is about £300,000, over £260,000, and your threshold income about £300,000, over £200,000, estimated.');
  });

  it('adds the employer’s contributions to adjusted income, and takes relief-at-source ones off threshold income', async () => {
    // £250,000 on a P60 and £30,000 from the employer: adjusted £280,000, so £10,000 less.
    await store.addFigures([fig('gross_pay', 250_000, '2025/26', { payer: 'Example Ltd', label: 'P60', periodStart: '2025-04-06', periodEnd: '2026-04-05' }), paid(30_000, '2025/26')], 'test');
    expect(pension('2025/26')).toMatchObject({ annualAllowance: 50_000, total: 30_000, remaining: 20_000 });
    // What a tapered year leaves to carry forward is of its tapered allowance.
    expect(left(pension('2026/27'))['2025/26']).toBe(20_000);
    // £55,000 gross into a SIPP brings threshold income to £195,000: no taper, whatever the adjusted income.
    await store.setAccounts([...store.accounts, acct('sipp', 'sipp')]);
    await store.addTransactions([tx('sipp', '2025-06-01', 44_000, 'contribution'), tx('sipp', '2025-07-01', 11_000, 'tax-relief')], 'test');
    expect(pension('2025/26').annualAllowance).toBe(60_000);
  });

  it('never tapers below £10,000, nor anyone at £200,000 or less, and uses each year’s own limits', () => {
    expect(pensionAnnualAllowance(taxYear(2026), { threshold: 500_000, adjusted: 500_000 })).toBe(10_000);
    expect(pensionAnnualAllowance(taxYear(2026), { threshold: 200_000, adjusted: 400_000 })).toBe(60_000);
    expect(pensionAnnualAllowance(taxYear(2026), { threshold: 210_000, adjusted: 260_001 })).toBe(60_000);
    expect(pensionAnnualAllowance(taxYear(2022), { threshold: 300_000, adjusted: 300_000 })).toBe(10_000);
    expect(pensionAnnualAllowance(taxYear(2022), { threshold: 400_000, adjusted: 400_000 })).toBe(4000);
  });

  it('after flexible income, £10,000 a year and nothing carried forward', async () => {
    await store.addFigures([paid(10_000, '2024/25'), paid(5000, '2025/26'), paid(12_000, '2026/27')], 'test');
    expect(pension()).toMatchObject({ annualAllowance: 60_000, remaining: 48_000 });
    const p = pension('2026/27', { flexiblyAccessedOn: '2025-11-03' });
    expect(p).toMatchObject({ annualAllowance: 10_000, total: 12_000, remaining: 0 });
    expect(left(p)).toEqual({ '2023/24': null, '2024/25': 0, '2025/26': 0 });
    expect(p.notes[0]).toBe('You took flexible income from a pension on 3 Nov 2025, so what is paid into money purchase pensions after it is limited to £10,000 a year, and unused allowance from earlier years cannot cover more.');
    // A year that ended before it is as it was.
    expect(pension('2024/25', { flexiblyAccessedOn: '2025-11-03' })).toMatchObject({ annualAllowance: 60_000, remaining: 50_000 });
  });

  it('the day in your profile is the one, with nothing passed in: £10,000 from then on, on the return’s advice too', async () => {
    await store.addFigures([paid(10_000, '2024/25'), paid(5000, '2025/26'), paid(12_000, '2026/27')], 'test');
    const before = pension();
    expect(before.annualAllowance).toBe(60_000);
    expect(left(before)['2024/25']).toBe(50_000);
    await store.setProfile({ ...store.profile, pensionFlexiblyAccessedOn: '2025-11-03' });
    const p = pension();
    expect(p).toMatchObject({ annualAllowance: 10_000, total: 12_000, remaining: 0 });
    expect(left(p)).toEqual({ '2023/24': null, '2024/25': 0, '2025/26': 0 });
    expect(p).toEqual(pension('2026/27', { flexiblyAccessedOn: '2025-11-03' }));
    expect(p.notes.join(' ')).not.toContain('That is not known here');
    // A year that ended before it is as it was, and one passed in still wins.
    expect(pension('2024/25')).toMatchObject({ annualAllowance: 60_000 });
    expect(pension('2025/26', { flexiblyAccessedOn: '2027-01-01' })).toMatchObject({ annualAllowance: 60_000 });
  });

  it('a day still to come changes nothing yet, and says so', async () => {
    await store.addFigures([paid(25_000, '2025/26'), paid(8000, '2026/27')], 'test');
    const before = pension();
    // NOW is 20 December 2026.
    await store.setProfile({ ...store.profile, pensionFlexiblyAccessedOn: '2027-01-01' });
    const p = pension();
    expect(p).toMatchObject({ annualAllowance: 60_000, remaining: 52_000, carryForward: before.carryForward });
    expect(p.notes.join(' ')).toContain('Your profile says you will take flexible income from a pension on 1 Jan 2027. Nothing changes until then');
    expect(p.notes.join(' ')).not.toContain('You took flexible income');
    // On the day itself it has been taken.
    await store.setProfile({ ...store.profile, pensionFlexiblyAccessedOn: NOW });
    expect(pension().notes.join(' ')).toContain('You took flexible income from a pension on 20 Dec 2026');
  });

  it('taken on 5 April, what a statement says went in that year came before it: its own allowance stands, and the limit starts the next day', async () => {
    await store.addFigures([paid(5000, '2024/25'), paid(25_000, '2025/26'), paid(8000, '2026/27')], 'test');
    await store.setProfile({ ...store.profile, pensionFlexiblyAccessedOn: '2026-04-05' });
    const year = pension('2025/26');
    expect(year).toMatchObject({ annualAllowance: 60_000, total: 25_000, remaining: 35_000 });
    expect(left(year)['2024/25']).toBe(55_000);
    expect(year.notes).toContain('You took flexible income from a pension on 5 Apr 2026, the last day of 2025/26. What was paid in earlier in the year came before it, so the year’s own allowance applies to it. From 2026/27, only £10,000 a year can go into money purchase pensions, with nothing carried forward.');
    expect(pension('2026/27')).toMatchObject({ annualAllowance: 10_000, remaining: 2000 });
    expect(left(pension('2026/27'))['2025/26']).toBe(0);
    // A day earlier, a yearly total cannot say what came after, so all of it counts, and that is said.
    await store.setProfile({ ...store.profile, pensionFlexiblyAccessedOn: '2026-04-04' });
    expect(pension('2025/26')).toMatchObject({ annualAllowance: 10_000, remaining: 0 });
    expect(pension('2025/26').notes).toContain('A statement gives one total for the year, so all of it is counted as paid in after that day.');
  });

  it('in the year of the withdrawal, only what is paid in after it counts against the £10,000', async () => {
    await store.addTransactions([tx('pension', '2026-05-10', 20_000, 'employer-contribution'), tx('pension', '2026-09-01', 1000, 'employer-contribution'), tx('pension', '2026-10-10', 4000, 'employer-contribution')], 'test');
    // Paid on the day itself is before: £20,000 and £1,000, then £4,000 of the £10,000.
    expect(pension('2026/27', { flexiblyAccessedOn: '2026-09-01' })).toMatchObject({ annualAllowance: 31_000, total: 25_000, remaining: 6000 });
  });

  it('a low earner’s £3,000 of interest on £13,000 of pay is all tax-free, as the liability has it', async () => {
    await store.addFigures([fig('gross_pay', 13_000, '2025/26', { payer: 'Example Ltd', label: 'P60', periodStart: '2025-04-06', periodEnd: '2026-04-05' }), fig('interest_paid', 3000, '2025/26', { accountId: 'saver' })], 'test');
    const s = allowances(store, '2025/26', NOW).savings;
    expect(s).toMatchObject({ interest: 3000, allowance: 5570, remaining: 2570, band: 'basic', bandBasis: 'documents' });
    expect(s.notes[0]).toBe('£5,570 of interest can be tax-free: £4,570 at the 0% starting rate for savings and the £1,000 Personal Savings Allowance. A pension you receive, rent or other income not in your band below would use the first of it up.');
    expect(computeTax({ ty: taxYear(2025), nonSavings: { employment: 13_000 }, savings: 3000, dividends: 0 }).lines.filter((l) => l.id.startsWith('savings') && l.tax)).toEqual([]);
    // Nor does Self Assessment prep say tax is due on it, or that it may mean a return.
    const sa = selfAssessment(store, '2025/26');
    expect(sa.sections.flatMap((x) => x.items).find((i) => i.id === 'interest')!.notes[0]).toBe('This is within what you can earn tax-free (£5,570). You still enter it if you file a return.');
    expect(sa.mayNeedToFile.some((r) => r.reason.startsWith('Interest above'))).toBe(false);
  });

  it('above £17,570 only the Personal Savings Allowance is left, as before', async () => {
    await store.addFigures([fig('gross_pay', 30_000, '2025/26', { payer: 'Example Ltd', label: 'P60', periodStart: '2025-04-06', periodEnd: '2026-04-05' }), fig('interest_paid', 3000, '2025/26', { accountId: 'saver' })], 'test');
    expect(allowances(store, '2025/26', NOW).savings).toMatchObject({ allowance: 1000, remaining: 0 });
    expect(selfAssessment(store, '2025/26').mayNeedToFile.map((r) => r.reason)).toContain('Interest above your Personal Savings Allowance');
  });

  it('with the year’s pay not known, says the starting rate may apply and does not count it', async () => {
    await store.addFigures([fig('interest_paid', 3000, '2025/26', { accountId: 'saver' })], 'test');
    const s = allowances(store, '2025/26', NOW).savings;
    expect(s).toMatchObject({ allowance: 1000, bandBasis: 'minimum' });
    expect(s.notes.join(' ')).toMatch(/under £17,570, more of this interest is tax-free: up to £5,000 at the 0% starting rate/);
  });

  // ─── Income that is not pay ────────────────────────────────────────────────────────────────────

  const p60 = (amount: number, label = '2025/26') => fig('gross_pay', amount, label, { payer: 'Example Ltd', label: 'P60', periodStart: `${label.slice(0, 4)}-04-06`, periodEnd: `${Number(label.slice(0, 4)) + 1}-04-05` });
  const interest = (amount: number, label = '2025/26') => fig('interest_paid', amount, label, { accountId: 'saver' });
  const answers = (label: string, entries: Record<string, number | string | boolean | null>) => store.setReturns([{ id: label.replace('/', '-'), taxYear: label, entries: Object.fromEntries(Object.entries(entries).map(([k, value]) => [k, { value, updatedAt: stamp }])), updatedAt: stamp }], 'test: return');

  it('£10,000 of rent on £13,000 of pay uses up the starting rate: £1,000 of £5,500 interest is tax-free, and £900 is due', async () => {
    await store.addFigures([p60(13_000), fig('rental_income', 10_000, '2025/26', { payer: 'Example Lettings' }), interest(5500)], 'test');
    const a = allowances(store, '2025/26', NOW);
    expect(a.savings).toMatchObject({ interest: 5500, allowance: 1000, remaining: 0 });
    expect(a.taxBand).toMatchObject({ total: 28_500, basis: 'documents' });
    expect(a.taxBand.lines).toContainEqual({ label: 'Rent', amount: 10_000, kind: 'self-employment' });
    const taxed = (savings: number) => computeTax({ ty: taxYear(2025), nonSavings: { employment: 13_000, property: 10_000 }, savings, dividends: 0 }).incomeTaxCharged;
    expect(taxed(5500) - taxed(0)).toBe(900);
    expect(taxed(a.savings.allowance) - taxed(0)).toBe(0);
  });

  it('£80,000 of rent on £210,000 of pay, with £20,000 from the employer, tapers the allowance to £35,000', async () => {
    await store.addFigures([p60(210_000), fig('rental_income', 80_000, '2025/26', { payer: 'Example Lettings' }), paid(20_000, '2025/26')], 'test');
    expect(pension('2025/26')).toMatchObject({ annualAllowance: 35_000, total: 20_000, remaining: 15_000 });
  });

  it('other income and the pensions on your return count too; your figure on the return over a document’s', async () => {
    await store.addFigures([p60(9000), fig('other_income', 6000, '2025/26'), interest(3000)], 'test');
    // £15,000 of other income: £2,570 at the starting rate, and £1,000.
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(3570 + 0);
    await answers('2025/26', { 'q:pensions-benefits': true, 'TR3:8': 1500, 'TR3:11': 500, 'q:other-income': true, 'TR3:17': 7000, 'TR3:18': 900 });
    const a = allowances(store, '2025/26', NOW);
    // £9,000 + £2,000 + £6,100 = £17,100: £470 left at the starting rate.
    expect(a.taxBand.lines.filter((l) => l.kind === 'self-employment').map((l) => l.amount)).toEqual([2000, 6100]);
    expect(a.savings.allowance).toBe(1470);
    // Said not to have had any: the boxes left behind count for nothing.
    await answers('2025/26', { 'q:pensions-benefits': false, 'TR3:8': 1500 });
    expect(allowances(store, '2025/26', NOW).taxBand.lines.some((l) => /Pensions/.test(l.label))).toBe(false);
  });

  it('income with no amount here leaves only the Personal Savings Allowance, and says why', async () => {
    await store.addFigures([p60(13_000), interest(3000)], 'test');
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(5570);
    for (const [q, what] of [['q:property', 'income from property'], ['q:pensions-benefits', 'pensions or taxable benefits'], ['q:trusts', 'a trust or estate'], ['q:foreign-other', 'income from abroad'], ['q:self-employment', 'work for yourself']] as const) {
      await answers('2025/26', { [q]: true });
      const s = allowances(store, '2025/26', NOW).savings;
      expect(s.allowance, q).toBe(1000);
      expect(s.notes.join(' '), q).toContain(`Not worked out, since not all of your income is settled: ${what}.`);
    }
    // Benefits paid in may be taxed (a State Pension): the same, until you say you had none; Child Benefit never is.
    await answers('2025/26', {});
    await store.addTransactions([tx('saver', '2025-08-01', 96, 'benefits', { description: 'CHILD BENEFIT' })], 'test');
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(5570);
    await store.addTransactions([tx('saver', '2025-08-02', 900, 'benefits', { description: 'DWP EXAMPLE' })], 'test');
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(1000);
    await answers('2025/26', { 'q:pensions-benefits': false });
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(5570);
  });

  it('last year’s P60, which may be for part of a year, gives no low-pay room in a year still running; your salary in Settings does', async () => {
    // A job started in January: its £13,000 P60 is a quarter's pay.
    await store.addFigures([p60(13_000, '2025/26'), interest(3000, '2026/27')], 'test');
    const live = () => allowances(store, '2026/27', NOW).savings;
    expect(live()).toMatchObject({ allowance: 1000, bandBasis: 'estimate' });
    expect(live().notes.join(' ')).toMatch(/under £17,570, more of this interest is tax-free/);
    await store.setProfile({ ...store.profile, grossSalary: 13_500 });
    expect(live()).toMatchObject({ allowance: 5070, bandBasis: 'estimate' });
    // This year's P45 is not the whole year's pay either, until the year is over.
    await store.setProfile({ ...store.profile, grossSalary: undefined });
    await store.addFigures([p60(14_000, '2026/27')], 'test');
    expect(live()).toMatchObject({ allowance: 1000, bandBasis: 'documents' });
    expect(allowances(store, '2026/27', '2027-06-01').savings.allowance).toBe(4570);
  });

  // ─── Pay known only in part ────────────────────────────────────────────────────────────────────

  it('£170,000 of take-home pay and no P60: what 2024/25 left is not said, since its allowance may have been tapered', async () => {
    await store.setAccounts([...store.accounts, acct('current', 'current')]);
    await store.addTransactions([tx('current', '2024-09-30', 170_000, 'salary', { description: 'EXAMPLE EMPLOYER' })], 'test');
    await store.addFigures([paid(10_000, '2024/25'), paid(10_000, '2025/26')], 'test');
    const p = pension();
    const y = p.carryForward.find((c) => c.taxYear === '2024/25')!;
    expect(y).toEqual({ taxYear: '2024/25', unused: null, basis: 'The allowance for this year may have been tapered: its income is known only in part (at least £170,000). Import its P60 to settle it.' });
    // Its own page says the same of the year.
    expect(pension('2024/25').notes.join(' ')).toContain('The tapered annual allowance may apply (down to £10,000) if the rest of your income takes you over the £200,000 threshold: your income is known only in part (at least £170,000). Import your P60 to settle it.');
    // 2025/26, with no pay known at all, is offered with the caveat in plain sight.
    expect(p.carryForward.find((c) => c.taxYear === '2025/26')!.unused).toBe(50_000);
    expect(p.notes.join(' ')).toContain('Your income for 2025/26 is not all known, so its allowance is taken as not tapered');
    // The P60 settles it: £250,000 is under £260,000.
    await store.addFigures([p60(250_000, '2024/25')], 'test');
    expect(pension().carryForward.find((c) => c.taxYear === '2024/25')!.unused).toBe(50_000);
  });

  it('a year not certain never makes a later year’s excess look covered', async () => {
    await store.setAccounts([...store.accounts, acct('current', 'current')]);
    await store.addTransactions([tx('current', '2024-09-30', 170_000, 'salary', { description: 'EXAMPLE EMPLOYER' })], 'test');
    // 2024/25 may have as little as £19,623 of allowance (£340,755 with the employer's £20,000), all of it used: none can be counted on.
    await store.addFigures([paid(40_000, '2023/24'), p60(50_000, '2023/24'), paid(20_000, '2024/25'), paid(90_000, '2025/26'), p60(50_000, '2025/26')], 'test');
    expect(left(pension())).toEqual({ '2023/24': 0, '2024/25': null, '2025/26': 0 });
  });

  it('pay to a date is carried on for the year before the taper is ruled out, and modest pay raises no doubt', async () => {
    const soFar = (amount: number) => fig('gross_pay', amount, '2024/25', { payer: 'Example Ltd', source: { importId: 'imp_20240101_000000_aaaa' }, label: 'Pay', periodStart: '2024-04-06', periodEnd: '2024-07-05' });
    await store.addFigures([paid(10_000, '2024/25'), soFar(80_000)], 'test');
    expect(pension().carryForward.find((c) => c.taxYear === '2024/25')!.unused).toBeNull();
    const other = await Store.open(path.join(dir, 'other'));
    await other.setAccounts([acct('pension', 'workplace_pension')]);
    await other.addFigures([paid(10_000, '2024/25'), soFar(12_000)], 'test');
    expect(allowances(other, '2026/27', NOW).pension.carryForward.find((c) => c.taxYear === '2024/25')!.unused).toBe(50_000);
    other.stopWatching();
  });

  it('says the money purchase annual allowance may apply, until the app can be told', () => {
    const note = 'If you have ever taken flexible income from a pension, only £10,000 a year can go into money purchase pensions after it (the money purchase annual allowance), with nothing carried forward. That is not known here, so it is not in these figures.';
    expect(pension().notes).toContain(note);
    expect(pension('2026/27', { flexiblyAccessedOn: '2025-11-03' }).notes).not.toContain(note);
  });

  // ─── Income there was that is not counted ──────────────────────────────────────────────────────

  it('a Yes to property with no amount leaves what a year carried forward not known, and says what would settle it', async () => {
    await store.addFigures([p60(120_000), paid(10_000, '2025/26')], 'test');
    expect(left(pension())['2025/26']).toBe(50_000);
    await answers('2025/26', { 'q:property': true });
    const p = pension();
    expect(p.carryForward.find((c) => c.taxYear === '2025/26')).toEqual({ taxYear: '2025/26', unused: null, basis: 'The allowance for this year may have been tapered: its income is not all known (at least £120,000, without income from property). Give the rest in pounds on its return, or add its exchange rate, to settle it.' });
    // The year's own page says the same of itself.
    expect(pension('2025/26').notes.join(' ')).toContain('The tapered annual allowance may apply (down to £10,000) if the rest of your income takes you over the £200,000 threshold: your income is not all known (at least £120,000, without income from property)');
    // Its rent settles it.
    await store.addFigures([fig('rental_income', 5000, '2025/26', { payer: 'Example Lettings' })], 'test');
    expect(left(pension())['2025/26']).toBe(50_000);
  });

  it('a P60 in dollars with no exchange rate does too, until there is one', async () => {
    await store.addFigures([fig('gross_pay', 300_000, '2025/26', { currency: 'USD', payer: 'Example Inc', label: 'W-2', periodStart: '2025-04-06', periodEnd: '2026-04-05' }), paid(10_000, '2025/26')], 'test');
    expect(pension().carryForward.find((c) => c.taxYear === '2025/26')).toMatchObject({ unused: null, basis: expect.stringContaining('income in USD, which has no exchange rate') as string });
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    expect(left(pension())['2025/26']).toBe(50_000);
    // $400,000 at 0.75 is £300,000, and £10,000 from the employer: £25,000 less.
    await store.addFigures([fig('gross_pay', 100_000, '2025/26', { currency: 'USD', payer: 'Example Second Inc', label: 'W-2', periodStart: '2025-04-06', periodEnd: '2026-04-05' })], 'test');
    expect(left(pension())['2025/26']).toBe(25_000);
  });

  it('a year not certain “may have” used what earlier years left: it is never said to have', async () => {
    await store.addFigures([paid(40_000, '2024/25'), p60(50_000, '2024/25'), paid(30_000, '2025/26'), p60(120_000)], 'test');
    await answers('2025/26', { 'q:trusts': true });
    const p = pension();
    expect(p.carryForward.find((c) => c.taxYear === '2024/25')).toMatchObject({ unused: 0, basis: 'From pension statement totals; up to £20,000.00 of it may have been used by 2025/26' });
    expect(p.notes.join(' ')).toContain('2025/26 may have gone over its own allowance and used up to £20,000.00 of 2024/25’s');
  });

  it('£9,000 paid in as Other income is not left out unsaid: only the Personal Savings Allowance until you say what it was', async () => {
    await store.addFigures([p60(9000), interest(9570)], 'test');
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(9570);
    await store.addTransactions([tx('saver', '2025-06-01', 4500, 'other-income', { description: 'EXAMPLE TENANT' }), tx('saver', '2025-12-01', 4500, 'other-income', { description: 'EXAMPLE TENANT' })], 'test');
    const a = allowances(store, '2025/26', NOW);
    expect(a.savings).toMatchObject({ interest: 9570, allowance: 1000 });
    expect(a.savings.notes.join(' ')).toContain('Not worked out, since not all of your income is settled: £9,000.00 paid into your accounts as Other income, which may be taxed. Its questions on Self Assessment prep settle it.');
    expect(a.taxBand.notes.join(' ')).toContain('£9,000.00 paid into your accounts as Other income');
    // Said to be none of it taxed, it is not; given its amount, it counts.
    await answers('2025/26', { 'q:other-income': false });
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(9570);
    await answers('2025/26', { 'q:other-income': true, 'TR3:17': 9000 });
    // £18,000 of other income: past the starting rate.
    expect(allowances(store, '2025/26', NOW).savings.allowance).toBe(1000);
  });

  it('counts what was paid in as Other income towards a taper it could bring, and no further', async () => {
    await store.addFigures([p60(190_000), paid(10_000, '2025/26')], 'test');
    await store.addTransactions([tx('saver', '2025-06-01', 9000, 'other-income')], 'test');
    // £199,000 at most: under the threshold.
    expect(left(pension())['2025/26']).toBe(50_000);
    await store.addTransactions([tx('saver', '2025-07-01', 90_000, 'other-income')], 'test');
    expect(left(pension())['2025/26']).toBeNull();
  });
});
