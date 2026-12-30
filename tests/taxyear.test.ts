// The tax year in full (FORMULAS.md §11 and §7; docs/UK_RULES.md, "Self Assessment"): a Self
// Assessment employment page per job, the year's deadlines, HMRC's working out of the year with the
// payments that settled it, and the National Insurance record. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BalanceEngine } from '../src/server/analytics/balances';
import { investments } from '../src/server/analytics/investments';
import { selfAssessment, selfAssessmentAlerts } from '../src/server/analytics/selfassessment';
import { employerYears } from '../src/server/analytics/sources';
import { taxDocuments } from '../src/server/analytics/taxdocuments';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { figureId, hmrcId, payslipId, transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { requiredScope } from '../src/server/tokens';
import { PayslipRecordSchema, type Employment, type ExtractedHmrc, type Figure, type HmrcRecord, type PayslipRecord, type Profile, type Transaction } from '../src/shared/schema';
import { saDeadlines, taxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';

describe('the Self Assessment deadlines', () => {
  it('are those of the year after the tax year, and the January and July after that', () => {
    expect(saDeadlines(taxYear(2025)).map((d) => [d.date, d.kind])).toEqual([
      ['2026-10-05', 'register'],
      ['2026-10-31', 'paper'],
      ['2026-12-30', 'online-through-code'],
      ['2027-01-31', 'online'],
      ['2027-01-31', 'pay'],
      ['2027-07-31', 'second-payment-on-account'],
    ]);
  });
});

describe('the tax year in full', () => {
  let dir: string;
  let store: Store;
  const job = (id: string, employer: string, extra: Partial<Employment> = {}): Employment => ({ id, employer, aliases: [], payrollNumbers: [], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, ...extra });
  const record = (r: ExtractedHmrc, extra: Partial<HmrcRecord> = {}): HmrcRecord => ({ ...r, id: hmrcId(r), source: {}, createdAt: stamp, ...extra }) as HmrcRecord;
  const fig = (kind: Figure['kind'], amount: number, payer: string, employmentId: string, extra: Partial<Figure> = {}): Figure => ({ id: figureId(kind, amount, '2025/26', payer, kind, employmentId), kind, label: kind, amount, currency: 'GBP', taxYear: '2025/26', payer, employmentId, source: {}, createdAt: stamp, ...extra });

  // A full forecast, as HMRC's page gives it: the year is the week × 365.25 / 7, the month a twelfth.
  const spYear = Math.round(((241.3 * 365.25) / 7) * 100) / 100;
  const spMonth = Math.round((spYear / 12) * 100) / 100;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-taxyear-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setProfile({ ...store.profile, dateOfBirth: '2005-03-21' });
    await store.setAccounts([{ id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
    await store.setEmployments([job('alder', 'Alder Ltd', { payeReference: '111/AL123' }), job('birch', 'Birch Ltd', { payeReference: '222/BI456', startedOn: '2025-09-01' })]);
    // Alder: a P60 for the whole year (your figures stand in for it). Birch: started in September, left in February.
    await store.addFigures([fig('gross_pay', 12000, 'Alder Ltd', 'alder'), fig('tax_deducted', 1200, 'Alder Ltd', 'alder'), fig('student_loan_deducted', 120, 'Alder Ltd', 'alder'), fig('gross_pay', 4000, 'Birch Ltd', 'birch'), fig('tax_deducted', 300, 'Birch Ltd', 'birch')], 'test: figures');
    await store.upsertRecords(
      'hmrc',
      [
        record({ type: 'event', employer: 'Birch Ltd', date: '2026-02-20', event: 'ended', text: 'Employment ended at Birch Ltd' }, { employmentId: 'birch' }),
        record({ type: 'settlement', taxYear: '2025/26', asOf: '2026-09-30', outcome: 'underpaid', amount: 76.2, calculatedOn: '2026-07-01', outstanding: 0, payments: [{ date: '2026-08-19', amount: 76.2, how: 'bank transfer' }] }),
        record({ type: 'ni-year', asOf: '2026-09-30', taxYear: '2025/26', status: 'full', contributions: [{ kind: 'Paid employment', amount: 715 }] }),
        record({ type: 'ni-year', asOf: '2026-09-30', taxYear: '2023/24', status: 'not-full', contributions: [], voluntaryCost: 612, payBy: '2030-04-05' }),
        record({ type: 'state-pension-forecast', asOf: '2026-09-30', weekly: 241.3, monthly: spMonth, annual: spYear, payableFrom: '2073-03-21', recordTo: '2026-04-05', qualifyingYears: 3, yearsNeeded: 10, assumesYears: 32, maximum: true }),
      ],
      'test: HMRC',
    );
    await store.addTransactions([{ id: transactionId('current', '2026-08-20', -76.2, 'HMRC SELF ASSESSMENT', 0), accountId: 'current', date: '2026-08-20', amount: -76.2, currency: 'GBP', description: 'HMRC SELF ASSESSMENT', source: {} }], 'test: payment');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('gives an employment page per job, the deadlines, HMRC’s working out with its payment, and the year’s NI', () => {
    const sa = selfAssessment(store, '2025/26');
    expect(sa.employments.map((e) => [e.employer, e.payeReference, e.pay, e.tax, e.studentLoan, e.startedOn ?? null, e.endedOn ?? null, e.final])).toEqual([
      ['Alder Ltd', '111/AL123', 12000, 1200, 120, null, null, true],
      ['Birch Ltd', '222/BI456', 4000, 300, null, '2025-09-01', '2026-02-20', true],
    ]);
    expect(sa.deadlines).toHaveLength(6);
    expect(sa.settlement).toMatchObject({ outcome: 'underpaid', amount: 76.2, outstanding: 0, payments: [{ date: '2026-08-19', amount: 76.2, paidFrom: { date: '2026-08-20', amount: -76.2, accountId: 'current' } }] });
    expect(sa.ni).toMatchObject({ status: 'full' });
    expect(selfAssessment(store, '2023/24').ni).toMatchObject({ status: 'not-full', voluntaryCost: 612, payBy: '2030-04-05' });
  });

  const itemOf = (id: string) => selfAssessment(store, '2025/26').sections.flatMap((s) => s.items).find((i) => i.id === id);
  /** A box of TR 5 of the return, with the questions that open it answered Yes. */
  const boxOf = (box: string) => {
    const view = taxReturn(store, '2025/26', new BalanceEngine(store))!;
    return view.pages.flatMap((p) => p.boxes).find((b) => b.box === box)!;
  };
  const birchSlip = (payDate: string, studentLoan: number): PayslipRecord =>
    PayslipRecordSchema.parse({ id: payslipId({ employer: 'Birch Ltd', payDate, totals: {} }), employer: 'Birch Ltd', employmentId: 'birch', taxYear: '2025/26', payDate, payments: [], deductions: [], totals: {}, employerCosts: {}, yearToDate: { studentLoan }, source: {}, createdAt: stamp });

  it('counts a student loan by the year to date on a payslip, beside a job whose document gives it', async () => {
    expect(itemOf('student-loan')).toMatchObject({ amount: 120, status: 'ready' });
    // Birch's last payslip but one: the job goes on, so its loan is what was taken so far.
    const january = birchSlip('2026-01-30', 45);
    await store.upsertRecords('payslips', [january], 'test: payslip');
    expect(itemOf('student-loan')).toMatchObject({ amount: 165, status: 'check', basis: 'So far this year' });
    expect(itemOf('student-loan')!.sources.map((s) => [s.type, s.id, s.amount])).toEqual([
      ['figure', store.figures.find((f) => f.kind === 'student_loan_deducted')!.id, 120],
      ['payslip', january.id, 45],
    ]);
    // Paid on the day the job ended, nothing more is to come. The total is the sum of the jobs' pages.
    await store.upsertRecords('payslips', [birchSlip('2026-02-20', 54)], 'test: last payslip');
    expect(itemOf('student-loan')).toMatchObject({ amount: 174, status: 'ready', basis: 'Figures for the whole year' });
    expect(selfAssessment(store, '2025/26').employments.map((e) => e.studentLoan)).toEqual([120, 54]);
  });

  it('finds a student loan that only a payslip gives, and none in a payslip that prints nil', async () => {
    await store.deleteFigure(store.figures.find((f) => f.kind === 'student_loan_deducted')!.id, 'test: no figure');
    expect(itemOf('student-loan')).toMatchObject({ amount: null, status: 'not-applicable', basis: 'Not found' });
    await store.upsertRecords('payslips', [birchSlip('2026-01-30', 0)], 'test: nil');
    expect(itemOf('student-loan')).toMatchObject({ amount: null, status: 'not-applicable', basis: 'Not found' });
    await store.upsertRecords('payslips', [birchSlip('2026-01-30', 45)], 'test: payslip');
    expect(itemOf('student-loan')).toMatchObject({ amount: 45, status: 'check', basis: 'So far this year' });
  });

  it('shows the payslip and what came after it apart, each with its own amount and day', async () => {
    const january = birchSlip('2026-01-30', 45);
    await store.upsertRecords('payslips', [january], 'test: payslip');
    // February's payslip was read for its figures only: no payslip in full, so no year to date.
    const february = fig('student_loan_deducted', 9, 'Birch Ltd', 'birch', { id: figureId('student_loan_deducted', 9, '2025/26', 'Birch Ltd', 'Student loan', 'february'), label: 'Student loan', periodStart: '2026-01-31', periodEnd: '2026-02-20', date: '2026-02-20' });
    await store.addFigures([february], 'test: February');
    expect(itemOf('student-loan')).toMatchObject({ amount: 174 });
    expect(itemOf('student-loan')!.sources.slice(1)).toEqual([
      { type: 'payslip', id: january.id, label: 'Payslip: student loan for the year to date', amount: 45, date: '2026-01-30' },
      { type: 'figure', id: february.id, label: 'Payslip after it: student loan', amount: 9, date: '2026-02-20' },
    ]);
    // The return's own trace too, and the words for it.
    const box = boxOf('SL2');
    expect(box.trace.slice(1).map((t) => [t.ref?.id, t.amount, t.date])).toEqual([
      [january.id, 45, '2026-01-30'],
      [february.id, 9, '2026-02-20'],
    ]);
    const birch = employerYears(store, taxYear(2025)).find((e) => e.employmentId === 'birch')!;
    expect(birch.chosen.student_loan_deducted!.label).toBe('year to date on the payslip of 30 Jan 2026, and 1 payslip after it');
  });

  it('adds a later payslip in full that takes a loan but prints no year to date for it', async () => {
    const january = birchSlip('2026-01-30', 45);
    const source = { importId: 'imp_00000000000000bb' };
    const february = PayslipRecordSchema.parse({ ...birchSlip('2026-02-20', 0), id: payslipId({ employer: 'Birch Ltd', payDate: '2026-02-20', totals: { net: 900 } }), deductions: [{ label: 'Student loan', amount: 9 }], yearToDate: {}, source });
    await store.upsertRecords('payslips', [january, february], 'test: payslips');
    const took = fig('student_loan_deducted', 9, 'Birch Ltd', 'birch', { label: 'Student loan', periodStart: '2026-02-01', periodEnd: '2026-02-28', date: '2026-02-20', source });
    await store.addFigures([took], 'test: February');
    expect(itemOf('student-loan')).toMatchObject({ amount: 174, status: 'ready' });
    expect(itemOf('student-loan')!.sources.slice(1).map((s) => [s.id, s.amount])).toEqual([
      [january.id, 45],
      [took.id, 9],
    ]);
    expect(boxOf('SL2').value).toBe(174);
    // Once a payslip prints it again, that is the count.
    await store.upsertRecords('payslips', [{ ...february, yearToDate: { studentLoan: 54 } }], 'test: its own');
    expect(itemOf('student-loan')).toMatchObject({ amount: 174 });
  });

  it('counts a payslip that names its employer but no job', async () => {
    const { employmentId: _none, ...loose } = birchSlip('2026-01-30', 45);
    const elm = PayslipRecordSchema.parse({ ...loose, id: payslipId({ employer: 'Elm Ltd', payDate: '2026-01-30', totals: {} }), employer: 'Elm Ltd' });
    await store.upsertRecords('payslips', [elm], 'test: payslip');
    expect(itemOf('student-loan')).toMatchObject({ amount: 165, status: 'check' });
    expect(boxOf('SL2').value).toBe(165);
    expect(employerYears(store, taxYear(2025)).find((e) => !e.employmentId)).toMatchObject({ payer: 'Elm Ltd' });
    // One that names a job of yours is that job's, so its P60 stands for both.
    await store.upsertRecords('payslips', [PayslipRecordSchema.parse(loose)], 'test: payslip');
    expect(employerYears(store, taxYear(2025)).find((e) => e.employmentId === 'birch')!.chosen.student_loan_deducted!.amount).toBe(45);
    await p60Loans(54, 0);
    expect(itemOf('student-loan')).toMatchObject({ amount: 219 });
  });

  it('counts a job that only a payslip shows', async () => {
    await store.setEmployments([...store.employments, job('cedar', 'Cedar Ltd')]);
    const slip = PayslipRecordSchema.parse({ ...birchSlip('2026-01-30', 45), id: payslipId({ employer: 'Cedar Ltd', payDate: '2026-01-30', totals: {} }), employer: 'Cedar Ltd', employmentId: 'cedar' });
    await store.upsertRecords('payslips', [slip], 'test: payslip');
    expect(itemOf('student-loan')).toMatchObject({ amount: 165, status: 'check' });
    expect(itemOf('student-loan')!.sources.at(-1)).toMatchObject({ type: 'payslip', id: slip.id, amount: 45 });
    expect(boxOf('SL2').value).toBe(165);
    // Only what the payslip gives: no pay is made up for it.
    expect(selfAssessment(store, '2025/26').employments.map((e) => e.employer)).toEqual(['Alder Ltd', 'Birch Ltd']);
    // With its pay to date as well, it has its page.
    await store.upsertRecords('payslips', [{ ...slip, yearToDate: { taxable: 2500, tax: 210, studentLoan: 45 } }], 'test: payslip');
    expect(selfAssessment(store, '2025/26').employments.find((e) => e.employer === 'Cedar Ltd')).toMatchObject({ pay: 2500, tax: 210, studentLoan: 45, final: false });
  });

  const p60Loans = (student: number | null, postgraduate: number) =>
    store.addFigures(
      [...(student === null ? [] : [['Student Loan deductions', student] as const]), ['Postgraduate Loan deductions', postgraduate] as const].map(([label, amount]) => fig('student_loan_deducted', amount, 'Birch Ltd', 'birch', { id: figureId('student_loan_deducted', amount, '2025/26', 'Birch Ltd', label, 'p60'), label, source: { importId: 'imp_00000000000000aa' } })),
      'test: P60',
    );

  it('keeps a P60’s postgraduate loan apart from its student loan, as the return does', async () => {
    await p60Loans(245, 60);
    expect(itemOf('student-loan')).toMatchObject({ amount: 365, status: 'ready' });
    expect(itemOf('student-loan')!.sources.map((s) => s.amount)).toEqual([120, 245]);
    expect(itemOf('postgraduate-loan')).toMatchObject({ amount: 60, status: 'ready' });
    expect(itemOf('postgraduate-loan')!.sources.map((s) => s.amount)).toEqual([60]);
    expect(selfAssessment(store, '2025/26').employments.map((e) => [e.studentLoan, e.postgraduateLoan ?? null])).toEqual([
      [120, null],
      [245, 60],
    ]);
    expect(boxOf('SL2').value).toBe(365);
    expect(boxOf('SL3').value).toBe(60);
    const values = taxDocuments(store, '2025/26').jobs.find((j) => j.employmentId === 'birch')!.values;
    expect(values.filter((v) => v.kind === 'student_loan_deducted').map((v) => [v.label, v.chosen.amount])).toEqual([
      ['Student loan', 245],
      ['Postgraduate loan', 60],
    ]);
  });

  it('takes no postgraduate loan to be due from a P60 that prints nil', async () => {
    const answer = () => taxReturn(store, '2025/26', new BalanceEngine(store))!.questions.find((q) => q.key === 'q:postgraduate-loan')!.answer;
    await p60Loans(245, 0);
    expect(answer()).toBe(false);
    expect(boxOf('SL3')).toBeUndefined();
    await p60Loans(245, 60);
    expect(answer()).toBe(true);
  });

  it('has the return check loan repayments that are not the whole year’s', async () => {
    await p60Loans(245, 60);
    expect([boxOf('SL2').check, boxOf('SL3').check]).toEqual([undefined, undefined]);
    await store.setEmployments([...store.employments, job('cedar', 'Cedar Ltd')]);
    const soFar = { periodStart: '2025-04-06', periodEnd: '2025-12-31', source: { importId: 'imp_00000000000000cc' } };
    await store.addFigures([fig('student_loan_deducted', 30, 'Cedar Ltd', 'cedar', { label: 'Student loan', ...soFar }), fig('student_loan_deducted', 20, 'Cedar Ltd', 'cedar', { id: figureId('student_loan_deducted', 20, '2025/26', 'Cedar Ltd', 'Postgraduate loan', 'cedar'), label: 'Postgraduate loan', ...soFar })], 'test: so far');
    expect(boxOf('SL2')).toMatchObject({ value: 395, state: 'check' });
    expect(boxOf('SL2').check).toContain('Not the whole year yet');
    expect(boxOf('SL3')).toMatchObject({ value: 80, state: 'check' });
    expect(boxOf('SL3').check).toContain('Not the whole year yet');
  });

  it('adds a later payslip’s taxable pay, not its gross, to a year to date of taxable pay', async () => {
    await store.setEmployments([...store.employments, job('cedar', 'Cedar Ltd')]);
    const slip = (payDate: string, extra: Partial<PayslipRecord>) => PayslipRecordSchema.parse({ ...birchSlip(payDate, 0), id: payslipId({ employer: 'Cedar Ltd', payDate, totals: {} }), employer: 'Cedar Ltd', employmentId: 'cedar', yearToDate: {}, ...extra });
    const source = { importId: 'imp_00000000000000cc' };
    const january = slip('2026-01-30', { yearToDate: { taxable: 900 } });
    await store.upsertRecords('payslips', [january, slip('2026-02-27', { totals: { payments: 1000, taxable: 900 }, source })], 'test: payslips');
    const gross = fig('gross_pay', 1000, 'Cedar Ltd', 'cedar', { label: 'Total pay', periodStart: '2026-02-01', periodEnd: '2026-02-28', date: '2026-02-27', source });
    await store.addFigures([gross], 'test: February');
    expect(employerYears(store, taxYear(2025)).find((e) => e.employmentId === 'cedar')!.chosen.gross_pay).toMatchObject({ amount: 1800, payslip: { amount: 900 }, later: [{ id: gross.id, amount: 900 }] });
  });

  it('says there is no postgraduate loan item when nothing shows one', () => {
    expect(itemOf('postgraduate-loan')).toBeUndefined();
  });

  it('does not count a P60’s postgraduate loan again as the student loan its payslips call it', async () => {
    await p60Loans(null, 60);
    await store.upsertRecords('payslips', [birchSlip('2026-01-30', 60)], 'test: payslip');
    expect(itemOf('student-loan')).toMatchObject({ amount: 120 });
    expect(itemOf('postgraduate-loan')).toMatchObject({ amount: 60 });
  });

  it('says when a payslip’s one figure may hold both loans', async () => {
    await store.upsertRecords('payslips', [{ ...birchSlip('2026-02-20', 54), deductions: [{ label: 'Student loan', amount: 5 }, { label: 'Postgrad loan', amount: 4 }] }], 'test: payslip');
    expect(itemOf('student-loan')).toMatchObject({ amount: 174, status: 'check' });
    expect(itemOf('student-loan')!.notes.join(' ')).toContain('Birch Ltd’s payslips take a Postgraduate Loan too');
    expect(boxOf('SL2').check).toContain('Postgraduate Loan');
  });

  const paid = (date: string, amount = 100): Transaction => ({ id: transactionId('current', date, amount, 'CHILD BENEFIT', 0), accountId: 'current', date, amount, currency: 'GBP', description: 'CHILD BENEFIT', source: {} });
  const cbFig = (amount: number, extra: Partial<Figure> = {}): Figure => fig('child_benefit', amount, 'Example Office', '', { employmentId: undefined, id: figureId('child_benefit', amount, '2025/26', 'Example Office', extra.label ?? '', JSON.stringify(extra)), ...extra });
  /** What prep and the return each say: they must agree. */
  const benefit = async (rows: Transaction[], figures: Figure[]) => {
    await store.addTransactions(rows, 'test: Child Benefit');
    await store.addFigures(figures, 'test: figures');
    expect(boxOf('CB1').value).toBe(itemOf('hicbc')!.amount);
    return itemOf('hicbc')!;
  };

  it('adds the Child Benefit paid outside the days a document covers', async () => {
    const june = { periodStart: '2025-06-01', periodEnd: '2025-06-30' };
    const item = await benefit([paid('2025-06-16'), paid('2025-07-14')], [cbFig(100, june)]);
    expect(item.amount).toBe(200);
    expect(item.basis).toBe('Child Benefit figures from your documents, and payments in your bank data on days they do not cover');
    expect(item.sources.map((s) => [s.type, s.amount])).toEqual([
      ['figure', 100],
      ['transaction', 100],
    ]);
  });

  it('reads a figure to a day as the year up to it, and one with no days as the whole year', async () => {
    const rows = [paid('2025-06-16'), paid('2025-12-15')];
    expect((await benefit(rows, [cbFig(700, { periodEnd: '2025-10-05' })])).amount).toBe(800);
    expect((await benefit([], [cbFig(1300)])).amount).toBe(1300);
  });

  it('takes the latest of the figures for the same days, not their sum', async () => {
    const item = await benefit([], [cbFig(1320, { label: 'Child Benefit, revised', date: '2026-06-01' }), cbFig(1300, { date: '2026-05-01' })]);
    expect(item.amount).toBe(1320);
    expect(item.sources.map((s) => s.amount)).toEqual([1320]);
    expect(item.notes.join(' ')).toContain('£1,300.00');
  });

  it.each<[string, Partial<Figure>, Partial<Figure>]>([
    ['recorded later', { createdAt: '2026-05-01T00:00:00+00:00' }, { createdAt: '2026-06-01T00:00:00+00:00' }],
    ['that says it is revised', { label: 'Child Benefit' }, { label: 'Child Benefit (amended)' }],
    ['added last', { label: 'Child Benefit' }, { label: 'Child Benefit for the year' }],
    ['that a document gives beside the first', { label: 'Child Benefit', source: { importId: 'imp_00000000000000aa' } }, { label: 'Revised Child Benefit', source: { importId: 'imp_00000000000000aa' } }],
  ])('takes the figure %s', async (_, original, revised) => {
    expect((await benefit([], [cbFig(1300, original), cbFig(1320, revised)])).amount).toBe(1320);
  });

  it('adds figures for different days, and the two children’s on one document', async () => {
    const halves = [cbFig(600, { periodStart: '2025-04-06', periodEnd: '2025-10-05' }), cbFig(650, { periodStart: '2025-10-06', periodEnd: '2026-04-05' })];
    expect((await benefit([paid('2025-06-16')], halves)).amount).toBe(1250);
    // One for the whole year then stands for both.
    const doc = { source: { importId: 'imp_00000000000000aa' } };
    expect((await benefit([], [cbFig(900, { label: 'First child', ...doc }), cbFig(400, { label: 'Second child', ...doc })])).amount).toBe(1300);
  });

  it('counts Child Benefit once: a document’s figure for the year, else the payments', async () => {
    const paid = (date: string): Transaction => ({ id: transactionId('current', date, 102.4, 'CHILD BENEFIT', 0), accountId: 'current', date, amount: 102.4, currency: 'GBP', description: 'CHILD BENEFIT', source: {} });
    const rows = [paid('2025-06-02'), paid('2025-06-30')];
    await store.addTransactions(rows, 'test: Child Benefit');
    expect(itemOf('hicbc')).toMatchObject({ amount: 204.8, basis: 'Child Benefit payments found in your bank data' });
    expect(itemOf('hicbc')!.sources.map((s) => s.id).sort()).toEqual(rows.map((t) => t.id).sort());
    const figure = fig('child_benefit', 1331.2, 'Example Office', '', { employmentId: undefined });
    await store.addFigures([figure], 'test: figure');
    expect(itemOf('hicbc')).toMatchObject({ amount: 1331.2, basis: 'Child Benefit figures from your documents' });
    expect(itemOf('hicbc')!.sources).toMatchObject([{ type: 'figure', id: figure.id, amount: 1331.2 }]);
  });

  it.each<[string, [string, number][], number]>([
    ['the first child’s', [['First child', 900], ['First child, revised', 920], ['Second child', 400]], 1320],
    ['one whose old figure is not given', [['First child (revised)', 920], ['Second child', 400]], 1320],
    ['the second child’s, printed first', [['Second child - amended', 410], ['First child', 900], ['Second child', 400]], 1310],
    ['both, each its own', [['First child', 900], ['Second child', 400], ['Revised first child', 920], ['Revised second child', 410]], 1330],
    ['one of two that name no child', [['Child Benefit', 900], ['Child Benefit paid', 400], ['Child Benefit, revised', 920]], 1320],
    ['the two together, by its amount', [['Child Benefit', 900], ['Child Benefit paid', 400], ['Child Benefit, revised', 1320]], 1320],
    ['a total', [['First child', 900], ['Second child', 400], ['Revised total', 1320]], 1320],
    ['the only one, in other words', [['Child Benefit payable 2025/26', 1300], ['Corrected award for the year 2025 to 2026', 1320]], 1320],
    ['a child by a shorter name', [['Sam Example', 900], ['Alex Example', 400], ['Sam, revised 3 June 2026', 920]], 1320],
    ['a figure already revised', [['First child', 900], ['First child revised', 920], ['First child corrected', 950], ['Second child', 400]], 1350],
    ['a revision whose old figure is not given', [['First child revised', 920], ['First child corrected', 950], ['Second child', 400]], 1350],
    ['each child’s last revision, in turn', [['First child', 900], ['Second child', 400], ['First child revised', 920], ['Second child revised', 410], ['First child corrected', 950], ['Second child corrected', 430]], 1380],
    ['a revision that names no child', [['Child Benefit', 1300], ['Child Benefit, revised', 1320], ['Child Benefit, corrected', 1350]], 1350],
    ['revisions, by a total', [['First child revised', 920], ['Second child revised', 410], ['Corrected total', 1350]], 1350],
    ['a label with a full date', [['First child 2026-05-02', 900], ['First child revised 2026-06-01', 920], ['Second child', 400]], 1320],
    ['a label with days either side', [['First child 2025-04-06 to 2026-04-05', 900], ['First child revised 01-06-2026', 920], ['Second child 2025/04/06', 400]], 1320],
    ['labels with days and no year', [['Child Benefit 6 April', 1300], ['Child Benefit revised 7 May', 1320]], 1320],
    ['amounts in the labels', [['Child Benefit £1,300', 1300], ['Child Benefit revised £1,320.00', 1320]], 1320],
    ['numbered children with a currency', [['Child 1 GBP', 900], ['Child 2 GBP', 400], ['Child 2 revised GBP', 700]], 1600],
    ['a tax year before an amount', [['Child Benefit 2025/26 GBP 1,300', 1300], ['Child Benefit 2025/26 revised GBP 1,320', 1320]], 1320],
    ['amounts with pound suffixes', [['Child Benefit 1,300 pounds', 1300], ['Child Benefit revised £1,320 sterling', 1320]], 1320],
    ['a child named Sterling', [['Sterling', 900], ['Sam', 400], ['Sterling revised', 920]], 1320],
    ['a currency in the revision', [['Child Benefit', 1300], ['Child Benefit revised in pounds sterling', 1320]], 1320],
    ['a total with a currency', [['First child', 900], ['Second child', 400], ['Total in sterling', 1300]], 1300],
    ['a label with the month first', [['First child April 6', 900], ['First child revised May 7th, 2026', 920], ['Second child 6/4', 400], ['Second child revised 7/5', 410]], 1330],
    ['a child whose name starts as a month does', [['Mary 2025', 900], ['Marie 2025', 400], ['Marie revised 2025', 880]], 1780],
    ...['Child No %', 'Child #%', 'Child no. %', 'Child number %', 'Child-%', 'Child: %', 'Child Benefit %', 'Child %', 'Son %', 'Child % 2025'].map((label): [string, [string, number][], number] => {
      const of = (child: number, revised = '') => `${label.replace('%', String(child))}${revised} GBP`;
      return [`children numbered as in “${of(1)}”`, [[of(1), 900], [of(2), 400], [of(2, ' revised'), 700]], 1600];
    }),
    ...([['April 2025', 'May 2025'], ['06-04-2025', '07-05-2025'], ['06.04.2025', '07.05.2025'], ['April 6', 'May 7'], ['6 April 2025', '7 May 2025'], ['2025-04-06', '2025-05-07']] as const).map(([first, later]): [string, [string, number][], number] => [
      `a day before a currency, as in “${first} GBP”`,
      [[`Child Benefit ${first} GBP`, 1300], [`Child Benefit revised ${later} GBP`, 1320]],
      1320,
    ]),
    ['amounts before a currency', [['Sam 900 GBP', 900], ['Alex 1,400.50 GBP', 1400.5], ['Sam revised 90 GBP', 90]], 1490.5],
    ['a number and an amount', [['Child 1 900 GBP', 900], ['Child 2 GBP 400', 400], ['Child 2 revised 700 GBP', 700]], 1600],
    ['an amount before how many children', [['Child Benefit 1,300 GBP 2 children', 1300], ['Child Benefit revised 1,320 GBP 2 children', 1320]], 1320],
    ['amounts that start as a year does', [['Child Benefit £2074.80', 2074.8], ['Child Benefit revised £2088.90', 2088.9]], 2088.9],
    ['an amount like a year, its currency after it and then before', [['Child Benefit amount 2025.50 GBP', 2025.5], ['Child Benefit amount revised £2026.50', 2026.5]], 2026.5],
    ['whole amounts like years', [['Child Benefit £2074', 2074], ['Child Benefit revised 2088 GBP', 2088]], 2088],
    ...['  ', '\u00a0', '\n'].flatMap((gap): [string, [string, number][], number][] =>
      ['in pounds sterling', 'in sterling', 'pounds sterling', '1,320 pounds sterling'].map((words) => [
        `“${words}” spaced with ${JSON.stringify(gap)}`,
        [[`Child Benefit ${words}`, 1300], [`Child Benefit revised ${words.replaceAll(' ', gap)}`, 1320]],
        1320,
      ]),
    ),
    ...['%', 'Dependant %', 'Kids %', 'Child ref %', 'Child aged %', 'Twin %'].flatMap((label): [string, [string, number][], number][] =>
      [' GBP', 'GBP', ' pounds'].map((currency) => {
        const of = (child: number, revised = '') => `${label.replace('%', String(child))}${currency}${revised}`;
        return [`children told apart by a number alone, as in “${of(1)}”`, [[of(1), 900], [of(2), 400], [of(2, ' revised'), 700]], 1600];
      }),
    ),
    ['a currency before a child in turn', [['GBP 1st child', 900], ['GBP 2nd child', 400], ['GBP 2nd child revised', 700]], 1600],
  ])('counts a revised figure on a document in place of only what it revises: %s', async (_, printed, amount) => {
    const doc = { source: { importId: 'imp_00000000000000aa' }, periodStart: '2025-04-06', periodEnd: '2026-04-05' };
    expect((await benefit([], printed.map(([label, x]) => cbFig(x, { label, ...doc })))).amount).toBe(amount);
  });

  it('keeps the other child’s figure when a later document revises only one', async () => {
    const first = { source: { importId: 'imp_00000000000000aa' }, date: '2026-05-01' };
    const later = { source: { importId: 'imp_00000000000000bb' }, date: '2026-06-01' };
    const item = await benefit([], [cbFig(900, { label: 'First child', ...first }), cbFig(400, { label: 'Second child', ...first }), cbFig(920, { label: 'First child, revised', ...later })]);
    expect(item.amount).toBe(1320);
    expect(item.notes.join(' ')).toContain('Not counted, as another figure covers the same days: £900.00.');
  });

  it('takes the last of two revisions a later document gives, by the days they are dated when they are', async () => {
    const first = { source: { importId: 'imp_00000000000000aa' }, date: '2026-05-01' };
    const later = { source: { importId: 'imp_00000000000000bb' } };
    const printed = [cbFig(900, { label: 'First child', ...first }), cbFig(400, { label: 'Second child', ...first }), cbFig(950, { label: 'First child, corrected', date: '2026-07-01', ...later }), cbFig(920, { label: 'First child, revised', date: '2026-06-01', ...later })];
    const item = await benefit([], printed);
    expect(item.amount).toBe(1350);
    expect(item.sources.map((s) => s.amount)).toEqual([950, 400]);
  });

  it.each<[string, [string, string, number, string?][], number]>([
    ['a correction later than another document’s', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'First child corrected', 970, '2026-07-10'], ['bb', 'First child revised', 960, '2026-06-10']], 1370],
    ['the same, the other document recorded first', [['bb', 'First child revised', 960, '2026-06-10'], ['aa', 'First child corrected', 970, '2026-07-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10']], 1370],
    ['another child’s, revised between the two', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'First child corrected', 970, '2026-07-10'], ['bb', 'Second child revised', 410, '2026-06-10']], 1380],
    ['a correction earlier than another document’s', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'First child corrected', 970, '2026-05-10'], ['bb', 'First child revised', 960, '2026-06-10']], 1360],
    ['a whole statement between the two', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'First child corrected', 970, '2026-07-10'], ['bb', 'First child', 950, '2026-03-10'], ['bb', 'Second child', 420, '2026-03-10']], 1390],
    ['a correction with no date, of a later figure', [['aa', 'First child', 900, '2026-07-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'First child corrected', 970], ['bb', 'First child revised', 960, '2026-06-10']], 1370],
    ['a correction with no date, of an earlier figure', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'First child corrected', 970], ['bb', 'First child revised', 960, '2026-06-10']], 1360],
    ['each child’s figure on a day of its own', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-06-10'], ['bb', 'First child', 950, '2026-03-10']], 1350],
    ['a total between two children’s, not added to either', [['aa', 'First child revised', 920, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-06-10'], ['bb', 'Child Benefit total', 1350, '2026-03-10']], 1350],
    ['a correction dated before the figure it corrects', [['aa', 'First child', 900, '2026-03-10'], ['aa', 'Second child', 400, '2026-03-10'], ['aa', 'First child corrected', 970, '2026-01-10'], ['bb', 'First child revised', 960, '2026-02-10']], 1370],
  ])('goes by each figure’s own day, not its document’s first: %s', async (_, printed, amount) => {
    const item = await benefit([], printed.map(([doc, label, x, date]) => cbFig(x, { label, source: { importId: `imp_00000000000000${doc}` }, ...(date ? { date } : {}) })));
    expect(item.amount).toBe(amount);
  });

  it.each<[string, [string, string, number, string][], number]>([
    ['the other child’s, given later', [['bb', 'First child revised', 950, '2026-01-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-07-10']], 1360],
    ['the other child’s, given that day too', [['bb', 'First child revised', 950, '2026-01-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-01-10']], 1360],
    ['the other child’s, recorded first', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-07-10'], ['bb', 'First child revised', 950, '2026-01-10']], 1360],
    ['the other child’s, of two not revised', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-01-10'], ['bb', 'First child', 950, '2026-01-10'], ['bb', 'Second child', 420, '2026-01-10']], 1360],
    ['the other child’s, of two not revised, the later one with it', [['bb', 'First child', 950, '2026-01-10'], ['bb', 'Second child', 420, '2026-01-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-01-10']], 1310],
    ['one on each document', [['aa', 'First child revised', 920, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['bb', 'First child', 900, '2026-01-10'], ['bb', 'Second child revised', 410, '2026-01-10']], 1330],
    ['a child’s, beside a total recorded later', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-01-10'], ['bb', 'Child Benefit total', 1300, '2026-01-10']], 1300],
  ])('puts a revised figure before another of the same day only for what it revises: %s', async (_, printed, amount) => {
    const item = await benefit([], printed.map(([doc, label, x, date]) => cbFig(x, { label, source: { importId: `imp_00000000000000${doc}` }, date })));
    expect(item.amount).toBe(amount);
  });

  it.each<[string, [string, string, number, string][], number]>([
    ['the other child’s, revised after the total', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-07-10'], ['bb', 'Child Benefit total', 1300, '2026-06-10'], ['cc', 'First child revised', 950, '2026-07-10']], 1360],
    ['the same, all given one day', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-01-10'], ['bb', 'Child Benefit total', 1300, '2026-01-10'], ['cc', 'First child revised', 950, '2026-01-10']], 1360],
    ['the same, recorded in another order', [['cc', 'First child revised', 950, '2026-07-10'], ['bb', 'Child Benefit total', 1300, '2026-06-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-07-10']], 1360],
    ['the other child’s, given before the total', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['bb', 'Child Benefit total', 1300, '2026-06-10'], ['cc', 'First child revised', 950, '2026-07-10']], 1350],
    ['after two totals', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['bb', 'Child Benefit total', 1300, '2026-03-10'], ['dd', 'Child Benefit total revised', 1310, '2026-06-10'], ['cc', 'First child revised', 950, '2026-07-10']], 1350],
    ['each child’s last on a document that also gives an older one', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-07-10'], ['bb', 'Child Benefit total', 1300, '2026-06-10'], ['cc', 'First child revised', 950, '2026-07-10'], ['cc', 'Second child', 400, '2026-01-10']], 1360],
    ['a total later than them all', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child revised', 410, '2026-07-10'], ['bb', 'Child Benefit total', 1300, '2026-06-10'], ['cc', 'First child revised', 950, '2026-07-10'], ['dd', 'Child Benefit total', 1370, '2026-08-10']], 1370],
    ['the later of two that name no child, beside a child’s older figure', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Child Benefit paid', 410, '2026-07-10'], ['bb', 'Child Benefit total', 1300, '2026-06-10']], 1310],
    ['a child’s on the total’s own document, replaced by another', [['aa', 'Child Benefit paid', 1300, '2026-06-10'], ['aa', 'First child', 400, '2026-01-10'], ['bb', 'First child revised', 410, '2026-03-10']], 1300],
    ['the later of two documents that each give one, and a child’s older figure', [['aa', 'Child Benefit', 900, '2026-03-10'], ['aa', 'Second child', 400, '2026-01-10'], ['bb', 'Child Benefit', 950, '2026-04-10'], ['bb', 'Second child', 420, '2026-02-10']], 1370],
  ])('does not let a total that a later figure replaces put out a child’s: %s', async (_, printed, amount) => {
    const item = await benefit([], printed.map(([doc, label, x, date]) => cbFig(x, { label, source: { importId: `imp_00000000000000${doc}` }, date })));
    expect(item.amount).toBe(amount);
    expect(boxOf('CB1').value).toBe(amount);
  });

  const laterTotal: [string, [string, string, number, string][]][] = [
    ['with no child’s figure on either', [['aa', 'Child Benefit total', 1300, '2026-01-10'], ['aa', 'Child Benefit paid', 100, '2026-08-10'], ['bb', 'Child Benefit total', 1350, '2026-06-10']]],
    ['with one child’s beside the older', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Child Benefit total', 1300, '2026-01-10'], ['aa', 'Child Benefit paid', 100, '2026-08-10'], ['bb', 'Child Benefit total', 1350, '2026-06-10']]],
    ['with each child’s beside the older, a total by its amount', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'Child Benefit 2025/26', 1300, '2026-01-10'], ['aa', 'Child Benefit paid', 100, '2026-08-10'], ['bb', 'Child Benefit total', 1350, '2026-06-10']]],
  ];
  it.each(laterTotal.flatMap(([name, printed]): typeof laterTotal => [[name, printed], [`${name}, listed the other way`, [...printed].reverse()]]))('counts the later of two documents’ totals, whatever else the older gives after it: %s', async (_, printed) => {
    // The payment is on a day the documents cover, so it is in their figure.
    const item = await benefit([paid('2025-06-16')], printed.map(([doc, label, x, date]) => cbFig(x, { label, source: { importId: `imp_00000000000000${doc}` }, date })));
    expect(item).toMatchObject({ amount: 1350, basis: 'Child Benefit figures from your documents' });
    expect(boxOf('CB1').value).toBe(1350);
  });

  it.each<[string, [string, string, number, string?][], number]>([
    ['the children and their total', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Child Benefit total', 1300]], 1300],
    ['the same, the total printed first', [['aa', 'Total Child Benefit', 1300], ['aa', 'First child', 900], ['aa', 'Second child', 400]], 1300],
    ['a total that says how many children', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Total for 2 children', 1300]], 1300],
    ['a total with its currency', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Total Child Benefit (GBP)', 1300]], 1300],
    ['a total for one named child with its currency', [['aa', 'Total for Sam (GBP)', 900], ['aa', 'Total for Alex (GBP)', 400]], 1300],
    ['a grand total', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Grand total', 1300]], 1300],
    ['a total not called one, by its amount', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Child Benefit 2025/26', 1300]], 1300],
    ['the same, revised', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Child Benefit 2025/26', 1300], ['aa', 'Child Benefit 2025/26 revised', 1320]], 1320],
    ['a revised figure for no child, with none before it', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Child Benefit, revised', 1320]], 1320],
    ['a revised total', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Child Benefit total', 1300], ['aa', 'Child Benefit total revised', 1320]], 1320],
    ['a revised total, then a child’s correction', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Child Benefit total revised', 1320], ['aa', 'First child corrected', 950]], 1350],
    ['the same by date, however listed', [['aa', 'First child corrected', 950, '2026-07-10'], ['aa', 'Child Benefit total revised', 1320, '2026-06-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10']], 1350],
    ['a child’s correction, then a revised total', [['aa', 'Child Benefit total revised', 1360, '2026-07-10'], ['aa', 'First child corrected', 950, '2026-06-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10']], 1360],
    ['a child’s correction, the total not revised', [['aa', 'First child', 900], ['aa', 'Second child', 400], ['aa', 'Child Benefit total', 1300], ['aa', 'First child corrected', 950]], 1350],
    ['a later total, not called revised', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'First child corrected', 950, '2026-03-10'], ['aa', 'Child Benefit total', 1360, '2026-06-10']], 1360],
    ['a correction, with the other child in the total alone', [['aa', 'First child', 900], ['aa', 'Child Benefit total', 1300], ['aa', 'First child corrected', 950]], 1300],
    ['a correction for an only child', [['aa', 'First child', 900], ['aa', 'Child Benefit total', 900], ['aa', 'First child corrected', 850]], 850],
    ['a correction beside a total, the other child on another document', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['bb', 'Child Benefit total', 1300, '2026-06-10'], ['bb', 'First child corrected', 950, '2026-06-10']], 1350],
    ['a child’s correction on a later document', [['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'Child Benefit total revised', 1320, '2026-03-10'], ['bb', 'First child corrected', 950, '2026-06-10']], 1350],
    ['an older document with a total too', [['bb', 'Child Benefit total', 1280, '2025-12-10'], ['aa', 'First child', 900, '2026-01-10'], ['aa', 'Second child', 400, '2026-01-10'], ['aa', 'Child Benefit total', 1300, '2026-01-10']], 1300],
  ])('does not add a total to the children’s figures on its own document: %s', async (_, printed, amount) => {
    const item = await benefit([], printed.map(([doc, label, x, date]) => cbFig(x, { label, source: { importId: `imp_00000000000000${doc}` }, ...(date ? { date } : {}) })));
    expect(item.amount).toBe(amount);
    expect(boxOf('CB1').value).toBe(amount);
  });

  it('gives a figure with no date the earliest its document gives, for whatever days', async () => {
    const [aa, bb] = ['aa', 'bb'].map((x) => ({ source: { importId: `imp_00000000000000${x}` }, createdAt: '2026-08-01T09:00:00.000Z' }));
    const [half, rest] = [{ periodStart: '2025-04-06', periodEnd: '2025-10-05' }, { periodStart: '2025-10-06', periodEnd: '2026-04-05' }];
    const item = await benefit([], [cbFig(500, { ...half, ...aa }), cbFig(600, { ...rest, date: '2026-01-10', ...aa }), cbFig(550, { ...half, date: '2026-03-10', ...bb })]);
    expect(item.amount).toBe(1150);
  });

  it('says that Child Benefit may mean a return when only a document gives it', async () => {
    const hint = () => selfAssessment(store, '2025/26').mayNeedToFile.some((m) => m.reason === 'Child Benefit received');
    expect(hint()).toBe(false);
    await store.addFigures([fig('child_benefit', 1331.2, 'Example Office', '', { employmentId: undefined })], 'test: figure');
    expect(hint()).toBe(true);
  });

  it('shows the State Pension forecast in full and the NI record, newest year first', () => {
    const r = investments(store, new BalanceEngine(store)).retirement;
    expect(r.statePension).toMatchObject({ annual: spYear, source: 'forecast', startsOn: '2073-03-21', hmrc: { weekly: 241.3, qualifyingYears: 3, assumesYears: 32, yearsNeeded: 10, maximum: true } });
    expect(r.niRecord.map((y) => [y.taxYear, y.status, y.voluntaryCost ?? null])).toEqual([
      ['2025/26', 'full', null],
      ['2023/24', 'not-full', 612],
    ]);
  });
});

describe('Self Assessment: what you told the app, and the alerts it drives', () => {
  let dir: string;
  let store: Store;
  const acct = { id: 'bank', name: 'Example Bank', type: 'current' as const, currency: 'GBP', status: 'open' as const, aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-sa-status-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct]);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const dividend = (amount: number) => store.addTransactions([{ id: transactionId('bank', '2025-09-12', amount, 'EXAMPLE TRADING LTD DIVIDEND', 0), accountId: 'bank', date: '2025-09-12', amount, currency: 'GBP', description: 'EXAMPLE TRADING LTD DIVIDEND', category: 'dividends', categorisedBy: 'user', source: {} }], 't');
  const tell = (selfAssessment: NonNullable<Profile['selfAssessment']>) => store.setProfile({ ...store.profile, selfAssessment });
  const alertsOn = (date: string) => selfAssessmentAlerts(selfAssessment(store, '2025/26'), date);

  it('dividends over the allowance need HMRC telling by 5 October: from 60 days before, a warning from 14, and after it until you say', async () => {
    await dividend(700);
    const sa = selfAssessment(store, '2025/26');
    expect(sa.mayNeedToFile.find((m) => m.reason.startsWith('Dividends'))).toMatchObject({ requiresNotice: true });
    expect(sa.ownerStatus).toEqual({ sendsReturns: false });
    expect(alertsOn('2026-07-01')).toEqual([]);
    expect(alertsOn('2026-09-01')).toMatchObject([{ id: 'sa-register-2025-26', level: 'info', action: { href: '/tax/self-assessment?year=2025%2F26' } }]);
    expect(alertsOn('2026-09-25')).toMatchObject([{ level: 'warning' }]);
    const late = alertsOn('2026-11-25');
    expect(late).toMatchObject([{ id: 'sa-register-2025-26', level: 'warning' }]);
    expect(late[0]!.title).toContain('needed to hear of');
    expect(late[0]!.detail).toContain('GOV.UK is the authority');
  });

  it('goes quiet once you say HMRC was told, nothing was needed, or the tax is paid', async () => {
    await dividend(700);
    for (const status of ['told-hmrc', 'not-needed', 'paid'] as const) {
      await tell({ years: { '2025/26': { status, updatedAt: stamp } } });
      expect(alertsOn('2026-09-25')).toEqual([]);
      // Every deadline of the year's own return is done; July's payment on account only when there is no return.
      const left = selfAssessment(store, '2025/26').deadlines.filter((d) => !d.done).map((d) => d.kind);
      expect(left).toEqual(status === 'paid' ? ['second-payment-on-account'] : []);
    }
  });

  it('when you send returns: send it and pay by 31 January; once sent, pay', async () => {
    await dividend(700);
    await tell({ sendsReturns: true });
    expect(selfAssessment(store, '2025/26').deadlines.find((d) => d.kind === 'register')!.done).toBe(true);
    expect(alertsOn('2026-09-25')).toEqual([]);
    expect(alertsOn('2027-01-10')).toMatchObject([{ id: 'sa-file-2025-26', level: 'info' }]);
    expect(alertsOn('2027-01-20')).toMatchObject([{ id: 'sa-file-2025-26', level: 'warning' }]);
    await tell({ sendsReturns: true, years: { '2025/26': { status: 'filed', updatedAt: stamp } } });
    expect(alertsOn('2027-01-20')).toMatchObject([{ id: 'sa-pay-2025-26' }]);
  });

  it('opens the page at its year; past 31 January it says the return was due; paying does not do July’s payment on account', async () => {
    await dividend(700);
    await tell({ sendsReturns: true });
    expect(alertsOn('2027-01-10')[0]!.action!.href).toBe('/tax/self-assessment?year=2025%2F26');
    expect(alertsOn('2027-02-15')[0]!.title).toBe('Your 2025/26 return and tax were due on 31 Jan 2027');
    await tell({ sendsReturns: true, years: { '2025/26': { status: 'paid', updatedAt: stamp } } });
    const july = selfAssessment(store, '2025/26').deadlines.find((d) => d.kind === 'second-payment-on-account')!;
    expect(july.done).toBe(false);
    expect(alertsOn('2027-07-20')).toEqual([]);
  });

  it('sending returns every year raises nothing for a year with nothing in your data', async () => {
    await tell({ sendsReturns: true });
    expect(alertsOn('2027-01-20')).toEqual([]);
    await tell({ sendsReturns: true, years: { '2025/26': { status: 'registered', updatedAt: stamp } } });
    expect(alertsOn('2027-01-20')).toMatchObject([{ id: 'sa-file-2025-26' }]);
  });

  it.each([10_000, 10_000.01])('checks £%s of savings interest against the filing limit before allowances', async (amount) => {
    await store.addTransactions([{ id: transactionId('bank', '2025-12-31', amount, 'INTEREST', 0), accountId: 'bank', date: '2025-12-31', amount, currency: 'GBP', description: 'INTEREST', category: 'interest', categorisedBy: 'user', source: {} }], 't');
    const alerts = alertsOn('2026-09-25');
    if (amount === 10_000) {
      expect(alerts).toEqual([]);
      return;
    }
    expect(alerts).toMatchObject([{ id: 'sa-register-2025-26' }]);
    expect(alerts[0]!.detail).toContain('£10,000.01');
    expect(alerts[0]!.detail).toContain('Self Assessment return');
    await tell({ sendsReturns: true });
    expect(alertsOn('2026-09-25')).toEqual([]);
  });

  it.each([500, 500.01])('checks interest that is counted and £%s still to check together against the filing limit', async (unsure) => {
    await store.addTransactions([{ id: transactionId('bank', '2025-12-31', 9500, 'INTEREST', 0), accountId: 'bank', date: '2025-12-31', amount: 9500, currency: 'GBP', description: 'INTEREST', category: 'interest', categorisedBy: 'user', source: {} }], 't');
    // It names no tax year, only a date, so it may be for the year before.
    await store.addFigures([{ id: 'fig_00000000000000f1', kind: 'interest_paid', label: 'Gross interest', amount: unsure, currency: 'GBP', payer: 'Example Savings', date: '2025-06-30', source: {}, createdAt: stamp }], 't');
    const sa = selfAssessment(store, '2025/26');
    const over = unsure > 500;
    expect(sa.mayNeedToFile.filter((m) => m.reason === 'Interest to check')).toMatchObject([{ requiresNotice: over }]);
    const alerts = alertsOn('2026-09-25');
    if (!over) {
      expect(alerts).toEqual([]);
      return;
    }
    expect(alerts).toMatchObject([{ id: 'sa-register-2025-26' }]);
    expect(alerts[0]!.detail).toContain('£500.01 (Gross interest, Example Savings, 30 Jun 2025) is not counted');
    expect(alerts[0]!.detail).toContain('With it, your savings interest could be over £10,000');
    await tell({ sendsReturns: true });
    expect(alertsOn('2026-09-25')).toEqual([]);
  });

  it('interest already over the filing limit says so once, whatever is still to check', async () => {
    await store.addTransactions([{ id: transactionId('bank', '2025-12-31', 10_500, 'INTEREST', 0), accountId: 'bank', date: '2025-12-31', amount: 10_500, currency: 'GBP', description: 'INTEREST', category: 'interest', categorisedBy: 'user', source: {} }], 't');
    await store.addFigures([{ id: 'fig_00000000000000f2', kind: 'interest_paid', label: 'Gross interest', amount: 3000, currency: 'GBP', payer: 'Example Savings', date: '2025-06-30', source: {}, createdAt: stamp }], 't');
    expect(selfAssessment(store, '2025/26').mayNeedToFile.map((m) => [m.reason, m.requiresNotice])).toEqual([['Savings interest over £10,000', true], ['Interest to check', false]]);
  });

  it('a hint HMRC usually sorts out itself (interest over the savings allowance) raises no alert', async () => {
    await store.addTransactions([{ id: transactionId('bank', '2025-12-31', 3000, 'INTEREST', 0), accountId: 'bank', date: '2025-12-31', amount: 3000, currency: 'GBP', description: 'INTEREST', category: 'interest', categorisedBy: 'user', source: {} }], 't');
    const sa = selfAssessment(store, '2025/26');
    expect(sa.mayNeedToFile.length).toBeGreaterThan(0);
    expect(sa.mayNeedToFile.every((m) => !m.requiresNotice)).toBe(true);
    expect(alertsOn('2026-09-25')).toEqual([]);
  });

  it('is set by your session alone: no agent token may', () => {
    expect(requiredScope('PUT', '/api/self-assessment/status')).toBeNull();
  });
});
