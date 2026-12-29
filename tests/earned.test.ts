// Pay earned on timesheets (docs/FORMULAS.md §17, "Earned pay"): matched to the payslips that paid
// it, what is owed and when it should come, its estimated deductions, and that it is pending beside
// the estate, never income or part of it. All data here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { payByEmployer } from '../src/server/analytics/allowances';
import { Coverage } from '../src/server/analytics/coverage';
import { earnedPay, effectiveEarned, estimateDeductions, inferPayroll, owedPay } from '../src/server/analytics/earned';
import { pay, type PayPeriod } from '../src/server/analytics/pay';
import { figureId, transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Account, Figure, Transaction } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';

const stamp = '2026-08-01T00:00:00+00:00';
const PAYROLL = 'Fernbrook Payroll Ltd';
const SHEET = 'Kestrel Labs Ltd';
let dir: string;
let store: Store;
let n = 0;

const credit = (date: string, amount: number): Transaction => ({ id: transactionId('current', date, amount, 'BANK GIRO CREDIT REF FERNBROOK', n++), accountId: 'current', date, amount, currency: 'GBP', description: 'BANK GIRO CREDIT REF FERNBROOK', payee: 'Fernbrook', category: 'salary', source: {} });
const monthEnd = (m: string) => ({ '02': '28', '04': '30', '06': '30', '09': '30', '11': '30' })[m.slice(5)] ?? '31';
const payslip = (month: string, payDate: string, figures: Partial<Record<Figure['kind'], number>>, extra: Partial<Figure> = {}): Figure[] =>
  Object.entries(figures).map(([kind, amount]) => ({ id: figureId(kind, amount, month, PAYROLL, kind, String(n++)), kind: kind as Figure['kind'], label: kind, amount, currency: 'GBP', taxYear: '2026/27', periodStart: `${month}-01`, periodEnd: `${month}-${monthEnd(month)}`, date: payDate, payer: PAYROLL, source: {}, createdAt: stamp, ...extra }));
