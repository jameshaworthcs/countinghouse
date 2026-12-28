// Pay month by month (docs/FORMULAS.md §17): payslips matched to what reached the bank. All data
// here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { payByEmployer, unexplainedSalary } from '../src/server/analytics/allowances';
import { Coverage } from '../src/server/analytics/coverage';
import { ADVANCE_LINE, fromEmployer, pairPay, pay } from '../src/server/analytics/pay';
import { figureId, payslipId, transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Account, Figure, PayslipRecord, Transaction } from '../src/shared/schema';
import { addDays, addMonths } from '../src/shared/dates';
import { taxYearOf } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
let dir: string;
let store: Store;
let n = 0;
const credit = (date: string, amount: number, payee: string, description: string): Transaction => ({ id: transactionId('current', date, amount, description, n++), accountId: 'current', date, amount, currency: 'GBP', description, payee, category: 'salary', source: {} });
const payslip = (month: string, payDate: string, figures: Partial<Record<Figure['kind'], number>>, payer = 'Larchwood Data Ltd'): Figure[] =>
  Object.entries(figures).map(([kind, amount]) => ({ id: figureId(kind, amount, month, payer, kind, String(n++)), kind: kind as Figure['kind'], label: kind, amount, currency: 'GBP', taxYear: '2026/27', periodStart: `${month}-01`, periodEnd: `${month}-${month.endsWith('-02') ? '28' : month.endsWith('-09') || month.endsWith('-06') ? '30' : '31'}`, date: payDate, payer, source: {}, createdAt: stamp }));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-pay-'));
  store = await Store.open(path.join(dir, 'data'));
  const current: Account = { id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp };
  await store.setAccounts([current]);
  await store.addTransactions(
    [
      credit('2026-06-25', 2000, 'Oakfield Engineering', 'BANK GIRO CREDIT REF OAKFIELD ENGINEERING'),
      credit('2026-07-28', 812.4, 'Larchwood Data', 'FASTER PAYMENTS RECEIPT REF.Larchwood July FROM LARCHWOOD DATA LTD'),
      credit('2026-06-28', 1600, 'Larchwood Data', 'FASTER PAYMENTS RECEIPT FROM LARCHWOOD DATA LTD'),
      { id: transactionId('current', '2026-09-20', -5, 'COFFEE', n++), accountId: 'current', date: '2026-09-20', amount: -5, currency: 'GBP', description: 'COFFEE', category: 'coffee', source: {} },
      { id: transactionId('current', '2026-06-01', -5, 'COFFEE', n++), accountId: 'current', date: '2026-06-01', amount: -5, currency: 'GBP', description: 'COFFEE', category: 'coffee', source: {} },
    ],
    'test: transactions',
  );
  await store.addFigures(
    [
      ...payslip('2026-06', '2026-06-28', { gross_pay: 2000, tax_deducted: 200, national_insurance: 100, pension_contribution_employee: 50 }),
      ...payslip('2026-07', '2026-08-05', { gross_pay: 812.4, tax_deducted: 0, national_insurance: 0 }),
      ...payslip('2026-08', '2026-09-05', { gross_pay: 1105.25, tax_deducted: 0, national_insurance: 0 }),
      ...payslip('2026-09', '2026-10-05', { gross_pay: 1105.25, tax_deducted: 0, national_insurance: 0 }),
    ],
    'test: payslips',
  );
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('pay month by month', () => {
  it('knows an employer’s payments by its name, however the bank writes it', () => {
    expect(fromEmployer({ description: 'FASTER PAYMENTS RECEIPT FROM LARCHWOOD DATA LTD', payee: undefined }, 'Larchwood Data Ltd')).toBe(true);
    expect(fromEmployer({ description: 'BANK GIRO CREDIT', payee: 'Larchwood Data' }, 'LARCHWOOD DATA LIMITED')).toBe(true);
    expect(fromEmployer({ description: 'BANK GIRO CREDIT REF OAKFIELD', payee: 'Oakfield' }, 'Larchwood Data Ltd')).toBe(false);
  });

  it('each payslip against what reached the bank: paid, differs, not seen, due', () => {
    const p = pay(store, new Coverage(store), '2026/27', '2026-09-29');
    const larch = p.employers.find((e) => e.payer === 'Larchwood Data Ltd')!;
    expect(larch.months.map((m) => [m.periodEnd, m.status, m.expectedNet, m.paidIn?.amount ?? null])).toEqual([
      ['2026-06-30', 'differs', 1650, 1600],
      ['2026-07-31', 'paid', 812.4, 812.4],
      ['2026-08-31', 'not-seen', 1105.25, null],
      ['2026-09-30', 'due', 1105.25, null],
    ]);
    // June: £1,650 after the deductions read from it, £1,600 arrived: £50 of others.
    expect(larch.months[0]).toMatchObject({ otherDeductions: 50, note: '£50.00 less than the payslip’s pay after the deductions read from it: other deductions or adjustments on the payslip' });
    expect(larch.months[2]!.note).toBe('No payment from Larchwood Data Ltd is in your bank data between 2026-08-21 and 2026-09-15');
    expect(larch.totals).toMatchObject({ gross: 5022.9, tax: 200, ni: 100, pension: 50, paidIn: 2412.4 });
  });

  it('pay with no payslip is shown under its employer', () => {
    const p = pay(store, new Coverage(store), '2026/27', '2026-09-29');
    const oak = p.employers.find((e) => e.payer === 'Oakfield Engineering')!;
    expect(oak.months.map((m) => [m.status, m.payDate, m.paidIn?.amount])).toEqual([['no-payslip', '2026-06-25', 2000]]);
  });
});

