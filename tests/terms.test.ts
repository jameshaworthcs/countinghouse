// An account's terms (terms.jsonl; FORMULAS.md §4, "Terms"): its rates, limit and a card's minimum
// payment as each document gives them, kept once, shown with how they changed and what ends soon,
// and the rate projections use. Every figure is invented.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProposalView } from '../src/shared/api';
import { ExtractionSchema, type Account, type ImportRecord, type Terms } from '../src/shared/schema';
import { accountParams, makeResolver } from '../src/server/analytics/params';
import { BalanceEngine } from '../src/server/analytics/balances';
import { termsAlerts, termsView } from '../src/server/analytics/terms';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import * as fsutil from '../src/server/fsutil';
import { termsId } from '../src/server/ids';
import { commitDraft } from '../src/server/ingest/commit';
import { buildDraft } from '../src/server/ingest/draft';
import { normaliseExtraction } from '../src/server/ingest/normalise';
import { assessNovelty } from '../src/server/ingest/novelty';
import { runMigrations } from '../src/server/migrations';
import { Store } from '../src/server/store';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const terms = (accountId: string, asOf: string, content: Partial<Terms>, importId = `imp_${asOf.replace(/-/g, '')}_090000_0001`): Terms => ({ id: termsId(accountId, asOf, { importId }), accountId, asOf, rates: [], source: { importId }, createdAt: stamp, ...content });

