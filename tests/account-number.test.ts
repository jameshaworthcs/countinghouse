// The last four digits a reader gives, checked against the PDF's own text (docs/INGESTION.md,
// "Account numbers"): one the text does not print is never used to match, rule out, name or set up
// an account, and holds the import for a look. All data here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/server/config';
import { transactionId } from '../src/server/ids';
import { printsEnding } from '../src/server/ingest/account-number';
import { buildDraft, draftIsClean } from '../src/server/ingest/draft';
import { assessNovelty } from '../src/server/ingest/novelty';
import { ImportService } from '../src/server/ingest/service';
import { assessReading } from '../src/server/ingest/verify';
import { WorkArea } from '../src/server/ingest/workarea';
import { Store } from '../src/server/store';
import { ExtractionSchema, type Account, type DocumentRef, type Draft, type ImportRecord } from '../src/shared/schema';
import { textPdf } from './pdf';

const PAGE = ['Transactions', 'JO BLOGGS', '5558321 - ISA', 'Page viewed 02/05/2026', '14/04/2026 SUBSCRIPTION 200.00 250.00', '20/04/2026 FUND PURCHASE 150.00 100.00'];
const TEXT = PAGE.join('\n');
// The text pdftotext gives for `textPdf(PAGE)`, so this needs no pdftotext (CI has none).
vi.mock('../src/server/ingest/govuk', async (original) => ({ ...(await original<typeof import('../src/server/ingest/govuk')>()), pdfText: () => Promise.resolve({ layout: TEXT, raw: TEXT }) }));

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const doc: DocumentRef = { id: 'doc_00000000000000a1', sha256: 'a1'.repeat(32), fileName: 'page.pdf', mediaType: 'application/pdf', size: 1 };

describe('printsEnding', () => {
  it.each<[string, string, boolean]>([
    ['5558321 - ISA', '8321', true],
    ['Account ••••8321', '8321', true],
    ['Account ****8321.', '8321', true],
    ['Account ...8321', '8321', true],
    ['Card 1234 5678 9012 83 21', '8321', true],
    ['Account 5555-8321, GBP', '8321', true],
    ['5558321 - ISA', '4321', false],
    ['83210 is longer', '8321', false],
    ['Viewed 02/05/2026 for £2026.00, 1,202 and 10.2026', '2026', false],
    ['nothing at all', '12', false],
  ])('in %j, %j: %j', (text, digits, expected) => {
    expect(printsEnding(text, digits)).toBe(expected);
  });
});

