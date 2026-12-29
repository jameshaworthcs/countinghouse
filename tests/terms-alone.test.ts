// A page that gives an account's rates or limit and nothing else (a letter about a new rate, a card's
// limit on a screen of its own): kept as the account's terms with no balance beside it, read a second
// time, and never a reason to set an account up (FORMULAS.md §4, "Terms"). Every figure is invented.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitDraft } from '../src/server/ingest/commit';
import { buildDraft } from '../src/server/ingest/draft';
import { assessReading, compareReadings } from '../src/server/ingest/verify';
import { Store } from '../src/server/store';
import { ExtractionSchema, type ImportRecord } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';
import { linedPdf } from './pdf';

const record = (id: string, docId: string): ImportRecord => ({ id, status: 'review', createdAt: '2026-09-02T09:00:00+01:00', updatedAt: '2026-09-02T09:00:00+01:00', origin: 'upload', document: { id: docId, sha256: 'ab'.repeat(32), fileName: 'letter.pdf', mediaType: 'application/pdf', size: 1 }, extraction: { warnings: [] } });

describe('terms with no balance beside them', () => {
  let dir: string;
  let store: Store;
  let workFile: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-terms-alone-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct('card', 'credit_card'), acct('saver', 'savings')]);
    workFile = path.join(dir, 'letter.pdf');
    await writeFile(workFile, 'x');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('are kept from a page that gives nothing else of an account of yours: its limit, a new rate, its rates in full', async () => {
    const page = (i: number, account: Record<string, unknown>, more: Record<string, unknown> = {}) => {
      const rec = record(`imp_20260902_09000${i}_0b0${i}`, `doc_00000000000000b${i}`);
      const extraction = ExtractionSchema.parse({ documentType: 'other', documentDate: '2026-09-02', accounts: [{ transactions: [], ...account }], ...more });
      return { rec, draft: buildDraft(extraction, { store, document: rec.document, hintAccountId: account.accountType === 'savings' ? 'saver' : 'card', uploadedOn: '2026-09-02' }) };
    };
    const pages = [
      page(1, { accountName: 'Card', accountType: 'credit_card', creditLimit: 3500 }),
      page(2, { accountName: 'Saver', accountType: 'savings', interestRate: 3.6 }),
      page(3, { accountName: 'Card', accountType: 'credit_card', terms: { rates: [{ applies: 'cash', rate: 29.9, basis: 'simple' }] } }),
    ];
    for (const { rec, draft } of pages) {
      expect.soft(draft.sections, rec.id).toMatchObject([{ target: { mode: 'existing' }, recordBalance: false, balanceDate: '2026-09-02' }]);
      expect.soft(draft.sections[0]?.nothingRead, rec.id).toBeUndefined();
      // Nothing on the page confirms them, so they are read a second time, as a balance on its own is.
      expect.soft(assessReading(draft, { accountTypeOf: () => 'credit_card', latest: '2026-09-02', warnings: [] }).unconfirmed, rec.id).toEqual([expect.stringMatching(/rates or limit with nothing to check them against/)]);
      const done = await commitDraft(store, { record: rec, draft, workFile });
      expect.soft(done.result, rec.id).toMatchObject({ termsAdded: 1, balancesAdded: 0, transactionsAdded: 0 });
    }
    expect.soft(store.terms('card').map((t) => [t.asOf, t.limit ?? null, t.rates.map((r) => [r.applies, r.rate])])).toEqual([['2026-09-02', 3500, []], ['2026-09-02', null, [['cash', 29.9]]]]);
    expect.soft(store.terms('saver')).toMatchObject([{ asOf: '2026-09-02', rates: [{ applies: 'interest', rate: 3.6, basis: 'AER' }] }]);

    // An account that is none of yours is not set up for its rate alone, nor one of yours kept that the page only names.
    const offer = ExtractionSchema.parse({ documentType: 'other', accounts: [{ accountName: 'Example Bonus Saver', accountType: 'savings', institutionName: 'Example Savings Bank', interestRate: 5, transactions: [] }] });
    expect(buildDraft(offer, { store, document: pages[0]!.rec.document, uploadedOn: '2026-09-02' }).sections.every((s) => s.nothingRead && s.target.mode === 'skip')).toBe(true);
    expect(page(4, { accountName: 'Card', accountType: 'credit_card' }).draft.sections).toMatchObject([{ nothingRead: true }]);
  });

  it('are compared when they are all a page gives: a rate the two readings do not share is said', () => {
    const drafted = (rate: number) => buildDraft(ExtractionSchema.parse({ documentType: 'other', documentDate: '2026-09-02', accounts: [{ accountName: 'Card', accountType: 'credit_card', interestRate: rate, transactions: [] }] }), { store, document: record('imp_20260902_090009_0b09', 'doc_00000000000000b9').document, hintAccountId: 'card', uploadedOn: '2026-09-02' });
    const names = { first: 'First', second: 'Second' };
    expect(compareReadings(drafted(24.9), drafted(24.9), names).disagreements).toEqual([]);
    expect(compareReadings(drafted(24.9), drafted(29.4), names).disagreements).toEqual([expect.stringMatching(/rates or limit/)]);
  });

  it('are each kept when one page gives an account several, and the same page again adds none', async () => {
    const pageOf = (rates: number[]) => ExtractionSchema.parse({ documentType: 'other', documentDate: '2026-09-02', accounts: rates.map((interestRate, i) => ({ accountName: `Example Saver ${i + 1}`, accountType: 'savings', interestRate, transactions: [] })) });
    const commit = async (id: string, rates: number[]) => {
      const rec = record(id, 'doc_00000000000000c1');
      const { sections, ...draft } = buildDraft(pageOf(rates), { store, document: rec.document, uploadedOn: '2026-09-02' });
      // Both put on your one account, as you can on the review page.
      const chosen = sections.map((s) => ({ ...s, target: { mode: 'existing' as const, accountId: 'saver' }, nothingRead: undefined, recordBalance: false, interestRate: rates[Number(s.key.slice(1))] }));
      return (await commitDraft(store, { record: rec, draft: { ...draft, sections: chosen }, workFile })).result;
    };
    const kept = () => store.terms('saver').map((t) => t.rates[0]!.rate);
    expect.soft((await commit('imp_20260902_100001_0c01', [5, 4, 5]))?.termsAdded).toBe(2);
    expect.soft(kept()).toEqual([5, 4]);
    expect(new Set(store.terms('saver').map((t) => t.id)).size).toBe(store.terms('saver').length);
    const before = store.terms('saver');
    expect.soft((await commit('imp_20260902_100002_0c02', [5, 4]))?.termsAdded ?? 0).toBe(0);
    expect.soft(store.terms('saver')).toEqual(before);
    // Read again with the second rate put right, listed first: it stands for the one it corrects, not for the 5%.
    expect.soft((await commit('imp_20260902_100003_0c03', [4.5, 5]))?.termsAdded).toBe(1);
    expect(kept().sort()).toEqual([4.5, 5]);
  });

  it('are compared, and read a second time, beside a gain too, which is not recorded without a balance', () => {
    const drafted = (rate: number) => buildDraft(ExtractionSchema.parse({ documentType: 'other', documentDate: '2026-09-02', accounts: [{ accountName: 'Saver', accountType: 'savings', interestRate: rate, gainLoss: 12.5, transactions: [] }] }), { store, document: record('imp_20260902_090009_0b10', 'doc_00000000000000ba').document, hintAccountId: 'saver', uploadedOn: '2026-09-02' });
    expect(assessReading(drafted(20), { accountTypeOf: () => 'savings', latest: '2026-09-02', warnings: [] }).unconfirmed).toContain('Saver: rates or limit with nothing to check them against');
    expect(compareReadings(drafted(20), drafted(29), { first: 'First', second: 'Second' }).disagreements).toEqual([expect.stringMatching(/rates or limit/)]);
  });
});

