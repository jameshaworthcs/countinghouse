import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/server/config';
import { classifyDuplicates, sameTradeFund } from '../src/server/ingest/dedup';
import { buildDraft } from '../src/server/ingest/draft';
import { isGenericAccountName, matchAccount, onlyKind } from '../src/server/ingest/match';
import { normaliseExtraction } from '../src/server/ingest/normalise';
import { assessNovelty } from '../src/server/ingest/novelty';
import { ImportService } from '../src/server/ingest/service';
import { WorkArea } from '../src/server/ingest/workarea';
import { Store } from '../src/server/store';
import { requiredScope } from '../src/server/tokens';
import { addsAnything, detailToAdd } from '../src/shared/detail';
import { ExtractionSchema, type Account, type DocumentRef, type ImportRecord, type Institution, type Transaction } from '../src/shared/schema';

const inst = (id: string, name: string, kind: Institution['kind'] = 'bank'): Institution => ({ id, name, kind });
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({
  id,
  name: id,
  type,
  currency: 'GBP',
  status: 'open',
  includeInNetWorth: true,
  aliases: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...extra,
});
const doc = (extra: Partial<DocumentRef> = {}): DocumentRef => ({
  id: 'doc_0000000000000001',
  sha256: 'a'.repeat(64),
  fileName: 'IMG_0001.png',
  mediaType: 'image/png',
  size: 12000,
  capturedOn: '2026-10-20',
  capturedOnSource: 'exif',
  capturedAt: '2026-10-20T10:00:00+01:00',
  image: { width: 1170, height: 2532 },
  ...extra,
});

describe('multi-tier matching for brandless app screenshots', () => {
  const institutions = [inst('chase', 'Chase UK'), inst('amex', 'American Express'), inst('barclaycard', 'Barclaycard')];
  const accounts = [
    acct('chase-card', 'credit_card', { name: 'Example Chase Card', institutionId: 'chase' }),
    acct('amex-card', 'credit_card', { name: 'Example Amex Card', institutionId: 'amex', last4: '4321' }),
    acct('barclay-card', 'credit_card', { name: 'Example Barclaycard', institutionId: 'barclaycard', last4: '2222' }),
  ];

  it('onlyKind recognises generic type labels so unmatched screens ask instead of proposing a new account', () => {
    expect(isGenericAccountName('Credit card', 'credit_card')).toBe(true);
    expect(isGenericAccountName('Current account', 'current')).toBe(true);
    expect(isGenericAccountName('Savings account', 'savings')).toBe(true);
    expect(isGenericAccountName('Lifetime ISA', 'lisa')).toBe(true);
    expect(isGenericAccountName('Rewards Gold', 'credit_card')).toBe(false);
    expect(isGenericAccountName('Easy Access Issue 7', 'savings')).toBe(false);

    expect(onlyKind({ accountType: 'credit_card', accountName: 'Credit card' })).toBe(true);
    expect(onlyKind({ accountType: 'credit_card', accountName: 'Rewards Gold' })).toBe(false);
  });

  it('appProvider disambiguates an existing open account without creating new accounts or overriding printed text', () => {
    const matched = matchAccount({ accountType: 'credit_card', accountName: 'Credit card', appProvider: 'Chase', currency: 'GBP' }, accounts, institutions);
    expect(matched.accountId).toBe('chase-card');
    expect(matched.score).toBeGreaterThanOrEqual(50);
    expect(matched.reason).toContain('Chase UK app');

    // Never overrides printed provider or last4.
    const printedWins = matchAccount({ institutionName: 'American Express', appProvider: 'Chase', accountType: 'credit_card', last4: '4321', currency: 'GBP' }, accounts, institutions);
    expect(printedWins.accountId).toBe('amex-card');

    // Two open cards at the same provider tie instead of guessing.
    const twoChase = [...accounts, acct('chase-card-2', 'credit_card', { name: 'Second Chase Card', institutionId: 'chase' })];
    const tied = matchAccount({ accountType: 'credit_card', accountName: 'Credit card', appProvider: 'Chase', currency: 'GBP' }, twoChase, institutions);
    expect(tied.tied).toEqual(['chase-card', 'chase-card-2']);

    // Never matches a closed account or invents a provider when none exists.
    const closedOnly = accounts.map((a) => (a.id === 'chase-card' ? { ...a, status: 'closed' as const } : a));
    const none = matchAccount({ accountType: 'credit_card', accountName: 'Credit card', appProvider: 'Chase', currency: 'GBP' }, closedOnly, institutions);
    expect(none.score).toBeLessThan(50);
  });

  it('normaliseExtraction clears appProvider when institutionName is already printed', () => {
    const kept = normaliseExtraction({ documentType: 'transactions_screenshot', institutionName: null, appProvider: '  Chase  ', accounts: [] });
    expect(kept.extraction.appProvider).toBe('Chase');
    const cleared = normaliseExtraction({ documentType: 'transactions_screenshot', institutionName: 'Chase', appProvider: 'Chase', accounts: [] });
    expect(cleared.extraction.appProvider).toBeNull();
  });
});

