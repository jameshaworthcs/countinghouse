// HMRC's gov.uk pages read from their text on this machine (src/server/ingest/govuk.ts). The fixtures
// are laid out like the real pages; every name, reference and amount in them is invented.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseLongDate, parseMoney, readGovUkPage, readHmrcForm } from '../src/server/ingest/govuk';
import { ExtractionSchema } from '../src/shared/schema';
import { importing, type Importing } from './importing';
import { linedPdf } from './pdf';

const hasPdftotext = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', 'govuk', name), 'utf8');
const page = (raw: string, layout = raw) => readGovUkPage({ raw, layout })!;

describe('reading HMRC’s pages', () => {
  it('reads dates and amounts as the pages print them', () => {
    expect(parseLongDate('27 August 2026')).toBe('2026-08-27');
    expect(parseLongDate('30 September2026')).toBe('2026-09-30');
    expect(parseLongDate('19August 2026')).toBe('2026-08-19');
    expect(parseLongDate('Total')).toBeNull();
    expect(parseMoney('£1,150.00')).toBe(1150);
    expect(parseMoney('-120.45')).toBe(-120.45);
    expect(parseMoney('£6,750')).toBe(6750);
    expect(parseMoney('Update')).toBeNull();
  });

  it('one employer’s taxable income: a payment per pay date, the leaving date, the total checked', () => {
    const e = page(fixture('taxable-income-employer.raw.txt'));
    expect(e).toMatchObject({ documentType: 'tax_document', documentDate: '2026-08-28', confidence: 'high', figures: [] });
    const payments = e.hmrc.filter((r) => r.type === 'payment');
    expect(payments).toHaveLength(5);
    expect(payments[0]).toEqual({ type: 'payment', employer: 'LARCHWOOD DATA LIMITED', payDate: '2026-04-28', taxablePay: 2100, tax: 210.4, ni: 90.12, taxYear: '2026/27' });
    expect(payments[4]).toMatchObject({ payDate: '2026-08-28', taxablePay: 300.5, tax: -120, ni: 0 });
    expect(e.hmrc.find((r) => r.type === 'employment')).toEqual({ type: 'employment', employer: 'LARCHWOOD DATA LIMITED', asOf: '2026-08-28', taxYear: '2026/27', endedOn: '2026-08-02' });
    // Rows that do not add up to the printed total are flagged, not trusted.
    const off = page(fixture('taxable-income-employer.raw.txt').replace('Total 8,700.50', 'Total 8,800.50'));
    expect(off.confidence).toBe('medium');
    expect(off.notes.join(' ')).toMatch(/do not add up to the page's printed total/);
  });

  it('a year’s taxable income: each job’s pay for the year, with its PAYE reference when printed', () => {
    const e = page(fixture('taxable-income-year.raw.txt'));
    expect(e.figures.map((f) => [f.payer, f.amount, f.payerReference, f.taxYear, f.periodStart, f.periodEnd])).toEqual([
      ['OAKFIELD ENGINEERING LIMITED', 12345.67, '123/AB45678', '2025/26', '2025-04-06', '2026-04-05'],
      ['QUILLON SYSTEMS LTD', 1500, null, '2025/26', '2025-04-06', '2026-04-05'],
    ]);
  });

  it('a job’s details on the day they were printed', () => {
    expect(page(fixture('employment-details.raw.txt')).hmrc).toEqual([
      { type: 'employment', employer: 'OAKFIELD ENGINEERING LIMITED', asOf: '2026-10-02', taxYear: '2026/27', payeReference: '123/AB45678', payrollNumber: '10203040', startedOn: '2026-05-04', estimatedPay: 18000, code: '1100L', cumulative: false },
    ]);
  });

  it('the PAYE account’s activity: codes with their basis, jobs starting and ending', () => {
    const text = fixture('paye-activity.layout.txt');
    const e = page('', text);
    expect(e.hmrc).toEqual([
      { type: 'tax-code', employer: 'OAKFIELD ENGINEERING LIMITED', date: '2026-09-30', code: '1100L', cumulative: false, taxYear: '2026/27' },
      { type: 'tax-code', employer: 'QUILLON SYSTEMS LTD', date: '2026-05-31', code: 'BR', cumulative: true, taxYear: '2026/27' },
      { type: 'event', employer: 'OAKFIELD ENGINEERING LIMITED', date: '2026-05-04', event: 'started', text: 'New employment at OAKFIELD ENGINEERING LIMITED' },
      { type: 'event', employer: 'LARCHWOOD DATA LIMITED', date: '2026-08-02', event: 'ended', text: 'Employment ended at LARCHWOOD DATA LIMITED' },
      { type: 'event', date: '2026-04-06', event: 'year-started', text: 'Tax year started' },
      { type: 'event', date: '2026-01-26', event: 'allowance', text: 'Personal Allowance of £12,570.00 added', amount: 12570 },
    ]);
  });

  it('a finished year’s settlement: what HMRC worked out, and how it was paid', () => {
    expect(page(fixture('tax-you-paid.raw.txt')).hmrc).toEqual([
      { type: 'settlement', taxYear: '2024/25', asOf: '2026-10-02', outcome: 'underpaid', amount: 96.8, calculatedOn: '2026-07-21', outstanding: 0, payments: [{ date: '2026-09-15', amount: 96.8, how: 'bank transfer' }] },
    ]);
  });

  it('the State Pension forecast, with the years it rests on', () => {
    expect(page(fixture('state-pension.raw.txt')).hmrc).toEqual([
      { type: 'state-pension-forecast', asOf: '2026-10-02', weekly: 200, monthly: 869.05, annual: 10428.57, payableFrom: '2058-03-01', recordTo: '2026-04-05', assumesYears: 20, qualifyingYears: 15, yearsNeeded: 10 },
    ]);
  });

  it('the National Insurance record, year by year, with what a gap would cost to fill', () => {
    const years = page(fixture('ni-record.raw.txt')).hmrc;
    expect(years.map((y) => (y.type === 'ni-year' ? [y.taxYear, y.status, y.contributions, y.voluntaryCost ?? null, y.payBy ?? null] : null))).toEqual([
      ['2026/27', 'not-available', [], null, null],
      ['2025/26', 'full', [{ kind: 'Paid employment', amount: 1234.56 }], null, null],
      ['2024/25', 'full', [{ kind: 'Paid employment', amount: 300 }, { kind: 'National Insurance credits', amount: 0 }], null, null],
      ['2023/24', 'not-full', [], 850.5, '2030-04-05'],
    ]);
  });

  it('a page it does not know is left to Claude', () => {
    expect(readGovUkPage({ raw: 'Monthly statement\nOpening balance £10.00', layout: '' })).toBeNull();
    expect(readGovUkPage({ raw: 'GOV.UK\nRegister to vote', layout: '' })).toBeNull();
  });
});

describe('P60, P45 and SA302 forms', () => {
  const form = (layout: string) => readHmrcForm({ raw: layout, layout });
  const changed = (name: string, ...pairs: [string, string][]) => pairs.reduce((t, [a, b]) => {
    expect(t).toContain(a);
    return t.replace(a, b);
  }, fixture(name));
  const NI = /[A-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D]/;

  it('a P60: this employment’s pay, tax, NI and student loan, when it and the one before come to the year’s total', () => {
    const { name, extraction: e } = form(fixture('p60.layout.txt'))!;
    expect([name, e.documentType, e.institutionName, e.confidence]).toEqual(['P60', 'p60', 'Larchwood Data Ltd', 'high']);
    expect(e.figures.map((f) => [f.kind, f.amount, f.taxCode])).toEqual([['gross_pay', 30000, '1257L'], ['tax_deducted', 3286, null], ['national_insurance', 1394.4, null], ['student_loan_deducted', 245, null]]);
    expect(e.figures.every((f) => f.taxYear === '2025/26' && f.payer === 'Larchwood Data Ltd' && f.payerReference === '123/AB456')).toBe(true);
    expect(e.printed).toContainEqual({ section: 'Pay and Income Tax', label: 'Pay in previous employment(s)', value: '£1,000.00' });
    // Neither your name nor your number.
    expect(JSON.stringify(e)).not.toMatch(NI);
    expect(JSON.stringify(e)).not.toMatch(/OTHER|A N/);
  });

  it('a P60 printed with points, no job before, a refund of tax, or a code worked month by month', () => {
    const plain = changed('p60.layout.txt', ['In previous employment(s)                       1,000 00            0 00', 'In previous employment(s)'], ['30,000 00           3,286 00', '£30,000.00          £3,286.00'], ['31,000 00           3,286 00', '£30,000.00          £3,286.00'], ['1257L', '1257L M1']);
    expect(form(plain)!.extraction.figures.map((f) => [f.amount, f.taxCode])).toEqual([[30000, '1257L M1'], [3286, null], [1394.4, null], [245, null]]);
    const refund = changed('p60.layout.txt', ['1,000 00            0 00', '1,000 00            500 00'], ['30,000 00           3,286 00', '30,000 00           120 00 R'], ['31,000 00           3,286 00', '31,000 00           380 00']);
    expect(form(refund)!.extraction.figures[1]!.amount).toBe(-120);
  });

  it.each<[string, () => string]>([
    ['pay that does not come to the total', () => changed('p60.layout.txt', ['31,000 00', '31,000 01'])],
    ['no total', () => changed('p60.layout.txt', ['Total for year', 'All in'])],
    ['an NI table it cannot read', () => changed('p60.layout.txt', [' 1394 40', ' see over'])],
    ['no employer', () => changed('p60.layout.txt', [' Larchwood Data Ltd', ''], [' 1 Example Street, Example Town, ZZ1 1ZZ', ''])],
    ['a P45 with more pay here than in all', () => changed('p45.layout.txt', [' £p\n Total tax in this employment\n £p', ' £ 14,000 . 00 p\n Total tax in this employment\n £ 1,000 . 00 p'])],
    ['a P45 whose month is not the one it ended in', () => changed('p45.layout.txt', ['Month number 5', 'Month number 9'])],
    ['a P45 with no leaving date', () => changed('p45.layout.txt', ['31 08 2026', '         '])],
    ['an SA302 whose allowance is not what is left out', () => changed('sa302.layout.txt', ['£12,570.00', '£12,580.00'])],
    ['an SA302 whose band is not at its rate', () => changed('sa302.layout.txt', ['£7,540.00', '£7,640.00'])],
    ['an SA302 with tax taken that does not come to what is due', () => changed('sa302.layout.txt', ['£7,486.00', '£7,485.00'])],
    ['an SA302 with no date', () => changed('sa302.layout.txt', ['14 January 2027', ''])],
  ])('one with %s is left to the model', (_what, layout) => {
    expect(form(layout())).toBeNull();
  });

  it('a P45: the job as it ended, with its pay and tax to that day', () => {
    const { name, extraction: e } = form(fixture('p45.layout.txt'))!;
    expect(name).toBe('P45');
    expect(e.hmrc).toEqual([{ type: 'employment', employer: 'Larchwood Data Ltd', payeReference: '123/AB456', asOf: '2026-09-02', taxYear: '2026/27', endedOn: '2026-08-31', leavingPay: 13000, code: '1257L', cumulative: true, payrollNumber: '50021' }]);
    expect(e.figures.map((f) => [f.kind, f.amount, f.taxYear, f.periodStart, f.periodEnd])).toEqual([['gross_pay', 13000, '2026/27', '2026-04-06', '2026-08-31'], ['tax_deducted', 1452, '2026/27', '2026-04-06', '2026-08-31']]);
    expect(JSON.stringify(e)).not.toMatch(NI);
    // A job before it in the year: its own figures are the ones in its own boxes.
    const second = form(changed('p45.layout.txt', [' £p\n Total tax in this employment\n £p', ' £ 4,000 . 00 p\n Total tax in this employment\n £ 200 . 00 p'], ['Week 1/Month 1', 'Week 1/Month 1 X']))!.extraction;
    expect(second.figures.map((f) => [f.amount, f.taxCode])).toEqual([[4000, '1257L M1'], [200, null]]);
    expect(second.hmrc[0]).toMatchObject({ leavingPay: 4000, cumulative: false });
  });

  it('an SA302: what the year came to, once its income, bands and tax taken add up', () => {
    const { name, extraction: e } = form(fixture('sa302.layout.txt'))!;
    expect(name).toBe('SA302');
    expect(e.hmrc).toEqual([{ type: 'settlement', taxYear: '2025/26', asOf: '2027-01-14', outcome: 'underpaid', amount: 3946, calculatedOn: '2027-01-14', outstanding: 3946, payments: [] }]);
    expect(e.figures).toEqual([]);
    expect(e.printed).toContainEqual({ section: 'Tax calculation 2025/26', label: 'Total income received', value: '£60,000.00' });
    const over = form(changed('sa302.layout.txt', ['£7,486.00', '£12,000.00'], ['Income Tax due                                                                  £3,946.00', 'Income Tax overpaid                                                              £568.00']))!.extraction;
    expect(over.hmrc[0]).toMatchObject({ outcome: 'overpaid', amount: 568, outstanding: -568 });
  });
});

describe.skipIf(!hasPdftotext)('a P60 uploaded', () => {
  let app: Importing;
  afterEach(async () => {
    await app.close();
  });
  it('is read on this machine, under its job; by a model only when one is asked for by name', async () => {
    app = await importing([], () => Promise.resolve(ExtractionSchema.parse({ documentType: 'p60', nothingToRecord: 'Read by a model.' })));
    const r = await app.upload('p60.pdf', linedPdf([fixture('p60.layout.txt').split('\n').slice(0, 55)]));
    expect(app.asked).toEqual([]);
    expect(r.extraction).toMatchObject({ engine: 'govuk', engineVersion: 'govuk-2', detail: 'P60, read on this machine' });
    expect(r.draft!.jobs).toMatchObject([{ employer: 'Larchwood Data Ltd', payeReference: '123/AB456', target: { mode: 'new' } }]);
    expect(r.draft!.figures.map((f) => [f.amount, f.sourcePage])).toEqual([[30000, 1], [3286, 1], [1394.4, 1], [245, 1]]);
    // Read again as before, it is read the same way.
    await app.svc.reprocess(r.id, { engine: 'auto' });
    expect((await app.settled(r.id)).extraction.engine).toBe('govuk');
    await app.svc.reprocess(r.id, { engine: 'claude-cli' });
    expect((await app.settled(r.id)).extraction.engine).toBe('claude-cli');
    expect(app.asked).toEqual(['p60.pdf']);
  });
});