const earned = (month: string, amount: number, extra: Partial<Figure> = {}, createdAt = stamp): Figure => ({
  id: figureId('earned_pay', amount, `${month}-${monthEnd(month)}`, SHEET, `${month} total`, `${n++}`),
  kind: 'earned_pay',
  label: `${month}: Total Pay`,
  amount,
  currency: 'GBP',
  periodStart: `${month}-01`,
  periodEnd: `${month}-${monthEnd(month)}`,
  payer: SHEET,
  paidBy: PAYROLL,
  work: { role: 'Project 7', daysWorked: amount / 120, rate: 120, ratePer: 'day' },
  source: {},
  createdAt,
  ...extra,
});

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-earned-'));
  store = await Store.open(path.join(dir, 'data'));
  const current: Account = { id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp };
  await store.setAccounts([current]);
  // June's work (£1,320) on the July payslip, in the bank on 24 July; July's timesheet went in late,
  // so the August payslip paid nothing. July (£640) and August (£1,480) are owed.
  await store.addTransactions([credit('2026-07-24', 1244.04)], 'test: pay');
  await store.addFigures(
    [
      ...payslip('2026-07', '2026-07-24', { gross_pay: 1320, tax_deducted: 54.2, national_insurance: 21.76 }),
      ...payslip('2026-08', '2026-08-25', { gross_pay: 0 }),
      earned('2026-06', 1320),
      earned('2026-07', 640),
      earned('2026-08', 1480),
    ],
    'test: figures',
  );
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('earned pay', () => {
  it('each month to the payslip whose gross it makes up, and what is owed, with when', () => {
    const [w] = earnedPay(store, '2026-09-10');
    expect(w).toMatchObject({ key: 'fernbrookpayroll', payroll: PAYROLL, timesheets: ['Kestrel Labs Ltd, Project 7'], lag: { months: 1, source: 'learned' } });
    expect(w!.periods.map((p) => [p.periodEnd, p.status, p.payslip?.periodEnd ?? null, p.paidIn?.amount ?? null])).toEqual([
      ['2026-06-30', 'paid', '2026-07-31', 1244.04],
      ['2026-07-31', 'owed', null, null],
      ['2026-08-31', 'owed', null, null],
    ]);
    expect(w!.periods[1]!.note).toBe('Not on the Aug 2026 payslip, which paid nothing');
    // Both owed months come with the September payslip, on the day of the month pay last arrived.
    expect(w!.expected).toHaveLength(1);
    expect(w!.expected[0]).toMatchObject({ month: '2026-09', payDate: '2026-09-24', gross: 2120, periods: ['2026-07-31', '2026-08-31'], status: 'owed' });
  });

  it('estimates the deductions on the basis the last payslip shows, and what paying two months at once adds', () => {
    const x = earnedPay(store, '2026-09-10')[0]!.expected[0]!;
    // The July payslip's £54.20 is 1257L on a month-1 basis (cumulative would have been nothing).
    expect(x.estimate).toMatchObject({ tax: 214.2, ni: 85.76, pension: null, net: 1820.04, basis: '1257L M1, which gives your last payslip’s tax' });
    expect(x.apart).toEqual({ tax: 86.2, ni: 34.56, extraTax: 128, extraNi: 51.2 });
  });

  it('a printed tax code wins over the one worked out', async () => {
    await store.addFigures(payslip('2026-05', '2026-05-22', { gross_pay: 500, tax_deducted: 100 }, { taxCode: 'BR' }), 'test: older');
    const slips = await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 300, tax_deducted: 60 }, { taxCode: 'BR' }), 'test: br');
    expect(slips).toBe(2);
    await store.addFigures([earned('2026-09', 900)], 'test: sept');
    const x = earnedPay(store, '2026-09-26')[0]!.expected.at(-1)!;
    // Cumulatively, BR on the year's pay would not give the £60, so it is worked on this pay alone.
    expect(x.estimate.basis).toBe('BR M1: the code your last payslip shows, on the basis that gives its tax');
    // BR on this payment alone: 20% of the £3,020 owed (July, August and September).
    expect(x).toMatchObject({ gross: 3020, estimate: { tax: 604 } });
  });

  it('a printed code with no M1 is still worked month by month, pension before tax, when that is what gives its tax', async () => {
    // September pays July and August (£2,120), 5% pension. 811L month 1 on £2,014 after the pension
    // gives £267.40; cumulatively it would have refunded July's £54.20.
    await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 2120, tax_deducted: 267.4, national_insurance: 77.76, pension_contribution_employee: 106 }, { taxCode: '811L' }), 'test: sept');
    await store.addFigures([earned('2026-09', 900)], 'test: sept work');
    const x = earnedPay(store, '2026-10-01')[0]!.expected.at(-1)!;
    expect(x).toMatchObject({ month: '2026-10', gross: 900 });
    // £900 − £45 pension − £676.58 allowance = £178 at 20%; under the NI threshold. Cumulatively it
    // would have been a £321.60 refund, and take-home more than the gross.
    expect(x.estimate).toMatchObject({ tax: 35.6, ni: 0, pension: 45, net: 819.4, basis: '811L M1, pension taken before tax: the code your last payslip shows, on the basis that gives its tax' });
    expect(x.estimate.notes.some((n) => n.includes('may be off'))).toBe(false);
  });

  it('on a cumulative code, a payment counts the pay and tax expected before it in the tax year', async () => {
    // September's payslip gives back July's £54.20: 1257L cumulatively, on £3,440 so far.
    await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 2120, tax_deducted: -54.2 }, { taxCode: '1257L' }), 'test: sept');
    await store.addFigures([earned('2026-09', 5000), earned('2026-10', 5000)], 'test: work');
    const [october, november] = earnedPay(store, '2026-11-10')[0]!.expected;
    // Month 7: £8,440 less £7,337.75 is £1,102 at 20%.
    expect(october).toMatchObject({ month: '2026-10', gross: 5000, estimate: { tax: 220.4, basis: '1257L, as your last payslip shows' } });
    // Month 8: £13,440 less £8,386 is £5,054 at 20%, less October's £220.40.
    expect(november).toMatchObject({ month: '2026-11', gross: 5000, estimate: { tax: 790.4 } });
  });

  it('with the pension before tax, pay expected earlier counts as its taxable pay, not its gross', async () => {
    // September, 5% pension, 500L cumulatively: £3,334 so far less £2,504.50 is £829 at 20%, less July's £54.20.
    await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 2120, tax_deducted: 111.6, pension_contribution_employee: 106 }, { taxCode: '500L' }), 'test: sept');
    await store.addFigures([earned('2026-09', 5000), earned('2026-10', 5000)], 'test: work');
    const [october, november] = earnedPay(store, '2026-11-10')[0]!.expected;
    // Month 7: £3,334 and £4,750 less £2,921.92 is £5,162 at 20%, less £165.80.
    expect(october).toMatchObject({ month: '2026-10', estimate: { tax: 866.6, pension: 250 } });
    // Month 8: £12,834 less £3,339.33 is £9,494 at 20%, less £1,032.40 (£916.40 if October counted as £5,000).
    expect(november).toMatchObject({ month: '2026-11', estimate: { tax: 866.4, pension: 250 } });
  });

  it('pay expected before 6 April is not counted with pay after it', async () => {
    await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 2120, tax_deducted: -54.2 }, { taxCode: '1257L' }), 'test: sept');
    await store.addFigures([earned('2027-02', 5000), earned('2027-03', 5000)], 'test: work');
    const [march, april] = earnedPay(store, '2027-04-01')[0]!.expected;
    expect(march).toMatchObject({ payDate: '2027-03-24', estimate: { tax: 0 } });
    // Month 1 of the new year: £5,000 less £1,048.25 is £3,951, £3,142 of it at 20% and £809 at 40%.
    expect(april).toMatchObject({ payDate: '2027-04-23', estimate: { tax: 952 } });
  });

  it('a printed code that gives the payslip’s tax on no basis is used as printed, and said to be unchecked', async () => {
    await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 2120, tax_deducted: 999 }, { taxCode: '1257L' }), 'test: sept');
    await store.addFigures([earned('2026-09', 900)], 'test: sept work');
    const x = earnedPay(store, '2026-10-01')[0]!.expected.at(-1)!;
    expect(x.estimate.basis).toBe('1257L, as your last payslip shows');
    expect(x.estimate.notes).toContain('The tax code your last payslip shows does not give its tax, cumulatively or month by month: the tax here may be off.');
  });

  it('when the payslip comes, the run it adds up to is paid, and nothing is owed', async () => {
    await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 2120, tax_deducted: 214.2, national_insurance: 85.76 }), 'test: sept');
    await store.addTransactions([credit('2026-09-24', 1820.04)], 'test: pay');
    const [w] = earnedPay(store, '2026-09-30');
    expect(w!.periods.map((p) => [p.status, p.payslip?.periodEnd, p.payslip?.periods])).toEqual([
      ['paid', '2026-07-31', 1],
      ['paid', '2026-09-30', 2],
      ['paid', '2026-09-30', 2],
    ]);
    expect(w!.lag).toEqual({ months: 1, source: 'learned' });
    expect(w!.expected).toEqual([]);
    expect(owedPay([w!])).toBeNull();
  });

  it('pay that reaches the bank before its payslip is imported is no longer owed', async () => {
    await store.addTransactions([credit('2026-09-24', 1820.04)], 'test: pay');
    const [w] = earnedPay(store, '2026-09-30');
    expect(w!.expected[0]).toMatchObject({ status: 'arrived', arrived: { amount: 1820.04, date: '2026-09-24' } });
    expect(w!.periods.slice(1).map((p) => p.status)).toEqual(['arrived', 'arrived']);
    expect(owedPay([w!])).toBeNull();
    // The Pay tab lists the payment under the payroll, saying what it is for.
    const month = pay(store, new Coverage(store), '2026/27', '2026-09-30').employers.find((e) => e.key === 'fernbrookpayroll')!.months.find((m) => m.status === 'no-payslip')!;
    expect(month.note).toMatch(/Jul 2026 and Aug 2026 on your timesheet/);
  });

  it('owed past its pay day is late, and the estate shows it as pending', () => {
    const owed = owedPay(earnedPay(store, '2026-10-01'))!;
    expect(owed).toMatchObject({ gross: 2120, net: 1820.04, next: '2026-09-24', late: true });
    expect(owed.items).toEqual([{ payroll: PAYROLL, gross: 2120, net: 1820.04, payDate: '2026-09-24', periods: ['2026-07-31', '2026-08-31'], status: 'late', kind: 'timesheet' }]);
    expect(owedPay(earnedPay(store, '2026-09-10'))!.late).toBe(false);
  });

  it('how long after the work pay comes is yours to say', async () => {
    await store.setProfile({ ...store.profile, employers: [{ name: 'FERNBROOK PAYROLL LIMITED', payLagMonths: 2 }] });
    const [w] = earnedPay(store, '2026-09-10');
    expect(w!.lag).toEqual({ months: 2, source: 'yours' });
    // July's work with the next payslip (September); August's two months on (October).
    expect(w!.expected.map((x) => [x.month, x.gross])).toEqual([
      ['2026-09', 640],
      ['2026-10', 1480],
    ]);
  });

  it('a later upload of the timesheet replaces a period’s figure; an unmatched payslip pays nothing', async () => {
    await store.addFigures([earned('2026-08', 1560, {}, '2026-09-02T00:00:00+00:00')], 'test: corrected');
    expect(effectiveEarned(store.figures).map((f) => [f.periodEnd, f.amount])).toEqual([
      ['2026-06-30', 1320],
      ['2026-07-31', 640],
      ['2026-08-31', 1560],
    ]);
    // A payslip of £2,000 is no run of the owed months: they stay owed.
    await store.addFigures(payslip('2026-09', '2026-09-24', { gross_pay: 2000 }), 'test: odd');
    expect(earnedPay(store, '2026-09-25')[0]!.periods.filter((p) => p.status !== 'paid').map((p) => p.periodEnd)).toEqual(['2026-07-31', '2026-08-31']);
  });

  it('is never income: not pay for the tax year, and not an employer of its own on the Pay tab', () => {
    expect(payByEmployer(store, taxYear(2026)).map((e) => [e.payer, e.amount])).toEqual([[PAYROLL, 1320]]);
    const p = pay(store, new Coverage(store), '2026/27', '2026-09-10');
    expect(p.employers.map((e) => e.payer)).toEqual([PAYROLL]);
    expect(p.employers[0]!.earned!.periods).toHaveLength(3);
    expect(p.employers[0]!.totals.gross).toBe(1320);
  });

  it('a new timesheet is linked to the payroll an earlier upload was, else the one whose payslip it adds up to', async () => {
    const draft = [{ kind: 'earned_pay' as const, payer: SHEET, periodEnd: '2026-09-30', amount: 700, work: { role: 'Project 7' } }];
    expect(inferPayroll(store, draft).get(SHEET)).toBe(PAYROLL);
    // Without the earlier link: June's £1,320 is exactly the July payslip.
    const fresh = await Store.open(path.join(dir, 'fresh'));
    await fresh.addFigures([...payslip('2026-07', '2026-07-24', { gross_pay: 1320 })], 'test: slip');
    expect(inferPayroll(fresh, [{ kind: 'earned_pay', payer: SHEET, periodEnd: '2026-06-30', amount: 1320 }]).get(SHEET)).toBe(PAYROLL);
    expect(inferPayroll(fresh, [{ kind: 'earned_pay', payer: SHEET, periodEnd: '2026-06-30', amount: 1000 }]).has(SHEET)).toBe(false);
    fresh.stopWatching();
  });
});

