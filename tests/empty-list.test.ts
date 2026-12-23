// A platform's transactions page that lists none (docs/INGESTION.md, "An empty list of transactions";
// docs/FORMULAS.md §3): its own text shows which account, which days and that there are no rows, so
// those days are covered. Anything less covers nothing. All data here is invented.

import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coveredIntervals } from '../src/server/analytics/coverage';
import { loadConfig } from '../src/server/config';
import { transactionId } from '../src/server/ids';
import { buildDraft } from '../src/server/ingest/draft';
import { readEmptyList, type EmptyList } from '../src/server/ingest/empty-list';
import { pdfText } from '../src/server/ingest/govuk';
import { assessNovelty } from '../src/server/ingest/novelty';
import { ImportService } from '../src/server/ingest/service';
import { assessReading } from '../src/server/ingest/verify';
import { WorkArea } from '../src/server/ingest/workarea';
import { Store } from '../src/server/store';
import { coveredSpans } from '../src/shared/coverage';
import { ExtractionSchema, type Account, type DocumentRef, type Draft, type ImportRecord } from '../src/shared/schema';
import { textPdf } from './pdf';

const hasPdftotext = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
// With no pdftotext (CI), the app gets the text it gives for `textPdf(page())`, so what it does with
// it is still tested. The one test of pdftotext itself is skipped.
vi.mock('../src/server/ingest/govuk', async (original) => {
  const actual = await original<typeof import('../src/server/ingest/govuk')>();
  return { ...actual, pdfText: (file: string, cwd: string) => (hasPdftotext ? actual.pdfText(file, cwd) : Promise.resolve({ layout: text(page()), raw: text(page()) })) };
});

/** It is never committed without its review page. */
const toReview = { ready: false, reasons: ['a page with no transactions: look at it beside its days'] };
const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const HEADINGS = 'Date Settlement Date Symbol Sedol Quantity Price Description Reference Debit Credit Running Balance';
const page = (over: Partial<Record<'title' | 'account' | 'viewed' | 'range' | 'currency' | 'headings', string>> = {}, after: string[] = []) => [
  over.title ?? 'Transactions',
  'JO BLOGGS',
  '1 EXAMPLE STREET',
  'ZZ1 1ZZ',
  over.account ?? '1234567 - Trading',
  over.viewed ?? 'This page was viewed on 10/03/2026 9:05 am',
  over.range ?? 'Date Range: 10/03/2025 to 10/03/2026',
  over.currency ?? 'Currency: GBP',
  over.headings ?? HEADINGS,
  ...after,
];
const text = (lines: string[]) => `${lines.join('\n\n')}\n\f`;
const doc: DocumentRef = { id: 'doc_00000000000000e1', sha256: 'e1'.repeat(32), fileName: 'page.pdf', mediaType: 'application/pdf', size: 1 };
const found: EmptyList = { last4: '4567', name: 'Trading', type: 'gia', currency: 'GBP', from: '2025-03-10', to: '2026-03-10', viewedOn: '2026-03-10', text: ` ${page().join(' ').toLowerCase()} ` };

