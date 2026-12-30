// Split transactions and receipts: lines that must add up, reports that count the lines, receipts
// kept by id and read only when that is turned on (never really read here: the reader is a fake).
// All data here is invented.

import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { CLAUDE_TASKS } from './claude-tasks';
import { categoryLines, flows } from '../src/server/analytics/cashflow';
import { loadConfig } from '../src/server/config';
import { readCsvRows } from '../src/server/ingest/csv';
import { transactionId } from '../src/server/ids';
import { attachReceipt, detachReceipt, readReceipt } from '../src/server/receipts';
import { toMinor } from '../src/shared/money';
import { proposedSplit } from '../src/shared/splits';
import { ReceiptSchema, TransactionSchema, type Receipt, type Transaction } from '../src/shared/schema';

const CSRF = { 'x-finance-csrf': '1' };
const stamp = '2026-01-01T00:00:00+00:00';
const shopId = transactionId('current', '2026-09-12', -60, 'TESCO STORES', 0);
const transferId = transactionId('current', '2026-09-13', -100, 'TO SAVINGS', 0);

let app: App;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-splits-'));
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  app = await createApp(config, { version: 'test', env: {}, inbox: false });
  await app.ctx.store.setSettings({ ...app.ctx.store.settings, models: CLAUDE_TASKS });
  const { store } = app.ctx;
  await store.setAccounts([{ id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
  const rows: Transaction[] = [
    { id: shopId, accountId: 'current', date: '2026-09-12', amount: -60, currency: 'GBP', description: 'TESCO STORES', category: 'groceries', source: {} },
    { id: transferId, accountId: 'current', date: '2026-09-13', amount: -100, currency: 'GBP', description: 'TO SAVINGS', category: 'savings-transfer', transferGroup: 'tg_1', source: {} },
  ];
  await store.addTransactions(rows, 'test');
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});
const req = (p: string, init: RequestInit = {}) => app.app.request(`http://127.0.0.1${p}`, { ...init, headers: { host: '127.0.0.1', ...(init.headers ?? {}) } });
const patch = (id: string, body: unknown) => req(`/api/transactions/${id}`, { method: 'PATCH', headers: { ...CSRF, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('splitting a payment', () => {
  it('lines must add up to the payment, signed like it, in spending or income categories', async () => {
    const bad = async (splits: unknown) => ((await (await patch(shopId, { splits })).json()) as { error: string }).error;
    expect(await bad([{ category: 'groceries', amount: -40 }, { category: 'home-garden', amount: -10 }])).toBe('The lines add up to -50.00, not -60.00.');
    expect(await bad([{ category: 'groceries', amount: -70 }, { category: 'home-garden', amount: 10 }])).toBe('Each line has an amount, signed like the payment.');
    expect(await bad([{ category: 'groceries', amount: -50 }, { category: 'savings-transfer', amount: -10 }])).toBe('"To/from savings" is not a spending or income category.');
    expect(((await (await patch(transferId, { splits: [{ category: 'groceries', amount: -50 }, { category: 'gifts', amount: -50 }] })).json()) as { error: string }).error).toBe('A transfer between your accounts cannot be split.');
    expect((await patch(shopId, { splits: [{ category: 'groceries', amount: -45 }, { category: 'home-garden', amount: -15, note: 'bin bags' }] })).status).toBe(200);
  });

  it('spending counts the lines; the list finds it under each line’s category', async () => {
    await patch(shopId, { splits: [{ category: 'groceries', amount: -45 }, { category: 'home-garden', amount: -15 }] });
    const spent = flows(app.ctx.store, '2026-09-01', '2026-09-30').map((f) => [f.t.category, f.minor]);
    expect(spent).toEqual([
      ['groceries', 4500],
      ['home-garden', 1500],
    ]);
    const list = (await (await req('/api/transactions?categories=home-garden&period=custom&from=2026-09-01&to=2026-09-30')).json()) as { total: number };
    expect(list.total).toBe(1);
  });

  it('exports each category amount once when a split matches the filter', async () => {
    const splits = [{ category: 'groceries', amount: -45 }, { category: 'home-garden', amount: -15, note: 'pots, compost' }];
    expect((await patch(shopId, { splits })).status).toBe(200);
    const csv = await (await req('/api/transactions/export.csv?categories=home-garden')).text();
    const [, ...rows] = readCsvRows(csv).rows;
    expect(rows.map((r) => [r[2], r[6], r[10]])).toEqual([
      ['-45.00', 'Groceries', shopId],
      ['-15.00', 'Home & garden', shopId],
    ]);
    expect(rows[1]![8]).toContain('pots, compost');
  });

  it('a corrected amount the lines no longer add up to takes the split away; a shortfall stays in the category', async () => {
    await patch(shopId, { splits: [{ category: 'groceries', amount: -45 }, { category: 'home-garden', amount: -15 }] });
    const fixed = (await (await patch(shopId, { amount: -62, correctionNote: 'misread' })).json()) as Transaction;
    expect(fixed.splits).toBeUndefined();
    // Written by hand, lines short of the amount leave the rest in the transaction's own category.
    const t = { ...fixed, splits: [{ category: 'groceries', amount: -40 }, { category: 'home-garden', amount: -12 }] };
    expect(categoryLines(t, { account: () => undefined, company: () => undefined }).map((l) => [l.category, l.amount])).toEqual([
      ['groceries', -40],
      ['home-garden', -12],
      ['groceries', -10],
    ]);
  });
});

describe('a split proposed from a receipt', () => {
  const reading = (lines: [number, string | null][]) => ({ lines: lines.map(([amount, category]) => ({ description: 'EXAMPLE', amount, category })) }) as NonNullable<Receipt['reading']>;

  it('takes a discount in a category of its own off the others, so that it can be saved', async () => {
    await patch(shopId, { category: 'shopping' });
    const t = app.ctx.store.transaction(shopId)!;
    const lines = proposedSplit(t, reading([[-50, 'groceries'], [-20, 'home-garden'], [10, null]]));
    expect((await patch(shopId, { splits: lines })).status).toBe(200);
    // £10 off £70: £7.14 of it off the £50, and £2.86 off the £20.
    expect(lines).toEqual([{ category: 'groceries', amount: -42.86 }, { category: 'home-garden', amount: -17.14 }]);
  });

  it('takes what a voucher paid off the lines too, when the payment came to less than they do', () => {
    expect(proposedSplit({ amount: -45, category: 'shopping' }, reading([[-40, 'groceries'], [-20, 'home-garden']]))).toEqual([{ category: 'groceries', amount: -30 }, { category: 'home-garden', amount: -15 }]);
  });

  it.each<[string, [number, string | null][], number]>([
    ['one category left once a discount is off', [[-50, 'groceries'], [5, null]], -45],
    ['three equal lines discounted to a penny', [[-1, 'groceries'], [-1, 'home-garden'], [-1, 'gifts'], [2.99, null]], -0.01],
    ['nothing left to pay', [[-50, 'groceries'], [-20, 'home-garden'], [70, null]], 0],
    ['more categories than a split has lines', Array.from({ length: 31 }, (_, i) => [-1, `example-${i}`] as [number, string]), -31],
  ])('proposes nothing that could not be saved: %s', (_, lines, amount) => {
    expect(proposedSplit({ amount, category: 'shopping' }, reading(lines))).toEqual([]);
  });

  it.each<[string, [number, string | null][], number]>([
    ['two lines that add up to more than can be counted', [[-100_000_000_000_000, 'groceries'], [-100_000_000_000_000, 'home-garden']], -2],
    ['a line that is more than can be counted', [[-1e300, 'groceries'], [-1, 'home-garden']], -2],
  ])('proposes nothing, and does not fail, for amounts too big to add up: %s', (_, lines, amount) => {
    const read = reading(lines);
    expect(ReceiptSchema.shape.reading.unwrap().shape.lines.safeParse(read.lines).success).toBe(true);
    expect(proposedSplit({ amount, category: 'shopping' }, read)).toEqual([]);
  });

  it('proposes nothing when a line could not hold its share to the penny', () => {
    const lines = reading([[-0.01, 'groceries']]);
    expect(proposedSplit({ amount: -80_000_000_000_000, category: 'shopping' }, lines)).toEqual([]);
    // One that holds it to the penny, but is not what an amount may be.
    expect(proposedSplit({ amount: -40_000_000_000_000.06, category: 'shopping' }, lines)).toEqual([]);
    expect(proposedSplit({ amount: -8_000_000_000_000, category: 'shopping' }, lines)).toEqual([{ category: 'groceries', amount: -0.01 }, { category: 'shopping', amount: -7_999_999_999_999.99 }]);
  });

  it('proposes nothing when a category could not be saved on a line', () => {
    const propose = (category: string, own = 'shopping') => proposedSplit({ amount: -60, category: own }, reading([[-40, category], [-20, null]]));
    for (const lines of [propose('x'.repeat(65)), propose(''), propose('groceries', 'x'.repeat(65))]) expect(lines).toEqual([]);
    const longest = propose('x'.repeat(64));
    expect(longest).toHaveLength(2);
    expect(TransactionSchema.shape.splits.safeParse(longest).success).toBe(true);
  });

  it('proposes as many lines as a split may have', () => {
    const lines = Array.from({ length: 30 }, (_, i) => [-1, `example-${i}`] as [number, string]);
    const out = proposedSplit({ amount: -30, category: 'shopping' }, reading(lines));
    expect(out).toHaveLength(30);
    expect(TransactionSchema.shape.splits.safeParse(out).success).toBe(true);
  });

  it('always fits a split, adds up to the payment and is signed like it, or is nothing', () => {
    const line = fc.tuple(fc.integer({ min: -5_000, max: 5_000 }).map((p) => p / 100), fc.constantFrom('groceries', 'home-garden', 'gifts', null));
    fc.assert(
      fc.property(fc.array(line, { maxLength: 8 }), fc.integer({ min: 1, max: 20_000 }), fc.constantFrom(-1, 1), (lines, pence, sign) => {
        const out = proposedSplit({ amount: (sign * pence) / 100, category: 'shopping' }, reading(lines));
        if (!out.length) return;
        expect(TransactionSchema.shape.splits.safeParse(out).success).toBe(true);
        expect(out.reduce((s, l) => s + toMinor(l.amount), 0)).toBe(sign * pence);
        for (const l of out) expect(Math.sign(l.amount)).toBe(sign);
      }),
    );
  });
});

describe('receipts', () => {
  const attach = async (name = 'receipt.png', bytes = Buffer.from('a receipt image')) => {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/png' }), name);
    return req(`/api/transactions/${shopId}/receipts`, { method: 'POST', headers: CSRF, body: form });
  };

  it('are kept with your documents, served by id, once per file; not read while reading is off', async () => {
    const res = await attach();
    expect(res.status).toBe(201);
    const r = (await res.json()) as Receipt;
    expect(r).toMatchObject({ transactionId: shopId, status: 'attached', document: { fileName: 'receipt.png', mediaType: 'image/png' } });
    expect(r.reading).toBeUndefined();
    expect(r.document.path).toMatch(/^documents\/\d{4}\/\d{2}\/[0-9a-f]{12}-receipt\.png$/);
    expect(existsSync(app.ctx.store.documentAbsPath(r.document.path!))).toBe(true);
    const doc = await req(`/api/documents/${r.document.id}`);
    expect(doc.status).toBe(200);
    expect(Buffer.from(await doc.arrayBuffer()).toString()).toBe('a receipt image');
    expect(((await (await attach()).json()) as Receipt).id).toBe(r.id);
    expect(app.ctx.store.receipts).toHaveLength(1);
    const readOff = await req(`/api/receipts/${r.id}/read`, { method: 'POST', headers: CSRF });
    expect(readOff.status).toBe(409);
    expect(((await readOff.json()) as { error: string }).error).toBe('Reading receipts is off: turn it on in Settings → Models & import.');
  });

  it('only photos and PDFs', async () => {
    const form = new FormData();
    form.append('file', new Blob(['x'], { type: 'text/plain' }), 'notes.txt');
    expect((await req(`/api/transactions/${shopId}/receipts`, { method: 'POST', headers: CSRF, body: form })).status).toBe(415);
  });

  it('when reading is on: lines signed like the payment, unknown categories dropped, a split proposed that adds up', async () => {
    const r = (await (await attach()).json()) as Receipt;
    const { store, config } = app.ctx;
    await store.setSettings({ ...store.settings, extraction: { ...store.settings.extraction, readReceipts: true } });
    const read = await readReceipt(store, config, r.id, {
      bin: '/bin/false',
      sessions: app.ctx.sessions,
      reader: (opts) => {
        opts.transcript?.write({ type: 'result', subtype: 'success', total_cost_usd: 0.04 });
        // Only the receipt goes in the scratch directory, and only Read is allowed.
        expect(opts.tools).toEqual(['Read']);
        expect(opts.prompt).toMatch(/payment of £60\.00 on 2026-09-12/);
        return Promise.resolve({ model: 'claude-sonnet-5-5', durationMs: 1, costUsd: 0.04, output: { merchant: 'TESCO', date: '2026-09-12', total: 58.5, lines: [{ description: 'BANANAS', amount: 1.5, category: 'groceries' }, { description: 'BIN BAGS', amount: 12, category: 'home-garden' }, { description: 'MILK', amount: 45, category: 'not-a-category' }], notes: [] } });
      },
    });
    expect(read.status).toBe('read');
    expect(read.reading!.lines.map((l) => [l.amount, l.category])).toEqual([
      [-1.5, 'groceries'],
      [-12, 'home-garden'],
      [-45, null],
    ]);
    // The £1.50 receipt gap (the payment was £60) stays in the transaction's category.
    expect(proposedSplit(store.transaction(shopId)!, read.reading!)).toEqual([
      { category: 'groceries', amount: -48 },
      { category: 'home-garden', amount: -12 },
    ]);
    expect(store.transaction(shopId)!.splits).toBeUndefined();
    // The reading is a Claude session, its transcript beside the receipt in the work area.
    const [session] = app.ctx.sessions.list();
    expect(session).toMatchObject({ kind: 'receipt', receiptId: r.id, transactionId: shopId, status: 'succeeded', costUsd: 0.04, promptVersion: 'receipt-2' });
    expect(session!.transcript.path).toBe(path.join('receipts', r.id, `${session!.id}.jsonl`));
  });

  it('a reading that fails says why; taking a receipt off removes its file', async () => {
    const r = (await (await attach()).json()) as Receipt;
    const { store, config } = app.ctx;
    await store.setSettings({ ...store.settings, extraction: { ...store.settings.extraction, readReceipts: true } });
    const failed = await readReceipt(store, config, r.id, { bin: '/bin/false', reader: () => Promise.reject(new Error('Timed out after 600s')) });
    expect(failed).toMatchObject({ status: 'failed', error: 'Timed out after 600s' });
    const file = store.documentAbsPath(r.document.path!);
    expect((await req(`/api/receipts/${r.id}`, { method: 'DELETE', headers: CSRF })).status).toBe(200);
    expect(store.receipts).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  const reading = { model: 'example', durationMs: 1, output: { merchant: 'Example Shop', date: null, total: 60, lines: [{ description: 'EXAMPLE ITEM', amount: 60, category: 'groceries' }], notes: [] } };
  const attached = async () => {
    const r = (await (await attach()).json()) as Receipt;
    const { store } = app.ctx;
    await store.setSettings({ ...store.settings, extraction: { ...store.settings.extraction, readReceipts: true } });
    return r;
  };

  it.each([
    ['is read', () => Promise.resolve(reading)],
    ['cannot be read', () => Promise.reject(new Error('Timed out after 600s'))],
  ])('one taken off while it is read stays off when it %s', async (_, outcome) => {
    const r = await attached();
    const { store, config } = app.ctx;
    const read = readReceipt(store, config, r.id, {
      bin: '/bin/false',
      reader: async () => {
        expect((await req(`/api/receipts/${r.id}`, { method: 'DELETE', headers: CSRF })).status).toBe(200);
        return outcome();
      },
    });
    await expect(read).rejects.toMatchObject({ status: 404, message: 'The receipt was taken off while it was being read.' });
    expect(store.receipts).toEqual([]);
    expect((await req(`/api/documents/${r.document.id}`)).status).toBe(404);
  });

  it('one being taken off as its reading ends stays off', async () => {
    const r = await attached();
    const { store, config } = app.ctx;
    let removed: Promise<void> | undefined;
    const read = readReceipt(store, config, r.id, {
      bin: '/bin/false',
      reader: () => {
        removed = detachReceipt(store, r.id);
        return Promise.resolve(reading);
      },
    });
    await expect(read).rejects.toMatchObject({ status: 404 });
    await removed;
    expect(store.receipts).toEqual([]);
  });

  it('one whose file is gone from the disk says so, opened or read', async () => {
    const r = await attached();
    const { store, config } = app.ctx;
    rmSync(store.documentAbsPath(r.document.path!));
    const opened = await req(`/api/documents/${r.document.id}`);
    expect([opened.status, await opened.json()]).toEqual([404, { error: 'That document’s file is no longer there.' }]);
    const read = await readReceipt(store, config, r.id, { bin: '/bin/false', reader: () => Promise.resolve(reading) });
    expect(read).toMatchObject({ status: 'failed', error: 'Its file is no longer there.' });
    expect(store.receipts).toMatchObject([{ id: r.id, status: 'failed' }]);
  });

  it('one taken out of the data file stays out when its reading ends before the file is read again', async () => {
    const r = await attached();
    const { store, config } = app.ctx;
    let reloaded: Promise<void> | undefined;
    const read = readReceipt(store, config, r.id, {
      bin: '/bin/false',
      reader: async () => {
        await writeFile(store.abs('receipts.jsonl'), '');
        // As the watcher does: the change is seen, and the data is to be read again once nothing is being written.
        const seen = new Promise<void>((ok) => store.once('external', () => ok()));
        store['pendingPaths'].add('receipts.jsonl');
        reloaded = store['checkExternalChanges']();
        await seen;
        return reading;
      },
    });
    await expect(read).rejects.toMatchObject({ status: 404 });
    await reloaded;
    expect(store.receipts).toEqual([]);
  });

  it.each([
    ['is read', () => Promise.resolve(reading)],
    ['cannot be read', () => Promise.reject(new Error('Timed out after 600s'))],
  ])('one attached again keeps its own reading when the first one %s', async (_, outcome) => {
    const r = await attached();
    const { store, config } = app.ctx;
    const newer = { ...reading, output: { ...reading.output, merchant: 'Read again' } };
    const old = readReceipt(store, config, r.id, {
      bin: '/bin/false',
      reader: async () => {
        await detachReceipt(store, r.id);
        const again = await attachReceipt(store, shopId, { name: 'receipt.png', type: 'image/png', bytes: Buffer.from('a receipt image') });
        expect(again.id).toBe(r.id);
        await readReceipt(store, config, r.id, { bin: '/bin/false', reader: () => Promise.resolve(newer) });
        return outcome();
      },
    });
    await expect(old).rejects.toMatchObject({ status: 404 });
    expect(store.receipts).toMatchObject([{ id: r.id, status: 'read', reading: { merchant: 'Read again' } }]);
  });

  const other = (name = 'receipt.png') => attachReceipt(app.ctx.store, transferId, { name, type: 'image/png', bytes: Buffer.from('a receipt image') });
  const kept = (r: Receipt) => existsSync(app.ctx.store.documentAbsPath(r.document.path!));

  it('the same file on another payment is kept when the first is taken off as it is attached', async () => {
    const first = (await (await attach()).json()) as Receipt;
    const { store } = app.ctx;
    // The first goes, file and all, once the second is ready to be saved.
    const save = store.upsertRecords.bind(store);
    store.upsertRecords = (async (...args: Parameters<typeof save>) => {
      store.upsertRecords = save;
      await detachReceipt(store, first.id);
      return save(...args);
    });
    const second = await other();
    expect(store.receipts.map((r) => r.id)).toEqual([second.id]);
    const opened = await req(`/api/documents/${second.document.id}`);
    expect([opened.status, await opened.text()]).toEqual([200, 'a receipt image']);
  });

  it('attached and taken off all at once, each receipt left has its file, and no file is left without one', async () => {
    for (let i = 0; i < 5; i++) {
      const first = (await (await attach()).json()) as Receipt;
      const [second] = await Promise.all([other(), detachReceipt(app.ctx.store, first.id), attach('copy.png')]);
      expect(app.ctx.store.receipts.map((r) => [r.transactionId, kept(r)]).sort()).toEqual(app.ctx.store.receipts.map((r) => [r.transactionId, true]).sort());
      expect(kept(second)).toBe(true);
      const paths = app.ctx.store.receipts.map((r) => r.document.path!);
      for (const r of [...app.ctx.store.receipts]) await detachReceipt(app.ctx.store, r.id);
      expect([...paths, first.document.path!].map((p) => existsSync(app.ctx.store.documentAbsPath(p)))).toEqual([...paths, first.document.path!].map(() => false));
    }
  });

  it('the same file under two names: each goes with the last receipt that keeps it', async () => {
    const first = (await (await attach()).json()) as Receipt;
    const second = await other('till.png');
    expect(second.document.path).not.toBe(first.document.path);
    await detachReceipt(app.ctx.store, first.id);
    expect([kept(first), kept(second)]).toEqual([false, true]);
    await detachReceipt(app.ctx.store, second.id);
    expect([kept(first), kept(second)]).toEqual([false, false]);
  });

  it('the same file imported as a statement is kept when the receipt is taken off as it is committed', async () => {
    const csv = await readFile(path.join(import.meta.dirname, 'fixtures/starling.csv'));
    const { store } = app.ctx;
    const receipt = await attachReceipt(store, shopId, { name: 'starling.csv', type: 'image/png', bytes: csv });
    const save = store.saveImport.bind(store);
    store.saveImport = async (...args) => {
      store.saveImport = save;
      if (store.receipts.length) await detachReceipt(store, receipt.id);
      return save(...args);
    };
    const form = new FormData();
    form.append('file', new Blob([csv]), 'starling.csv');
    const up = (await (await req('/api/imports', { method: 'POST', headers: CSRF, body: form })).json()) as { results: { id: string }[] };
    const { id } = up.results[0]!;
    await vi.waitFor(async () => expect(((await (await req(`/api/imports/${id}`)).json()) as { status: string }).status).toBe('review'));
    expect((await req(`/api/imports/${id}/commit`, { method: 'POST', headers: CSRF })).status).toBe(200);
    const imported = store.imports.find((i) => i.id === id)!;
    expect(imported.documentPath).toBe(receipt.document.path);
    expect(store.receipts).toEqual([]);
    expect(existsSync(store.documentAbsPath(imported.documentPath!))).toBe(true);
  });
});