describe('fund-trade deduplication, tradesOnly, novelty, session matching and overlaps', () => {
  let dir: string;
  let store: Store;
  let work: WorkArea;
  let svc: ImportService;
  let seq = 0;

  const makePending = async (raw: Record<string, unknown>, opts: { fileName?: string; mediaType?: string; at?: string; created?: string; image?: boolean } = {}): Promise<string> => {
    const id = `imp_20261020_100000_${(++seq).toString(16).padStart(4, '0')}`;
    const isImage = opts.image ?? (opts.mediaType ?? 'image/png').startsWith('image/');
    const bytes = Buffer.from(`fixture-${id}`);
    const document: DocumentRef = {
      id: `doc_${seq.toString(16).padStart(16, '0')}`,
      sha256: seq.toString(16).padStart(64, '0'),
      fileName: opts.fileName ?? (isImage ? `IMG_${String(seq).padStart(4, '0')}.png` : `statement_${seq}.pdf`),
      mediaType: opts.mediaType ?? (isImage ? 'image/png' : 'application/pdf'),
      size: bytes.length,
      ...(isImage
        ? {
            capturedOn: (opts.at ?? '2026-10-20T10:01:00+01:00').slice(0, 10),
            capturedOnSource: 'exif' as const,
            capturedAt: opts.at ?? '2026-10-20T10:01:00+01:00',
            image: { width: 1170, height: 2532 },
          }
        : {}),
    };
    const record: ImportRecord = {
      id,
      status: 'review',
      createdAt: opts.created ?? '2026-10-20T10:01:30+01:00',
      updatedAt: opts.created ?? '2026-10-20T10:01:30+01:00',
      origin: 'upload',
      document,
      extraction: { engine: 'claude-cli', raw: ExtractionSchema.parse(raw), warnings: [] },
    };
    await work.saveFile(document, bytes);
    await work.saveRecord(record);
    return id;
  };

  const start = async () => {
    svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    for (const r of svc.listPending()) await svc.refreshDraft(r.id);
    // Re-draft once all initial drafts exist so session / batch evidence sees every sibling.
    await svc.redraftWaiting();
  };

  beforeEach(async () => {
    seq = 0;
    dir = await mkdtemp(path.join(tmpdir(), 'finance-matching-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setInstitutions([inst('chase', 'Chase UK'), inst('amex', 'American Express'), inst('aj-bell', 'AJ Bell', 'investment_platform')]);
    await store.setAccounts([
      acct('chase-card', 'credit_card', { name: 'Chase credit card', institutionId: 'chase' }),
      acct('amex-card', 'credit_card', { name: 'Amex credit card', institutionId: 'amex', last4: '4321' }),
      acct('example-lisa', 'lisa', { name: 'Example Lifetime ISA', institutionId: 'aj-bell' }),
    ]);
    work = new WorkArea(path.join(dir, 'work'));
    await work.init();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('deduplicates sub-£20 fund trades across worded tabs and ignores redundant detail.type', () => {
    expect(sameTradeFund('Sale 2 Example US Equity Index (UK) D Acc', 'Example US Equity Index Fund (UK) D Acc')).toBe(true);
    expect(sameTradeFund('Purchase 40.5 L&G Global Equity Index I Acc', 'Legal & General Global Equity Index Trust I Class Accumulation')).toBe(true);
    expect(sameTradeFund('Cafe at Example Ltd', 'Example Cafe')).toBe(false);

    const existing: Transaction[] = [
      {
        id: 'tx_sale',
        accountId: 'example-lisa',
        date: '2026-10-18',
        amount: 14.88,
        currency: 'GBP',
        description: 'Sale 2 Example US Equity Index (UK) D Acc',
        balanceAfter: 15.89,
        category: 'trade',
        categorisedBy: 'builtin',
        source: { importId: 'imp_cash' },
        createdAt: '2026-10-20T10:00:00Z',
      },
    ];
    const [res] = classifyDuplicates([{ date: '2026-10-18', amount: 14.88, description: 'Example US Equity Index Fund (UK) D Acc' }], existing);
    expect(res).toMatchObject({ status: 'duplicate', duplicateOf: 'tx_sale' });

    const added = detailToAdd({ date: '2026-10-18', amount: 14.88, description: 'Example US Equity Index Fund (UK) D Acc', detail: { type: 'Sale' } }, existing[0]!);
    expect(addsAnything(added)).toBe(false);
  });

  it('marks an investment trades tab as tradesOnly and nothing new beside the cash ledger, and auto-files it on Commit all ready', async () => {
    // Existing cash-ledger history on the LISA (so the account is known to track cash flows).
    await store.addTransactions(
      [
        {
          id: 'tx_0000000000000001',
          accountId: 'example-lisa',
          date: '2026-09-22',
          amount: -1.95,
          currency: 'GBP',
          description: 'Platform charge - Aug 2026',
          balanceAfter: 100,
          category: 'investment-fee',
          categorisedBy: 'builtin',
          source: { importId: 'imp_prev' },
          createdAt: '2026-09-25T10:00:00Z',
        },
      ],
      'seed fee',
    );

    const cashId = await makePending(
      {
        documentType: 'transactions_screenshot',
        institutionName: 'AJ Bell',
        accounts: [
          {
            accountName: 'Lifetime ISA',
            accountType: 'lisa',
            runningBalanceOf: 'cash',
            cashBalance: 80.32,
            transactions: [
              { date: '2026-10-05', description: 'Purchase 40.5 L&G Global Equity Index I Acc', amount: -175.42, balanceAfter: 0 },
              { date: '2026-10-06', description: 'Lifetime ISA government bonus', amount: 250, balanceAfter: 250 },
              { date: '2026-10-17', description: 'Purchase 42.1 L&G Global Equity Index I Acc', amount: -180.15, balanceAfter: 69.85 },
              { date: '2026-10-18', description: 'Sale 2 Example US Equity Index (UK) D Acc', amount: 12.64, balanceAfter: 82.49 },
              { date: '2026-10-20', description: 'Platform charge - Sep 2026', amount: -2.17, balanceAfter: 80.32 },
            ],
          },
        ],
        confidence: 'high',
      },
      { fileName: 'IMG_0100.png', created: '2026-10-20T10:01:00+01:00' },
    );
    const tradesId = await makePending(
      {
        documentType: 'transactions_screenshot',
        accounts: [
          {
            accountName: 'Lifetime ISA',
            accountType: 'lisa',
            periodStart: '2026-09-20',
            periodEnd: '2026-10-20',
            transactions: [
              { date: '2026-10-05', description: 'Legal & General Global Equity Index Trust I Class Accumulation', amount: -175.42, type: 'Purchase' },
              { date: '2026-10-10', description: 'Example Global Growth Fund Class I Accumulation', amount: 1.42, type: 'Accumulation Distribution' },
              { date: '2026-10-18', description: 'Example US Equity Index Fund (UK) D Acc', amount: 12.64, type: 'Sale' },
            ],
          },
        ],
        confidence: 'high',
      },
      { fileName: 'IMG_0101.png', created: '2026-10-20T10:01:05+01:00' },
    );
    await start();

    const tradesDraft = svc.getPending(tradesId)!.draft!;
    expect(tradesDraft.sections[0]!.tradesOnly).toBe(true);
    // Even before commit, trades tab is recognised as nothing new covered by the richer cash-ledger screenshot.
    const before = svc.novelty().get(tradesId);
    expect(before?.coveredBy.map((c) => c.id)).toEqual([cashId]);

    // Commit all ready commits the cash ledger AND automatically files the now-redundant trades tab.
    const out = await svc.commitReady();
    expect(out.committed).toEqual([cashId]);
    expect(out.dismissed).toEqual([tradesId]);
    expect(out.skipped).toEqual([]);
    expect(svc.listPending()).toEqual([]);
  });

  it('keeps equal gifts in the same upload batch unless they repeat the same receipt', async () => {
    const receipt = (documentDate: string) => makePending({
      documentType: 'tax_document', documentDate, confidence: 'high',
      figures: [{ kind: 'gift_aid_donation', label: 'Gift', amount: 25, payer: 'Example Trust', taxYear: '2026/27' }],
    }, { mediaType: 'application/pdf' });
    const first = await receipt('2026-05-16');
    const next = await receipt('2026-06-16');
    const copy = await receipt('2026-05-16');
    await start();
    const redundant = svc.novelty();
    expect(redundant.has(first)).toBe(false);
    expect(redundant.has(next)).toBe(false);
    expect(redundant.get(copy)?.coveredBy.map((c) => c.id)).toEqual([first]);
  });

  describe('Gift Aid receipts waiting together', () => {
    const receipt = (documentDate: string | null, figure: object = {}) => makePending({
      documentType: 'tax_document', documentDate, confidence: 'high',
      figures: [{ kind: 'gift_aid_donation', label: 'Gift', amount: 25, payer: 'Example Trust', taxYear: '2026/27', ...figure }],
    }, { mediaType: 'application/pdf' });
    const ticked = (id: string) => svc.getPending(id)?.draft?.figures.map((f) => f.include);
    const total = () => store.figures.reduce((sum, f) => sum + f.amount, 0);

    it('leaves a copy unticked once the receipt it repeats is committed, and keeps a gift on another day', async () => {
      const first = await receipt('2026-05-16');
      const next = await receipt('2026-06-16');
      const copy = await receipt('2026-05-16');
      const undated = await receipt(null);
      await start();
      expect([first, next, copy, undated].map(ticked)).toEqual([[true], [true], [true], [true]]);
      await svc.commit(first);
      expect([next, copy, undated].map(ticked)).toEqual([[true], [false], [false]]);
      await svc.commit(next);
      expect(store.figures.map((f) => f.date).sort()).toEqual(['2026-05-16', '2026-06-16']);
      expect(total()).toBe(50);
    });

    it('records each gift once with Commit all ready, and files the copy', async () => {
      const first = await receipt('2026-05-16');
      const next = await receipt('2026-06-16');
      const copy = await receipt('2026-05-16');
      await start();
      const out = await svc.commitReady();
      expect(out.committed.sort()).toEqual([first, next].sort());
      expect(out.dismissed).toEqual([copy]);
      expect(svc.listPending()).toEqual([]);
      expect(total()).toBe(50);
    });

    const MONTHS = ['2026-04-16', '2026-05-16', '2026-06-16', '2026-07-16', '2026-08-16', '2026-09-16'];
    const gift = { kind: 'gift_aid_donation', label: 'Gift', amount: 25, payer: 'Example Trust', taxYear: '2026/27' };
    const pair = (documentDate: string | null) => makePending({ documentType: 'tax_document', documentDate, confidence: 'high', figures: [gift, gift] }, { mediaType: 'application/pdf' });

    it.each([
      ['a receipt with no date', () => receipt(null)],
      ['a receipt with no date for two gifts', () => pair(null)],
    ])('records six dated gifts and files %s that was uploaded first', async (_what, make) => {
      const undated = await make();
      const dated: string[] = [];
      for (const day of MONTHS) dated.push(await receipt(day));
      await start();
      const out = await svc.commitReady();
      expect(out.committed.sort()).toEqual(dated.sort());
      expect(out.dismissed).toEqual([undated]);
      expect(store.figures.map((f) => f.date).sort()).toEqual(MONTHS);
      expect(total()).toBe(150);
    });

    it('keeps every dated gift when one with no date is committed first by hand', async () => {
      const undated = await receipt(null);
      const dated: string[] = [];
      for (const day of MONTHS) dated.push(await receipt(day));
      await start();
      await svc.commit(undated);
      expect(dated.map(ticked)).toEqual(MONTHS.map(() => [true]));
      const out = await svc.commitReady();
      expect(out.committed.sort()).toEqual(dated.sort());
      expect(out.dismissed).toEqual([]);
    });

    it('takes one stored gift for one line of a receipt for two', async () => {
      const one = await receipt('2026-05-16');
      const two = await pair('2026-05-16');
      await start();
      await svc.commit(one);
      expect(ticked(two)).toEqual([false, true]);
      const out = await svc.commitReady();
      expect(out).toMatchObject({ committed: [two], dismissed: [] });
      expect(total()).toBe(50);
    });

    it('leaves a draft you changed, and other tax figures, as they were', async () => {
      const first = await receipt('2026-05-16');
      const yours = await receipt('2026-05-16');
      const interest = await receipt('2026-05-16', { kind: 'interest_paid', label: 'Interest' });
      await start();
      const { draft, revision } = svc.getPending(yours)!;
      await svc.updateDraft(yours, { ...draft!, notes: ['Two gifts that day'] }, { revision });
      const before = svc.getPending(interest)!.revision;
      await svc.commit(first);
      expect([yours, interest].map(ticked)).toEqual([[true], [true]]);
      expect(svc.getPending(interest)!.revision).toBe(before);
    });
  });

  it('marks a screenshot containing only reinvested accumulation distributions as nothing new', () => {
    const extraction = ExtractionSchema.parse({
      documentType: 'transactions_screenshot',
      accounts: [
        {
          accountName: 'Lifetime ISA',
          accountType: 'lisa',
          transactions: [
            { date: '2026-10-10', description: 'Example Equity Index Fund Acc', amount: 4.12, type: 'Accumulation Distribution' },
            { date: '2026-10-10', description: 'Example Equity Index Fund Acc', amount: 1.05, type: 'Equalisation Acc Units' },
          ],
        },
      ],
      confidence: 'high',
    });
    const draft = buildDraft(extraction, { store, document: doc(), uploadedOn: '2026-10-20' });
    const rec: ImportRecord = { id: 'imp_reinv', status: 'review', createdAt: '2026-10-20T10:00:00Z', updatedAt: '2026-10-20T10:00:00Z', origin: 'upload', document: doc(), extraction: { engine: 'claude-cli', raw: extraction, warnings: [] }, draft };
    const nov = assessNovelty([rec], store).get('imp_reinv');
    expect(nov?.reason).toMatch(/reinvested distributions stay inside the fund/);
  });

  it('matches brandless credit-card screenshots to a statement uploaded in the same session, and shows cross-pending overlaps', async () => {
    const pdfId = await makePending(
      {
        documentType: 'credit_card_statement',
        institutionName: 'Chase',
        accounts: [
          {
            institutionName: 'Chase',
            accountName: 'Chase credit card',
            accountType: 'credit_card',
            periodStart: '2026-09-03',
            periodEnd: '2026-10-02',
            openingBalance: -100,
            closingBalance: -120,
            statedMoneyOut: 20,
            statedMoneyIn: 0,
            transactions: [{ date: '2026-09-15', description: 'Example Coffee', amount: -20 }],
          },
        ],
        confidence: 'high',
      },
      { fileName: 'Statement_Sep_Oct.pdf', mediaType: 'application/pdf', image: false, created: '2026-10-20T10:00:00+01:00' },
    );
    const shot1 = await makePending(
      {
        documentType: 'transactions_screenshot',
        accounts: [
          {
            accountName: 'Credit card',
            accountType: 'credit_card',
            listShows: { newestEnd: false, oldestEnd: true, from: '2026-10-01', to: '2026-10-31' },
            transactions: [
              { date: '2026-10-06', description: 'Example Bakery', amount: -4.5, time: '09:15' },
              { date: '2026-10-12', description: 'Example Bus', amount: -2.8, time: '14:20' },
            ],
          },
        ],
        confidence: 'high',
      },
      { fileName: 'IMG_0201.png', at: '2026-10-20T10:00:30+01:00', created: '2026-10-20T10:01:00+01:00' },
    );
    const shot2 = await makePending(
      {
        documentType: 'transactions_screenshot',
        accounts: [
          {
            accountName: 'Credit card',
            accountType: 'credit_card',
            listShows: { newestEnd: true, oldestEnd: false, from: '2026-10-01', to: '2026-10-31' },
            transactions: [
              { date: '2026-10-12', description: 'Example Bus', amount: -2.8, time: '14:20' },
              { date: '2026-10-19', description: 'Example Books', amount: -14.99, time: '16:40' },
            ],
          },
        ],
        confidence: 'high',
      },
      { fileName: 'IMG_0202.png', at: '2026-10-20T10:00:35+01:00', created: '2026-10-20T10:01:00+01:00' },
    );
    await start();

    // Both generic screenshots matched chase-card from the statement uploaded in the same session.
    expect(svc.getPending(shot1)!.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'chase-card' });
    expect(svc.getPending(shot1)!.draft!.sections[0]!.matchReason).toContain('Statement_Sep_Oct.pdf');
    expect(svc.getPending(shot2)!.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'chase-card' });

    // Cross-pending overlap view identifies the shared 12 Oct bus row on both screenshots.
    const overlaps1 = svc.overlapViews(svc.getPending(shot1)!);
    expect(overlaps1['s0-t1']).toEqual([{ importId: shot2, fileName: 'IMG_0202.png', key: 's0-t0' }]);

    // Commit all ready commits PDF + both screenshots, recording the shared bus row once.
    const out = await svc.commitReady();
    expect(out.committed.sort()).toEqual([pdfId, shot1, shot2].sort());
    expect(store.transactions('chase-card').map((t) => `${t.date} ${t.amount}`)).toEqual([
      '2026-09-15 -20',
      '2026-10-06 -4.5',
      '2026-10-12 -2.8',
      '2026-10-19 -14.99',
    ]);
  });

  it('refuses upload-session matching when two different credit-card statements are uploaded together', async () => {
    await makePending(
      {
        documentType: 'credit_card_statement',
        institutionName: 'Chase',
        accounts: [{ institutionName: 'Chase', accountName: 'Chase credit card', accountType: 'credit_card', periodStart: '2026-09-03', periodEnd: '2026-10-02', transactions: [{ date: '2026-09-10', description: 'Shop A', amount: -10 }] }],
        confidence: 'high',
      },
      { fileName: 'chase.pdf', mediaType: 'application/pdf', image: false, created: '2026-10-20T10:00:00+01:00' },
    );
    await makePending(
      {
        documentType: 'credit_card_statement',
        institutionName: 'American Express',
        accounts: [{ institutionName: 'American Express', accountName: 'Amex credit card', accountType: 'credit_card', last4: '4321', periodStart: '2026-09-03', periodEnd: '2026-10-02', transactions: [{ date: '2026-09-10', description: 'Shop B', amount: -15 }] }],
        confidence: 'high',
      },
      { fileName: 'amex.pdf', mediaType: 'application/pdf', image: false, created: '2026-10-20T10:00:20+01:00' },
    );
    const shot = await makePending(
      {
        documentType: 'transactions_screenshot',
        accounts: [{ accountName: 'Credit card', accountType: 'credit_card', transactions: [{ date: '2026-10-06', description: 'Example Shop', amount: -5 }] }],
        confidence: 'high',
      },
      { fileName: 'IMG_0300.png', at: '2026-10-20T10:00:40+01:00', created: '2026-10-20T10:01:00+01:00' },
    );
    await start();

    // Ambiguous session: waits for the user to pick instead of guessing or proposing a new account.
    expect(svc.getPending(shot)!.draft!.sections[0]!.target).toEqual({ mode: 'skip' });
  });

  it('pools recorded rows across screenshots taken together to identify a brandless batch', async () => {
    await store.addTransactions(
      [
        { id: 'tx_0000000000000002', accountId: 'chase-card', date: '2026-10-06', amount: -4.5, currency: 'GBP', description: 'Example Bakery', source: { importId: 'imp_old' }, createdAt: '2026-10-10T10:00:00Z' },
        { id: 'tx_0000000000000003', accountId: 'chase-card', date: '2026-10-12', amount: -9.85, currency: 'GBP', description: 'Example Cafe', source: { importId: 'imp_old' }, createdAt: '2026-10-13T10:00:00Z' },
      ],
      'seed rows',
    );
    // Each screenshot overlaps only 1 recorded row (not enough alone), but together they pool to 2.
    const s1 = await makePending(
      {
        documentType: 'transactions_screenshot',
        accounts: [{ accountName: 'Credit card', accountType: 'credit_card', transactions: [{ date: '2026-10-06', description: 'Example Bakery', amount: -4.5 }, { date: '2026-10-08', description: 'New Shop', amount: -7 }] }],
        confidence: 'high',
      },
      { fileName: 'IMG_0401.png', at: '2026-10-20T10:00:10+01:00', created: '2026-10-20T10:01:00+01:00' },
    );
    const s2 = await makePending(
      {
        documentType: 'transactions_screenshot',
        accounts: [{ accountName: 'Credit card', accountType: 'credit_card', transactions: [{ date: '2026-10-12', description: 'Example Cafe', amount: -9.85 }, { date: '2026-10-14', description: 'Another Shop', amount: -11 }] }],
        confidence: 'high',
      },
      { fileName: 'IMG_0402.png', at: '2026-10-20T10:00:20+01:00', created: '2026-10-20T10:01:00+01:00' },
    );
    await start();
    expect(svc.getPending(s1)!.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'chase-card' });
    expect(svc.getPending(s2)!.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'chase-card' });
  });

  it('does not auto-file a nothing-new import whose covering import is still waiting', async () => {
    // Richer import is held back (low confidence); covered import is nothing new but coveredBy is non-empty.
    const richId = await makePending(
      {
        documentType: 'transactions_screenshot',
        institutionName: 'Chase',
        accounts: [
          {
            institutionName: 'Chase',
            accountName: 'Chase credit card',
            accountType: 'credit_card',
            transactions: [
              { date: '2026-10-06', description: 'Example Bakery', amount: -4.5 },
              { date: '2026-10-07', description: 'Example Coffee', amount: -3.2 },
            ],
          },
        ],
        confidence: 'low',
      },
      { fileName: 'IMG_0501.png', created: '2026-10-20T10:01:00+01:00' },
    );
    const subsetId = await makePending(
      {
        documentType: 'transactions_screenshot',
        institutionName: 'Chase',
        accounts: [
          {
            institutionName: 'Chase',
            accountName: 'Chase credit card',
            accountType: 'credit_card',
            transactions: [{ date: '2026-10-06', description: 'Example Bakery', amount: -4.5 }],
          },
        ],
        confidence: 'high',
      },
      { fileName: 'IMG_0502.png', created: '2026-10-20T10:01:05+01:00' },
    );
    await start();
    expect(svc.novelty().get(subsetId)?.coveredBy.map((c) => c.id)).toEqual([richId]);
    const out = await svc.commitReady();
    expect(out.committed).toEqual([]);
    expect(out.dismissed).toEqual([]);
    expect(svc.getPending(subsetId)).toBeDefined();
  });

  it('grants imports-scoped agent tokens access to POST /api/imports/redraft-waiting', () => {
    expect(requiredScope('POST', '/api/imports/redraft-waiting')).toBe('imports');
  });
});
