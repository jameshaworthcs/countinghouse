// Ask never takes tax due back for tax to pay, nor the other way round, and gives what is still to pay when a tax code
// collects the balance, as the return's page does. Every company and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { markFigures } from '../src/server/ask-figures';
import { runTool } from '../src/server/ask-tools';
import { loadConfig } from '../src/server/config';
import { figureId } from '../src/server/ids';
import type { AskStep } from '../src/shared/ask';
import type { Figure } from '../src/shared/schema';

const stamp = '2026-10-01T09:00:00+01:00';
const step = (result: unknown): AskStep => ({ n: 1, at: '', why: '', tool: 'self_assessment', args: {}, ms: 0, said: '', resultText: `Result of step 1 (self_assessment):\n${JSON.stringify(result)}` });
const computed = (result: unknown, label: string, value: string) => markFigures([{ label, value, step: 1 }], [step(result)])[0]!.computed;

const REFUND = { tax: { forTheYear: 5_000, takenOffAlready: 5_407.2, balance: -407.2, dueBack: 407.2 }, payments: { januaryDue: 0, januaryOn: '2027-01-31', julyDue: 0, julyOn: '2027-07-31' } };
const BILL = { tax: { forTheYear: 5_407.2, takenOffAlready: 5_000, balance: 407.2, leftToPay: 407.2 }, payments: { januaryDue: 407.2, januaryOn: '2027-01-31', julyDue: 0, julyOn: '2027-07-31' } };
const TO_PAY = ['Left to pay by 31 January 2027', 'Tax owed to HMRC', 'You owe', 'Tax bill', 'Tax due', 'Balance due by 31 January 2027', 'Underpaid tax', 'You owe HMRC', 'To pay HMRC', 'Left to pay', 'Balance due', 'Bill from HMRC', 'Due to HMRC', 'Still due', 'Total due', 'Due by 31 January 2027', 'Outstanding tax', 'Tax payable to HMRC', 'Payable to HMRC', 'Tax due to HMRC', 'You must pay HMRC', 'You are due to pay HMRC', 'Payment to HMRC', 'Due by HMRC’s deadline', 'Tax due by HMRC payment deadline'];
const DUE_BACK = ['Tax refund due', 'Refund', 'Due back to you', 'Tax owed back', 'Tax owed to you', 'Overpaid tax', 'HMRC owes you', 'Repayment', 'Refund due by 31 January 2027', 'Refund outstanding', 'Owed by HMRC', 'Tax owed by HMRC', 'You are owed', "You're owed", 'You’re owed', 'Tax you are owed', 'Tax due from HMRC', 'Due from HMRC', 'Payment from HMRC', 'Payment due from HMRC', 'HMRC will pay you', 'HMRC to pay you', 'HMRC must pay you', 'HMRC is due to pay you', 'HMRC has to pay you', 'HMRC should repay you', 'HMRC still owes you', 'HMRC must pay', 'Tax payable by HMRC', 'Payable by HMRC', 'Due by HMRC', 'To be paid by HMRC', 'Payment by HMRC', 'Payable to you', 'Payment due to you', 'You are due', 'Refund payment', 'Refund payable'];