describe('reading an empty list from the page’s text', () => {
  it('gives the account’s last four digits, the days, the currency and the day it was viewed', () => {
    expect(readEmptyList(text(page()))).toEqual(found);
    expect(readEmptyList(text(page({ headings: `   ${HEADINGS.replace(/ /g, '   ').replace('Settlement   Date', 'Settlement Date').replace('Running   Balance', 'Running Balance')}` })))).toEqual(found);
  });

  it.skipIf(!hasPdftotext)('reads the same from a real PDF', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-empty-pdf-'));
    try {
      const file = path.join(dir, 'page.pdf');
      await writeFile(file, textPdf(page()));
      expect(readEmptyList((await pdfText(file, dir))!.layout)).toEqual(found);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each<[string, string]>([
    ['a row under the headings', text(page({}, ['09/03/2026 09/03/2026 n/a n/a n/a n/a GROSS INTEREST n/a n/a £1.00 £1.00']))],
    ['any other words under the headings (still loading)', text(page({}, ['Loading…']))],
    ['rows drawn above the headings', text([...page().slice(0, 2), '09/03/2026 GROSS INTEREST £1.00', ...page().slice(2)])],
    ['a filter between the range and the headings', text([...page().slice(0, 8), 'Type: Dividends', HEADINGS])],
    ['a filter between the address and the account', text([...page().slice(0, 4), 'Type: Dividends', ...page().slice(4)])],
    ['a filter in the address', text([...page().slice(0, 2), 'Type: Dividends', ...page().slice(2)])],
    ['a list still loading, above the account', text([...page().slice(0, 4), 'Loading...', ...page().slice(4)])],
    ['a list still loading, in capitals with no dots', text([...page().slice(0, 2), 'LOADING', ...page().slice(2)])],
    ['a filter in capitals', text([...page().slice(0, 2), 'DIVIDENDS ONLY', ...page().slice(2)])],
    ['more lines than an address has', text([...page().slice(0, 2), 'A', 'B', 'C', 'D', 'E', ...page().slice(2)])],
    ['a list still loading, in capitals', text([...page().slice(0, 2), 'LOADING...', ...page().slice(2)])],
    ['words after the account’s name', text(page({ account: '1234567 - Trading Type: Dividends' }))],
    ['an account of a kind not known', text(page({ account: '1234567 - Loading' }))],
    ['no address', text([page()[0]!, ...page().slice(4)])],
    ['another page, even with no text', `${text(page())}\f`],
    ['no headings', text(page().slice(0, -1))],
    ['other headings', text(page({ headings: 'Date Description Amount' }))],
    ['another title', text(page({ title: 'Pending orders' }))],
    ['no account number', text(page({ account: 'Trading' }))],
    ['no day it was viewed', text(page({ viewed: 'Page 1' }))],
    ['a day that does not exist', text(page({ range: 'Date Range: 31/02/2026 to 10/03/2026' }))],
    ['a range back to front', text(page({ range: 'Date Range: 10/03/2026 to 10/03/2025' }))],
    ['a balance page with a summary since 6 April', text(['Your loan', 'Balance £21,500.40', '2025-26 summary', 'Since 06/04/2025', 'Repaid £0.00'])],
  ])('is nothing with %s', (_why, layout) => {
    expect(readEmptyList(layout)).toBeNull();
  });
});

describe('with a store', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-empty-list-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct('trading', 'gia', { name: 'ii Example', last4: '4567' }), acct('isa', 'stocks_isa', { name: 'ii ISA', last4: '7654' })]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const reading = (account: Record<string, unknown> | null = {}, extra: Record<string, unknown> = {}) =>
    ExtractionSchema.parse({
      documentType: 'transactions_screenshot',
      institutionName: 'Interactive Investor',
      accounts: account ? [{ institutionName: 'Interactive Investor', accountName: 'Trading', last4: '4567', currency: 'GBP', periodStart: '2025-03-10', periodEnd: '2026-03-10', ...account }] : [],
      nothingToRecord: 'A transactions page with no rows.',
      confidence: 'high',
      ...extra,
    });
  const draftOf = (extraction = reading(), emptyList: EmptyList | undefined = found, extra: Record<string, unknown> = {}) => buildDraft(extraction, { store, document: doc, uploadedOn: '2026-03-10', emptyList, ...extra });
  const pending = (draft: Draft, id = 'imp_20260310_120000_aaaa'): ImportRecord => ({ id, status: 'review', createdAt: '2026-03-10T12:00:00+00:00', updatedAt: '2026-03-10T12:00:00+00:00', origin: 'upload', document: doc, extraction: { warnings: [] }, draft });

  it('covers its days to the day before it was viewed, and records nothing else', () => {
    const draft = draftOf();
    expect(draft.sections).toHaveLength(1);
    expect(draft.sections[0]).toMatchObject({ target: { mode: 'existing', accountId: 'trading' }, coversFrom: '2025-03-10', coversTo: '2026-03-09', recordBalance: false, recordHoldings: false, transactions: [], holdings: [] });
    expect(draft.sections[0]!.coversWhy).toMatch(/no transactions.*10 Mar 2025 to 10 Mar 2026.*covers to 9 Mar 2026/);
    expect(draft.notes.join('\n')).not.toMatch(/not counted as covered|no value found/);
    // What the review page says committing saves: with either date cleared, or left out, nothing.
    expect(coveredSpans(draft)).toEqual(['10 Mar 2025 – 9 Mar 2026']);
    for (const change of [{ coversFrom: undefined }, { coversTo: undefined }, { target: { mode: 'skip' as const } }]) expect(coveredSpans({ ...draft, sections: [{ ...draft.sections[0]!, ...change }] })).toEqual([]);
  });

  it('a reading may say what the page prints', () => {
    expect(draftOf(reading({}, { printed: [{ label: 'Date Range', value: '10/03/2025 to 10/03/2026' }, { label: 'Currency', value: 'GBP' }] })).sections).toHaveLength(1);
  });

  it('covers a range that ended before it was viewed to its end', () => {
    expect(draftOf(reading(), { ...found, to: '2025-12-31' }).sections[0]).toMatchObject({ coversFrom: '2025-03-10', coversTo: '2025-12-31' });
  });

  it('takes the account from the page’s text, whatever the reader made of it', () => {
    for (const r of [reading({ last4: '7654' }), reading({ last4: '3567', periodStart: null, periodEnd: null }), reading(null), reading({ institutionName: null }, { institutionName: undefined })]) {
      expect(draftOf(r).sections.map((s) => [s.target, s.coversTo])).toEqual([[{ mode: 'existing', accountId: 'trading' }, '2026-03-09']]);
    }
  });

  it('needs no second reading: the page’s own text confirms it', () => {
    expect(assessReading(draftOf(), { accountTypeOf: () => 'gia', latest: '2026-03-10', warnings: [] })).toEqual({ problems: [], unconfirmed: [] });
  });

  it('covers nothing without the page’s text, as before', () => {
    const draft = buildDraft(reading(), { store, document: doc, uploadedOn: '2026-03-10' });
    expect(draft.sections).toEqual([]);
    expect(draft.notes.join('\n')).toMatch(/not counted as covered/);
  });

  it('covers nothing when the reader found something, so the two disagree', () => {
    for (const r of [
      reading({ transactions: [{ date: '2026-02-01', amount: 5, description: 'Interest' }] }),
      reading({ closingBalance: 10, balanceDate: '2026-03-10' }),
      reading({ cashBalance: 0 }),
      ...['£12.00', 'USD 25', '25', '$10', '10'].map((value) => reading({}, { printed: [{ label: 'Dividend', value }] })),
    ]) {
      expect(draftOf(r).sections.every((s) => s.coversFrom === undefined)).toBe(true);
    }
  });

  it.each<[string, () => Promise<Draft> | Draft]>([
    ['no account has that number', () => draftOf(reading(), { ...found, last4: '9999' })],
    ['the page lists another currency', () => draftOf(reading(), { ...found, currency: 'USD' })],
    ['the account is at another provider', async () => {
      await store.setAccounts([acct('trading', 'gia', { name: 'Trading', last4: '4567', institutionId: 'monzo' })]);
      return draftOf();
    }],
    ['the reader names another provider', () => draftOf(reading({ institutionName: 'Monzo' }, { institutionName: 'Monzo' }))],
    ['the account is of another kind, at the same provider', async () => {
      await store.setAccounts([acct('isa', 'stocks_isa', { name: 'ii ISA', last4: '4567', institutionId: 'interactive-investor' })]);
      return draftOf();
    }],
    ['nothing but the digits links an account with no provider', async () => {
      await store.setAccounts([acct('bank', 'current', { name: 'Everyday', last4: '4567' })]);
      return draftOf();
    }],
    ['an account with no provider is another broker’s, of the same kind', async () => {
      await store.setAccounts([acct('isa', 'stocks_isa', { name: 'Other Broker ISA', last4: '4567' })]);
      return draftOf(reading({ accountName: 'ISA' }), { ...found, name: 'ISA', type: 'stocks_isa' });
    }],
    ['an account with no provider only ends in “II”', async () => {
      await store.setAccounts([acct('isa', 'stocks_isa', { name: 'Vanguard ISA II', last4: '4567' })]);
      return draftOf(reading({ accountName: 'ISA' }), { ...found, name: 'ISA', type: 'stocks_isa' });
    }],
    ['two accounts have that number', async () => {
      await store.setAccounts([acct('a', 'gia', { name: 'ii Example', last4: '4567' }), acct('b', 'gia', { name: 'ii Example 2', last4: '4567' })]);
      return draftOf();
    }],
    ['it was uploaded to another account', () => draftOf(reading(), found, { hintAccountId: 'isa' })],
    ['it was viewed after it was uploaded', () => draftOf(reading(), { ...found, viewedOn: '2026-03-11' })],
    ['its only day was not over', () => draftOf(reading(), { ...found, from: '2026-03-10' })],
  ])('covers nothing when %s', async (_why, make) => {
    const draft = await make();
    expect(draft.sections.every((s) => s.coversFrom === undefined && s.coversTo === undefined)).toBe(true);
    expect(draft.sections).toEqual([]);
  });

  it('covers nothing when the account has payments on those days, and says so', async () => {
    const add = (date: string) => store.addTransactions([{ id: transactionId('trading', date, 25, 'DIVIDEND', 0), accountId: 'trading', date, amount: 25, currency: 'GBP', description: 'DIVIDEND', source: {} }], 'test');
    // The day it was viewed is not one it covers.
    await add('2026-03-10');
    expect(draftOf().sections).toHaveLength(1);
    await add('2026-01-05');
    const draft = draftOf();
    expect(draft.sections).toEqual([]);
    expect(draft.notes.join('\n')).toMatch(/ii Example has 1 payment recorded/);
  });

  it('is something new until its days are covered, then nothing new', async () => {
    const draft = draftOf();
    const again = { ...pending(draft, 'imp_20260310_120001_bbbb'), createdAt: '2026-03-10T12:00:01+00:00' };
    const both = assessNovelty([pending(draft), again], store);
    expect([...both.keys()]).toEqual([again.id]);
    expect(both.get(again.id)!.reason).toMatch(/the days it covers .* are also on page\.pdf/);
    await store.addCoverageConfirmations([{ id: 'cov_0123456789ab', accountId: 'trading', from: '2025-03-10', to: '2026-03-09', confirmedAt: stamp }]);
    expect(assessNovelty([pending(draft)], store).get('imp_20260310_120000_aaaa')?.reason).toMatch(/the days it covers \(10 Mar 2025 to 9 Mar 2026\) are already recorded/);
  });

  it('a closed account is still matched', async () => {
    await store.setAccounts([acct('old', 'gia', { name: 'ii Example', last4: '4567', status: 'closed', closedOn: '2026-01-31' })]);
    expect(draftOf().sections[0]!.target).toEqual({ mode: 'existing', accountId: 'old' });
  });

  it('an account still to create keeps its days, so one covered account beside it does not hide it', async () => {
    const extraction = ExtractionSchema.parse({
      documentType: 'bank_statement',
      institutionName: 'Monzo',
      accounts: ['1111', '2222'].map((last4, i) => ({ institutionName: 'Monzo', accountName: i ? 'Saver' : 'Everyday', accountType: i ? 'savings' : 'current', last4, currency: 'GBP', periodStart: '2026-02-01', periodEnd: '2026-02-28', statedMoneyIn: 0, statedMoneyOut: 0, transactions: [] })),
    });
    await store.setAccounts([acct('everyday', 'current', { name: 'Everyday', last4: '1111' })]);
    await store.addCoverageConfirmations([{ id: 'cov_0123456789ab', accountId: 'everyday', from: '2026-02-01', to: '2026-02-28', confirmedAt: stamp }]);
    const draft = buildDraft(extraction, { store, document: doc, uploadedOn: '2026-03-10' });
    expect(draft.sections.map((s) => s.target.mode)).toEqual(['existing', 'new']);
    expect(assessNovelty([pending(draft)], store).size).toBe(0);
    // Nor is a statement of the covered account alone, as before: only an empty list is.
    expect(assessNovelty([pending({ ...draft, sections: [draft.sections[0]!] })], store).size).toBe(0);
    // Nor does another waiting cover the days of an account neither has created yet.
    expect(assessNovelty([pending(draft), { ...pending(draft, 'imp_20260310_120001_bbbb'), createdAt: '2026-03-10T12:00:01+00:00' }], store).size).toBe(0);
  });

  it('the days shown leave out a statement that could run on from the one before it', () => {
    const s = { ...draftOf().sections[0]!, coversFrom: undefined, coversTo: undefined, openingBalance: 10, transactions: [{ key: 't', include: true, status: 'new' as const, date: '2026-02-20', amount: -1, description: 'x' }] };
    expect(coveredSpans({ documentType: 'bank_statement', sections: [s] })).toEqual([]);
    expect(coveredSpans({ documentType: 'bank_statement', sections: [{ ...s, periodStart: '2026-02-01', periodEnd: '2026-02-28' }] })).toEqual(['1 Feb – 28 Feb 2026']);
  });

  describe('in the app', () => {
    const id = 'imp_20260310_120000_aaaa';
    let work: WorkArea;
    const service = async (extra: Partial<ImportRecord['extraction']> = {}) => {
      work = new WorkArea(path.join(dir, 'work'));
      await work.init();
      const record: ImportRecord = { ...pending(buildDraft(reading(), { store, document: doc, uploadedOn: '2026-03-10' })), extraction: { warnings: [], engine: 'claude-cli', raw: reading(), ...extra } };
      await work.saveFile(record.document, textPdf(page()));
      await work.saveRecord(record);
      const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
      await svc.init();
      return svc;
    };
    const changed = (draft: Draft, change: Partial<Draft['sections'][number]>): Draft => ({ ...draft, sections: [{ ...draft.sections[0]!, ...change }] });
    const pay = (date: string) => store.addTransactions([{ id: transactionId('trading', date, 25, 'DIVIDEND', 0), accountId: 'trading', date, amount: 25, currency: 'GBP', description: 'DIVIDEND', source: {} }], 'test');
    const days = () => coveredIntervals(store, store.account('trading')!);

    it('commits its dates narrowed or cleared, never widened', async () => {
      const svc = await service();
      const draft = svc.getPending(id)!.draft!;
      for (const wide of [{ coversTo: '2026-03-10' }, { coversFrom: '2025-03-09' }]) await expect(svc.commit(id, changed(draft, wide))).rejects.toThrow(/narrowed, not widened/);
      expect(days()).toEqual([]);
      await svc.updateDraft(id, changed(draft, { coversTo: '2026-03-19' }));
      expect(svc.readiness(svc.getPending(id)!).ready).toBe(false);
      expect((await svc.commitReady()).committed).toEqual([]);
      await svc.commit(id, changed(draft, { coversTo: '2025-12-31' }));
      expect(days()).toEqual([{ from: '2025-03-10', to: '2025-12-31' }]);
    });

    it('is committed only from its review page, and then its document is kept', async () => {
      const svc = await service();
      await expect(svc.commit(id)).rejects.toThrow(/commit it from its review page/);
      expect((await svc.commitReady()).committed).toEqual([]);
      expect(days()).toEqual([]);
      const committed = await svc.commit(id, svc.getPending(id)!.draft);
      expect((await readFile(store.documentAbsPath(committed.document.path!))).equals(textPdf(page()))).toBe(true);
      expect(days()).toEqual([{ from: '2025-03-10', to: '2026-03-09' }]);
    });

    it('a draft saved with more on it keeps only its days, and hides no other import', async () => {
      const svc = await service();
      const draft = svc.getPending(id)!.draft!;
      const value = { recordBalance: true, balance: 130, balanceDate: '2026-03-09' };
      const saved = await svc.updateDraft(id, changed(draft, { ...value, coversTo: '2026-03-01' }));
      expect(saved.draft!.sections[0]).toMatchObject({ coversTo: '2026-03-01', recordBalance: false });
      expect(saved.draft!.sections[0]!.balance).toBeUndefined();
      // Nor when an older version saved one.
      saved.draft = changed(draft, value);
      const { coversFrom: _from, coversTo: _to, coversWhy: _why, ...section } = draft.sections[0]!;
      await work.saveRecord({ ...saved, id: 'imp_20260310_120004_eeee', createdAt: '2026-03-10T12:00:04+00:00', document: { ...doc, id: 'doc_00000000000000e2', sha256: 'e2'.repeat(32), fileName: 'value.png', mediaType: 'image/png' }, extraction: { warnings: [] }, draft: { ...draft, sections: [{ ...section, ...value }] } });
      await work.saveRecord(saved);
      const again = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
      await again.init();
      expect(again.getPending(id)!.draft!.sections[0]!.balance).toBe(130);
      expect([...again.novelty().keys()]).toEqual([]);
    });

    it('commits no days with a date cleared', async () => {
      const svc = await service();
      await svc.commit(id, changed(svc.getPending(id)!.draft!, { coversTo: undefined }));
      expect(days()).toEqual([]);
    });

    it('commits only into the account its page is of', async () => {
      const svc = await service();
      const draft = svc.getPending(id)!.draft!;
      await expect(svc.commit(id, changed(draft, { target: { mode: 'existing', accountId: 'isa' } }))).rejects.toThrow(/The page is of ii Example/);
      await expect(svc.commit(id, changed(draft, { target: { mode: 'new', account: { id: 'new-one', name: 'New', type: 'gia', currency: 'GBP' } } }))).rejects.toThrow(/The page is of ii Example/);
      expect(store.account('new-one')).toBeUndefined();
      await svc.commit(id, changed(draft, { target: { mode: 'skip' } }));
      expect(days()).toEqual([]);
    });

    it('is refused once a payment is recorded on its days, edited or not, also after a restart', async () => {
      const svc = await service();
      expect(svc.readiness(svc.getPending(id)!)).toEqual(toReview);
      await svc.updateDraft(id, changed(svc.getPending(id)!.draft!, { coversTo: '2026-03-01' }));
      const again = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
      await again.init();
      expect(again.readiness(again.getPending(id)!)).toEqual(toReview);
      await pay('2026-01-05');
      expect(again.readiness(again.getPending(id)!).reasons).toContain('its days cannot be recorded as they are');
      expect((await again.commitReady()).committed).toEqual([]);
      const draft = again.getPending(id)!.draft!;
      await expect(again.commit(id, draft)).rejects.toThrow(/ii Example has 1 payment recorded.*Clear a date/);
      // Into another account, or a new one, is still refused; with a date cleared, it records no days.
      await expect(again.commit(id, changed(draft, { coversTo: undefined, target: { mode: 'existing', accountId: 'isa' } }))).rejects.toThrow(/The page is of ii Example/);
      const cleared = await again.updateDraft(id, changed(draft, { coversTo: undefined }));
      expect(cleared.draft!.sections[0]).toMatchObject({ coversFrom: '2025-03-10', coversWhy: expect.any(String) as unknown });
      expect(again.readiness(cleared).reasons).not.toContain('its days cannot be recorded as they are');
      await again.commit(id, cleared.draft);
      // Only the payment's own day, entered by hand.
      expect(days()).toEqual([{ from: '2026-01-05', to: '2026-01-05' }]);
    });

    it('records nothing but its days, whatever else the draft says', async () => {
      const svc = await service();
      const draft = svc.getPending(id)!.draft!;
      const says = { coversFrom: undefined, coversTo: undefined, periodStart: '2024-01-01', periodEnd: '2024-12-31', recordBalance: true, balance: 10, balanceDate: '2026-03-09' };
      // A row its reading does not have is refused, with the draft it is on.
      await expect(svc.commit(id, changed(draft, { ...says, transactions: [{ key: 't', include: true, status: 'new', date: '2024-02-01', amount: 5, description: 'Added' }] }))).rejects.toMatchObject({ status: 400 });
      expect(store.imports).toEqual([]);
      expect(store.transactions('trading')).toEqual([]);
      await svc.commit(id, changed(draft, says));
      expect(days()).toEqual([]);
      expect(store.transactions('trading')).toEqual([]);
      expect(store.balances('trading')).toEqual([]);
    });

    it('is refused when a payment is recorded while it is being saved, and stays waiting', async () => {
      const svc = await service();
      // After every check made before the store's lock.
      const save = store.saveImport.bind(store);
      store.saveImport = async (...args) => {
        await pay('2026-01-05');
        return save(...args);
      };
      await expect(svc.commit(id, svc.getPending(id)!.draft)).rejects.toThrow(/ii Example has 1 payment recorded/);
      expect(store.imports).toEqual([]);
      await expect(readdir(path.join(dir, 'data', 'documents'), { recursive: true }).then((f) => f.filter((x) => x.endsWith('.pdf')))).resolves.toEqual([]);
      expect(svc.getPending(id)?.status).toBe('review');
      expect(days().some((d) => d.from === '2025-03-10')).toBe(false);
    });

    it('a draft that cannot be committed makes no other import "nothing new"', async () => {
      const svc = await service();
      const draft = svc.getPending(id)!.draft!;
      const other: ImportRecord = { ...svc.getPending(id)!, id: 'imp_20260310_120003_dddd', createdAt: '2026-03-10T12:00:03+00:00', draft: changed(draft, { coversTo: '2026-03-01' }), draftEditedAt: stamp };
      await work.saveRecord(other);
      await svc.updateDraft(id, changed(draft, { coversTo: '2026-03-19' }));
      const again = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
      await again.init();
      expect([...again.novelty().keys()]).toEqual([]);
      await expect(again.dismiss(other.id)).rejects.toThrow(/something new/);
    });

    it.each<[string, ReturnType<typeof reading>]>([
      ['found a payment', reading({ transactions: [{ date: '2026-02-01', amount: 5, description: 'Dividend' }] })],
      ['printed an amount', reading({}, { printed: [{ label: 'Dividend', value: '£5.00' }] })],
      ['named another provider', reading({ institutionName: 'Monzo' }, { institutionName: 'Monzo' })],
    ])('a check by a second reading proposes nothing when the first %s', async (_what, first) => {
      const svc = await service();
      const record = { ...svc.getPending(id)!, extraction: { warnings: [] } };
      const choice = { engine: 'claude-cli', model: 'claude-sonnet-5-5', fallback: false, claudeFor: [] };
      type Verify = (r: ImportRecord, first: unknown, opts: unknown) => Promise<{ draft: Draft; alternative?: unknown }>;
      const verify = (svc as unknown as { verifyReading: Verify }).verifyReading.bind(svc);
      const result = (extraction: unknown) => ({ extraction, warnings: [], model: 'claude-sonnet-5-5', durationMs: 1 });
      const checked = await verify(record, { ...result(first), warnings: ['Look at this'] }, { read: choice, check: choice, readWith: () => Promise.resolve(result(reading())) });
      expect(checked.alternative).toBeDefined();
      expect(checked.draft.sections.every((s) => s.coversFrom === undefined)).toBe(true);
    });

    it('is not proposed when the other reading kept found something', async () => {
      const svc = await service({ alternative: reading({ openingBalance: 10 }), verification: { method: 'second-reading', firstModel: 'claude-sonnet-5-5', secondModel: 'claude-opus-5-5', reasons: [], disagreements: [], kept: 'first' } });
      expect(svc.getPending(id)!.draft!.sections).toEqual([]);
    });

    it('a refresh never replaces changes saved while it ran', async () => {
      const svc = await service();
      const edited = changed(svc.getPending(id)!.draft!, { coversTo: '2025-12-31' });
      const { revision } = svc.getPending(id)!;
      // One after the other: the changes, saved last, stand.
      await Promise.all([svc.refreshDraft(id), svc.updateDraft(id, edited)]);
      expect(svc.getPending(id)!.draft!.sections[0]!.coversTo).toBe('2025-12-31');
      expect(svc.getPending(id)!.draftEditedAt).toBeDefined();
      // And a refresh asked for from the page as it was before them is refused.
      await expect(svc.refreshDraft(id, { revision })).rejects.toThrow(/has changed since you opened it/);
      expect(svc.getPending(id)!.draft!.sections[0]!.coversTo).toBe('2025-12-31');
    });

    it('dismissed, it covers nothing once what covered its days is gone; opened again, twice at once, it is one import', async () => {
      const svc = await service();
      await store.addCoverageConfirmations([{ id: 'cov_0123456789ab', accountId: 'trading', from: '2025-03-10', to: '2026-03-09', confirmedAt: stamp }]);
      const filed = await svc.dismiss(id);
      expect(filed.result?.nothingNew).toMatch(/already recorded/);
      // Its account still lists it.
      expect(store.imports.find((i) => i.id === id)!.sections.map((s) => s.accountId)).toEqual(['trading']);
      await store.removeCoverageConfirmation('cov_0123456789ab', 'test');
      expect(days()).toEqual([]);
      const [a, b] = await Promise.all([svc.reopen(id), svc.reopen(id)]);
      expect(a.id).toBe(b.id);
      expect(svc.listPending()).toHaveLength(1);
      expect(a.draft!.sections[0]).toMatchObject({ coversFrom: '2025-03-10', coversTo: '2026-03-09' });
    });
  });

  it('an import waiting from before is drafted again from its PDF when the app starts, and committing it covers its days', async () => {
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    const record: ImportRecord = {
      ...pending(buildDraft(reading(), { store, document: doc, uploadedOn: '2026-03-10' })),
      extraction: { warnings: [], engine: 'claude-cli', raw: reading() },
    };
    expect(record.draft!.sections).toEqual([]);
    await work.saveFile(record.document, textPdf(page()));
    await work.saveRecord(record);
    const edited: ImportRecord = { ...record, id: 'imp_20260310_120002_cccc', draftEditedAt: stamp };
    await work.saveRecord(edited);
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    const waiting = svc.getPending(record.id)!;
    expect(waiting.draft!.sections[0]).toMatchObject({ coversFrom: '2025-03-10', coversTo: '2026-03-09' });
    expect(svc.novelty().has(record.id)).toBe(false);
    expect(svc.readiness(waiting)).toEqual(toReview);
    // A draft you changed is left alone.
    expect(svc.getPending(edited.id)!.draft!.sections).toEqual([]);
    const committed = await svc.commit(record.id, waiting.draft);
    expect(committed.result).toMatchObject({ transactionsAdded: 0, balancesAdded: 0, holdingsAdded: 0, accountsCreated: [] });
    expect(store.transactions('trading')).toEqual([]);
    expect(store.balances('trading')).toEqual([]);
    expect(coveredIntervals(store, store.account('trading')!)).toEqual([{ from: '2025-03-10', to: '2026-03-09' }]);
  });
});
