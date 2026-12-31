// UK tax, pension and foreign-currency documents taken from upload to what is recorded, and statements
// that cover the same days (eval/uk-documents.ts, where each is written once). P60s, P45s and SA302s are
// read by rule from a real PDF's text. The rest are given the reading a right reader gives, which is
// repaired, looked up in the PDF's own text, drafted and committed as a model's is. No model is called,
// and everything is invented.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCases } from '../eval/cases';
import { scoreCase } from '../eval/score';
import { buildUkCases, SAVER_OPENING, SAVER_QUARTERS, SAVER_ROWS, SAVER_YEAR, SIPP_PAID, UK_DOCUMENTS, UK_EMPLOYER, type UkDocument } from '../eval/uk-documents';
import { reliefAtSource } from '../src/server/analytics/allowances';
import { figuresOnce } from '../src/server/analytics/sources';
import { normaliseExtraction } from '../src/server/ingest/normalise';
import { sectionChecks } from '../src/shared/review';
import { sumMoney, toMinor } from '../src/shared/money';
import type { Account, ImportRecord } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';
import { FORMAT_VERSION } from '../src/server/store';
import { acct, importing, type Importing } from './importing';
import { linedPdf } from './pdf';

const hasPoppler = (() => {
  try {
    for (const bin of ['pdftotext', 'pdfimages']) execFileSync(bin, ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** The result behind "99.3% of fields right on 40 documents" (docs/INGESTION.md). */
const PUBLISHED = '2026-10-05-04-19_extract-15_local-v10-local1.json';

const byId = (id: string): UkDocument => UK_DOCUMENTS.find((d) => d.id === id)!;
const pdfOf = (d: Pick<UkDocument, 'pages'>) => linedPdf(d.pages);

let app: Importing | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** A service whose reader gives each document its reading, by file name, repaired as a model's output is. */
async function reading(accounts: Account[], documents: readonly UkDocument[]): Promise<Importing> {
  const opened = await importing(accounts);
  const svc = opened.svc as unknown as { readDocument: unknown; readPage: (document: ImportRecord['document'], file: string) => Promise<void> };
  svc.readDocument = async (record: ImportRecord, _kind: string, _bytes: Buffer, source: string) => {
    opened.asked.push(record.document.fileName);
    const d = documents.find((x) => x.fileName === record.document.fileName);
    if (!d?.reading) throw new Error('A model was asked to read it.');
    // As the real reader does first: the PDF's own text, which what was read is looked up in.
    await svc.readPage(record.document, source);
    const { extraction, warnings } = normaliseExtraction(d.reading);
    return { result: { extraction, warnings, durationMs: 1 }, engine: 'claude-cli', engineVersion: 'test-1' };
  };
  return opened;
}
const upload = (d: UkDocument) => app!.upload(d.fileName, pdfOf(d));
const recorded = () => app!.store.figures.map((f) => [f.kind, f.amount]);
const listed = (d: UkDocument) => (d.expected.figures ?? []).map((f) => [f.kind, f.amount]);
const sorted = (rows: (string | number)[][]) => rows.map((r) => r.join(' ')).sort();

describe('the set', () => {
  it('is apart from the first set, which still has the 40 documents its published result was measured on', () => {
    const [first, second] = [buildCases(), buildUkCases()].map((cases) => cases.map((c) => c.id));
    const published = JSON.parse(readFileSync(path.join(import.meta.dirname, '../eval/results', PUBLISHED), 'utf8')) as { results: { id: string }[] };
    expect(published.results).toHaveLength(40);
    expect(published.results.map((r) => r.id).filter((id) => !first!.includes(id))).toEqual([]);
    expect(second!.filter((id) => first!.includes(id))).toEqual([]);
    expect(new Set(second).size).toBe(second!.length);
  });

  it('has statements whose rows take each opening balance to its closing one', () => {
    for (const c of buildUkCases()) {
      for (const s of c.expected.sections.filter((x) => x.transactions)) {
        expect([c.id, toMinor(s.openingBalance!) + s.transactions!.reduce((sum, t) => sum + toMinor(t.amount), 0)]).toEqual([c.id, toMinor(s.balance!)]);
      }
    }
  });

  it('needs no change to the data format', () => {
    expect(FORMAT_VERSION).toBe(13);
  });
});

describe.skipIf(!hasPoppler)('each document', () => {
  const single = UK_DOCUMENTS.filter((d) => !d.group);
  it.each(single.map((d) => [d.id, d] as const))('%s scores in full, and records every figure it lists', async (_id, d) => {
    app = await reading([], single);
    const r = await upload(d);
    expect([r.status, r.extraction.error]).toEqual(['review', undefined]);
    // The forms this machine reads by rule never reach a reader.
    expect(app.asked).toEqual(d.reading ? [d.fileName] : []);
    const score = scoreCase(d.expected, r.draft, { nothingNew: app.svc.novelty().has(r.id) });
    expect([score.errors, score.score]).toEqual([[], 1]);
    // Every figure, row and balance is printed on the page it is said to be from.
    expect(r.draft!.figures.filter((f) => f.notInText)).toEqual([]);
    expect(r.draft!.sections.flatMap((s) => [...(s.notInText ?? []), ...s.transactions.flatMap((t) => t.uncertain ?? [])])).toEqual([]);
    const done = await app.svc.commit(r.id);
    expect(sorted(recorded())).toEqual(sorted(listed(d)));
    expect(done.result!.figuresAdded).toBe(listed(d).length);
    expect(new Set(app.store.figures.map((f) => f.id)).size).toBe(listed(d).length);
    // Another copy of it, saved again with other bytes, adds nothing.
    const again = await app.upload(d.fileName, Buffer.concat([pdfOf(d), Buffer.from('\n')]));
    expect(again.draft!.figures.filter((f) => f.include)).toEqual([]);
    expect(again.draft!.sections.flatMap((s) => s.transactions.filter((t) => t.include))).toEqual([]);
  });
});

describe.skipIf(!hasPoppler)('what they say', () => {
  it('a consolidated voucher: equal quarterly dividends are four, tax withheld and equalisation are no income', async () => {
    const d = byId('uk-consolidated-tax-voucher');
    app = await reading([acct('gia', 'gia', { last4: '4471' })], [d]);
    const r = await upload(d);
    await app.svc.commit(r.id);
    const quarterly = app.store.figures.filter((f) => f.payer === 'Halden Foods plc');
    expect(quarterly.map((f) => [f.periodEnd, f.amount, f.accountId])).toEqual([['2025-06-20', 21.25, 'gia'], ['2025-09-19', 21.25, 'gia'], ['2025-12-19', 21.25, 'gia'], ['2026-03-20', 21.25, 'gia']]);
    // Before the tax withheld abroad, and with no equalisation: £85 + £34.60 + £100.
    expect(sumMoney(app.store.figures.filter((f) => f.kind === 'dividends_paid').map((f) => f.amount))).toBe(219.6);
    // All of it reaches the year's tax: none of the four is taken for a copy of another.
    expect(sumMoney(figuresOnce(app.store, taxYear(2025), 'dividends_paid').map((f) => f.amount))).toBe(219.6);
    expect(r.extraction.raw!.printed).toContainEqual(expect.objectContaining({ value: '£3.10' }));
    // Each is on its own page of the three.
    expect([...new Set(r.draft!.figures.map((f) => f.sourcePage))]).toEqual([1, 2, 3]);
  });

  it('a P11D: the car, its fuel and medical cover are three benefits, and the list price is none', async () => {
    const d = byId('uk-p11d-car-fuel-medical');
    app = await reading([], [d]);
    await app.svc.commit((await upload(d)).id);
    expect(new Set(app.store.figures.map((f) => [f.payer, f.payerReference, f.taxYear].join(' ')))).toEqual(new Set([`${UK_EMPLOYER} 123/AB456 2025/26`]));
    expect(sumMoney(app.store.figures.map((f) => f.amount))).toBe(15_792);
  });

  it('a P60: this employment’s pay and tax only, with a Scottish month 1 code and each loan', async () => {
    app = await importing([]);
    await app.svc.commit((await upload(byId('uk-p60-scottish-two-loans'))).id);
    expect(app.store.figures.find((f) => f.kind === 'gross_pay')).toMatchObject({ amount: 36_480, taxCode: 'S1257L M1', payer: UK_EMPLOYER, payerReference: '123/AB456' });
    expect(app.store.figures.filter((f) => f.kind === 'student_loan_deducted').map((f) => [f.label, f.amount])).toEqual(expect.arrayContaining([['Student Loan deductions', 731], ['Postgraduate Loan deductions', 928]]));
  });

  it('a P45: the job’s own pay and tax, not the year’s with the job before', async () => {
    app = await importing([]);
    await app.svc.commit((await upload(byId('uk-p45-mid-year-second-job'))).id);
    expect(app.store.hmrc).toMatchObject([{ type: 'employment', endedOn: '2026-10-30', leavingPay: 15_750, code: '1257L', cumulative: false, payrollNumber: '70014' }]);
  });

  it('an SA302: the year’s settlement, once its bands and what is owed add up; one with a relief it does not know goes to a model', async () => {
    const d = byId('uk-sa302-dividends-and-savings');
    app = await importing([]);
    await app.svc.commit((await upload(d)).id);
    expect(app.store.hmrc).toMatchObject([{ type: 'settlement', taxYear: '2025/26', outcome: 'underpaid', outstanding: 2050 }]);
    const relief = d.pages.map((p) => p.flatMap((l) => (l.includes('plus Student Loan') ? [l.replace('plus Student Loan repayments', 'minus Foreign Tax Credit   ')] : [l])));
    expect(relief.flat().join('\n')).toContain('minus Foreign Tax Credit');
    expect((await app.upload('SA302 with relief.pdf', linedPdf(relief))).status).toBe('failed');
    expect(app.asked).toEqual(['SA302 with relief.pdf']);
  });

  it('a SIPP: £4,000 paid in and £1,000 of relief are £5,000 before tax, never £9,000 or £6,250', async () => {
    const d = byId('uk-sipp-relief-at-source');
    app = await reading([acct('sipp', 'sipp', { last4: '5521' })], [d]);
    await app.svc.commit((await upload(d)).id);
    expect(app.store.figures.map((f) => [f.kind, f.amount, f.accountId])).toEqual([['pension_contribution_employee', SIPP_PAID.net, 'sipp'], ['pension_tax_relief', SIPP_PAID.relief, 'sipp']]);
    expect(reliefAtSource(app.store, taxYear(2025)).personalGross).toBe(5000);
  });

  it('dollars and euros: an account each, and neither is recorded in an account in pounds', async () => {
    const d = byId('uk-foreign-currency-income');
    app = await reading([acct('pounds', 'current')], [d]);
    const r = await upload(d);
    expect(r.draft!.sections.map((s) => [s.currency, s.balance, s.target.mode])).toEqual([['USD', 356.1, 'new'], ['EUR', 129.05, 'new']]);
    for (const s of r.draft!.sections) expect(sectionChecks(s, { latest: '2026-12-30' }).filter((c) => c.status === 'warn')).toEqual([]);
    const forced = { ...r.draft!, sections: r.draft!.sections.map((s) => ({ ...s, target: { mode: 'existing' as const, accountId: 'pounds' } })) };
    await expect(app.svc.commit(r.id, forced)).rejects.toThrow(/USD/);
    expect(app.store.transactions('pounds')).toEqual([]);
    await app.svc.commit(r.id);
    const by = (currency: string) => app!.store.allTransactions().filter((t) => t.currency === currency).map((t) => t.amount);
    expect([sumMoney(by('USD')), sumMoney(by('EUR')), by('GBP')]).toEqual([106.1, 49.05, []]);
  });
});

describe.skipIf(!hasPoppler)('figures that are alike', () => {
  it('two months of equal pay in one PDF of payslips are both recorded, every figure of each', async () => {
    const slip = readFileSync(path.join(import.meta.dirname, 'fixtures/payslips/stacked.layout.txt'), 'utf8').replace(/\n?\f?\n?$/, '\n');
    const next = slip.replace('28 Aug 2026', '28 Sep 2026').replace('01/08/2026 - 31/08/2026', '01/09/2026 - 30/09/2026');
    app = await importing([]);
    const r = await app.upload('payslips.pdf', linedPdf([slip, next].map((p) => p.split('\n'))));
    expect([r.extraction.engine, app.asked]).toEqual(['payslip', []]);
    expect((await app.svc.commit(r.id)).result!.figuresAdded).toBe(10);
    expect(app.store.figures.filter((f) => f.kind === 'gross_pay').map((f) => [f.periodEnd, f.amount])).toEqual([['2026-08-31', 2600], ['2026-09-30', 2600]]);
  });

  const figure = { kind: 'interest_paid', label: 'Gross interest', amount: 12.5, taxYear: '2025/26', payer: 'Example Savings Bank' };
  const certificate = (id: string, figures: Record<string, unknown>[], lines: string[]): UkDocument => ({ ...byId('uk-p11d-car-fuel-medical'), id, fileName: `${id}.pdf`, pages: [['Example Savings Bank   Certificate of interest   Tax year ended 5 April 2026', ...lines, '']], reading: { documentType: 'interest_certificate', institutionName: 'Example Savings Bank', figures, confidence: 'high' } });
  const accounts = [acct('easy', 'savings', { last4: '6107' }), acct('notice', 'savings', { last4: '6108' })];

  it('on one document are each recorded: the same interest on two accounts, and in two currencies', async () => {
    const d = certificate('two accounts', [{ ...figure, accountLast4: '6107' }, { ...figure, accountLast4: '6108' }, { ...figure, currency: 'USD', accountLast4: null }], ['Account ending 6107  Gross interest £12.50', 'Account ending 6108  Gross interest £12.50', 'Dollar account  Gross interest $12.50']);
    app = await reading(accounts, [d]);
    await app.svc.commit((await upload(d)).id);
    expect(app.store.figures.map((f) => [f.accountId, f.currency, f.amount])).toEqual([['easy', 'GBP', 12.5], ['notice', 'GBP', 12.5], [undefined, 'USD', 12.5]]);
  });

  it('on two documents are no copies when they are of two accounts, and are when they are of one', async () => {
    const [easy, notice] = [certificate('easy', [{ ...figure, accountLast4: '6107' }], ['Account ending 6107  Gross interest £12.50']), certificate('notice', [{ ...figure, accountLast4: '6108' }], ['Account ending 6108  Gross interest £12.50'])];
    app = await reading(accounts, [easy, notice]);
    await app.svc.commit((await upload(easy)).id);
    const second = await upload(notice);
    expect(second.draft!.figures.map((f) => [f.include, f.duplicateOf])).toEqual([[true, undefined]]);
    const copy = await app.upload(easy.fileName, Buffer.concat([pdfOf(easy), Buffer.from('\n')]));
    expect(copy.draft!.figures.map((f) => f.include)).toEqual([false]);
  });

  it('in every way are both recorded, but wait for a look, as one can be read twice', async () => {
    const d = certificate('twice', [figure, figure], ['Gross interest £12.50', 'Gross interest £12.50']);
    app = await reading([], [d]);
    const r = await upload(d);
    expect(app.svc.readiness(r).reasons).toContain('the same tax figure more than once');
    expect((await app.svc.commit(r.id)).result!.figuresAdded).toBe(2);
  });
});

describe.skipIf(!hasPoppler)('statements that cover the same days', () => {
  const saver = acct('uk-easy-saver', 'savings', { last4: '6107' });
  const all = [...SAVER_QUARTERS, SAVER_YEAR];
  /** The account's rows are the year's, once each, and its balances follow from them. */
  const whole = () => {
    const rows = app!.store.transactions(saver.id);
    const key = (t: { date: string; amount: number; description: string; balanceAfter?: number | undefined }) => [t.date, t.amount, t.description, t.balanceAfter ?? ''];
    expect(sorted(rows.map(key))).toEqual(sorted(SAVER_ROWS.map(key)));
    for (const b of app!.store.balances(saver.id)) expect([b.date, toMinor(b.balance)]).toEqual([b.date, toMinor(SAVER_OPENING) + rows.filter((t) => t.date <= b.date).reduce((s, t) => s + toMinor(t.amount), 0)]);
  };

  it.each<[string, UkDocument[], number[]]>([
    ['the quarters, then the year', all, [7, 7, 8, 7, 0]],
    ['the year, then the quarters', [SAVER_YEAR, ...SAVER_QUARTERS], [29, 0, 0, 0, 0]],
    ['the year with one quarter missing', [SAVER_QUARTERS[0]!, SAVER_QUARTERS[1]!, SAVER_QUARTERS[3]!, SAVER_YEAR], [7, 7, 7, 8]],
    ['the quarters out of order around the year', [SAVER_QUARTERS[2]!, SAVER_YEAR, SAVER_QUARTERS[0]!, SAVER_QUARTERS[3]!, SAVER_QUARTERS[1]!], [8, 21, 0, 0, 0]],
  ])('%s: every payment is recorded once, and the balances add up', async (_what, order, added) => {
    app = await reading([saver], all);
    const got: number[] = [];
    for (const d of order) {
      const r = await upload(d);
      const [section] = r.draft!.sections;
      expect(section!.target).toEqual({ mode: 'existing', accountId: saver.id });
      expect(section!.transactions.filter((t) => t.status === 'possible_duplicate')).toEqual([]);
      expect(sectionChecks(section!, { accountType: 'savings', latest: '2026-12-30' }).find((c) => c.id === 'reconcile')?.status).toBe('ok');
      got.push((await app.svc.commit(r.id)).result!.transactionsAdded);
    }
    expect(got).toEqual(added);
    whole();
  });
});