describe('a figure of what a return comes to', () => {
  it.each(TO_PAY)('“%s” is a bill, never a refund of that size', (label) => {
    expect(computed(BILL, label, '£407.20')).toBe(true);
    expect(computed(REFUND, label, '£407.20')).toBe(false);
  });

  it.each(DUE_BACK)('“%s” is a refund, never a bill of that size', (label) => {
    expect(computed(REFUND, label, '£407.20')).toBe(true);
    expect(computed(BILL, label, '£407.20')).toBe(false);
  });

  it.each(['Tax to be paid to HMRC', 'Amount left to be paid', 'Tax to be paid', 'To be paid by 31 January 2027', 'Tax that must be paid to HMRC', 'Still to be paid', 'To be paid by HMRC’s deadline'])('“%s” is a bill, never a refund', (label) => {
    const refund = { tax: { forTheYear: 5_486, takenOffAlready: 6_000, balance: -514, dueBack: 514 } };
    const bill = { tax: { forTheYear: 6_000, takenOffAlready: 5_486, balance: 514, leftToPay: 514 } };
    expect(computed(refund, label, '£514')).toBe(false);
    expect(computed(bill, label, '£514')).toBe(true);
  });

  it.each(['Tax to be paid to you', 'Tax to be paid back', 'Amount left to be paid back to you', 'Still to be paid to you', 'To be paid to you by HMRC', 'Refund to be paid', 'You are to be paid', 'To be paid in January by HMRC'])('“%s” is a refund, never a bill', (label) => {
    expect(computed(REFUND, label, '£407.20')).toBe(true);
    expect(computed(BILL, label, '£407.20')).toBe(false);
  });

  it('is the app’s when it says neither, or is quoted with the balance’s own sign', () => {
    for (const r of [BILL, REFUND]) expect(computed(r, 'Balance for the year', '£407.20')).toBe(true);
    expect(computed(REFUND, 'Balance', '-£407.20')).toBe(true);
    expect(computed(BILL, 'Balance', '-£407.20')).toBe(false);
  });

  it('is no refund when it was paid on account', () => {
    const paid = { tax: { ...BILL.tax, paidOnAccountAlready: 8_000 }, payments: BILL.payments };
    expect(computed(paid, 'Refund due', '£8,000.00')).toBe(false);
    expect(computed(paid, 'Owed by HMRC', '£8,000.00')).toBe(false);
    for (const label of ['Payments on account already made', 'Paid on account already']) expect(computed(paid, label, '£8,000.00')).toBe(true);
  });

  it('is not still to pay when it was paid already', () => {
    const paid = { tax: { forTheYear: 15_232, takenOffAlready: 5_486, paidOnAccountAlready: 8_000, balance: 1_746, leftToPay: 1_746 }, payments: { januaryDue: 6_619, januaryOn: '2027-01-31', julyDue: 4_873, julyOn: '2027-07-31' } };
    for (const label of ['Left to pay', 'Still due', 'Tax owed', 'Tax owed to HMRC', 'To pay by 31 January 2027', 'Tax due', 'Outstanding tax', 'Tax to be paid', 'Still to pay after payments made', 'Refund due']) {
      expect(computed(paid, label, '£8,000'), label).toBe(false);
      expect(computed(paid, label, '£5,486'), label).toBe(false);
    }
    for (const label of ['Payments on account already made', 'Payments on account', 'Paid on account', 'Already paid', 'Already paid towards your tax bill']) expect(computed(paid, label, '£8,000'), label).toBe(true);
    for (const label of ['Tax already paid through your pay', 'Tax taken off your pay', 'Tax deducted at source', 'Tax due already taken off']) expect(computed(paid, label, '£5,486'), label).toBe(true);
    // Nor is it what you are told to pay, whichever way that is said.
    for (const label of ['Pay HMRC', 'You will pay HMRC', 'Payment to HMRC', 'HMRC payment', 'Next payment on account', 'Payments on account to make', 'Payments on account due in January', 'Payments on account you must make', 'Payment not yet been made', 'Pay HMRC, with tax taken off your pay left out']) {
      expect(computed(paid, label, '£8,000'), label).toBe(false);
      expect(computed(paid, label, '£5,486'), label).toBe(false);
    }
    for (const label of ['You paid HMRC', 'You have paid HMRC', 'Payments made to HMRC', 'Payment to HMRC already made', 'Your payments on account']) expect(computed(paid, label, '£8,000'), label).toBe(true);
    for (const label of ['PAYE tax', 'Tax collected through PAYE', 'Tax at source', 'Tax withheld', 'Tax taken off your pay by your employer']) expect(computed(paid, label, '£5,486'), label).toBe(true);
    // Nor was what is still to pay paid already.
    expect(computed(paid, 'Left to pay', '£1,746')).toBe(true);
    expect(computed(paid, 'Already paid', '£1,746')).toBe(false);
  });

  // What the tool really gives, for a bill of £1,746 after £8,000 on account and £5,486 taken off, and a refund of £514 after £6,000 taken off.
  const OWING = { tax: { forTheYear: 15_232, takenOffAlready: 5_486, paidOnAccountAlready: 8_000, balance: 1_746, leftToPay: 1_746 }, payments: { januaryDue: 6_619, firstPaymentOnAccount: 4_873, januaryOn: '2027-01-31', julyDue: 4_873, julyOn: '2027-07-31' }, orThroughYourTaxCode: { amount: 1_746, ifSentBy: '2026-12-30', januaryStillDue: 4_000, julyStillDue: 4_000 } };
  const OWED_BACK = { tax: { forTheYear: 5_486, takenOffAlready: 6_000, balance: -514, dueBack: 514 }, payments: { januaryDue: 0, januaryOn: '2027-01-31', julyDue: 0, julyOn: '2027-07-31' } };

  it.each(['Tax deducted at source', 'Paid on account', 'Tax taken off your pay', 'Tax withheld', 'PAYE tax', 'You paid HMRC', 'Payments made to HMRC', 'Tax paid'])('“%s” is what was paid, never what is left to pay or due back', (label) => {
    expect(computed(OWING, label, '£1,746')).toBe(false);
    expect(computed(OWED_BACK, label, '£514')).toBe(false);
    expect(computed(OWED_BACK, label, '£6,000')).toBe(true);
  });

  it.each(['You must repay HMRC', 'Repay HMRC', 'To repay to HMRC', 'You must repay', 'Repayment to HMRC', 'Repayable to HMRC', 'You must pay HMRC back', 'Tax you must pay back', 'HMRC says you must repay', 'Repayment due to HMRC'])('“%s” is money going to HMRC, never a refund', (label) => {
    expect(computed(OWED_BACK, label, '£514')).toBe(false);
    expect(computed(OWING, label, '£1,746')).toBe(true);
    expect(computed(OWING, label, '£8,000')).toBe(false);
  });

  it.each(['HMRC will repay you', 'HMRC will repay', 'HMRC to repay', 'HMRC to pay back', 'HMRC will pay you back', 'Repayment due', 'Repayment from HMRC', 'HMRC repayment', 'You will be repaid', 'You paid too much', 'Too much tax deducted', 'Refund due to HMRC error', 'Overpaid tax'])('“%s” is still a refund', (label) => {
    expect(computed(OWED_BACK, label, '£514')).toBe(true);
    expect(computed(OWING, label, '£1,746')).toBe(false);
  });

  it('is still what is left when its words set what was paid against it, or a tax code collects it', () => {
    for (const label of ['Balance after tax deducted at source', 'Tax not taken off your pay', 'Too little tax deducted', 'Collected through your tax code', 'To be collected through PAYE']) expect(computed(OWING, label, '£1,746'), label).toBe(true);
    for (const label of ['Tax deducted at source', 'Tax taken off your pay']) expect(computed(OWING, label, '£5,486'), label).toBe(true);
    for (const label of ['Payments on account already made', 'Paid on account', 'Payments on account']) expect(computed(OWING, label, '£8,000'), label).toBe(true);
    expect(computed(OWING, 'Total tax for the year, including PAYE', '£15,232')).toBe(true);
  });

  it('is no refund when it is the tax for the whole year, whatever else it is equal to', () => {
    const bill = { tax: { forTheYear: 5_486, takenOffAlready: 0, balance: 5_486, leftToPay: 5_486 }, payments: { januaryDue: 5_486, januaryOn: '2027-01-31', julyDue: 0, julyOn: '2027-07-31' } };
    for (const label of ['Refund due', 'Due back to you', 'HMRC owes you', 'Tax overpaid']) expect(computed(bill, label, '£5,486'), label).toBe(false);
    for (const label of ['Tax for the year', 'Total tax due for the year', 'Tax bill for the year', 'Left to pay']) expect(computed(bill, label, '£5,486'), label).toBe(true);
    // With most of it taken off already, the whole is not what is left.
    expect(computed(BILL, 'Left to pay', '£5,407.20')).toBe(false);
    expect(computed(BILL, 'Tax bill for the year', '£5,407.20')).toBe(true);
  });

  it.each([
    ['Tax deducted at source', '£15,232', OWING],
    ['Paid on account', '£15,232', OWING],
    ['Tax deducted at source', '£5,486', OWED_BACK],
  ])('“%s %s” is not the tax for the whole year', (label, value, result) => {
    expect(computed(result, label, value)).toBe(false);
    for (const whole of ['Tax for the year', 'Total tax due for the year', 'Tax bill for the year', 'Total tax for the year, including PAYE']) expect(computed(result, whole, value), whole).toBe(true);
  });

  it.each(['Tax to return to HMRC', 'You must return to HMRC', 'Amount you must return to HMRC', 'Repayment you must make', 'Tax repayment you have to make'])('“%s” is money going to HMRC, never a refund', (label) => {
    expect(computed(OWED_BACK, label, '£514')).toBe(false);
    expect(computed(OWING, label, '£1,746')).toBe(true);
  });

  it('is still a refund when it names the tax return sent to HMRC', () => {
    for (const label of ['Refund on your tax return to HMRC', 'Repayment from your return to HMRC']) {
      expect(computed(OWED_BACK, label, '£514'), label).toBe(true);
      expect(computed(OWING, label, '£1,746'), label).toBe(false);
    }
  });

  it('goes by its outcome when it is HMRC’s own', () => {
    const hmrc = (outcome: string) => ({ hmrcWorkedOut: { outcome, amount: 248.6, outstanding: 0, asOf: '2026-11-16' } });
    expect(computed(hmrc('overpaid'), 'HMRC says you overpaid', '£248.60')).toBe(true);
    expect(computed(hmrc('overpaid'), 'Tax owed to HMRC', '£248.60')).toBe(false);
    expect(computed(hmrc('underpaid'), 'Tax owed to HMRC', '£248.60')).toBe(true);
    expect(computed(hmrc('underpaid'), 'Refund from HMRC', '£248.60')).toBe(false);
    const unpaid = { hmrcWorkedOut: { outcome: 'underpaid', amount: 248.6, outstanding: 248.6, asOf: '2026-11-16' } };
    expect(computed(unpaid, 'Refund from HMRC', '£248.60')).toBe(false);
    expect(computed(unpaid, 'Still to pay', '£248.60')).toBe(true);
  });

  it('leaves the return’s other figures, and other tools’, as they were', () => {
    expect(computed(REFUND, 'Tax already paid through your pay', '£5,407.20')).toBe(true);
    expect(computed(REFUND, 'Tax bill for the year', '£5,000.00')).toBe(true);
    const spent = { ...step({ period: {}, moneyIn: 0, moneyOut: -407.2 }), tool: 'find_transactions' };
    expect(markFigures([{ label: 'Paid out to HMRC', value: '£407.20', step: 1 }], [spent])[0]!.computed).toBe(true);
  });
});