describe('one bank credit across 5 April', () => {
  const before = taxYearOf('2026-04-05');
  const after = taxYearOf('2026-04-06');

  it('keeps a late credit with its March payslip, including a refund, only once', async () => {
    const march = payslip('2026-03', '2026-04-05', { gross_pay: 900, tax_deducted: -40 }, 'Alder Works');
    for (const f of march) f.taxYear = before.label;
    await store.addFigures(march, 'test: March pay');
    const bank = credit('2026-04-06', 940, 'Group payroll', 'GROUP PAYROLL');
    await store.addTransactions([bank], 'test: pay after year end');
    expect(pairPay(store, before).periods[0]?.credit?.id).toBe(bank.id);
    expect(pairPay(store, after).others.map((o) => o.t.id)).not.toContain(bank.id);
    expect(unexplainedSalary(store, after, payByEmployer(store, after)).map((t) => t.id)).not.toContain(bank.id);
  });

  it('keeps back pay with the job owed it when a job started mid-month pays the same amount', async () => {
    await store.setEmployments([{ id: 'alder', employer: 'Alder Works', aliases: [], payrollNumbers: [], owed: [{ periodEnd: '2026-03-31', markedAt: stamp }], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    const march = payslip('2026-03', '2026-03-31', { gross_pay: 850 }, 'Alder Works');
    for (const f of march) {
      f.taxYear = before.label;
      f.employmentId = 'alder';
    }
    const april = payslip('2026-04', '2026-04-30', { gross_pay: 850 }, 'Elm Design');
    for (const f of april) {
      f.periodStart = '2026-04-16';
      f.periodEnd = '2026-04-30';
    }
    await store.addFigures([...march, ...april], 'test: back pay and a new job');
    const late = credit('2026-04-29', 850, 'Alder Works', 'ALDER WORKS MARCH');
    const current = credit('2026-04-29', 850, 'Elm Design', 'ELM DESIGN');
    await store.addTransactions([late, current], 'test: both employers paid');
    expect(pairPay(store, before).periods[0]?.credit?.id).toBe(late.id);
    const next = pairPay(store, after);
    expect(next.periods.find((p) => p.payer === 'Elm Design')?.credit?.id).toBe(current.id);
    expect(next.others.map((o) => o.t.id)).not.toContain(late.id);
  });

  it('keeps the new job’s payment even when the payroll company names neither job', async () => {
    const march = payslip('2026-03', '2026-03-31', { gross_pay: 930 }, 'Alder Works');
    for (const f of march) f.taxYear = before.label;
    const april = payslip('2026-04', '2026-04-08', { gross_pay: 930 }, 'Elm Design');
    for (const f of april) f.periodEnd = '2026-04-08';
    await store.addFigures([...march, ...april], 'test: job change');
    const bank = credit('2026-04-08', 930, 'Group payroll', 'GROUP PAYROLL');
    await store.addTransactions([bank], 'test: group payroll');
    const view = (year: string) => pay(store, new Coverage(store), year, '2026-05-31').employers.flatMap((e) => e.months.map((m) => m.paidIn?.transactionId));
    expect(view(after.label)).toContain(bank.id);
    expect(view(before.label)).not.toContain(bank.id);
    expect(view(after.label)).toContain(bank.id);
  });

  for (const frequency of ['weekly', 'fortnightly', 'monthly']) {
    for (const missing of [0, 1, 2]) {
      it(`keeps the new year's ${frequency} pay with ${missing} missing earlier payments`, async () => {
        const end = (i: number) => frequency === 'monthly' ? addMonths('2026-04-08', i) : addDays('2026-04-08', i * (frequency === 'weekly' ? 7 : 14));
        const rows: Transaction[] = [];
        const figures: Figure[] = [];
        const expected: string[] = [];
        for (let i = -5; i <= 6; i++) {
          const day = end(i);
          const date = addDays(day, -4);
          const [f] = payslip(day.slice(0, 7), day, { gross_pay: 380 }, 'Ferry Works');
          figures.push({ ...f!, periodStart: addDays(end(i - 1), 1), periodEnd: day, taxYear: taxYearOf(day).label });
          if (i >= -4 && i < -4 + missing) continue;
          rows.push(credit(date, 380, 'Ferry Works', 'FERRY WORKS'));
          if (i >= 0) expected.push(date);
        }
        await store.addFigures(figures, 'test: regular payslips');
        await store.addTransactions(rows, 'test: regular pay');
        const view = (year: string) => pay(store, new Coverage(store), year, '2026-12-31').employers.find((e) => e.payer === 'Ferry Works')!.months.map((m) => m.paidIn?.date);
        const earlier = view(before.label);
        expect(view(after.label)).toEqual(expected);
        expect(earlier.filter((d) => d && expected.includes(d))).toEqual([]);
      });
    }
  }

  it('keeps isolated yearly matches in 300 single-job histories without competing claims', () => {
    const histories = fc.sample(fc.record({
      interval: fc.constantFrom(7, 14, 28),
      payments: fc.array(fc.record({ offset: fc.integer({ min: -4, max: 4 }), missing: fc.boolean(), named: fc.boolean() }), { minLength: 16, maxLength: 16 }),
    }), { seed: 4231, numRuns: 300 });
    for (const { interval, payments } of histories) {
      const rows: Transaction[] = [];
      const figures = payments.map(({ offset, missing, named }, i) => {
        const end = addDays(i < 8 ? '2026-03-21' : '2026-04-21', (i < 8 ? i - 7 : i - 8) * interval);
        const [f] = payslip(end.slice(0, 7), end, { gross_pay: 420 }, 'Ferry Works');
        const payer = named ? 'Ferry Works' : 'Group Payroll';
        if (!missing) rows.push(credit(addDays(end, offset), 420, payer, payer));
        return { ...f!, periodStart: addDays(end, 1 - interval), periodEnd: end, taxYear: taxYearOf(end).label };
      });
      const data = (slips: Figure[]): Store => Object.create(store, { figures: { value: slips }, transactions: { value: () => rows } }) as Store;
      for (const year of [before, after]) {
        const isolated = pairPay(data(figures.filter((f) => f.taxYear === year.label)), year);
        const together = pairPay(data(figures), year);
        expect(together.periods.map((p) => p.credit?.id)).toEqual(isolated.periods.map((p) => p.credit?.id));
        expect(together.others.map((o) => o.t.id)).toEqual(isolated.others.map((o) => o.t.id));
      }
    }
  });

  it('reserves the named job’s payment before another job can take it by amount', async () => {
    const march = payslip('2026-03', '2026-04-05', { gross_pay: 930 }, 'Alder Works');
    for (const f of march) f.taxYear = before.label;
    const april = payslip('2026-04', '2026-04-10', { gross_pay: 930 }, 'Elm Design');
    for (const f of april) f.periodEnd = '2026-04-10';
    await store.addFigures([...march, ...april], 'test: changed jobs');
    const bank = credit('2026-04-06', 930, 'Elm Design', 'ELM DESIGN');
    await store.addTransactions([bank], 'test: new job payment');
    expect(pairPay(store, after).periods.find((p) => p.payer === 'Elm Design')?.credit?.id).toBe(bank.id);
    expect(pairPay(store, before).periods[0]?.credit).toBeUndefined();
  });
});

describe('an employer the bank calls something else', () => {
  // Quillon's payslips; Hartwell Group is how the bank shows its payroll. Pension is taken before tax.
  beforeEach(async () => {
    await store.addTransactions(
      [credit('2026-05-22', 1550, 'Hartwell Group', 'BANK GIRO CREDIT REF HARTWELL GROUP'), credit('2026-06-24', 1550, 'Hartwell Group', 'BANK GIRO CREDIT REF HARTWELL GROUP'), credit('2026-07-24', 402.17, 'Hartwell Group', 'BANK GIRO CREDIT REF HARTWELL GROUP')],
      'test: Hartwell pay',
    );
    await store.addFigures(
      [
        ...payslip('2026-05', '2026-05-31', { gross_pay: 2000, tax_deducted: 200, national_insurance: 100, pension_contribution_employee: 150 }, 'Quillon Systems Ltd'),
        ...payslip('2026-06', '2026-06-30', { gross_pay: 2000, tax_deducted: 200, national_insurance: 100, pension_contribution_employee: 150 }, 'Quillon Systems Ltd'),
        ...payslip('2026-09', '2026-09-30', { gross_pay: 0 }, 'Quillon Systems Ltd'),
      ],
      'test: Quillon payslips',
    );
  });
  const p60 = (kind: Figure['kind'], amount: number, n = ''): Figure => ({ id: figureId(kind, amount, '2026/27', 'Quillon Systems Limited', kind, `p60${n}`), kind, label: kind, amount, currency: 'GBP', taxYear: '2026/27', periodStart: '2026-04-06', periodEnd: '2027-04-05', payer: 'Quillon Systems Limited', source: {}, createdAt: stamp });

  it('pays a payslip with a payment of exactly its pay, and keeps that payer’s other pay with the employer', () => {
    const q = pay(store, new Coverage(store), '2026/27', '2026-09-30').employers.find((e) => e.payer === 'Quillon Systems Ltd')!;
    expect(q.months.map((m) => [m.status, m.expectedNet, m.paidIn?.date ?? null])).toEqual([
      ['paid', 1550, '2026-05-22'],
      ['paid', 1550, '2026-06-24'],
      ['no-payslip', null, '2026-07-24'],
      ['nothing', 0, null],
    ]);
    expect(q.months[3]!.note).toBe('Nothing to pay into your bank: no pay this month');
    expect(pay(store, new Coverage(store), '2026/27', '2026-09-30').employers.some((e) => e.payer === 'Hartwell Group')).toBe(false);
  });

  it('the tax band counts that pay once: as the payslips, not again as salary received', () => {
    const ty = taxYearOf('2026-06-01');
    const unexplained = unexplainedSalary(store, ty, payByEmployer(store, ty)).map((t) => t.payee);
    expect(unexplained).toEqual(['Oakfield Engineering']);
  });

  it('a P60 is checked by its tax and NI; its pay is the payslips’ less pension taken before tax', async () => {
    await store.addFigures([p60('gross_pay', 3700), p60('tax_deducted', 400), p60('national_insurance', 200)], 'test: P60');
    const q = () => pay(store, new Coverage(store), '2026/27', '2026-09-30').employers.find((e) => e.payer === 'Quillon Systems Ltd')!;
    expect(q().document).toMatchObject({ title: 'Your figures for the year', final: true, gross: 3700, tax: 400, ni: 200, note: 'The payslips add up to it. Its pay is theirs less the £300.00 of pension taken before tax.' });
    await store.addFigures([p60('tax_deducted', 187.3, '-more')], 'test: more tax on the P60');
    expect(q().document!.note).toBe('The payslips’ tax comes to £187.30 less than its tax: some payslips are missing.');
  });
});

describe('a salary advance a payslip takes back', () => {
  // Hollin Ridge sent £600 early, under its group's name, and the November payslip takes it back: the
  // net it prints is what is left. Payroll number 77120045.
  const job = 'hollin-ridge';
  const slip = (month: string, end: string, gross: number, deductions: { label: string; amount: number }[], net: number): { figures: Figure[]; record: PayslipRecord } => {
    const payDate = `${month}-${end}`;
    const amounts: [Figure['kind'], number][] = [
      ['gross_pay', gross],
      ['tax_deducted', 200],
      ['national_insurance', 80],
      ['pension_contribution_employee', 100],
    ];
    const totals = { payments: gross, deductions: deductions.reduce((s, d) => s + d.amount, 0), net };
    return {
      figures: amounts.map(([kind, amount]) => ({ id: figureId(kind, amount, month, 'Hollin Ridge Analytics Ltd', kind, String(n++)), kind, label: kind, amount, currency: 'GBP', taxYear: '2026/27', periodStart: `${month}-01`, periodEnd: payDate, date: payDate, payer: 'Hollin Ridge Analytics Ltd', employmentId: job, source: {}, createdAt: stamp })),
      record: { id: payslipId({ employer: 'Hollin Ridge Analytics Ltd', payrollNumber: '77120045', payDate, periodEnd: payDate, totals }), employer: 'Hollin Ridge Analytics Ltd', otherNames: [], payrollNumber: '77120045', payDate, periodStart: `${month}-01`, periodEnd: payDate, frequency: 'monthly', payments: [{ label: 'Salary', amount: gross }], deductions, totals, employerCosts: {}, yearToDate: {}, employmentId: job, taxYear: '2026/27', source: {}, createdAt: stamp },
    };
  };
  const usual = [
    { label: 'Tax paid', amount: 200 },
    { label: 'Employee NIC', amount: 80 },
    { label: 'Pension Deduction', amount: 100 },
  ];
  beforeEach(async () => {
    await store.setEmployments([{ id: job, employer: 'Hollin Ridge Analytics Ltd', aliases: [], payrollNumbers: ['77120045'], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    const oct = slip('2026-10', '31', 2000, usual, 1620);
    const nov = slip('2026-11', '30', 2000, [...usual, { label: 'Salary Advance Deductio', amount: 600 }], 1020);
    await store.addFigures([...oct.figures, ...nov.figures], 'test: Hollin Ridge payslips');
    await store.upsertRecords('payslips', [oct.record, nov.record], 'test: Hollin Ridge payslips in full');
    await store.addTransactions(
      [
        credit('2026-10-24', 1620, 'Hollin Ridge', 'BANK GIRO CREDIT REF HOLLIN RIDGE, 77120045'),
        credit('2026-10-28', 600, 'Hollin Group Services', 'TRANSFER FROM HOLLIN GROUP SERVICES LTD'),
        credit('2026-11-27', 1020, 'Hollin Ridge', 'BANK GIRO CREDIT REF HOLLIN RIDGE, 77120045'),
      ],
      'test: Hollin Ridge pay',
    );
  });
  const hollin = () => pay(store, new Coverage(store), '2026/27', '2026-11-28').employers.find((e) => e.employmentId === job)!;

  it('finds a March advance taken back in April without counting it as other pay in March', async () => {
    const apr = slip('2026-04', '30', 2000, [...usual, { label: 'Salary advance', amount: 460 }], 1160);
    await store.addFigures(apr.figures, 'test: April pay');
    await store.upsertRecords('payslips', [apr.record], 'test: April payslip');
    const early = credit('2026-03-19', 460, 'Hollin Group', 'HOLLIN GROUP');
    await store.addTransactions([early, credit('2026-04-30', 1160, 'Hollin Ridge', 'HOLLIN RIDGE')], 'test: advance');
    expect(hollin().months.find((m) => m.periodEnd === '2026-04-30')?.advanced?.map((a) => a.date)).toEqual([early.date]);
    const march = taxYearOf(early.date);
    expect(pairPay(store, march).others.map((o) => o.t.id)).not.toContain(early.id);
    expect(unexplainedSalary(store, march, []).map((t) => t.id)).not.toContain(early.id);
  });

  it('knows a salary advance line from other advances', () => {
    for (const label of ['Salary Advance Deductio', 'Salary advance recovery', 'Pay Adv', 'Advance of salary', 'Advance']) expect(ADVANCE_LINE.test(label)).toBe(true);
    for (const label of ['Season Ticket Advance', 'Advance season ticket', 'Cycle scheme', 'Advance loan repayment', 'Tax paid']) expect(ADVANCE_LINE.test(label)).toBe(false);
  });

  it('pairs the advance with the payslip that takes it back, whatever name the bank gives it, and counts it as its pay', () => {
    const e = hollin();
    expect(e.months.map((m) => [m.periodEnd, m.status, m.expectedNet, m.paidIn?.amount ?? null, m.advanced?.map((a) => [a.amount, a.date]) ?? null])).toEqual([
      ['2026-10-31', 'paid', 1620, 1620, null],
      ['2026-11-30', 'paid', 1020, 1020, [[600, '2026-10-28']]],
    ]);
    expect(e.months[1]!.note).toBe('Part of its pay came early: £600.00 on 28 Oct 2026, the advance it takes back');
    // Into the bank for the year: both nets and the advance, which is gross less tax, NI and pension.
    expect(e.totals).toMatchObject({ gross: 4000, tax: 400, ni: 160, pension: 200, paidIn: 3240 });
    const all = pay(store, new Coverage(store), '2026/27', '2026-11-28').employers;
    expect(all.some((x) => x.months.some((m) => m.paidIn?.amount === 600))).toBe(false);
  });

  it('the tax band does not count the advance again as salary received', () => {
    const ty = taxYearOf('2026-06-01');
    expect(unexplainedSalary(store, ty, payByEmployer(store, ty)).map((t) => t.amount)).not.toContain(600);
  });

  it('stops at payday when the pay period ends later', async () => {
    const dec = slip('2026-12', '31', 2000, [...usual, { label: 'Salary advance', amount: 450 }], 1170);
    dec.record.payDate = '2026-12-23';
    for (const f of dec.figures) f.date = dec.record.payDate;
    await store.addFigures(dec.figures, 'test: December pay');
    await store.upsertRecords('payslips', [dec.record], 'test: December payslip');
    await store.addTransactions(
      [credit('2026-12-10', 450, 'Hollin Ridge', 'HOLLIN RIDGE'), credit('2026-12-23', 1170, 'Hollin Ridge', 'HOLLIN RIDGE'), credit('2026-12-29', 450, 'Hollin Ridge', 'HOLLIN RIDGE')],
      'test: equal payments either side of payday',
    );
    expect(hollin().months.find((m) => m.periodEnd === '2026-12-31')?.advanced?.map((a) => a.date)).toEqual(['2026-12-10']);
  });

  it('an advance of another amount, or after the pay date, is not the one taken back', async () => {
    const [advance] = store.transactions().filter((t) => t.amount === 600);
    await store.deleteTransactions([advance!.id], 'test: no advance');
    await store.addTransactions([credit('2026-10-28', 650, 'Hollin Group Services', 'TRANSFER FROM HOLLIN GROUP SERVICES LTD'), credit('2026-12-02', 600, 'Hollin Group Services', 'TRANSFER FROM HOLLIN GROUP SERVICES LTD')], 'test: other advances');
    expect(hollin().months[1]!.advanced).toBeUndefined();
  });
});