describe('the tax basis from the payslips', () => {
  const slip = (payDate: string, gross: number, tax: number, taxCode: string, pension: number | null = null, periodEnd = payDate): PayPeriod => ({
    key: 'p',
    payer: PAYROLL,
    names: [PAYROLL],
    payrollNumbers: [],
    figures: [{ taxCode } as Figure],
    gross,
    tax,
    ni: 0,
    pension,
    studentLoan: null,
    expectedNet: null,
    periodEnd,
    payDate,
    from: payDate,
    to: payDate,
  });

  it('tax held to half the pay does not say which code took it', () => {
    const uncoded = (payDate: string, gross: number, tax: number): PayPeriod => ({ ...slip(payDate, gross, tax, ''), figures: [] });
    // £5,000 in June with no tax taken, then £250 from £500 in July. Any code with £250 or more behind takes that:
    // 1257L is owed £261.40 by then, BR £1,100. In August BR would take £1,450 of £3,000, 1257L £401.60.
    const slips = [uncoded('2026-06-24', 5000, 0), uncoded('2026-07-24', 500, 250)];
    const x = estimateDeductions(slips, 3000, '2026-08-24');
    expect(x).toMatchObject({ tax: null, net: null, basis: null });
    expect(x.notes).toContain('Tax is not estimated: no payslip from this payroll shows a tax code, or tax that a standard code gives.');
    // Printed, the code is known: the limit is what it gives.
    const printed = [slip('2026-06-24', 5000, 0, '1257L'), slip('2026-07-24', 500, 250, '1257L')];
    expect(estimateDeductions(printed, 3000, '2026-08-24')).toMatchObject({ tax: 401.6, basis: '1257L, as your last payslip shows' });
    // Under the limit, the tax still says it is the standard code: £5,650 in all less £4,193 is £1,457 at 20%.
    expect(estimateDeductions([uncoded('2026-06-24', 5000, 0), uncoded('2026-07-24', 650, 291.4)], 3000, '2026-08-24').basis).toBe('1257L, which gives your last payslip’s tax');
  });

  it('the basis that gives the tax exactly beats one only within £1', () => {
    // £1,320 with £4 pension before tax: £1,316 − £1,048.25 → £267 → £53.40 (£54.20 with it left in).
    const x = estimateDeductions([slip('2026-07-24', 1320, 53.4, '1257L M1', 4)], 1320, '2026-08-24');
    expect(x.basis).toBe('1257L M1, pension taken before tax: the code your last payslip shows, on the basis that gives its tax');
    expect(x.tax).toBe(53.4);
  });

  it('when the payslips fit two bases that tax this payment differently, it says so', () => {
    // April's £900 is untaxed either way; May's £1,500 is £60.60 cumulatively, £90.20 month by month.
    const x = estimateDeductions([slip('2026-04-24', 900, 0, '1257L')], 1500, '2026-05-22');
    expect(x.tax).toBe(60.6);
    expect(x.notes).toContain('Your payslips fit more than one way of working the tax (1257L cumulatively; 1257L month 1), and they give different tax here: this uses the first.');
  });

  it('a bare code read as month 1 on one payslip alone is said to rest on it', () => {
    // £1,500 in July taxed £90.20: month 1 (cumulatively it would be nothing, unless an earlier job's pay is carried in).
    const x = estimateDeductions([slip('2026-07-24', 1500, 90.2, '1257L')], 1500, '2026-08-24');
    expect(x.basis).toBe('1257L M1: the code your last payslip shows, on the basis that gives its tax');
    expect(x.notes.some((n) => n.startsWith('Only one payslip shows this code worked month by month'))).toBe(true);
    // Two payslips worked the same way settle it.
    const y = estimateDeductions([slip('2026-06-24', 1500, 90.2, '1257L'), slip('2026-07-24', 1500, 90.2, '1257L')], 1500, '2026-08-24');
    expect(y.notes.some((n) => n.startsWith('Only one payslip'))).toBe(false);
    // April's untaxed £900 fits either way, so it does not count: July alone tells month 1 apart.
    const z = estimateDeductions([slip('2026-04-24', 900, 0, '1257L'), slip('2026-07-24', 1500, 90.2, '1257L')], 1500, '2026-08-24');
    expect(z.basis).toBe('1257L M1: the code your last payslip shows, on the basis that gives its tax');
    expect(z.notes.some((n) => n.startsWith('Only one payslip'))).toBe(true);
  });

  it('two payslips paid the same day count one after the other', () => {
    // Paid together on 24 July (month 4, allowance £4,193): June's £3,144.75 untaxed, then July's
    // £1,500 at £90.20 cumulatively. Month 1 would have taxed June's £419.20, so it is cumulative.
    const x = estimateDeductions([slip('2026-07-24', 1500, 90.2, '1257L', null, '2026-07-31'), slip('2026-07-24', 3144.75, 0, '1257L', null, '2026-06-30')], 1000, '2026-08-24');
    expect(x.basis).toBe('1257L, as your last payslip shows');
  });

  it('paid at once with the pension before tax: each month’s pay less its pension, taxed alone', () => {
    // £2,000 less £100 pension: £1,900 − £1,048.25 → £851 → £170.20. Apart: £1,140 → £18.20, £760 → £0.
    const x = estimateDeductions([slip('2026-07-24', 2000, 170.2, '1257L M1', 100)], 2000, '2026-08-24', [1200, 800]);
    expect(x.tax).toBe(170.2);
    expect(x.apart).toMatchObject({ tax: 18.2, extraTax: 152 });
  });
});