describe('with a store', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-account-number-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct('isa', 'stocks_isa', { name: 'Example ISA', institutionId: 'vanguard', last4: '8321' })]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const rows = [
    { date: '2026-04-14', amount: 200, description: 'SUBSCRIPTION', balanceAfter: 250 },
    { date: '2026-04-20', amount: -150, description: 'FUND PURCHASE', balanceAfter: 100 },
  ];
  const record = () =>
    store.addTransactions(
      rows.map((r, i) => ({ id: transactionId('isa', r.date, r.amount, r.description, i), accountId: 'isa', date: r.date, amount: r.amount, currency: 'GBP', description: r.description, balanceAfter: r.balanceAfter, source: { importId: 'imp_20260401_000000_aaaa' } })),
      'test',
    );
  const reading = (account: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    ExtractionSchema.parse({ documentType: 'transactions_screenshot', institutionName: 'Vanguard', documentDate: '2026-05-02', accounts: [{ institutionName: 'Vanguard', accountName: 'ISA', last4: '4321', currency: 'GBP', runningBalanceOf: 'cash', transactions: rows, ...account }], confidence: 'high', ...extra });
  const draftOf = (extraction = reading(), pageText: string | undefined = TEXT, extra: Record<string, unknown> = {}) => buildDraft(extraction, { store, document: doc, uploadedOn: '2026-05-02', pageText, ...extra });
  const assess = (draft: Draft) => assessReading(draft, { accountTypeOf: () => 'stocks_isa', latest: '2026-05-02', warnings: [] });
  const pending = (draft: Draft): ImportRecord => ({ id: 'imp_20260502_120000_aaaa', status: 'review', createdAt: '2026-05-02T12:00:00+00:00', updatedAt: '2026-05-02T12:00:00+00:00', origin: 'upload', document: doc, extraction: { warnings: [] }, draft });

  it('a misread digit no longer makes a new account of one whose number is printed and rows are recorded', async () => {
    await record();
    const s = draftOf().sections[0]!;
    expect(s.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(s.matchReason).toMatch(/2 rows recorded there.*ending 4321.*isn’t in the PDF’s text.*not used.*ending 8321, is/);
    expect(s.transactions.every((t) => t.status === 'duplicate' && !t.include)).toBe(true);
    // Kept only for the check: never learned by an account, or given to a new one.
    expect(s.detected.last4).toBeUndefined();
    expect(s.numberNotPrinted).toBe('4321');
  });

  it('is read a second time, held for review, and never "nothing new"', async () => {
    await record();
    const draft = draftOf();
    expect(assess(draft).problems.join()).toMatch(/account number.*own text/);
    expect(assessNovelty([pending(draft)], store).size).toBe(0);
    // With the right number it is none of these.
    const right = draftOf(reading({ last4: '8321' }));
    expect(right.sections[0]!.numberNotPrinted).toBeUndefined();
    expect(assess(right).problems).toEqual([]);
  });

  it('asks which account, never setting one up, when nothing printed points to one', async () => {
    for (const draft of [draftOf(reading({ last4: '4321' }), TEXT.replace('5558321', 'Your')), (await store.setAccounts([]), draftOf())]) {
      expect(draft.sections[0]!.target).toEqual({ mode: 'skip' });
      expect(draft.sections[0]!.matchReason).toMatch(/ending 4321.*choose the account/);
      expect(draft.sections[0]!.suggestedAccountId).toBeUndefined();
    }
  });

  it('a right number the text does not print (in a picture, or written in) still finds its account, held for a look', () => {
    const s = draftOf(reading({ last4: '8321', accountType: 'stocks_isa' }), 'A form with a box for your number').sections[0]!;
    expect(s.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(s.numberNotPrinted).toBe('8321');
  });

  it('the account it was uploaded to is still the one', () => {
    const s = draftOf(reading(), 'No number here', { hintAccountId: 'isa' }).sections[0]!;
    expect(s.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(s.numberNotPrinted).toBe('4321');
  });

  it('a printed number of another account still rules yours out', async () => {
    await record();
    const s = draftOf(reading({ last4: '7777' }), TEXT.replace('8321', '7777')).sections[0]!;
    expect(s.target.mode).toBe('new');
    expect(s.numberNotPrinted).toBeUndefined();
  });

  it('with no text to check against (a picture, a scan), it is as before', async () => {
    await record();
    // Not draftOf(): its default would stand in for no text.
    const s = buildDraft(reading(), { store, document: doc, uploadedOn: '2026-05-02' }).sections[0]!;
    expect(s.target.mode).toBe('new');
    expect(s.detected.last4).toBe('4321');
    expect(s.numberNotPrinted).toBeUndefined();
  });

  it('does not split a statement between linked accounts by it', async () => {
    await store.setAccounts([acct('old', 'savings', { name: 'Old saver', institutionId: 'monzo', last4: '4321', status: 'closed', closedOn: '2026-04-16' }), acct('new', 'savings', { name: 'New saver', institutionId: 'monzo', last4: '4321', openedOn: '2026-04-17', continues: { accountId: 'old', from: '2026-04-17' } })]);
    const saver = reading({ institutionName: 'Monzo', accountName: null, runningBalanceOf: null }, { institutionName: 'Monzo' });
    expect(draftOf(saver, TEXT.replace('8321', '4321')).sections.map((s) => s.target)).toEqual([{ mode: 'existing', accountId: 'old' }, { mode: 'existing', accountId: 'new' }]);
    const unsure = draftOf(saver);
    expect(unsure.sections).toHaveLength(1);
    expect(unsure.sections[0]!.numberNotPrinted).toBe('4321');
  });

  it('a tax figure is not given to an account by it, and is held for a look', () => {
    const figures = (accountLast4: string) => reading({ transactions: [] }, { accounts: [], figures: [{ kind: 'interest_paid', label: 'Interest', amount: 12.5, taxYear: '2025-26', payer: 'Vanguard', accountLast4 }] });
    const right = draftOf(figures('8321'));
    expect(right.figures[0]!.accountId).toBe('isa');
    expect(draftIsClean(right).reasons).toEqual([]);
    const unsure = draftOf(figures('4321'));
    expect(unsure.figures[0]).toMatchObject({ numberNotPrinted: '4321' });
    expect(unsure.figures[0]!.accountId).toBeUndefined();
    expect(unsure.notes.join()).toMatch(/Interest: its account number was read as ending 4321/);
    expect(draftIsClean(unsure).reasons.join()).toMatch(/account number/);
  });

  it('an import already waiting is checked when the app starts, with no model, and is never ready to commit', async () => {
    await record();
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    const before = buildDraft(reading(), { store, document: doc, uploadedOn: '2026-05-02' });
    const waiting: ImportRecord = { ...pending(before), extraction: { warnings: [], engine: 'claude-cli', raw: reading() } };
    expect(before.sections[0]!.target.mode).toBe('new');
    await work.saveFile(doc, textPdf(PAGE));
    await work.saveRecord(waiting);
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    const now = svc.getPending(waiting.id)!;
    expect(now.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(svc.readiness(now)).toMatchObject({ ready: false, reasons: [expect.stringMatching(/account number/) as unknown] });
    expect((await svc.commitReady()).committed).toEqual([]);
    // You can still commit it once you have looked, and the account keeps its own number.
    await svc.commit(waiting.id, now.draft);
    expect(store.account('isa')!.last4).toBe('8321');
    expect(store.accounts).toHaveLength(1);
  });
});
