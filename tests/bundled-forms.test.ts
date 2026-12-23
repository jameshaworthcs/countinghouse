// PDFs with more than one form in them: a P60 printed twice, P60s from two jobs, two payslips, two P45s
// (docs/INGESTION.md, "Several forms in one PDF"). None is dropped, and none counted twice. All data
// here is invented; the NI numbers are HMRC's example prefix.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { payByEmployer } from '../src/server/analytics/sources';
import { readGovUkPage, readHmrcForm } from '../src/server/ingest/govuk';
import { readPayslipPage } from '../src/server/ingest/payslips';
import { ExtractionSchema } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';
import { importing, type Importing } from './importing';
import { linedPdf } from './pdf';

const hasPoppler = (() => {
  try {
    for (const bin of ['pdftotext', 'pdfimages']) execFileSync(bin, ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8').replace(/\n?\f?\n?$/, '\n');
const changed = (text: string, ...pairs: [string, string][]) =>
  pairs.reduce((t, [a, b]) => {
    expect(t).toContain(a);
    return t.replace(a, b);
  }, text);

const P60 = fixture('govuk/p60.layout.txt');
const OTHER_P60 = changed(P60, ['30,000 00           3,286 00', '10,000 00           1,000 00'], ['31,000 00           3,286 00', '11,000 00           1,000 00'], ['1394 40', '  80 10'], ['£ 245', '£  30'], ['123 / AB456', '123 / CD789'], ['Larchwood Data Ltd', 'Example Foundry Ltd']);
const P45 = fixture('govuk/p45.layout.txt');
const OTHER_P45 = changed(P45, ['13,000', '9,000'], ['1,452', '600'], ['31 08 2026', '30 09 2026'], ['Month number 5', 'Month number 6'], ['02 09 2026', '02 10 2026'], ['123 / AB456', '123 / CD789'], ['Larchwood Data Ltd', 'Example Foundry Ltd']);
/** A P45's part for a new employer: the same boxes, and no name for the old one. */
const P45_PART_2 = P45.split('\n').filter((l) => !/Employer name and address|Larchwood/.test(l)).join('\n').replace('Part 1A', 'Part 2').replace('Copy for employee', 'Copy for new employer');
const SA302 = fixture('govuk/sa302.layout.txt');
const SLIP = fixture('payslips/stacked.layout.txt');
const NEXT_SLIP = changed(SLIP, ['28 Aug 2026', '28 Sep 2026'], ['01/08/2026 - 31/08/2026', '01/09/2026 - 30/09/2026']);
const SIDE = fixture('payslips/side-by-side.layout.txt');

/** Pages as pdftotext gives them: a form feed after each, and which have a picture. */
const pdf = (pages: string[], pictures: number[] = []) => {
  const text = pages.map((p) => `${p}\f`).join('');
  return { layout: text, raw: text, pictures: new Set(pictures) };
};
const form = (pages: string[], pictures?: number[]) => readHmrcForm(pdf(pages, pictures))?.extraction ?? null;
const slips = (pages: string[], pictures?: number[]) => readPayslipPage(pdf(pages, pictures))?.extraction ?? null;
const said = (e: ReturnType<typeof form>) => e?.figures.map((f) => [f.payer, f.kind, f.amount]);

describe('P60s', () => {
  const ONE = [['Larchwood Data Ltd', 'gross_pay', 30000], ['Larchwood Data Ltd', 'tax_deducted', 3286], ['Larchwood Data Ltd', 'national_insurance', 1394.4], ['Larchwood Data Ltd', 'student_loan_deducted', 245]];
  it('one printed twice is counted once: its National Insurance and student loan are not doubled', () => {
    expect(said(form([P60]))).toEqual(ONE);
    const twice = form([P60, P60]);
    expect(said(twice)).toEqual(ONE);
    expect(twice!.notes).toContainEqual(expect.stringMatching(/^One is printed again in this PDF/));
  });

  it('from two employers are both read, each figure its own employer’s', () => {
    const two = form([P60, OTHER_P60]);
    expect(said(two)).toEqual([...ONE, ['Example Foundry Ltd', 'gross_pay', 10000], ['Example Foundry Ltd', 'tax_deducted', 1000], ['Example Foundry Ltd', 'national_insurance', 80.1], ['Example Foundry Ltd', 'student_loan_deducted', 30]]);
    expect(two!.institutionName).toBeNull();
    expect(two!.figures.map((f) => f.payerReference)).toEqual([...Array<string>(4).fill('123/AB456'), ...Array<string>(4).fill('123/CD789')]);
    // The same employer in two years is two as well.
    expect(form([P60, changed(P60, ['5 April 2026', '5 April 2025'])])!.figures.map((f) => f.taxYear)).toEqual([...Array<string>(4).fill('2025/26'), ...Array<string>(4).fill('2024/25')]);
  });

  it.each<[string, () => string[], number[]?]>([
    ['two of one job and year that differ', () => [P60, changed(P60, ['1394 40', '1494 40'])]],
    ['one of two that cannot be read', () => [P60, changed(OTHER_P60, ['11,000 00', '12,000 00'])]],
    ['one of two in a layout not known', () => [P60, changed(OTHER_P60, ['Total for year', 'All in'])]],
    ['two on one page', () => [`${P60}${OTHER_P60}`]],
    ['a payslip beside it', () => [P60, SLIP]],
    ['a page of other amounts', () => [P60, 'P11D expenses and benefits\n Private medical insurance   £612.00\n']],
    ['a page that is a picture', () => [P60, ''], [2]],
    ['a page of words with a picture on it', () => [P60, 'Your other certificate is shown here, as it was sent to us.\n'], [2]],
  ])('%s leave all of it to the model', (_what, pages, pictures) => {
    expect(form(pages(), pictures)).toBeNull();
  });

  // A P60 with no student loan has no "£" on it: only pounds with their pence in a box of their own.
  const BOXED = OTHER_P60.replace(/ Student Loan deductions.*\n/, '');
  const OTHER_TITLE = (title: string) => changed(BOXED, ['P60 End of Year Certificate', title]);
  it.each<[string, () => string[]]>([
    ['its total’s label over two lines', () => [P60, changed(BOXED, [' Total for year   ', ' Total for\n year            '])]],
    ['its total for the “tax year”', () => [P60, changed(BOXED, ['Total for year    ', 'Total for tax year'])]],
    ['its total under another name', () => [P60, changed(BOXED, ['Total for year', 'Year total    '])]],
    ['its title over two lines, beside a P45', () => [P45, OTHER_TITLE('P60\nEnd of Year\nCertificate')]],
    ['no amounts that can be read, only its boxes', () => [P60, 'P60\n In this employment\n see the page sent by post\n']],
  ])('one with %s is not taken for a page of words', (_what, pages) => {
    expect(form(pages())).toBeNull();
    expect(form(pages().reverse())).toBeNull();
  });

  it('one beside a payslip is found by its title, however that is set', () => {
    for (const title of ['P60\nEnd of Year\nCertificate', 'P60 End of  Year  Certificate']) {
      expect(slips([SLIP, OTHER_TITLE(title)])).toBeNull();
      expect(slips([OTHER_TITLE(title), SLIP])).toBeNull();
    }
  });

  it('one beside HMRC’s own page is not left out for it', () => {
    const page = fixture('govuk/taxable-income-employer.raw.txt');
    expect(readGovUkPage(pdf([page]))).not.toBeNull();
    for (const other of [P60, P45]) expect(readGovUkPage(pdf([page, other]))).toBeNull();
  });

  it('the same one with its employer’s name written another way is one', () => {
    for (const name of ['Larchwood Data Limited', 'LARCHWOOD DATA LTD']) expect([name, said(form([P60, changed(P60, ['Larchwood Data Ltd', name])]))]).toEqual([name, ONE]);
    // One PAYE scheme under two names, or a copy without its reference: which it is cannot be told.
    expect(form([P60, changed(P60, ['Larchwood Data Ltd', 'Larch Holdings Ltd'])])).toBeNull();
    expect(form([P60, changed(P60, ['123 / AB456', ''])])).toBeNull();
  });

  it('a blank back, or a page of notes, changes nothing; with no word on its pictures, the model reads it', () => {
    expect(said(form([P60, '\n', 'Please keep this certificate in a safe place. You cannot get a copy.\n']))).toEqual(ONE);
    const { layout, raw } = pdf([P60, '\n']);
    expect(readHmrcForm({ layout, raw })).toBeNull();
  });
});

describe('a P60’s National Insurance', () => {
  const A = ' A                  6500                   6070                  17430 1394 40';
  const paid = (...more: string[]) => said(form([changed(P60, [A, [A, ...more].join('\n')])]))?.find(([, kind]) => kind === 'national_insurance')?.[2];
  it('is every table letter’s line added up', () => {
    expect(paid(' C                   500                   1000                   2000  100 00')).toBe(1494.4);
  });

  it.each([
    ['an empty cell', ' C                                         1000                   2000  100 00'],
    ['a refund', ' C                   500                   1000                   2000  100 00 R'],
    ['its amounts on another line', ' C\n                     500                   1000                   2000  100 00'],
    ['no pence', ' C                   500                   1000                   2000  100'],
    ['a letter used twice', ' A                   500                   1000                   2000  100 00'],
  ])('is not less than was paid: a second line with %s leaves the form to the model', (_what, line) => {
    expect(paid(line)).toBeUndefined();
    expect(form([changed(P60, [A, `${A}\n${line}`])])).toBeNull();
  });

  it('is found though the form’s own words name it elsewhere', () => {
    expect(said(form([changed(P60, ['Tax year to 5 April 2026', 'Tax year to 5 April 2026\n It helps you check your employer deducts the right rate of National Insurance contributions.'])]))![2]).toEqual(['Larchwood Data Ltd', 'national_insurance', 1394.4]);
  });
});

describe('a P60’s student and postgraduate loans', () => {
  const LINE = ' Student Loan deductions in this employment (whole £s only)                 £ 245';
  const loans = (...lines: string[]) => form([changed(P60, [LINE, lines.join('\n')])])?.figures.filter((f) => f.kind === 'student_loan_deducted').map((f) => [f.label, f.amount]) ?? null;
  const [student, postgraduate] = [['Student Loan deductions', 245], ['Postgraduate Loan deductions', 60]];
  it.each<[string, string[], unknown]>([
    ['one line', [' Student Loan deductions £ 245      Postgraduate Loan deductions £ 60'], [student, postgraduate]],
    ['one line, with the form’s words', [' Student Loan deductions (whole £s only) £ 245   Postgraduate Loan deductions (whole £s only) £ 60'], [student, postgraduate]],
    ['two lines', [LINE, ' Postgraduate Loan deductions in this employment (whole £s only)            £ 60'], [student, postgraduate]],
    ['the line under its label', [' Student Loan deductions in this employment', ' (whole £s only)                                     £ 245'], [student]],
    ['HMRC’s three-line block', [' Student Loan deductions', ' in this employment', ' (whole £s only)                                     £ 245'], [student]],
    ['HMRC’s three-line block with amount on line 3', [' Student Loan deductions', ' in this employment (whole £s only)', ' £ 245'], [student]],
    ['amount before another part on the next line', [' Student Loan deductions', ' (whole £s only)  £ 245   Final tax code'], [student]],
    ['a line with an empty box', [' Student Loan deductions (whole £s only)   £ ', ' Postgraduate Loan deductions (whole £s only)   £ 60'], [postgraduate]],
    ['empty boxes', [' Student Loan deductions in this employment (whole £s only)                 £'], []],
    ['a line with its pence', [' Student Loan deductions   £ 1,245 00'], [['Student Loan deductions', 1245]]],
  ])('are both read from %s', (_what, lines, expected) => {
    expect(loans(...lines)).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ['a refund', [' Student Loan deductions in this employment (whole £s only)                 £ 245 R']],
    ['a refund of one of two', [' Student Loan deductions £ 245      Postgraduate Loan deductions £ 60 R']],
    ['pence', [' Student Loan deductions in this employment (whole £s only)                 £ 245.50']],
    ['amounts under two labels on one line', [' Student Loan deductions      Postgraduate Loan deductions', '                £ 245                               £ 60']],
    ['HMRC’s three-line side-by-side loan block', [' Student Loan deductions      Postgraduate Loan deductions', ' in this employment           in this employment', ' (whole £s only) £ 245        (whole £s only) £ 60']],
    ['words beside the amount under it', [' Student Loan deductions', ' taken from your pay          £ 245']],
    ['words where the amount goes', [' Student Loan deductions   see note 2']],
    ['another name', [' Student Loan (Plan 2) repaid   £ 245']],
    ['two of one kind', [LINE, LINE]],
    ['its label over two lines', [' Student Loan', ' deductions                    £ 245']],
  ])('with %s leave the form to the model, never a figure short', (_what, lines) => {
    expect(loans(...lines)).toBeNull();
  });
});

describe('P45s', () => {
  const jobs = (e: ReturnType<typeof form>) => e?.hmrc.map((h) => (h.type === 'employment' ? [h.employer, h.endedOn, h.leavingPay] : h.type));
  it('from two jobs are both read', () => {
    const two = form([P45, OTHER_P45]);
    expect(jobs(two)).toEqual([['Larchwood Data Ltd', '2026-08-31', 13000], ['Example Foundry Ltd', '2026-09-30', 9000]]);
    expect(said(two)).toEqual([['Larchwood Data Ltd', 'gross_pay', 13000], ['Larchwood Data Ltd', 'tax_deducted', 1452], ['Example Foundry Ltd', 'gross_pay', 9000], ['Example Foundry Ltd', 'tax_deducted', 600]]);
  });

  it('one with its parts for a new employer is one, when they say the same', () => {
    expect(jobs(form([P45, P45_PART_2]))).toEqual([['Larchwood Data Ltd', '2026-08-31', 13000]]);
    expect(form([P45, changed(P45_PART_2, ['13,000', '13,100'])])).toBeNull();
    // A part on its own names no employer.
    expect(form([P45_PART_2])).toBeNull();
    expect(form([P45, changed(OTHER_P45, [' Example Foundry Ltd', ''], [' 1 Example Street\n Date', ' Date'])])).toBeNull();
  });

  it('paid by the week, has a week for its month', () => {
    const weekly = (week: string) => jobs(form([changed(P45, ['Week number Month number 5', `Week number ${week} Month number`])]));
    expect(weekly('22')).toEqual([['Larchwood Data Ltd', '2026-08-31', 13000]]);
    expect(weekly('25')).toHaveLength(1);
    // Not the weeks it ended in: another job's, or a day misread.
    expect(weekly('35')).toBeUndefined();
    expect(weekly('2')).toBeUndefined();
  });
});

describe('SA302s', () => {
  it('of two years are both read, and one printed twice is one', () => {
    const last = changed(SA302, ['2025-26', '2024-25'], ['14 January 2027', '14 January 2026']);
    const years = (pages: string[]) => form(pages)?.hmrc.map((h) => (h.type === 'settlement' ? h.taxYear : h.type));
    expect(years([SA302, last])).toEqual(['2025/26', '2024/25']);
    expect(years([SA302, SA302])).toEqual(['2025/26']);
  });

  it('a band is its amount at its rate to the penny, never a pound out', () => {
    const basic = 'at 20%                                                    £7,540.00';
    const off = (pence: string) => changed(SA302, [basic, basic.replace('7,540.00', `7,540.${pence}`)], ['charged                                                             £11,432.00', `charged                                                             £11,432.${pence}`], ['due                    £11,432.00', `due                    £11,432.${pence}`], ['£3,946.00', `£3,946.${pence}`]);
    expect(form([off('99')])).toBeNull();
    expect(form([off('02')])).toBeNull();
    // A rate with a fraction of a percent is rounded: a penny either way.
    expect(form([off('01')])).not.toBeNull();
  });
});

describe('payslips', () => {
  const dates = (e: ReturnType<typeof slips>) => e?.payslips.map((p) => [p.payDate, p.totals.net]);
  it('two months’ are both read, each with its figures', () => {
    const two = slips([SLIP, NEXT_SLIP]);
    expect(dates(two)).toEqual([['2026-08-28', 2035.44], ['2026-09-28', 2035.44]]);
    expect(two!.figures.filter((f) => f.kind === 'gross_pay').map((f) => [f.periodEnd, f.amount])).toEqual([['2026-08-31', 2600], ['2026-09-30', 2600]]);
    expect(two!.documentDate).toBe('2026-09-28');
    expect(dates(slips([SIDE, changed(SIDE, ['28/08/2026', '28/09/2026'])]))).toEqual([['2026-08-28', 2055.44], ['2026-09-28', 2055.44]]);
  });

  it('one printed twice is one', () => {
    expect(dates(slips([SLIP, SLIP]))).toEqual([['2026-08-28', 2035.44]]);
  });

  it('of the older layouts too', () => {
    const sap = fixture('payslips/sap-paystub.layout.txt');
    expect(dates(slips([sap, changed(sap, ['31.10.2025', '30.11.2025'])]))).toEqual([['2025-10-31', 1795.28], ['2025-11-30', 1795.28]]);
    const uk = fixture('payslips/uk-payslip.raw.txt');
    expect(dates(slips([uk, changed(uk, ['05-Oct-2026', '05-Nov-2026'], ['Sep-2026', 'Oct-2026'])]))).toEqual([['2026-10-05', 1761.32], ['2026-11-05', 1761.32]]);
  });

  it.each<[string, () => string[], number[]?]>([
    ['one of two that does not add up', () => [SLIP, changed(NEXT_SLIP, ['2,035.44', '2,035.45'])]],
    ['one of two in another layout', () => [SLIP, 'Payslip\n Date 28/09/2026\n Net pay   £2,035.44\n']],
    ['two on one page', () => [`${SLIP}${NEXT_SLIP}`]],
    ['one of two that is a picture', () => [SLIP, ''], [2]],
  ])('%s leave all of it to the model', (_what, pages, pictures) => {
    expect(slips(pages(), pictures)).toBeNull();
  });
});

describe.skipIf(!hasPoppler)('uploaded', () => {
  let app: Importing | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  const file = (pages: string[], opts?: { pictures: number[] }) => linedPdf(pages.map((p) => p.split('\n')), opts);

  it('are recorded once each, under their own jobs, and never doubled', async () => {
    app = await importing([]);
    const twice = await app.upload('p60.pdf', file([P60, P60]));
    expect(twice.draft!.figures.map((f) => [f.kind, f.amount])).toEqual([['gross_pay', 30000], ['tax_deducted', 3286], ['national_insurance', 1394.4], ['student_loan_deducted', 245]]);
    const two = await app.upload('p60s.pdf', file([P60, OTHER_P60]));
    expect(two.draft!.jobs!.map((j) => j.employer)).toEqual(['Larchwood Data Ltd', 'Example Foundry Ltd']);
    expect(two.draft!.figures.map((f) => [f.payer, f.jobKey === two.draft!.jobs![0]!.key, f.sourcePage])).toEqual([...Array<unknown>(4).fill(['Larchwood Data Ltd', true, 1]), ...Array<unknown>(4).fill(['Example Foundry Ltd', false, 2])]);
    const slip = await app.upload('payslips.pdf', file([SLIP, NEXT_SLIP]));
    expect(slip.draft!.payslips!.map((p) => p.record.payDate)).toEqual(['2026-08-28', '2026-09-28']);
    await app.svc.commit(slip.id);
    expect(app.store.payslips.map((p) => p.payDate).sort()).toEqual(['2026-08-28', '2026-09-28']);
    const left = await app.upload('p45s.pdf', file([P45, OTHER_P45]));
    expect(left.draft!.hmrc).toHaveLength(2);
    expect(app.asked).toEqual([]);
  });

  it('a P60 and its reissue, with the employer’s name written another way, come to one year’s pay', async () => {
    app = await importing([]);
    const stamp = '2026-01-01T00:00:00+00:00';
    await app.store.setEmployments([{ id: 'larchwood', employer: 'Larchwood Data Ltd', aliases: [], payeReference: '123/AB456', payrollNumbers: ['50021'], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    const r = await app.upload('p60.pdf', file([P60, changed(P60, ['Larchwood Data Ltd', 'Larchwood Data Limited'])]));
    expect(app.svc.readiness(r)).toEqual({ ready: true, reasons: [] });
    await app.svc.commit(r.id);
    expect((['gross_pay', 'national_insurance'] as const).map((k) => payByEmployer(app!.store, taxYear(2025), k).map((x) => x.amount))).toEqual([[30000], [1394.4]]);
  });

  it('beside a page that is a picture go to the model, whole', async () => {
    app = await importing([], () => Promise.resolve(ExtractionSchema.parse({ documentType: 'p60', nothingToRecord: 'Read by a model.' })));
    await app.upload('p60.pdf', file([P60, '\n'], { pictures: [2] }));
    expect(app.asked).toEqual(['p60.pdf']);
    await app.upload('p60-blank.pdf', file([P60, '\n']));
    expect(app.asked).toEqual(['p60.pdf']);
  });
});