describe('format v7 migration', () => {
  it('moves the credit limit and rate each balance kept into terms, once a day', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-v7-'));
    try {
      const data = path.join(dir, 'data');
      await mkdir(path.join(data, 'balances'), { recursive: true });
      await writeFile(path.join(data, 'meta.json'), JSON.stringify({ format: 'finance-data', version: 6, baseCurrency: 'GBP', createdAt: stamp }));
      await writeFile(path.join(data, 'accounts.json'), JSON.stringify({ accounts: [acct('card', 'credit_card'), acct('saver', 'savings')] }));
      const bal = (id: string, accountId: string, date: string, extra: Record<string, unknown>, importId = `imp_${date.replace(/-/g, '')}_090000_0001`) => JSON.stringify({ id, accountId, date, balance: -100, currency: 'GBP', kind: 'statement', source: { importId, documentId: `doc_${id.slice(4)}` }, createdAt: stamp, ...extra });
      await writeFile(path.join(data, 'balances', 'card.jsonl'), [bal('bal_00000000000000a1', 'card', '2025-10-02', { creditLimit: 500, interestRate: 41.208 }), bal('bal_00000000000000a2', 'card', '2025-11-03', { creditLimit: 1600 }), bal('bal_00000000000000a3', 'card', '2025-12-03', {})].join('\n') + '\n');
      // A statement and a screenshot of one day with the same rate: one record. A rate that is no rate stays.
      await writeFile(path.join(data, 'balances', 'saver.jsonl'), [bal('bal_00000000000000b1', 'saver', '2026-03-31', { interestRate: 4.25 }), bal('bal_00000000000000b2', 'saver', '2026-03-31', { interestRate: 4.25, kind: 'screenshot' }, 'imp_20260331_100000_0002'), bal('bal_00000000000000b3', 'saver', '2026-04-30', { interestRate: 425 })].join('\n') + '\n');
      const logged: string[] = [];
      expect(await runMigrations(data, (m) => logged.push(m))).toMatchObject({ from: 6, to: 13 });
      const store = await Store.open(data);
      expect(store.issues).toEqual([]);
      expect(store.terms('card').map((t) => [t.asOf, t.limit ?? null, t.rates])).toEqual([
        ['2025-10-02', 500, [{ applies: 'purchases', rate: 41.208 }]],
        ['2025-11-03', 1600, []],
      ]);
      expect(store.terms('saver')).toMatchObject([{ asOf: '2026-03-31', rates: [{ applies: 'interest', rate: 4.25, basis: 'AER' }], source: { importId: 'imp_20260331_090000_0001' } }]);
      // The balances keep their money, not the terms.
      const card = (await readFile(path.join(data, 'balances', 'card.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(card.some((b) => 'creditLimit' in b || 'interestRate' in b)).toBe(false);
      expect((await readFile(path.join(data, 'balances', 'saver.jsonl'), 'utf8')).match(/interestRate/g)).toHaveLength(1);
      expect(logged.join('\n')).toMatch(/left on its balance: saver 2026-04-30/);
      store.stopWatching();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('keeps every limit and rate when it is stopped after any write and run again', async () => {
    const files = ['terms.jsonl', 'balances/card.jsonl', 'balances/saver.jsonl'];
    const write = fsutil.atomicWrite;
    const upgrade = async (stopAfter?: string) => {
      const data = await mkdtemp(path.join(os.tmpdir(), 'finance-v7-retry-'));
      try {
        await mkdir(path.join(data, 'balances'));
        await writeFile(path.join(data, 'meta.json'), JSON.stringify({ format: 'finance-data', version: 6, baseCurrency: 'GBP', createdAt: stamp }));
        await writeFile(path.join(data, 'accounts.json'), JSON.stringify({ accounts: [acct('card', 'credit_card'), acct('saver', 'savings')] }));
        const bal = (id: string, accountId: string, date: string, extra: Record<string, unknown>) => JSON.stringify({ id, accountId, date, balance: 100, currency: 'GBP', kind: 'statement', source: { documentId: `doc_${id.slice(4)}` }, createdAt: stamp, ...extra });
        await writeFile(path.join(data, 'balances', 'card.jsonl'), [bal('bal_00000000000000a1', 'card', '2025-10-02', { creditLimit: 500, interestRate: 41.208 }), bal('bal_00000000000000a2', 'card', '2025-11-03', { creditLimit: 1600 })].join('\n'));
        await writeFile(path.join(data, 'balances', 'saver.jsonl'), bal('bal_00000000000000b1', 'saver', '2026-03-31', { interestRate: 4.25 }));
        if (stopAfter) {
          const spy = vi.spyOn(fsutil, 'atomicWrite').mockImplementation(async (file, content, mode) => {
            await write(file, content, mode);
            if (path.relative(data, file) === path.normalize(stopAfter)) throw new Error('interrupted');
          });
          try {
            await expect(runMigrations(data, () => undefined)).rejects.toThrow('interrupted');
          } finally {
            spy.mockRestore();
          }
        }
        await runMigrations(data, () => undefined);
        return await Promise.all(files.map(async (f) => (await readFile(path.join(data, f), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)));
      } finally {
        await rm(data, { recursive: true, force: true, maxRetries: 5 });
      }
    };
    const clean = await upgrade();
    expect(clean[0]).toMatchObject([{ accountId: 'card', limit: 500 }, { accountId: 'card', limit: 1600 }, { accountId: 'saver', rates: [{ rate: 4.25 }] }]);
    for (const file of files) expect.soft(await upgrade(file), file).toEqual(clean);
  });

  it('keeps what every balance of one document and day says, each under an id of its own, whatever is already there', async () => {
    const importId = 'imp_20251002_090000_0001';
    const source = { importId, documentId: 'doc_00000000000000c1' };
    const upgrade = async (balances: Record<string, unknown>[], already: Terms[] = [], stop = false) => {
      const data = await mkdtemp(path.join(os.tmpdir(), 'finance-v7-same-day-'));
      try {
        await mkdir(path.join(data, 'balances'));
        await writeFile(path.join(data, 'meta.json'), JSON.stringify({ format: 'finance-data', version: 6, baseCurrency: 'GBP', createdAt: stamp }));
        await writeFile(path.join(data, 'accounts.json'), JSON.stringify({ accounts: [acct('card', 'credit_card')] }));
        await writeFile(path.join(data, 'balances', 'card.jsonl'), balances.map((extra, i) => JSON.stringify({ id: `bal_00000000000000c${i}`, accountId: 'card', date: '2025-10-02', balance: -100 - i, currency: 'GBP', kind: 'statement', source, createdAt: stamp, ...extra })).join('\n'));
        if (already.length) await writeFile(path.join(data, 'terms.jsonl'), already.map((t) => JSON.stringify(t)).join('\n'));
        if (stop) {
          const write = fsutil.atomicWrite;
          const spy = vi.spyOn(fsutil, 'atomicWrite').mockImplementation(async (file, content, mode) => {
            await write(file, content, mode);
            if (path.basename(file) === 'terms.jsonl') throw new Error('interrupted');
          });
          try {
            await expect(runMigrations(data, () => undefined)).rejects.toThrow('interrupted');
          } finally {
            spy.mockRestore();
          }
        }
        await runMigrations(data, () => undefined);
        expect(await readFile(path.join(data, 'balances', 'card.jsonl'), 'utf8')).not.toMatch(/creditLimit|interestRate/);
        const store = await Store.open(data);
        try {
          expect(store.issues).toEqual([]);
          return { terms: store.terms('card'), view: termsView(store, 'card', '2025-10-03') };
        } finally {
          store.stopWatching();
        }
      } finally {
        await rm(data, { recursive: true, force: true, maxRetries: 5 });
      }
    };
    const said = (list: Terms[]) => list.map((t) => [t.limit ?? null, t.rates.map((r) => r.rate)]);

    // One balance gives the limit, the next the rate, another a different limit: a fourth says the first again.
    const balances = [{ creditLimit: 500 }, { interestRate: 41.208 }, { creditLimit: 750 }, { creditLimit: 500 }];
    const { terms: kept, view } = await upgrade(balances);
    expect.soft(said(kept)).toEqual([[500, []], [null, [41.208]], [750, []]]);
    expect.soft(view).toMatchObject({ limit: { value: 750 }, rates: { rates: [{ rate: 41.208 }] } });
    expect(new Set(kept.map((t) => t.id)).size).toBe(kept.length);
    // The first has the id the document's terms have everywhere else.
    expect(kept[0]!.id).toBe(termsId('card', '2025-10-02', source));
    // Stopped once the terms are saved and run again, each is still kept once.
    expect.soft((await upgrade(balances, [], true)).terms).toEqual(kept);

    // Terms already there under that id that say something else are left as they are, beside the balance's.
    const there: Terms = { id: termsId('card', '2025-10-02', source), accountId: 'card', asOf: '2025-10-02', rates: [], limit: 900, source, createdAt: stamp };
    const beside = await upgrade([{ creditLimit: 500 }], [there]);
    expect.soft(said(beside.terms)).toEqual([[900, []], [500, []]]);
    expect(beside.terms[0]).toEqual(there);
  });
});

describe('terms from a statement', () => {
  let dir: string;
  let store: Store;
  let workFile: string;
  const record = (id: string, docId: string): ImportRecord => ({ id, status: 'review', createdAt: '2026-09-02T09:00:00+01:00', updatedAt: '2026-09-02T09:00:00+01:00', origin: 'upload', hintAccountId: 'card', document: { id: docId, sha256: 'ab'.repeat(32), fileName: 'statement.pdf', mediaType: 'application/pdf', size: 1 }, extraction: { warnings: [] } });
  // A card statement read in full: its limit, its rates (a promotional one with its end) and minimum payment.
  const reading = () =>
    ExtractionSchema.parse({
      documentType: 'credit_card_statement',
      documentDate: '2026-09-02',
      accounts: [
        {
          accountName: 'Card',
          accountType: 'credit_card',
          closingBalance: -87.4,
          balanceDate: '2026-09-01',
          creditLimit: 10000,
          terms: {
            rates: [
              { applies: 'purchases', rate: 0, basis: 'simple', until: '2027-03-31', balance: 87.4, label: 'Promotional purchases' },
              { applies: 'purchases', rate: 24.9, basis: 'simple', variable: true, label: 'Standard purchases' },
              { applies: 'cash', rate: 24.9, basis: 'simple', variable: true },
            ],
            minimumPayment: 5,
            paymentDue: '2026-09-27',
          },
          transactions: [],
        },
      ],
    });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-terms-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct('card', 'credit_card')]);
    workFile = path.join(dir, 'statement.pdf');
    await writeFile(workFile, 'x');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('are kept as the account’s terms on its date, whether or not its balance is; the same again is nothing new', async () => {
    const first = record('imp_20260902_090000_0a01', 'doc_00000000000000a1');
    const draft = buildDraft(reading(), { store, document: first.document, hintAccountId: 'card', uploadedOn: '2026-09-02' });
    expect(draft.sections[0]).toMatchObject({ creditLimit: 10000, terms: { minimumPayment: 5, paymentDue: '2026-09-27' } });
    const done = await commitDraft(store, { record: first, draft: { ...draft, sections: [{ ...draft.sections[0]!, recordBalance: false }] }, workFile });
    expect(done.result).toMatchObject({ termsAdded: 1, balancesAdded: 0 });
    expect(store.terms('card')).toMatchObject([{ asOf: '2026-09-01', limit: 10000, minimumPayment: 5, paymentDue: '2026-09-27', source: { importId: first.id, documentId: 'doc_00000000000000a1' } }]);
    expect(store.terms('card')[0]!.rates).toHaveLength(3);

    // The same statement uploaded again: its terms are already here.
    const again = record('imp_20260902_100000_0a02', 'doc_00000000000000a1');
    const draft2 = buildDraft(reading(), { store, document: again.document, hintAccountId: 'card', uploadedOn: '2026-09-02' });
    const pending = { ...again, draft: { ...draft2, sections: [{ ...draft2.sections[0]!, recordBalance: false }] } } as ImportRecord;
    expect(assessNovelty([pending], store).get(again.id)?.reason).toMatch(/its terms \(rates and limit\) are already recorded/);
  });

  it('the reader’s rates are kept as printed, not as money, with their dates and amounts repaired', () => {
    const { extraction, warnings } = normaliseExtraction({
      documentType: 'credit_card_statement',
      accounts: [{ accountName: 'Card', transactions: [], terms: { rates: [{ applies: 'purchases', rate: 40.876, basis: 'simple', variable: null, until: null, balance: null, label: 'Standard purchases' }, { applies: 'purchases', rate: '0%', basis: null, variable: null, until: '31 Mar 2027', balance: '£2,716.30', label: 'Promotional purchases' }, { applies: 'purchases', rate: 2.104, per: 'month', basis: null, variable: null, until: null, balance: null, label: 'Purchases' }, { applies: 'nonsense', rate: 1, basis: null, variable: null, until: null, balance: null, label: null }], minimumPayment: '£72.00', paymentDue: '27/05/2026' } }],
    });
    expect(extraction.accounts[0]!.terms).toEqual({
      rates: [
        { applies: 'purchases', rate: 40.876, basis: 'simple', label: 'Standard purchases' },
        { applies: 'purchases', rate: 0, until: '2027-03-31', balance: 2716.3, label: 'Promotional purchases' },
        // A monthly rate stays a month's: it is not made into a year's.
        { applies: 'purchases', rate: 2.104, per: 'month', label: 'Purchases' },
      ],
      minimumPayment: 72,
      paymentDue: '2026-05-27',
    });
    expect(warnings.join(' ')).toMatch(/a rate it prints could not be kept \(4\)/);
  });
});

describe('an account’s terms over time', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-terms-view-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct('card', 'credit_card'), acct('saver', 'savings'), acct('old-card', 'credit_card', { status: 'closed', closedOn: '2026-01-01' })]);
    await store.upsertRecords(
      'terms',
      [
        terms('card', '2025-10-02', { limit: 500, rates: [{ applies: 'purchases', rate: 41.208, basis: 'simple' }] }),
        terms('card', '2025-11-03', { limit: 1500, rates: [{ applies: 'purchases', rate: 41.208, basis: 'simple' }] }),
        terms('card', '2026-09-01', { limit: 2400, rates: [{ applies: 'purchases', rate: 34.94, basis: 'simple', variable: true }, { applies: 'purchases', rate: 0, until: '2026-10-20', balance: 241.85, label: 'Promotional purchases' }], minimumPayment: 5, paymentDue: '2026-09-27' }),
        terms('saver', '2026-09-30', { rates: [{ applies: 'interest', rate: 4.25, basis: 'AER', variable: true, until: '2026-10-01', label: 'Boosted rate' }] }),
        terms('old-card', '2025-12-01', { rates: [{ applies: 'purchases', rate: 0, until: '2026-10-15' }] }),
      ],
      'test: terms',
    );
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('shows the latest, how the limit and rates changed, and what ends within 60 days', () => {
    const v = termsView(store, 'card', '2026-10-01');
    expect(v).toMatchObject({ limit: { asOf: '2026-09-01', value: 2400 }, minimum: { amount: 5, due: '2026-09-27' }, rates: { asOf: '2026-09-01' } });
    expect(v.records).toBe(3);
    expect(v.changes.map((c) => [c.what, c.from ?? null, c.to])).toEqual([
      ['limit', null, 500],
      ['purchases', null, 41.208],
      ['limit', 500, 1500],
      ['limit', 1500, 2400],
      ['purchases', 41.208, 34.94],
    ]);
    expect(v.ending.map((e) => [e.rate.label, e.rate.until, e.days])).toEqual([['Promotional purchases', '2026-10-20', 19]]);
    // On the overview: open accounts only, and only what has not ended.
    expect(termsAlerts(store, '2026-10-01').map((a) => a.title)).toEqual(['card: Promotional purchases at 0% ends on 20 Oct 2026', 'saver: Boosted rate at 4.25% ends today']);
    expect(termsAlerts(store, '2026-10-02').map((a) => a.title)).toEqual(['card: Promotional purchases at 0% ends on 20 Oct 2026']);
  });

  it('a later document that gives only the limit does not hide the rates the one before gave', async () => {
    await store.upsertRecords('terms', [terms('card', '2026-09-30', { limit: 3000 }, 'imp_20260930_120000_0002')], 'test: a screenshot');
    const v = termsView(store, 'card', '2026-10-01');
    expect(v.limit).toMatchObject({ asOf: '2026-09-30', value: 3000 });
    expect(v.rates).toMatchObject({ asOf: '2026-09-01', rates: [{ rate: 34.94 }, { label: 'Promotional purchases' }] });
    expect(v.minimum).toMatchObject({ asOf: '2026-09-01' });
    expect(v.ending).toHaveLength(1);
  });

  it('uses only terms available on the projection date', async () => {
    await store.upsertRecords('terms', [terms('saver', '2026-09-01', { rates: [{ applies: 'interest', rate: 3, basis: 'AER' }] })], 'test: earlier rate');
    const on = '2026-09-29';
    const params = accountParams(store, new BalanceEngine(store), makeResolver(store, on), store.account('saver')!, on);
    expect(params.interest).toMatchObject({ source: 'statement', value: 0.03, asOf: '2026-09-01' });
  });

  it('projections take the rate a saver’s latest terms give, and not once it has ended', () => {
    const engine = new BalanceEngine(store);
    const saver = store.account('saver')!;
    expect(accountParams(store, engine, makeResolver(store, '2026-09-30'), saver, '2026-09-30').interest).toMatchObject({ source: 'statement', value: 0.0425, basis: 'Rate on your document of 30 Sep 2026, until 1 Oct 2026' });
    const after = accountParams(store, engine, makeResolver(store, '2026-10-02'), saver, '2026-10-02').interest!;
    expect(after.source).not.toBe('statement');
    expect(after.basis).toMatch(/your 4.25% ended on 1 Oct 2026/);
  });
});

describe('an agent sets an account’s terms from its document', () => {
  let app: App;
  let dir: string;
  let agent: string;
  const imp = 'imp_20260902_090000_0a01';
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-set-terms-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false });
    const { store } = app.ctx;
    await store.setAccounts([acct('card', 'credit_card')]);
    await store.saveImport({ id: imp, status: 'committed', createdAt: stamp, updatedAt: stamp, committedAt: stamp, origin: 'upload', document: { id: 'doc_00000000000000a1', sha256: 'ab'.repeat(32), fileName: 'Statement_Sep_2026.pdf', mediaType: 'application/pdf', size: 1 }, extraction: { warnings: [] } } as unknown as ImportRecord, 'test: import');
    // What the reading kept: the limit, and the purchase rate as its one rate.
    await store.upsertRecords('terms', [{ id: termsId('card', '2026-09-01', { importId: imp, documentId: 'doc_00000000000000a1' }), accountId: 'card', asOf: '2026-09-01', limit: 10000, rates: [{ applies: 'purchases', rate: 24.9 }], source: { importId: imp, documentId: 'doc_00000000000000a1' }, createdAt: stamp }], 'test: terms');
    agent = `Bearer ${(await app.ctx.tokens.create({ name: 'Test agent', scopes: ['records'], days: 1 })).token}`;
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const req = (p: string, init: RequestInit = {}) => app.app.request(`http://localhost${p}`, { ...init, headers: { host: 'localhost', ...(init.headers ?? {}) } });
  const CSRF = { 'x-finance-csrf': '1', 'content-type': 'application/json' };
  const change = (extra: Record<string, unknown> = {}) => ({
    key: 'sep',
    kind: 'set_terms',
    why: 'The statement prints a 0% promotional purchase rate until 31 Mar 2027 on £87.40, and a standard rate of 24.90% variable.',
    account: 'card',
    asOf: '2026-09-01',
    importId: imp,
    terms: { limit: 10000, rates: [{ applies: 'purchases', rate: 0, until: '2027-03-31', balance: 87.4, label: 'Promotional purchases' }, { applies: 'purchases', rate: 24.9, basis: 'simple', variable: true, label: 'Standard purchases' }], minimumPayment: 5, paymentDue: '2026-09-27' },
    ...extra,
  });
  const post = (changes: unknown[]) => req('/api/proposals', { method: 'POST', headers: { ...CSRF, authorization: agent }, body: JSON.stringify({ title: 'Your card’s terms', summary: 'From its statements.', provenance: { model: 'test-model' }, changes }) });

  it('they replace what the reading kept for that day; the proposal shows what they replace', async () => {
    const res = await post([change()]);
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.changes[0]!.terms).toEqual({ fileName: 'Statement_Sep_2026.pdf', before: { rates: [{ applies: 'purchases', rate: 24.9 }], limit: 10000 } });
    expect((await req(`/api/proposals/${view.proposal.id}/apply`, { method: 'POST', headers: CSRF, body: '{}' })).status).toBe(200);
    const [t] = app.ctx.store.terms('card');
    expect(t).toMatchObject({ asOf: '2026-09-01', minimumPayment: 5, rates: [{ label: 'Promotional purchases', until: '2027-03-31' }, { label: 'Standard purchases' }] });
    expect(app.ctx.store.terms('card')).toHaveLength(1);
    // Again: done already. Not from a document of yours, nor in the future, nor with nothing in it.
    const problems = async (c: Record<string, unknown>) => ((await (await post([c])).json()) as { problems: { problem: string }[] }).problems[0]!.problem;
    expect(await problems(change())).toBe('Your data already says this: leave the change out.');
    expect(await problems(change({ importId: 'imp_20260101_090000_ffff' }))).toMatch(/is not one of your documents/);
    expect(await problems(change({ asOf: '2099-01-01' }))).toMatch(/is in the future/);
    expect(await problems(change({ terms: { rates: [] } }))).toBe('It gives no rate, limit or minimum payment.');
  });

  it('they replace every record the document gave for that day, and the proposal shows each', async () => {
    const { store } = app.ctx;
    const source = { importId: imp, documentId: 'doc_00000000000000a1' };
    // A second record of the same document and day, as a moved balance leaves one: a limit of its own.
    const second = termsId('card', '2026-09-01', { documentId: 'doc_00000000000000a1|2' });
    // Another document's, and another day's: neither is touched.
    const others = [terms('card', '2026-09-01', { limit: 700 }, 'imp_20260903_090000_0c03'), { ...terms('card', '2026-08-01', { limit: 800 }), source }];
    await store.upsertRecords('terms', [{ id: second, accountId: 'card', asOf: '2026-09-01', limit: 9000, rates: [], source, createdAt: stamp }, ...others], 'test: a second record');
    const view = (await (await post([change()])).json()) as ProposalView;
    expect((await req(`/api/proposals/${view.proposal.id}/apply`, { method: 'POST', headers: CSRF, body: '{}' })).status).toBe(200);
    const left = store.terms('card');
    expect(left.filter((t) => t.source.importId === imp && t.asOf === '2026-09-01')).toMatchObject([{ limit: 10000, minimumPayment: 5 }]);
    expect(left.map((t) => t.limit).sort((x, y) => x! - y!)).toEqual([700, 800, 10000]);
    expect(view.changes[0]!.terms).toEqual({ fileName: 'Statement_Sep_2026.pdf', before: { rates: [{ applies: 'purchases', rate: 24.9 }], limit: 10000, also: [{ rates: [], limit: 9000 }] } });
  });

  it('they are not there already while another record of that document and day says otherwise', async () => {
    const { store } = app.ctx;
    const source = { importId: imp, documentId: 'doc_00000000000000a1' };
    await store.upsertRecords('terms', [{ id: termsId('card', '2026-09-01', { documentId: 'doc_00000000000000a1|2' }), accountId: 'card', asOf: '2026-09-01', limit: 9000, rates: [], source, createdAt: stamp }], 'test: a second record');
    const same = change({ terms: { limit: 10000, rates: [{ applies: 'purchases', rate: 24.9 }] } });
    const res = await post([same]);
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect((await req(`/api/proposals/${view.proposal.id}/apply`, { method: 'POST', headers: CSRF, body: '{}' })).status).toBe(200);
    expect(store.terms('card')).toMatchObject([{ limit: 10000, rates: [{ rate: 24.9 }] }]);
    expect((await post([same])).status).toBe(422);
  });

  describe('beside a balance of that document moved to another card', () => {
    const source = { importId: imp, documentId: 'doc_00000000000000a1' };
    const usual = termsId('card', '2026-09-01', source);
    const second = termsId('card', '2026-09-01', { documentId: 'doc_00000000000000a1|2' });
    const move = { key: 'move', kind: 'move_balance', balance: 'bal_00000000000000a1', to: 'card2', why: 'The statement names the new card.' };
    const take = { key: 'rm', kind: 'remove_terms', account: 'card', asOf: '2026-09-01', importId: imp, why: 'They are another card’s.' };
    beforeEach(async () => {
      const { store } = app.ctx;
      await store.setAccounts([acct('card', 'credit_card', { status: 'closed', closedOn: '2026-08-31' }), acct('card2', 'credit_card', { openedOn: '2026-09-01' })]);
      await store.addTransactions([{ id: 'tx_00000000000000a1', accountId: 'card2', date: '2026-09-10', amount: -30, currency: 'GBP', description: 'EXAMPLE SHOP', source: { importId: 'imp_20261002_090000_0c04' }, createdAt: stamp }], 'test: a payment');
      const bal = (id: string, accountId: string, date: string, balance: number, importId: string) => ({ id, accountId, date, balance, currency: 'GBP', kind: 'statement' as const, source: { importId }, createdAt: stamp });
      await store.addBalances([bal(move.balance, 'card', '2026-09-01', -120, imp), bal('bal_00000000000000a2', 'card2', '2026-10-01', -150, 'imp_20261002_090000_0c04')], 'test: balances');
    });
    const apply = async (changes: unknown[]) => {
      const res = await post(changes);
      expect(res.status).toBe(201);
      const { proposal } = (await res.json()) as ProposalView;
      expect((await req(`/api/proposals/${proposal.id}/apply`, { method: 'POST', headers: CSRF, body: '{}' })).status).toBe(200);
      expect(app.ctx.store.balances('card2').map((b) => b.id)).toContain(move.balance);
      return JSON.parse(await readFile(path.join(dir, 'data', app.ctx.store.proposals[0]!.path), 'utf8')) as { before: { terms?: Terms[] } };
    };

    it.each([
      ['the usual id', [usual]],
      ['a second id only', [second]],
      ['both ids', [usual, second]],
    ])('terms taken away first do not go with it: %s', async (_, ids) => {
      const { store } = app.ctx;
      await store.upsertRecords('terms', [{ id: second, accountId: 'card', asOf: '2026-09-01', limit: 9000, rates: [], source, createdAt: stamp }], 'test: a second record');
      await store.removeRecords('terms', [usual, second].filter((id) => !ids.includes(id)), 'test: only those');
      const { before } = await apply([take, move]);
      expect(store.terms('card')).toEqual([]);
      expect(store.terms('card2')).toEqual([]);
      expect(before.terms?.map((t) => t.id).sort()).toEqual([...ids].sort());
    });

    it('terms set first are the ones that go with it, and the old ones are kept in before.terms', async () => {
      const { store } = app.ctx;
      const { before } = await apply([change(), move]);
      expect(store.terms('card')).toEqual([]);
      expect(store.terms('card2')).toMatchObject([{ id: termsId('card2', '2026-09-01', source), limit: 10000, minimumPayment: 5, rates: [{ label: 'Promotional purchases' }, { label: 'Standard purchases' }] }]);
      expect(before.terms).toMatchObject([{ id: usual, accountId: 'card', rates: [{ rate: 24.9 }] }]);
      expect(before.terms).toHaveLength(1);
    });

    describe('and then taken away there', () => {
      const takeThere = { ...take, account: 'card2' };
      const first = { rates: [{ applies: 'purchases', rate: 24.9 }], limit: 10000 };
      const both = { ...first, also: [{ rates: [], limit: 9000 }], fileName: 'Statement_Sep_2026.pdf' };
      const propose = async (changes: unknown[]) => {
        const res = await post(changes);
        expect(res.status).toBe(201);
        return (await res.json()) as ProposalView;
      };
      const read = async (id: string) => (await (await req(`/api/proposals/${id}`)).json()) as ProposalView;
      const decide = async (id: string, action: string, body: unknown = {}) => {
        expect((await req(`/api/proposals/${id}/${action}`, { method: 'POST', headers: CSRF, body: JSON.stringify(body) })).status).toBe(200);
        return read(id);
      };
      beforeEach(async () => {
        await app.ctx.store.upsertRecords('terms', [{ id: second, accountId: 'card', asOf: '2026-09-01', limit: 9000, rates: [], source, createdAt: stamp }], 'test: a second record');
      });

      it('every record is shown while it waits, and still is once applied', async () => {
        const { store } = app.ctx;
        const view = await propose([move, takeThere]);
        expect(view.removedTerms).toEqual({ rm: both });
        expect((await read(view.proposal.id)).removedTerms).toEqual({ rm: both });
        const applied = await decide(view.proposal.id, 'apply');
        expect(store.terms()).toEqual([]);
        expect(applied.proposal.applied).toEqual(['move', 'rm']);
        expect(applied.removedTerms).toEqual({ rm: both });
        // The same terms from a later document do not change what it says it took away.
        await store.upsertRecords('terms', [{ ...terms('card2', '2026-09-01', { limit: 9000 }, 'imp_20261101_090000_0d04'), createdAt: new Date(Date.now() + 60_000).toISOString() }], 'test: a later document');
        expect((await read(view.proposal.id)).removedTerms).toEqual({ rm: both });
      });

      it('dismissed, it still shows every record it would have taken away', async () => {
        const view = await propose([move, takeThere]);
        expect((await decide(view.proposal.id, 'dismiss')).removedTerms).toEqual({ rm: both });
      });

      it('left out of what was applied, it shows none', async () => {
        const left = await propose([move, takeThere]);
        expect(await decide(left.proposal.id, 'apply', { leaveOut: ['rm'] })).not.toHaveProperty('removedTerms');
        expect(app.ctx.store.terms('card2')).toHaveLength(2);
      });

      it('terms set before the move are the ones shown, not those they replaced', async () => {
        const set = change();
        const shown = { rm: { ...set.terms, fileName: 'Statement_Sep_2026.pdf' } };
        const view = await propose([set, move, takeThere]);
        expect(view.removedTerms).toEqual(shown);
        expect((await decide(view.proposal.id, 'apply')).removedTerms).toEqual(shown);
      });

      it('terms the account had from another document are not shown as taken away with them', async () => {
        const { store } = app.ctx;
        await store.upsertRecords('terms', [terms('card2', '2026-09-01', { limit: 9000 }, 'imp_20261002_090000_0c04')], 'test: the same limit');
        const shown = { rm: { ...first, fileName: 'Statement_Sep_2026.pdf' } };
        const view = await propose([move, takeThere]);
        expect(view.removedTerms).toEqual(shown);
        expect((await decide(view.proposal.id, 'apply')).removedTerms).toEqual(shown);
        expect(store.terms('card2')).toMatchObject([{ limit: 9000 }]);
      });

      describe('and the terms change after it is decided', () => {
        const shown = { rm: { ...first, fileName: 'Statement_Sep_2026.pdf' } };
        const recordFile = () => path.join(dir, 'data', app.ctx.store.proposals[0]!.path);
        const record = async () => JSON.parse(await readFile(recordFile(), 'utf8')) as Record<string, unknown>;
        /** Another record of the same document, account and day, kept at `createdAt`. */
        const addLater = (accountId: string, createdAt: string) =>
          app.ctx.store.upsertRecords('terms', [{ id: termsId(accountId, '2026-09-01', { documentId: 'doc_00000000000000a1|3' }), accountId, asOf: '2026-09-01', limit: 7777, rates: [], source, createdAt }], 'test: a later record');

        it('dismissed, it shows none added later and all it showed then', async () => {
          const { store } = app.ctx;
          const view = await propose([take]);
          const dismissed = await decide(view.proposal.id, 'dismiss');
          expect(dismissed.removedTerms).toEqual({ rm: both });
          await addLater('card', dismissed.proposal.decidedAt!);
          expect((await read(view.proposal.id)).removedTerms).toEqual({ rm: both });
          await store.removeRecords('terms', store.terms().map((t) => t.id), 'test: all gone');
          expect((await read(view.proposal.id)).removedTerms).toEqual({ rm: both });
        });

        it('applied, it shows none added in the same second', async () => {
          const view = await propose([move, takeThere]);
          const applied = await decide(view.proposal.id, 'apply');
          await addLater('card2', applied.proposal.decidedAt!);
          expect((await read(view.proposal.id)).removedTerms).toEqual({ rm: both });
        });

        it('applied, it shows the same once another document’s equal terms are deleted', async () => {
          const { store } = app.ctx;
          const other = terms('card2', '2026-09-01', { limit: 9000 }, 'imp_20261002_090000_0c04');
          await store.upsertRecords('terms', [other], 'test: the same limit');
          const view = await propose([move, takeThere]);
          expect((await decide(view.proposal.id, 'apply')).removedTerms).toEqual(shown);
          await store.removeRecords('terms', [other.id], 'test: deleted');
          expect((await read(view.proposal.id)).removedTerms).toEqual(shown);
        });

        it('closed as already done, it shows none that come back', async () => {
          const { store } = app.ctx;
          const view = await propose([take]);
          await store.removeRecords('terms', [usual, second], 'test: gone already');
          const closed = await decide(view.proposal.id, 'close');
          expect(closed.proposal.status).toBe('superseded');
          await addLater('card', closed.proposal.decidedAt!);
          expect(await read(view.proposal.id)).not.toHaveProperty('removedTerms');
          expect(await record()).toMatchObject({ removedTerms: {} });
        });

        it.each(['apply', 'dismiss'])('its record keeps what it showed, and one from before that was kept never shows your data as it is: %s', async (action) => {
          const view = await propose([move, takeThere]);
          const decided = await decide(view.proposal.id, action);
          const { fileName: _f, ...kept } = both;
          const { removedTerms, ...older } = await record();
          expect(removedTerms).toEqual({ rm: kept });
          await writeFile(recordFile(), JSON.stringify(older));
          await addLater(action === 'apply' ? 'card2' : 'card', decided.proposal.decidedAt!);
          const again = await read(view.proposal.id);
          // Applied, `before.terms` still says; dismissed, nothing does.
          if (action === 'apply') expect(again.removedTerms).toEqual({ rm: both });
          else expect(again).not.toHaveProperty('removedTerms');
        });
      });
    });
  });

  it('a write that fails loses no record: applied again, before.terms still has each as it was', async () => {
    const { store } = app.ctx;
    const source = { importId: imp, documentId: 'doc_00000000000000a1' };
    await store.upsertRecords('terms', [{ id: termsId('card', '2026-09-01', { documentId: 'doc_00000000000000a1|2' }), accountId: 'card', asOf: '2026-09-01', limit: 9000, rates: [], source, createdAt: stamp }], 'test: a second record');
    const was = store.terms('card');
    const { proposal } = (await (await post([change()])).json()) as ProposalView;
    const apply = () => req(`/api/proposals/${proposal.id}/apply`, { method: 'POST', headers: CSRF, body: '{}' });
    // The write that would hold the new terms fails; any before it goes through.
    const write = fsutil.atomicWrite;
    const spy = vi.spyOn(fsutil, 'atomicWrite').mockImplementation(async (file, content, mode) => {
      if (path.basename(file) === 'terms.jsonl' && String(content).includes('Promotional purchases')) throw new Error('disk full');
      await write(file, content, mode);
    });
    try {
      expect((await apply()).status).toBe(500);
      expect(spy.mock.calls.some(([file]) => path.basename(file) === 'terms.jsonl')).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(store.terms('card')).toEqual(was);
    expect((await apply()).status).toBe(200);
    expect(store.terms('card')).toMatchObject([{ limit: 10000, minimumPayment: 5 }]);
    const { before } = JSON.parse(await readFile(path.join(dir, 'data', store.proposals[0]!.path), 'utf8')) as { before: { terms: Terms[] } };
    expect(before.terms.map((t) => t.limit).sort()).toEqual([10000, 9000]);
  });
});