describe('what to pay, and when', () => {
  let dir: string;
  let app: App;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-25T12:00:00Z') });
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-ask-tax-'));
    app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const fig = (kind: Figure['kind'], amount: number, payer: string): Figure => ({ id: figureId(kind, amount, '2025/26', payer, kind, ''), kind, label: kind, amount, currency: 'GBP', taxYear: '2025/26', periodStart: '2025-04-06', periodEnd: '2026-04-05', payer, source: {}, createdAt: stamp });
  const records = (tax: number, interest: number) => app.ctx.store.addFigures([fig('gross_pay', 40_000, 'Oak Fabrication Ltd'), fig('tax_deducted', tax, 'Oak Fabrication Ltd'), fig('interest_paid', interest, 'Example Savings')], 'test: figures');
  const paidOnAccount = async (value: number) => {
    const res = await app.app.request('http://localhost/api/self-assessment/entry', { method: 'PUT', headers: { host: 'localhost', 'content-type': 'application/json', 'x-finance-csrf': '1' }, body: JSON.stringify({ taxYear: '2025/26', key: 'owed:poa-made', value }) });
    expect(res.status).toBe(200);
  };
  const ask = () => runTool(app.ctx.store, app.ctx.analytics, 'self_assessment', { taxYear: '2025/26' }).result as { tax: Record<string, number>; payments: Record<string, unknown>; orThroughYourTaxCode?: Record<string, unknown> };
  const owed = () => app.ctx.analytics.selfAssessment('2025/26').taxReturn!.owed;

  it('says what is still to pay when the tax code collects the balance', async () => {
    await records(5_486, 30_000);
    await paidOnAccount(8_000);
    // £9,746 left after tax taken off; £8,000 of it paid on account, so £1,746 a tax code can collect.
    expect(owed().withCoding).toMatchObject({ coded: 1_746, dueJanuary: 4_000, dueJuly: 4_000 });
    const r = ask();
    expect(r.tax).toMatchObject({ leftToPay: 1_746, paidOnAccountAlready: 8_000 });
    expect(r.orThroughYourTaxCode).toEqual({ amount: 1_746, ifSentBy: '2026-12-30', januaryStillDue: 4_000, julyStillDue: 4_000 });
    expect(r.payments).toMatchObject({ januaryDue: 6_619, firstPaymentOnAccount: 4_873, julyDue: 4_873 });
    expect(computed(r, 'Still to pay by 31 January 2027', '£4,000.00')).toBe(true);
    for (const label of ['Tax deducted at source', 'Paid on account']) expect(computed(r, label, '£1,746'), label).toBe(false);
    expect(computed(r, 'Tax deducted at source', '£5,486')).toBe(true);
    expect(computed(r, 'Payments on account already made', '£8,000')).toBe(true);
  });

  it('gives an overpayment larger than the first payment on account as a credit, not a payment below nothing', async () => {
    await records(5_486, 30_000);
    await paidOnAccount(15_000);
    expect(owed().withoutCoding.dueJanuary).toBe(-381);
    const r = ask();
    expect(r.payments).toMatchObject({ januaryDue: 0, januaryCredit: 381, firstPaymentOnAccount: 4_873, julyDue: 4_873 });
    expect(computed(r, 'Credit after January', '£381.00')).toBe(true);
    expect(computed(r, 'To pay in January', '£381.00')).toBe(false);
  });

  it('gives a plain refund once, as due back, with nothing to pay', async () => {
    await records(6_000, 0);
    const r = ask();
    expect(r.tax).toMatchObject({ balance: -514, dueBack: 514 });
    expect(r.payments).toEqual({ januaryDue: 0, januaryOn: '2027-01-31', julyDue: 0, julyOn: '2027-07-31' });
    expect(r.tax).not.toHaveProperty('paidOnAccountAlready');
    for (const label of ['You must repay HMRC', 'Tax deducted at source']) expect(computed(r, label, '£514'), label).toBe(false);
    for (const label of ['HMRC will repay you', 'Repayment due']) expect(computed(r, label, '£514'), label).toBe(true);
  });
});