describe('terms alone and “Commit all ready”', () => {
  const mine = acct('easy-saver', 'savings', { name: 'Example Easy Saver', institutionId: 'santander', last4: '1111', interestRate: 2 });
  let app: Importing | undefined;
  let page: Record<string, unknown>;
  const read = async (account: Record<string, unknown>, to?: string) => {
    page = { accountType: 'savings', institutionName: 'Santander', interestRate: 5, transactions: [], ...account };
    app = await importing([mine], () => Promise.resolve(ExtractionSchema.parse({ documentType: 'other', documentDate: '2026-09-02', confidence: 'high', accounts: [page] })));
    return app.upload('page.pdf', linedPdf([['A page about a rate']]), to);
  };
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it.each([['another product’s name', { accountName: 'Bonus Saver' }], ['no product name', {}], ['your account’s own name', { accountName: 'Example Easy Saver' }]])('holds a page from your provider with %s and no number, which may be an offer', async (_, account) => {
    const r = await read(account);
    expect(app!.svc.readiness(r)).toEqual({ ready: false, reasons: ['rates or a limit alone, with no account number: check they are your account’s'] });
    expect(r.draft!.notes.join(' ')).toMatch(/may be an offer/);
    const out = await app!.svc.commitReady();
    expect(out.committed).toEqual([]);
    expect(out.skipped.map((s) => s.id)).toEqual([r.id]);
    expect(app!.store.terms('easy-saver')).toEqual([]);
    // Yours to record all the same, once you have looked.
    await app!.svc.commit(r.id, r.draft);
    expect(app!.store.terms('easy-saver')).toMatchObject([{ rates: [{ rate: 5 }] }]);
  });

  it.each([['prints its number', { accountName: 'Bonus Saver', last4: '1111' }, undefined], ['you uploaded to it', { accountName: 'Bonus Saver' }, 'easy-saver']])('commits one that %s', async (_, account, to) => {
    const r = await read(account, to);
    expect(r.draft!.notes.join(' ')).not.toMatch(/may be an offer/);
    expect(app!.svc.readiness(r)).toEqual({ ready: true, reasons: [] });
    expect((await app!.svc.commitReady()).committed).toEqual([r.id]);
    expect(app!.store.terms('easy-saver')).toMatchObject([{ rates: [{ rate: 5 }] }]);
  });
});