describe('an agent takes away terms read into the wrong account', () => {
  let app: App;
  let dir: string;
  let agent: string;
  const imp = 'imp_20261002_090000_0b02';
  const source = { importId: imp, documentId: 'doc_00000000000000b2' };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-remove-terms-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false });
    const { store } = app.ctx;
    await store.setAccounts([acct('fixed', 'savings', { status: 'closed', openedOn: '2023-09-14', closedOn: '2025-09-12' }), acct('easy', 'savings', { openedOn: '2025-09-13', continues: { accountId: 'fixed', from: '2025-09-13' } })]);
    await store.saveImport({ id: imp, status: 'committed', createdAt: stamp, updatedAt: stamp, committedAt: stamp, origin: 'upload', document: { id: source.documentId, sha256: 'cd'.repeat(32), fileName: 'Statement.pdf', mediaType: 'application/pdf', size: 1 }, extraction: { warnings: [] } } as unknown as ImportRecord, 'test: import');
    // The statement prints the easy-access rate as at its end; split at the link, the fixed rate took it too.
    const rate = [{ applies: 'interest' as const, rate: 2.25, label: 'Interest Rate' }];
    await store.upsertRecords(
      'terms',
      [
        { id: termsId('fixed', '2024-09-13', source), accountId: 'fixed', asOf: '2024-09-13', rates: rate, source, createdAt: stamp },
        { id: termsId('easy', '2026-10-01', source), accountId: 'easy', asOf: '2026-10-01', rates: rate, source, createdAt: stamp },
      ],
      'test: terms',
    );
    agent = `Bearer ${(await app.ctx.tokens.create({ name: 'Test agent', scopes: ['records'], days: 1 })).token}`;
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const req = (p: string, init: RequestInit = {}) => app.app.request(`http://localhost${p}`, { ...init, headers: { host: 'localhost', ...(init.headers ?? {}) } });
  const CSRF = { 'x-finance-csrf': '1', 'content-type': 'application/json' };
  const change = (extra: Record<string, unknown> = {}) => ({ key: 'rm', kind: 'remove_terms', why: 'The statement prints 2.25%, the easy-access rate as at its end; the fixed rate paid 6% for its whole term.', account: 'fixed', asOf: '2024-09-13', importId: imp, ...extra });
  const post = (changes: unknown[]) => req('/api/proposals', { method: 'POST', headers: { ...CSRF, authorization: agent }, body: JSON.stringify({ title: 'The fixed rate’s terms', summary: 'From a split statement.', provenance: { model: 'test-model' }, changes }) });

  it('they go; the proposal shows them before and after, and keeps them in before.terms', async () => {
    const res = await post([change()]);
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.changes[0]).not.toHaveProperty('problem');
    expect(view.removedTerms?.rm).toEqual({ rates: [{ applies: 'interest', rate: 2.25, label: 'Interest Rate' }], fileName: 'Statement.pdf' });
    expect((await req(`/api/proposals/${view.proposal.id}/apply`, { method: 'POST', headers: CSRF, body: '{}' })).status).toBe(200);
    expect(app.ctx.store.terms('fixed')).toEqual([]);
    expect(app.ctx.store.terms('easy')).toHaveLength(1);
    // Decided, it still shows what it took away.
    const decided = (await (await req(`/api/proposals/${view.proposal.id}`)).json()) as ProposalView;
    expect(decided.removedTerms?.rm?.rates[0]?.rate).toBe(2.25);
    // Again: gone already. Not from a document of yours, nor of an account in your data.
    const problems = async (c: Record<string, unknown>) => ((await (await post([c])).json()) as { problems: { problem: string }[] }).problems[0]!.problem;
    expect(await problems(change())).toBe('Your data already says this: leave the change out.');
    expect(await problems(change({ importId: 'imp_20260101_090000_ffff' }))).toMatch(/is not one of your documents/);
    expect(await problems(change({ account: 'gone' }))).toMatch(/is not in your data/);
  });

  it('every record the document gave for that day goes at once, and none is left when they are said to be gone', async () => {
    const { store } = app.ctx;
    await store.upsertRecords('terms', [{ id: termsId('fixed', '2024-09-13', { documentId: `${source.documentId}|2` }), accountId: 'fixed', asOf: '2024-09-13', limit: 500, rates: [], source, createdAt: stamp }], 'test: a second record');
    const view = (await (await post([change()])).json()) as ProposalView;
    const both = { rates: [{ applies: 'interest', rate: 2.25, label: 'Interest Rate' }], also: [{ rates: [], limit: 500 }], fileName: 'Statement.pdf' };
    expect((await req(`/api/proposals/${view.proposal.id}/apply`, { method: 'POST', headers: CSRF, body: '{}' })).status).toBe(200);
    expect(store.terms('fixed')).toEqual([]);
    expect(store.terms('easy')).toHaveLength(1);
    // It shows both, and still does once decided; asked for again, there is nothing left to take away.
    expect(view.removedTerms?.rm).toEqual(both);
    expect(((await (await req(`/api/proposals/${view.proposal.id}`)).json()) as ProposalView).removedTerms?.rm).toEqual(both);
    expect((await post([change()])).status).toBe(422);
  });

  it('left out of an applied proposal, they are not shown as taken away; dismissed, they are still shown as they are', async () => {
    const { store } = app.ctx;
    const other = change({ key: 'other', account: 'easy', asOf: '2026-10-01' });
    const decide = async (changes: unknown[], action: string, body: unknown) => {
      const res = await post(changes);
      expect(res.status).toBe(201);
      const { proposal } = (await res.json()) as ProposalView;
      expect((await req(`/api/proposals/${proposal.id}/${action}`, { method: 'POST', headers: CSRF, body: JSON.stringify(body) })).status).toBe(200);
      return (await (await req(`/api/proposals/${proposal.id}`)).json()) as ProposalView;
    };
    const shown = { rates: [{ applies: 'interest', rate: 2.25, label: 'Interest Rate' }], fileName: 'Statement.pdf' };
    const dismissed = await decide([change()], 'dismiss', {});
    expect(dismissed.proposal.status).toBe('dismissed');
    expect(dismissed.removedTerms).toEqual({ rm: shown });
    const applied = await decide([change(), other], 'apply', { leaveOut: ['rm'] });
    expect(applied.proposal).toMatchObject({ status: 'applied', applied: ['other'] });
    expect(store.terms('fixed')).toHaveLength(1);
    expect(applied.removedTerms).toEqual({ other: shown });
  });
});
