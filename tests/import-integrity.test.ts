// Imports waiting for review, when more than one thing happens to them at once: readings that
// overlap, saves from an older copy, two commits, two uploads, a restart half way (docs/INGESTION.md,
// "Changes at the same time"). Nothing here reads a document with a model; all data is invented.

import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { findUnbalancedTransferGroups } from '../src/server/analytics/transfer-health';
import { hashPassword } from '../src/server/auth';
import { loadConfig } from '../src/server/config';
import { nowISO, sha256 } from '../src/server/fsutil';
import { documentId } from '../src/server/ids';
import { commitDraft } from '../src/server/ingest/commit';
import { restoreLegs } from '../src/server/ingest/links';
import { KeyedLock } from '../src/server/ingest/locks';
import { ImportConflict, ImportService, type ProcessOptions } from '../src/server/ingest/service';
import { WorkArea } from '../src/server/ingest/workarea';
import { ModelRegistry } from '../src/server/models/registry';
import { ModelRuntime } from '../src/server/models/runtime';
import { Store } from '../src/server/store';
import { defaultCategories } from '../src/shared/categories';
import { sectionChecks } from '../src/shared/review';
import { ExtractionSchema, type Account, type Company, type Draft, type Extraction, type ImportRecord, type Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });

const companyOf = (id: string): Company => ({ id, name: `Example ${id} Ltd`, holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp });

type Row = [date: string, amount: number, description: string];
interface Read extends Record<string, unknown> {
  rows?: Row[];
}
const reading = (accounts: Read[], extra: Record<string, unknown> = {}): Extraction =>
  ExtractionSchema.parse({ documentType: 'bank_statement', accounts: accounts.map(({ rows, ...a }) => ({ transactions: (rows ?? []).map(([date, amount, description]) => ({ date, amount, description })), ...a })), ...extra });

/** What the service's reader gives back, in place of a model's reading. */
const asRead = (extraction: Extraction, engine = 'claude-cli') => ({ result: { extraction, warnings: [], durationMs: 1 }, engine, engineVersion: 'test-1' });
type Reader = (record: ImportRecord, kind: string, bytes: Buffer, source: string, opts: ProcessOptions, signal: AbortSignal) => Promise<unknown>;
interface Insides {
  readDocument: Reader;
  schedule: (id: string, runId: string, opts?: ProcessOptions) => void;
  verifyReading: (record: ImportRecord, first: unknown, opts: unknown) => Promise<{ result: unknown }>;
}

/** A promise settled from outside, to hold a reading where a test wants it. */
function gate<T = void>() {
  let open!: (v: T) => void;
  const opened = new Promise<T>((r) => (open = r));
  return { open, opened };
}

/** Begin with `begin`, do `act` to what it gives, and check with `then`. */
async function inTurn<T>(begin: () => Promise<T>, act: (x: T) => Promise<void>, then: () => Promise<void>): Promise<void> {
  await act(await begin());
  await then();
}

async function until<T>(get: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1000; i++) {
    const v = get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out: ${what}`);
}

describe('imports waiting, when several things happen at once', () => {
  let dir: string;
  let store: Store;
  let work: WorkArea;
  let svc: ImportService;
  let n = 0;

  const service = () =>
    new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work, undefined, new ModelRuntime(new ModelRegistry()));
  const inside = (s: ImportService) => s as unknown as Insides;
  const start = async () => {
    svc = service();
    await svc.init();
    for (const r of svc.listPending()) if (r.status === 'review' && !r.draft) await svc.refreshDraft(r.id);
  };
  const png = (colour: string) => sharp({ create: { width: 40, height: 40, channels: 3, background: colour } }).png().toBuffer();
  /** An import waiting for review, in the work area, with its reading and no draft yet. */
  const waiting = async (raw: Extraction, hint?: string): Promise<string> => {
    const bytes = Buffer.from(`document ${++n}`);
    const id = `imp_20260920_120000_${String(n).padStart(4, '0')}`;
    const at = '2026-09-20T12:00:00+01:00';
    const record: ImportRecord = {
      id,
      status: 'review',
      createdAt: at,
      updatedAt: at,
      origin: 'upload',
      ...(hint ? { hintAccountId: hint } : {}),
      document: { id: documentId(sha256(bytes)), sha256: sha256(bytes), fileName: `statement-${n}.pdf`, mediaType: 'application/pdf', size: bytes.length },
      extraction: { engine: 'claude-cli', engineVersion: 'extract-6', warnings: [], raw },
    };
    await work.saveFile(record.document, bytes);
    await work.saveRecord(record);
    return id;
  };
  const of = (id: string) => svc.getPending(id)!;
  const rows = (id: string) => of(id).draft!.sections.flatMap((s) => s.transactions);
  const landed = (id: string) => until(() => (['review', 'failed'].includes(of(id)?.status) ? of(id) : undefined), `${id} read`);
  const tx = (id: string, accountId: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id, accountId, date: '2026-09-02', amount, currency: 'GBP', description: 'CREDIT', source: {}, createdAt: stamp, ...extra });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-integrity-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setCategories(defaultCategories());
    await store.setAccounts([acct('current', 'current'), acct('saver', 'savings'), acct('card', 'credit_card')]);
    work = new WorkArea(path.join(dir, 'work'));
    await work.init();
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('keeps a dollar statement out of a sterling account and lets the owner choose the dollar account', async () => {
    await store.upsertAccount(acct('dollars', 'current', { currency: 'USD' }));
    const id = await waiting(reading([{ currency: 'USD', accountType: 'current', closingBalance: 5000, balanceDate: '2026-09-02', rows: [['2026-09-02', 2000, 'Example payment']] }]), 'current');
    await start();
    const draft = structuredClone(of(id).draft!);
    const section = draft.sections[0]!;
    expect(section.currency).toBe('USD');
    expect(section.target).not.toEqual({ mode: 'existing', accountId: 'current' });
    section.target = { mode: 'existing', accountId: 'current' };
    await expect(svc.commit(id, draft)).rejects.toThrow(/USD.*GBP/);
    expect(store.transactions()).toEqual([]);
    expect(store.balances()).toEqual([]);
    expect(store.imports).toEqual([]);
    section.target = { mode: 'new', account: { id: 'wrong', name: 'Example account', currency: 'GBP', type: 'current' } };
    await expect(svc.commit(id, draft)).rejects.toThrow(/USD.*GBP/);
    expect(store.account('wrong')).toBeUndefined();
    section.target = { mode: 'existing', accountId: 'dollars' };
    await svc.commit(id, draft);
    expect(store.transactions('dollars')).toMatchObject([{ currency: 'USD', amount: 2000 }]);
    expect(store.balances('dollars')).toMatchObject([{ currency: 'USD', balance: 5000 }]);
  });

  describe('the work area', () => {
    it('joins nothing but an import’s id to a path', async () => {
      const victim = path.join(dir, 'victim.json');
      await writeFile(victim, '{}');
      for (const id of ['../../victim', '..', 'imp_', 'imp_../../victim', 'imp_a/b', 'imp_a\\b', 'imp_a\0', 'imp_a\n', '']) {
        await expect(work.removeReread(id), id).rejects.toMatchObject({ status: 404 });
        await expect(work.scratch(id, 'run_1'), id).rejects.toMatchObject({ status: 404 });
        await expect(work.clearScratch(id), id).rejects.toMatchObject({ status: 404 });
        await expect(work.saveReread({ importId: id, status: 'done', startedAt: stamp, sections: [], notes: [] }), id).rejects.toMatchObject({ status: 404 });
      }
      await expect(work.scratch('imp_20260920_120000_0001', '../../victim')).rejects.toMatchObject({ status: 404 });
      expect(() => work.filePath({ sha256: '../../victim', fileName: 'a.json' })).toThrow(/not available/);
      expect(await readFile(victim, 'utf8')).toBe('{}');
    });

    it('keeps the last of several saves of one import, however they overlap', async () => {
      const id = await waiting(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }]), 'current');
      const file = path.join(work.importsDir, `${id}.json`);
      const base = JSON.parse(await readFile(file, 'utf8')) as ImportRecord;
      for (let i = 0; i < 25; i++) {
        await Promise.all([0, 1, 2, 3].map((k) => work.saveRecord({ ...base, extraction: { ...base.extraction, detail: `v${k}` } })));
        expect((JSON.parse(await readFile(file, 'utf8')) as ImportRecord).extraction.detail).toBe('v3');
      }
      // Taken away while a save is under way, it stays away.
      const saving = work.saveRecord(base);
      await Promise.all([saving, work.remove(base, [])]);
      expect(await readdir(work.importsDir)).toEqual([]);
    });
  });

  it('a lock serves in turn, holds several keys without a deadlock, and is let go when what it holds fails', async () => {
    const lock = new KeyedLock();
    const said: string[] = [];
    const hold = gate();
    const first = lock.run('a', async () => {
      await hold.opened;
      said.push('a');
    });
    const both = lock.run(['b', 'a'], () => Promise.resolve(void said.push('b+a')));
    const other = lock.run(['a', 'b'], () => Promise.resolve(void said.push('a+b')));
    await lock.run('c', () => Promise.resolve(void said.push('c')));
    hold.open();
    await Promise.all([first, both, other]);
    expect(said).toEqual(['c', 'a', 'b+a', 'a+b']);
    await expect(lock.run('a', () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    await expect(lock.run('a', () => Promise.resolve(1))).resolves.toBe(1);
  });

  describe('changes made from an older copy', () => {
    it('are refused with the import as it is, and nothing of them is saved; with no revision they are taken as before', async () => {
      const id = await waiting(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }]), 'current');
      await start();
      const { revision, draft } = structuredClone(of(id));
      expect(revision).toBeGreaterThan(0);
      const named = (payee: string): Draft => ({ ...draft!, sections: draft!.sections.map((s) => ({ ...s, transactions: s.transactions.map((t) => ({ ...t, payee })) })) });
      const saved = await svc.updateDraft(id, named('First tab'), { revision });
      expect(saved.revision).toBe(revision! + 1);
      for (const change of [() => svc.updateDraft(id, named('Second tab'), { revision }), () => svc.commit(id, named('Second tab'), { revision }), () => svc.dismiss(id, { revision }), () => svc.setHint(id, 'saver', { revision }), () => svc.reprocess(id, { revision }), () => svc.discard(id, { revision })]) {
        await expect(change()).rejects.toMatchObject({ status: 409, code: 'stale', record: { id, revision: revision! + 1 } });
      }
      expect(rows(id)[0]!.payee).toBe('First tab');
      expect(store.transactions('current')).toEqual([]);
      // The terminal, and pages from before revisions, send none.
      await svc.updateDraft(id, named('No revision'));
      expect(rows(id)[0]!.payee).toBe('No revision');
      // What was kept while it waited is not part of what was imported.
      const done = await svc.commit(id, undefined, { revision: of(id).revision });
      expect(done).not.toHaveProperty('revision');
      expect(done).not.toHaveProperty('runId');
      expect(await store.readImport(id)).not.toHaveProperty('revision');
    });
  });

  describe('readings that overlap', () => {
    it('asked for again while it waits its turn, it is read once, the way last asked for', async () => {
      await start();
      const read: string[] = [];
      const hold = gate();
      inside(svc).readDocument = async (record, _k, _b, _s, opts) => {
        read.push(`${record.document.fileName} ${opts.engine ?? 'default'}`);
        await hold.opened;
        return asRead(reading([{ rows: [] }]));
      };
      for (let i = 0; i < store.settings.extraction.maxConcurrent; i++) await svc.create({ fileName: `busy-${i}.png`, bytes: await png(`#10${i}`), origin: 'upload' });
      const { record } = await svc.create({ fileName: 'c.png', bytes: await png('#300'), origin: 'upload' });
      await svc.reprocess(record!.id, { engine: 'ocr' });
      await svc.reprocess(record!.id, { engine: 'claude-cli' });
      hold.open();
      await landed(record!.id);
      expect(read.filter((r) => r.startsWith('c.png'))).toEqual(['c.png claude-cli']);
      // Asked for twice at once, with nothing in the way: once too.
      read.length = 0;
      await Promise.all([svc.reprocess(record!.id, { engine: 'claude-cli' }), svc.reprocess(record!.id, { engine: 'claude-cli' })]);
      await landed(record!.id);
      expect(read).toEqual(['c.png claude-cli']);
    });

    it('one stopped for another saves nothing, whenever it ends', async () => {
      await start();
      const slow = gate<Extraction>();
      const signals: AbortSignal[] = [];
      inside(svc).readDocument = async (_r, _k, _b, _s, opts, signal) => {
        signals.push(signal);
        return asRead(opts.engine === 'claude-cli' ? reading([{ rows: [['2026-09-02', -2, 'NEW READING']] }]) : await slow.opened, opts.engine);
      };
      const { record } = await svc.create({ fileName: 'a.png', bytes: await png('#123'), origin: 'upload', hintAccountId: 'current' });
      const { id } = record!;
      await until(() => signals.length, 'reading');
      await expect(svc.reprocess(id)).rejects.toThrow(/Already processing/);
      await svc.reprocess(id, { engine: 'claude-cli', interrupt: true });
      expect(signals[0]!.aborted).toBe(true);
      await landed(id);
      const { revision } = of(id);
      slow.open(reading([{ rows: [['2026-09-01', -1, 'OLD READING']] }]));
      await new Promise((r) => setTimeout(r, 20));
      expect(rows(id).map((t) => t.description)).toEqual(['NEW READING']);
      expect(of(id).revision).toBe(revision);
      // The reading that is the import's can still be stopped: the old one's end did not lose it.
      expect(signals[1]!.aborted).toBe(false);
    });

    it('one cut short by a restart is read again as you asked for it to be', async () => {
      const id = await waiting(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }]), 'saver');
      await start();
      inside(svc).schedule = () => undefined; // the app stops before it is read
      await svc.reprocess(id, { engine: 'inference', model: 'vision-extract', effort: 'low', thinking: true });
      svc = service();
      const asked: ProcessOptions[] = [];
      let into: string | undefined;
      inside(svc).readDocument = (record, _k, _b, _s, opts) => {
        asked.push(opts);
        into = record.hintAccountId;
        return Promise.resolve(asRead(reading([{ rows: [] }])));
      };
      await svc.init();
      await landed(id);
      expect(asked).toEqual([expect.objectContaining({ engine: 'inference', model: 'vision-extract', effort: 'low', thinking: true })]);
      expect(into).toBe('saver');
      // Those choices reach the model that reads it.
      expect((await svc.readChoices(asked[0]!)).read).toMatchObject({ engine: 'inference', model: 'vision-extract', thinking: true });
      expect((await svc.readChoices({ engine: 'claude-cli', effort: 'low' })).read).toMatchObject({ engine: 'claude-cli', effort: 'low' });
    });

    it('one begun when the app stopped is not begun again by itself; one still waiting its turn is', async () => {
      const png1 = await png('#111');
      const png2 = await png('#222');
      await start();
      inside(svc).schedule = () => undefined;
      const [begun, queued] = [await svc.create({ fileName: 'begun.png', bytes: png1, origin: 'upload' }), await svc.create({ fileName: 'queued.png', bytes: png2, origin: 'upload' })].map((r) => r.record!.id) as [string, string];
      await work.saveRecord({ ...of(begun), status: 'processing', extraction: { warnings: [], startedAt: nowISO(), waiting: { since: nowISO(), reason: 'busy' } }, readOptions: { engine: 'claude-cli' } });
      for (let restart = 0; restart < 2; restart++) {
        svc = service();
        const read: string[] = [];
        inside(svc).readDocument = (record) => {
          read.push(record.document.fileName);
          return Promise.resolve(asRead(reading([{ rows: [] }])));
        };
        await svc.init();
        await landed(queued);
        expect(read).toEqual(restart ? [] : ['queued.png']);
        expect(of(begun)).toMatchObject({ status: 'failed', extraction: { error: 'Interrupted while reading when the server stopped — click Read again to retry.' }, readOptions: { engine: 'claude-cli' } });
        expect(of(begun).extraction).not.toHaveProperty('waiting');
      }
      // Read again, by you, it is.
      await svc.reprocess(begun);
      expect((await landed(begun)).status).toBe('review');
    });

    it('one that cannot be written down fails, or is as it was, and can be asked for again', async () => {
      const id = await waiting(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }]), 'current');
      await start();
      const save = work.saveRecord.bind(work);
      const full = () => Promise.reject(Object.assign(new Error("ENOSPC: no space left on device, write '/x'"), { code: 'ENOSPC', syscall: 'write' }));
      inside(svc).readDocument = () => Promise.resolve(asRead(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }])));
      // Asked for: nothing about it changed.
      const before = structuredClone(of(id));
      work.saveRecord = full;
      await expect(svc.reprocess(id)).rejects.toThrow(/ENOSPC/);
      expect(of(id)).toEqual(before);
      // Your changes: refused by the disk, they can be sent again as they were.
      await expect(svc.updateDraft(id, before.draft!, { revision: before.revision })).rejects.toThrow(/ENOSPC/);
      expect(of(id).revision).toBe(before.revision);
      // Begun: it failed, and says so.
      work.saveRecord = (record) => (record.status === 'processing' ? full() : save(record));
      await svc.updateDraft(id, before.draft!, { revision: before.revision });
      await svc.reprocess(id);
      expect(await landed(id)).toMatchObject({ status: 'failed', extraction: { error: 'ENOSPC: no space left on device' } });
      // Uploaded: it is not left in the queue with nothing to read it.
      work.saveRecord = full;
      await expect(svc.create({ fileName: 'x.png', bytes: await png('#333'), origin: 'upload' })).rejects.toThrow(/ENOSPC/);
      expect(svc.listPending().map((r) => r.id)).toEqual([id]);
      expect(await readdir(work.filesDir)).toHaveLength(1);
      work.saveRecord = save;
      await svc.reprocess(id);
      expect((await landed(id)).status).toBe('review');
    });

    it('discarded while a second reading checks it, it stays discarded, and discarding waits for no model', async () => {
      await start();
      const second = gate();
      inside(svc).readDocument = async (record, _k, _b, _s, _o, signal) => {
        const choice = { engine: 'inference', model: 'vision-extract', thinking: false, effort: 'high', fallback: false, claudeFor: [] };
        const first = { ...asRead(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }])).result, engine: 'inference' };
        const verified = await inside(svc).verifyReading(record, first, {
          read: choice,
          check: { ...choice, thinking: true },
          signal,
          readWith: () =>
            new Promise((_done, fail) => {
              second.open();
              signal.addEventListener('abort', () => fail(new Error('Cancelled')));
            }),
        });
        return { ...asRead(reading([])), result: verified.result, verified };
      };
      const updates: string[] = [];
      svc.on('update', (r: ImportRecord) => updates.push(r.status));
      const { record } = await svc.create({ fileName: 'shot.png', bytes: await png('#fff'), origin: 'upload' });
      await second.opened;
      await svc.discard(record!.id);
      await new Promise((r) => setTimeout(r, 30));
      expect(svc.listPending()).toEqual([]);
      expect(updates.at(-1)).toBe('discarded');
      for (const d of [work.importsDir, work.filesDir, work.extractDir]) expect(await readdir(d)).toEqual([]);
    });

    it('a second reading that is stopped is not passed off as one that failed', async () => {
      const id = await waiting(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }]), 'current');
      await start();
      const choice = { engine: 'claude-cli', model: 'claude-sonnet-5-5', fallback: false, claudeFor: [] };
      const first = asRead(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }])).result;
      const verify = (signal: AbortSignal | undefined, err: Error) => inside(svc).verifyReading(of(id), first, { read: choice, check: choice, signal, readWith: () => Promise.reject(err) });
      await expect(verify(AbortSignal.abort(), new Error('Cancelled'))).rejects.toThrow('Cancelled');
      await expect(verify(undefined, new DOMException('Stopped', 'AbortError'))).rejects.toThrow('Stopped');
      // One that failed leaves the first reading, unchecked.
      await expect(verify(new AbortController().signal, new Error('It is down'))).resolves.toMatchObject({ verification: { kept: 'first', error: 'It is down' } });
    });
  });

  describe('one file uploaded twice', () => {
    it('at once, it is one import', async () => {
      await start();
      inside(svc).schedule = () => undefined;
      const bytes = await png('#0f0');
      const made = await Promise.all([svc.create({ fileName: 'x.png', bytes, origin: 'upload' }), svc.create({ fileName: 'x.png', bytes, origin: 'inbox' }), svc.create({ fileName: 'x.png', bytes, origin: 'upload', force: true })]);
      expect(made.filter((r) => r.record)).toHaveLength(1);
      expect(svc.listPending()).toHaveLength(1);
      expect(made[1].duplicateOf?.id).toBe(made[0].record!.id);
    });

    it('while the first is being discarded, or put away once committed, keeps its file', async () => {
      const bytes = Buffer.from('document again');
      const upload = () => svc.create({ fileName: 'again.png', bytes: again, origin: 'upload', force: true });
      const again = Buffer.concat([await png('#0a0'), bytes]);
      await start();
      inside(svc).readDocument = () => Promise.resolve(asRead(reading([{ rows: [['2026-09-01', -5, 'SHOP']] }])));
      const clear = work.clearScratch.bind(work);
      for (const away of [(id: string) => svc.discard(id), (id: string) => svc.commit(id, { ...of(id).draft!, sections: [svc.redraftSection({ ...of(id).draft!.sections[0]!, target: { mode: 'existing', accountId: 'current' } }, id)] })]) {
        const { record } = await upload();
        await landed(record!.id);
        // Held between taking its record away and its file.
        const [reached, hold] = [gate(), gate()];
        work.clearScratch = async (id, run) => {
          if (id === record!.id && !run) {
            reached.open();
            await hold.opened;
          }
          return clear(id, run);
        };
        const going = away(record!.id);
        await reached.opened;
        const second = upload();
        await new Promise((r) => setTimeout(r, 30));
        hold.open();
        await going;
        const made = (await second).record!;
        work.clearScratch = clear;
        expect((await stat(work.filePath(made.document))).size).toBe(again.length);
        expect((await landed(made.id)).status).toBe('review');
        await svc.discard(made.id);
        expect(await readdir(work.filesDir)).toEqual([]);
      }
    });

    it('onto an account the second time, it goes to that account, and what you changed on it stays', async () => {
      await start();
      inside(svc).readDocument = () => Promise.resolve(asRead(reading([{ rows: [['2026-09-01', -5, 'SHOP']], closingBalance: 95 }])));
      const bytes = await png('#0ff');
      const { record } = await svc.create({ fileName: 'x.png', bytes, origin: 'upload' });
      const { id } = record!;
      await landed(id);
      const target = () => of(id).draft!.sections[0]!.target;
      expect(target()).toEqual({ mode: 'skip' });
      const again = (hintAccountId?: string) => svc.create({ fileName: 'x.png', bytes, origin: 'upload', ...(hintAccountId ? { hintAccountId } : {}) });
      expect(await again('current')).toMatchObject({ duplicateOf: { id }, pinnedTo: 'current' });
      expect(target()).toEqual({ mode: 'existing', accountId: 'current' });
      expect(of(id).draftEditedAt).toBeUndefined();
      // Again onto the same one, or onto none, changes nothing.
      const { revision } = of(id);
      expect(await again('current')).not.toHaveProperty('pinnedTo');
      expect(await again()).not.toHaveProperty('pinnedTo');
      expect(of(id).revision).toBe(revision);
      // Changed by you: moved, with your changes.
      const { draft } = of(id);
      await svc.updateDraft(id, { ...draft!, sections: draft!.sections.map((s) => ({ ...s, transactions: s.transactions.map((t) => ({ ...t, category: 'groceries', categorisedBy: 'user' as const })) })) });
      expect(await again('saver')).toMatchObject({ pinnedTo: 'saver' });
      expect(target()).toEqual({ mode: 'existing', accountId: 'saver' });
      expect(rows(id)[0]).toMatchObject({ category: 'groceries', categorisedBy: 'user' });
    });

    it('onto an account while it is being read, it is drafted for that account', async () => {
      await start();
      const hold = gate();
      const reached = gate();
      inside(svc).readDocument = async () => {
        reached.open();
        await hold.opened;
        return asRead(reading([{ rows: [], closingBalance: 250 }], { documentType: 'account_overview_screenshot' }));
      };
      const bytes = await png('#f0f');
      const { record } = await svc.create({ fileName: 'x.png', bytes, origin: 'upload' });
      await reached.opened;
      expect(await svc.create({ fileName: 'x.png', bytes, origin: 'upload', hintAccountId: 'card' })).toMatchObject({ pinnedTo: 'card' });
      hold.open();
      await landed(record!.id);
      expect(of(record!.id).draft!.sections[0]).toMatchObject({ target: { mode: 'existing', accountId: 'card' }, balance: -250 });
    });
  });

  describe('transfers linked before commit', () => {
    /** Two imports with a row each, linked: £500 out of the current account and into the saver. */
    const linkedPair = async () => {
      const a = await waiting(reading([{ accountName: 'current', rows: [['2026-09-01', -500, 'MISC DEBIT 0042']] }]), 'current');
      const b = await waiting(reading([{ accountName: 'saver', rows: [['2026-09-03', 500, 'CREDIT 7781']] }]), 'saver');
      await start();
      await svc.linkRow({ importId: a, key: rows(a)[0]!.key }, { importId: b, key: rows(b)[0]!.key });
      return { a, b };
    };
    const readAgainAs = async (id: string, ...found: Row[]) => {
      inside(svc).readDocument = () => Promise.resolve(asRead(reading([{ accountName: 'saver', rows: found }])));
      await svc.reprocess(id);
      return landed(id);
    };

    it('stay on the same payment when one side is read again and its rows move', async () => {
      const { a, b } = await linkedPair();
      const hold = gate();
      inside(svc).readDocument = async () => {
        await hold.opened;
        return asRead(reading([{ accountName: 'saver', rows: [['2026-09-02', 12.34, 'INTEREST'], ['2026-09-03', 500, 'CREDIT 7781']] }]));
      };
      await svc.reprocess(b);
      // Being read again, it has not gone.
      expect(svc.linkViews(of(a))[rows(a)[0]!.key]).toMatchObject({ kind: 'pending', importId: b, amount: 500 });
      hold.open();
      await landed(b);
      const [interest, credit] = rows(b);
      expect(interest!.pendingLink).toBeUndefined();
      expect(credit!.pendingLink).toEqual({ importId: a, key: rows(a)[0]!.key });
      expect(rows(a)[0]!.pendingLink).toEqual({ importId: b, key: credit!.key });
      expect(of(b).previousDraft).toBeUndefined();
      await svc.commit(b);
      expect(store.transaction(rows(a)[0]!.transferMatch!)?.amount).toBe(500);
      await svc.commit(a);
      const paid = store.transactions('current')[0]!;
      expect(store.transactions('saver').find((t) => t.transferGroup === paid.transferGroup)?.amount).toBe(500);
      expect(findUnbalancedTransferGroups(store)).toEqual([]);
    });

    it('follow a payment worded another way, and go, with a note, when the new reading has no such payment', async () => {
      const { a, b } = await linkedPair();
      await readAgainAs(b, ['2026-09-03', 500, 'FASTER PAYMENT IN']);
      expect(rows(b)[0]!.pendingLink).toEqual({ importId: a, key: rows(a)[0]!.key });
      await readAgainAs(b, ['2026-09-03', 50, 'FASTER PAYMENT IN']);
      expect(rows(b)[0]!.pendingLink).toBeUndefined();
      expect(rows(a)[0]!.pendingLink).toBeUndefined();
      expect(rows(a)[0]!.categorisedBy).not.toBe('transfer');
      expect(of(a).draft!.notes.at(-1)).toMatch(/was read again and no longer shows it: the link was taken away/);
    });

    it('are kept through a reading that fails, and through the other side being committed meanwhile', async () => {
      const { a, b } = await linkedPair();
      inside(svc).readDocument = () => Promise.reject(new Error('It is down'));
      await svc.reprocess(b);
      expect((await landed(b)).status).toBe('failed');
      await svc.commit(a);
      await readAgainAs(b, ['2026-09-03', 500, 'CREDIT 7781']);
      const [paid] = store.transactions('current');
      expect(rows(b)[0]!.transferMatch).toBe(paid!.id);
      await svc.commit(b);
      expect(store.transactions('saver')[0]!.transferGroup).toBe(store.transactions('current')[0]!.transferGroup);
    });

    it('changes kept over a new reading take their links by the payment, not by its place', async () => {
      const { a, b } = await linkedPair();
      const mine = structuredClone(of(b));
      await readAgainAs(b, ['2026-09-02', 12.34, 'INTEREST'], ['2026-09-03', 500, 'CREDIT 7781']);
      // Your rows are from the reading before: s0-t0 is the £500 there, and the interest here.
      expect(rows(b)[0]!.amount).toBe(12.34);
      await svc.updateDraft(b, mine.draft!, { revision: of(b).revision, runId: mine.runId ?? '' });
      expect(rows(b).map((t) => [t.amount, t.pendingLink?.importId])).toEqual([[500, a]]);
      expect(rows(a)[0]!.pendingLink).toEqual({ importId: b, key: rows(b)[0]!.key });
    });

    it('are refused for unequal amounts when the other side settles', async () => {
      const { a, b } = await linkedPair();
      const { draft } = of(b);
      await svc.updateDraft(b, { ...draft!, sections: draft!.sections.map((s) => ({ ...s, transactions: s.transactions.map((t) => ({ ...t, amount: 433.21 })) })) });
      await svc.commit(b);
      expect(rows(a)[0]).not.toHaveProperty('transferMatch');
      expect(rows(a)[0]!.categorisedBy).not.toBe('transfer');
      expect(of(a).draft!.notes.at(-1)).toMatch(/the other side is £433\.21, and the two legs of a transfer are the same amount/);
      await svc.commit(a);
      expect(store.transactions().filter((t) => t.transferGroup)).toEqual([]);
    });

    it('are refused for unequal amounts at commit, to a recorded payment or within one document', async () => {
      await store.addTransactions([tx('tx_00000000000000aa', 'saver', 12.34)], 'test');
      const raw = reading([{ accountName: 'current', rows: [['2026-09-01', -500, 'MISC DEBIT']] }, { accountName: 'card', rows: [['2026-09-01', 12.34, 'THANK YOU']] }]);
      const id = await waiting(raw);
      await start();
      const { draft, ...record } = of(id);
      const own: Draft = { ...draft!, sections: draft!.sections.map((s, i) => ({ ...s, target: { mode: 'existing', accountId: ['current', 'card'][i]! }, transactions: s.transactions.map((t) => ({ ...t, include: true, category: 'savings-transfer', categorisedBy: 'transfer' as const })) })) };
      own.sections[0]!.transactions[0] = { ...own.sections[0]!.transactions[0]!, transferMatch: 'tx_00000000000000aa', transferMatchBy: 'user', counterpartyAccountId: 'saver' };
      const other: Draft = structuredClone(own);
      const done = await commitDraft(store, { record, draft: own, workFile: work.filePath(record.document) });
      expect(done.draft!.notes.at(-1)).toMatch(/−£500\.00 on 2026-09-01 was not linked as a transfer: the other side is £12\.34|-£500\.00 on 2026-09-01 was not linked as a transfer: the other side is £12\.34/);
      expect(store.allTransactions().filter((t) => t.transferGroup)).toEqual([]);
      expect(store.transactions('current')[0]!.categorisedBy).not.toBe('transfer');
      // Two rows of one document linked to each other.
      const [x, y] = other.sections.map((s) => s.transactions[0]!);
      delete x!.transferMatch;
      Object.assign(x!, { pendingLink: { importId: 'imp_20260920_120000_ffff', key: y!.key } });
      Object.assign(y!, { pendingLink: { importId: 'imp_20260920_120000_ffff', key: x!.key } });
      await commitDraft(store, { record: { ...record, id: 'imp_20260920_120000_ffff' }, draft: other, workFile: work.filePath(record.document) });
      expect(store.allTransactions().filter((t) => t.transferGroup)).toEqual([]);
    });

    describe('to a row moved where it cannot be the other side', () => {
      const moved = (id: string, accountId: string): Draft => ({ ...of(id).draft!, sections: of(id).draft!.sections.map((s) => svc.redraftSection({ ...s, target: { mode: 'existing', accountId } }, id)) });
      const company = async () => {
        await store.setCompanies([companyOf('studio')]);
        await store.setAccounts([...store.accounts, acct('studio-current', 'current', { companyId: 'studio', includeInNetWorth: false })]);
      };
      /** Neither row says it is a transfer any more. */
      const alone = (t: Pick<Transaction, 'categorisedBy' | 'counterpartyAccountId' | 'transferGroup'>) => {
        expect(t.categorisedBy).not.toBe('transfer');
        expect(t.counterpartyAccountId).toBeUndefined();
        expect(t.transferGroup).toBeUndefined();
      };

      it.each([
        ['the same account', 'current', /both are in current now/],
        ['a company’s account', 'studio-current', /not on one side/],
      ])('%s: saving it takes the link from both rows, with a note on each', async (_what, accountId, why) => {
        await company();
        const { a, b } = await linkedPair();
        await svc.updateDraft(b, moved(b, accountId));
        for (const id of [a, b]) {
          expect(rows(id)[0]!.pendingLink).toBeUndefined();
          alone(rows(id)[0]!);
          expect(of(id).draft!.notes.at(-1)).toMatch(why);
        }
        await svc.commit(a);
        await svc.commit(b);
        for (const t of store.allTransactions()) alone(t);
        expect(findUnbalancedTransferGroups(store)).toEqual([]);
      });

      it.each([
        ['the same account', 'current', /both are in current now/],
        ['a company’s account', 'studio-current', /not on one side/],
      ])('%s: committing it as moved records no transfer on either', async (_what, accountId, why) => {
        await company();
        const { a, b } = await linkedPair();
        const done = await svc.commit(b, moved(b, accountId));
        expect(done.draft!.notes.at(-1)).toMatch(why);
        for (const t of store.allTransactions()) alone(t);
        expect(rows(a)[0]).not.toHaveProperty('pendingLink');
        expect(rows(a)[0]).not.toHaveProperty('transferMatch');
        alone(rows(a)[0]!);
        expect(of(a).draft!.notes.at(-1)).toMatch(why);
        await svc.commit(a);
        for (const t of store.allTransactions()) alone(t);
      });

      it.each([
        ['the same account', 'saver'],
        ['a company’s account', 'studio-current'],
      ])('%s: after the first side is recorded, both are payments of their own', async (_what, accountId) => {
        await company();
        const { a, b } = await linkedPair();
        await svc.commit(b);
        expect(store.transactions('saver')[0]).toMatchObject({ categorisedBy: 'transfer', counterpartyAccountId: 'current' });
        // Straight into the data, as an older page would send it.
        const { draft, ...record } = structuredClone(of(a));
        const sent: Draft = { ...draft!, sections: draft!.sections.map((s) => ({ ...s, target: { mode: 'existing', accountId } })) };
        const done = await commitDraft(store, { record, draft: sent, workFile: work.filePath(record.document) });
        expect(done.draft!.notes.at(-1)).toMatch(/was not linked as a transfer: /);
        expect(store.allTransactions()).toHaveLength(2);
        for (const t of store.allTransactions()) alone(t);
      });
    });

    it('whose other side never comes leave the side recorded first as the rules have it, unless you set its category', async () => {
      const first = () => store.transactions('current')[0]!;
      const begin = async () => {
        const { a, b } = await linkedPair();
        await svc.commit(a);
        expect(first()).toMatchObject({ category: 'savings-transfer', categorisedBy: 'transfer', counterpartyAccountId: 'saver' });
        expect(rows(b)[0]!.transferMatch).toBe(first().id);
        return b;
      };
      const reset = async () => {
        await until(() => first().categorisedBy !== 'transfer', 'the first side as the rules have it');
        expect(first().counterpartyAccountId).toBeUndefined();
        await store.deleteTransactions(store.transactions().map((t) => t.id), 'test');
        for (const r of svc.listPending()) await svc.discard(r.id);
      };
      await inTurn(begin, async (b) => svc.discard(b), reset);
      // Unlinked, or read again without it, nothing recorded changes until its import leaves the queue.
      for (const change of [async (b: string) => void (await svc.unlinkRow({ importId: b, key: rows(b)[0]!.key })), async (b: string) => void (await readAgainAs(b, ['2026-09-03', 51, 'FASTER PAYMENT IN']))]) {
        for (const leave of [async (b: string) => svc.discard(b), async (b: string) => void (await svc.commit(b))]) {
          const left = async (b: string) => {
            await change(b);
            expect(of(b).legsToRestore).toEqual([first().id]);
            expect(first()).toMatchObject({ categorisedBy: 'transfer', counterpartyAccountId: 'saver' });
            await leave(b);
          };
          await inTurn(begin, left, reset);
        }
      }
      const change = (b: string, to: Partial<Draft['sections'][number]['transactions'][number]>): Draft => ({ ...of(b).draft!, sections: of(b).draft!.sections.map((s) => ({ ...s, transactions: s.transactions.map((t) => ({ ...t, ...to })) })) });
      await inTurn(begin, async (b) => void (await svc.commit(b, change(b, { amount: 432.1 }))), reset);
      await inTurn(begin, async (b) => void (await svc.commit(b, change(b, { include: false }))), reset);
      // Yours stays, and so does one whose other side is only being read again.
      const b = await begin();
      inside(svc).readDocument = () => Promise.reject(new Error('It is down'));
      await svc.reprocess(b);
      await landed(b);
      expect(first().categorisedBy).toBe('transfer');
      await store.updateTransactions([{ id: first().id, patch: { category: 'savings-transfer', categorisedBy: 'user' } }], 'test');
      await svc.discard(b);
      expect(first()).toMatchObject({ category: 'savings-transfer', categorisedBy: 'user' });
    });

    it('made again to the same payment leave nothing to put back', async () => {
      const { a, b } = await linkedPair();
      await svc.commit(a);
      const [paid] = store.transactions('current');
      const ref = { importId: b, key: rows(b)[0]!.key };
      await svc.linkRow(ref, { transactionId: paid!.id });
      expect(of(b)).not.toHaveProperty('legsToRestore');
      await svc.unlinkRow(ref);
      expect(of(b).legsToRestore).toEqual([paid!.id]);
      await svc.linkRow(ref, { transactionId: paid!.id });
      expect(of(b)).not.toHaveProperty('legsToRestore');
      const done = await svc.commit(b);
      expect(done).not.toHaveProperty('legsToRestore');
      expect(store.transactions('saver')[0]!.transferGroup).toBe(store.transactions('current')[0]!.transferGroup);
      expect(store.transactions('current')[0]).toMatchObject({ category: 'savings-transfer', categorisedBy: 'transfer' });
    });

    it('whose other side never comes leave a category you give the first side meanwhile, and all of a company’s locked rows', async () => {
      await store.setCompanies([companyOf('studio')]);
      await store.setAccounts([...store.accounts, acct('studio-current', 'current', { companyId: 'studio', includeInNetWorth: false }), acct('studio-saver', 'savings', { companyId: 'studio', includeInNetWorth: false })]);
      const leg = { category: 'savings-transfer', categorisedBy: 'transfer' as const };
      await store.addTransactions(
        [
          tx('tx_00000000000000d1', 'current', -10, { ...leg, counterpartyAccountId: 'saver' }),
          tx('tx_00000000000000d2', 'current', -11, { ...leg, counterpartyAccountId: 'saver' }),
          tx('tx_00000000000000d3', 'studio-current', -12, { ...leg, counterpartyAccountId: 'studio-saver', date: '2026-03-01' }),
          tx('tx_00000000000000d4', 'studio-current', -13, { ...leg, counterpartyAccountId: 'studio-saver', date: '2026-05-01' }),
        ],
        'test',
      );
      await store.setCompanies([{ ...companyOf('studio'), books: { incorporatedOn: '2024-04-02', accountingReferenceDate: '03-31', periods: [], ctPeriods: [], filings: [], setBy: 'owner', updatedAt: stamp, lockedThrough: '2026-03-31' } }]);
      const locked = structuredClone(store.transaction('tx_00000000000000d3'));
      // Yours is asked for first, and still being written as the other is asked for.
      const yours = store.updateTransactions([{ id: 'tx_00000000000000d1', patch: { category: 'gifts', categorisedBy: 'user' } }], 'test');
      const legs = restoreLegs(store, ['tx_00000000000000d1', 'tx_00000000000000d2', 'tx_00000000000000d3', 'tx_00000000000000d4', 'tx_00000000000000dd'], 'test');
      await Promise.all([yours, legs]);
      expect(await legs).toBe(2);
      expect(store.transaction('tx_00000000000000d1')).toMatchObject({ category: 'gifts', categorisedBy: 'user', counterpartyAccountId: 'saver' });
      expect(store.transaction('tx_00000000000000d2')!.categorisedBy).not.toBe('transfer');
      expect(store.transaction('tx_00000000000000d3')).toEqual(locked);
      for (const k of ['category', 'categorisedBy', 'counterpartyAccountId']) expect(store.transaction('tx_00000000000000d4')).not.toHaveProperty(k);
    });

    it('are never between two currencies, however the numbers match', async () => {
      const a = await waiting(reading([{ accountName: 'current', currency: 'GBP', rows: [['2026-09-01', -100, 'TO SAVER']] }]), 'current');
      await store.setAccounts([...store.accounts, acct('euros', 'savings', { currency: 'EUR' })]);
      await store.addTransactions([tx('tx_00000000000000e1', 'euros', 100, { currency: 'EUR', date: '2026-09-01', description: 'FROM CURRENT' })], 'test');
      const b = await waiting(reading([{ accountName: 'euros', currency: 'EUR', rows: [['2026-09-02', 100, 'FROM CURRENT']] }]), 'euros');
      await start();
      const ref = { importId: a, key: rows(a)[0]!.key };
      expect(svc.linkCandidates(ref)).toEqual([]);
      await expect(svc.linkRow(ref, { importId: b, key: rows(b)[0]!.key })).rejects.toThrow(/same amount in one currency/);
      await expect(svc.linkRow(ref, { transactionId: 'tx_00000000000000e1' })).rejects.toThrow(/same amount in one currency/);
      expect(rows(a)[0]).not.toHaveProperty('transferMatch');
      // Nor by itself at commit, nor sent as a match.
      const { draft } = of(a);
      await svc.commit(a, { ...draft!, sections: draft!.sections.map((s) => ({ ...s, transactions: s.transactions.map((t) => ({ ...t, transferMatch: 'tx_00000000000000e1' })) })) });
      await svc.commit(b);
      expect(store.allTransactions().filter((t) => t.transferGroup)).toEqual([]);
    });

    it('not carried over to changes you kept take their transfer category with them', async () => {
      const { a, b } = await linkedPair();
      const mine = structuredClone(of(b));
      expect(mine.draft!.sections[0]!.transactions[0]).toMatchObject({ categorisedBy: 'transfer', counterpartyAccountId: 'current' });
      // The new reading has no such payment, so the link is gone from both.
      await readAgainAs(b, ['2026-09-03', 51, 'FASTER PAYMENT IN']);
      expect(rows(a)[0]!.pendingLink).toBeUndefined();
      const yours = { ...mine.draft!, sections: mine.draft!.sections.map((s) => ({ ...s, transactions: [...s.transactions, { ...s.transactions[0]!, key: 's0-t9', category: 'gifts', categorisedBy: 'user' as const }] })) };
      await svc.updateDraft(b, yours, { revision: of(b).revision, runId: mine.runId ?? '' });
      const [kept, byYou] = rows(b);
      expect(kept!.categorisedBy).not.toBe('transfer');
      for (const k of ['pendingLink', 'transferMatchBy', 'counterpartyAccountId']) expect(kept).not.toHaveProperty(k);
      expect(byYou).toMatchObject({ category: 'gifts', categorisedBy: 'user' });
      expect(byYou).not.toHaveProperty('counterpartyAccountId');
    });

    it('that do not come to nothing are found in what is recorded, and nothing is changed', async () => {
      const pair = (g: string, ...amounts: number[]) => amounts.map((amount, i) => tx(`tx_${Buffer.from(`${g}${i}`).toString('hex').padEnd(16, '0')}`, i % 2 ? 'saver' : 'current', amount, { transferGroup: `tg_${g}`, date: `2026-09-0${i + 1}` }));
      await store.addTransactions([...pair('ok', -0.1, -0.2, 0.3), ...pair('off', -500, 12.34), ...pair('lone', -20), tx('tx_ffffffffffffffff', 'saver', 7)], 'test');
      const before = structuredClone(store.allTransactions());
      const found = findUnbalancedTransferGroups(store);
      expect(found.map((g) => [g.transferGroup, g.side, g.problems, g.net])).toEqual([
        ['tg_off', 'personal', ['unbalanced'], [{ currency: 'GBP', amount: -487.66 }]],
        ['tg_lone', 'personal', ['unbalanced'], [{ currency: 'GBP', amount: -20 }]],
      ]);
      expect(found[0]!.rows.map((r) => [r.accountId, r.amount])).toEqual([['current', -500], ['saver', 12.34]]);
      expect(store.allTransactions()).toEqual(before);
    });

    it('across the line between yours and a company’s, or two companies’, are found though they balance', async () => {
      await store.setCompanies(['studio', 'press'].map(companyOf));
      await store.setAccounts([...store.accounts, acct('studio-current', 'current', { companyId: 'studio', includeInNetWorth: false }), acct('studio-saver', 'savings', { companyId: 'studio', includeInNetWorth: false }), acct('press-current', 'current', { companyId: 'press', includeInNetWorth: false })]);
      const legs = (n: number, ...list: [string, number][]) => list.map(([accountId, amount], i): Transaction => tx(`tx_${String(n * 10 + i).padStart(16, '0')}`, accountId, amount, { transferGroup: `tg_${n}`, date: `2026-09-1${n}` }));
      // As data from before the store kept the two apart could have it.
      const all = [...legs(1, ['current', -30], ['studio-current', 30]), ...legs(2, ['studio-current', -31], ['press-current', 31]), ...legs(3, ['studio-current', -32], ['studio-saver', 32]), ...legs(4, ['studio-current', -33], ['studio-saver', 32]), ...legs(5, ['current', -34], ['press-current', 35])];
      const found = findUnbalancedTransferGroups({ allTransactions: () => all, account: (id) => store.account(id) });
      expect(found.map((g) => [g.transferGroup, g.side, g.companyId, g.problems])).toEqual([
        ['tg_5', 'across', undefined, ['unbalanced', 'across-sides']],
        ['tg_4', 'company', 'studio', ['unbalanced']],
        ['tg_2', 'across', undefined, ['across-sides']],
        ['tg_1', 'across', undefined, ['across-sides']],
      ]);
      expect(found.at(-1)!.net).toEqual([]);
      expect(found.at(-1)!.rows.map((r) => r.companyId)).toEqual([undefined, 'studio']);
    });
  });

  describe('an import that is committed', () => {
    const statement = () => reading([{ rows: [['2026-09-01', -5, 'SHOP']], periodStart: '2026-08-15', periodEnd: '2026-09-14', openingBalance: 100, closingBalance: 95 }]);

    it('does not come back when the app stopped before its work-area copy was taken away, and what it recorded stands', async () => {
      const id = await waiting(statement(), 'current');
      await start();
      const stale = structuredClone(of(id));
      const committed = await svc.commit(id);
      await work.saveFile(stale.document, Buffer.from(`document ${n}`));
      await work.saveRecord(stale);
      await start();
      expect(svc.getPending(id)).toBeUndefined();
      expect(await readdir(work.importsDir)).toEqual([]);
      expect(await readdir(work.filesDir)).toEqual([]);
      for (const again of [() => svc.dismiss(id), () => svc.commit(id)]) await expect(again()).rejects.toMatchObject({ status: 409, message: 'This import is committed already.' });
      expect(store.imports.find((i) => i.id === id)!.result).toEqual(committed.result);
      // Nor by any other way in: the store itself refuses it.
      await expect(store.saveImport({ ...committed, result: { ...committed.result!, transactionsAdded: 0, nothingNew: 'its rows are already imported' } }, 'test')).rejects.toMatchObject({ status: 409 });
      expect((await store.readImport(id))!.result).toEqual(committed.result);
      await store.saveImport({ ...committed, label: { text: 'September', provenance: { setBy: 'owner' }, at: nowISO() } }, 'test: named');
    });

    it('is committed though its work-area copy could not be taken away', async () => {
      const id = await waiting(statement(), 'current');
      await start();
      work.remove = () => Promise.reject(new Error('EBUSY'));
      expect((await svc.commit(id)).result!.transactionsAdded).toBe(1);
      expect(svc.getPending(id)).toBeUndefined();
      work = new WorkArea(path.join(dir, 'work'));
      await start();
      expect(svc.listPending()).toEqual([]);
      expect(await readdir(work.importsDir)).toEqual([]);
    });

    it('keeps the only copy of a document the data has none of', async () => {
      const id = await waiting(statement(), 'current');
      await start();
      const stale = structuredClone(of(id));
      const { document } = await svc.commit(id);
      await rm(store.documentAbsPath(document.path!));
      await work.saveFile(stale.document, Buffer.from(`document ${n}`));
      await work.saveRecord(stale);
      await start();
      expect(svc.listPending()).toEqual([]);
      expect((await stat(work.filePath(stale.document))).size).toBe(stale.document.size);
    });

    it('is committed once when asked for twice at once, and its record says what it added', async () => {
      const id = await waiting(statement(), 'current');
      await start();
      const { draft } = of(id);
      const [first, second] = await Promise.allSettled([svc.commit(id, draft), svc.commit(id, draft)]);
      expect(first).toMatchObject({ status: 'fulfilled', value: { result: { transactionsAdded: 1 } } });
      expect(second).toMatchObject({ status: 'rejected', reason: { status: 409, code: 'busy' } });
      expect(store.transactions('current')).toHaveLength(1);
      expect(store.imports.find((i) => i.id === id)!.result!.transactionsAdded).toBe(1);
    });

    it('finished on a second try, counts what the first try wrote, and keeps its links', async () => {
      const a = await waiting(reading([{ accountName: 'current', rows: [['2026-09-01', -500, 'MISC DEBIT 0042'], ['2026-09-02', -6, 'CAFE']], periodStart: '2026-08-15', periodEnd: '2026-09-14', openingBalance: 601, closingBalance: 95 }]), 'current');
      const b = await waiting(reading([{ accountName: 'saver', rows: [['2026-09-03', 500, 'CREDIT 7781']] }]), 'saver');
      await start();
      await svc.linkRow({ importId: a, key: rows(a)[0]!.key }, { importId: b, key: rows(b)[0]!.key });
      const save = store.saveImport.bind(store);
      store.saveImport = () => Promise.reject(new Error('stopped part way'));
      await expect(svc.commit(a)).rejects.toThrow('stopped part way');
      store.saveImport = save;
      expect(store.transactions('current')).toHaveLength(2);
      // Drafted again meanwhile (the app started again): its own rows are not another's.
      await start();
      await svc.refreshDraft(a);
      expect(rows(a).map((t) => [t.status, t.include])).toEqual([['new', true], ['new', true]]);
      expect(svc.novelty().has(a)).toBe(false);
      const done = await svc.commit(a);
      expect(done.result).toMatchObject({ transactionsAdded: 2, balancesAdded: 1, transactionsSkipped: 0 });
      expect(done.draft!.notes.join()).not.toMatch(/already recorded/);
      expect(store.transactions('current')).toHaveLength(2);
      const paid = store.transactions('current').find((t) => t.amount === -500)!;
      expect(rows(b)[0]!.transferMatch).toBe(paid.id);
      await svc.commit(b);
      expect(store.transactions('saver')[0]!.transferGroup).toBe(store.transaction(paid.id)!.transferGroup);
      expect(store.transactions('saver')[0]!.transferGroup).toBeDefined();
    });

    it('stopped part way, waits for you when what it recorded is not on the draft any more', async () => {
      const id = await waiting(reading([{ rows: [['2026-09-01', -5, 'SHOP'], ['2026-09-02', -6, 'CAFE']], periodStart: '2026-08-15', periodEnd: '2026-09-14', openingBalance: 106, closingBalance: 95 }]), 'current');
      await start();
      const save = store.saveImport.bind(store);
      store.saveImport = () => Promise.reject(new Error('stopped part way'));
      await expect(svc.commit(id)).rejects.toThrow('stopped part way');
      store.saveImport = save;
      const recorded = structuredClone(store.allTransactions());
      expect(recorded).toHaveLength(2);
      const asRecorded = of(id).draft!;
      const change = (section: Partial<Draft['sections'][number]>, row: Partial<Draft['sections'][number]['transactions'][number]> = {}): Draft => ({ ...asRecorded, sections: asRecorded.sections.map((s) => ({ ...s, ...section, transactions: s.transactions.map((t, i) => (i ? t : { ...t, ...row })) })) });
      for (const [what, draft, says] of [
        ['a date moved', change({}, { date: '2026-09-03' }), /after recording -£5\.00 “SHOP” on 2026-09-01 in current/],
        ['an amount changed', change({}, { amount: -5.5 }), /-£5\.00 “SHOP”/],
        ['a row left out', change({}, { include: false }), /-£5\.00 “SHOP”/],
        ['another account', change({ target: { mode: 'existing', accountId: 'saver' } }), /“SHOP” on 2026-09-01 in current; .*“CAFE”/],
        ['a balance’s day', change({ balanceDate: '2026-09-13' }), /a balance of £95\.00 on 2026-09-14 in current/],
      ] as const) {
        await expect(svc.commit(id, draft), what).rejects.toMatchObject({ status: 409, message: expect.stringMatching(says) as string });
        expect(store.allTransactions(), what).toEqual(recorded);
        expect(store.balances('current'), what).toHaveLength(1);
        expect(store.balances('saver'), what).toEqual([]);
      }
      // As it was, it finishes; or changed, once what was recorded is taken away.
      await store.deleteTransactions([recorded.find((t) => t.description === 'SHOP')!.id], 'test');
      const done = await svc.commit(id, change({}, { date: '2026-09-03' }));
      expect(done.result).toMatchObject({ transactionsAdded: 2, balancesAdded: 1 });
      expect(store.transactions('current').map((t) => [t.date, t.description])).toEqual([['2026-09-02', 'CAFE'], ['2026-09-03', 'SHOP']]);
    });

    it('is checked against one being committed beside it: a row on both is recorded once', async () => {
      const a = await waiting(reading([{ rows: [['2026-09-01', -5.25, 'SHOP'], ['2026-09-02', -6, 'CAFE']] }]), 'current');
      const b = await waiting(reading([{ rows: [['2026-09-02', -6, 'CAFE'], ['2026-09-03', -7, 'BAKER']] }]), 'current');
      await start();
      await Promise.all([svc.commit(a, of(a).draft), svc.commit(b, of(b).draft)]);
      expect(store.transactions('current').map((t) => t.description).sort()).toEqual(['BAKER', 'CAFE', 'SHOP']);
    });
  });

  describe('an account chosen by hand', () => {
    const overview = (extra: Read = {}) => reading([{ closingBalance: 250, ...extra }], { documentType: 'account_overview_screenshot' });
    const move = (id: string, target: Draft['sections'][number]['target'], change: Partial<Draft['sections'][number]> = {}) => svc.redraftSection({ ...of(id).draft!.sections[0]!, ...change, target }, id);

    it('has a debt’s balance as money owed, with no rows to say so, as the same document uploaded onto it does', async () => {
      const id = await waiting(overview());
      await start();
      expect(of(id).draft!.sections[0]!.target.mode).toBe('skip');
      const onCard = move(id, { mode: 'existing', accountId: 'card' });
      expect(onCard).toMatchObject({ balance: -250, readBalance: -250, recordBalance: true, target: { mode: 'existing', accountId: 'card' } });
      expect(onCard.matchReason).toMatch(/money you owe/);
      expect((await svc.setHint(id, 'card')).draft!.sections[0]!.balance).toBe(-250);
      // Moved on to an account of your money, it is yours again; onto a new loan, owed.
      expect(svc.redraftSection({ ...onCard, target: { mode: 'existing', accountId: 'current' } }, id).balance).toBe(250);
      expect(move(id, { mode: 'new', account: { id: 'loan', name: 'Loan', type: 'loan', currency: 'GBP' } }).balance).toBe(-250);
      // With no reading to go by, the sign still follows the account.
      expect(svc.redraftSection({ ...of(id).draft!.sections[0]!, balance: 250, readBalance: 250, target: { mode: 'existing', accountId: 'card' } }).balance).toBe(-250);
    });

    it('keeps what you changed: a balance you typed, a date, an unticked balance and a category', async () => {
      const id = await waiting(overview({ rows: [['2026-09-01', -5, 'SHOP']] }));
      await start();
      const [row] = rows(id);
      const kept = move(id, { mode: 'existing', accountId: 'card' }, { balance: 300, balanceDate: '2026-09-07', balanceDateSource: 'manual', recordBalance: false, transactions: [{ ...row!, date: '2026-09-04', category: 'groceries', categorisedBy: 'user' }] });
      expect(kept).toMatchObject({ balance: 300, balanceDate: '2026-09-07', balanceDateSource: 'manual', recordBalance: false });
      expect(kept.transactions[0]).toMatchObject({ date: '2026-09-04', category: 'groceries', categorisedBy: 'user', status: 'new', include: true });
    });

    it('is checked like any draft for it: rows recorded there, what they add, its Spaces, and copies', async () => {
      await store.setAccounts([...store.accounts, acct('spaces', 'current', { spaces: ['Holiday'] })]);
      await store.addTransactions([tx('tx_00000000000000b1', 'spaces', -5, { date: '2026-09-01', description: 'SHOP' })], 'test');
      const id = await waiting(
        reading([{ rows: [], transactions: [{ date: '2026-09-01', amount: -5, description: 'SHOP', time: '10:15', reference: 'ORDER 1' }, { date: '2026-09-02', amount: -40, description: 'Holiday' }, { date: '2026-09-03', amount: -6, description: 'CAFE' }] }], { documentType: 'transactions_screenshot' }),
        'current',
      );
      await start();
      expect(rows(id).map((t) => [t.status, t.include])).toEqual([['new', true], ['new', true], ['new', true]]);
      const moved = move(id, { mode: 'existing', accountId: 'spaces' }).transactions;
      expect(moved.map((t) => [t.status, t.include, t.insideAccount])).toEqual([['duplicate', false, undefined], ['new', false, 'Holiday'], ['new', true, undefined]]);
      expect(moved[0]).toMatchObject({ duplicateOf: 'tx_00000000000000b1', adds: { include: true, fields: { time: '10:15', reference: 'ORDER 1' } } });
    });

    it('a debt in credit is a warning until you say it is', async () => {
      const id = await waiting(overview());
      await start();
      const inCredit = move(id, { mode: 'existing', accountId: 'card' }, { balance: 251.73 });
      const check = (s: Draft['sections'][number], accountType: Account['type'] = 'credit_card') => sectionChecks(s, { accountType, latest: '2026-09-20' }).find((c) => c.id === 'in-credit');
      expect(check(inCredit)).toMatchObject({ status: 'warn', title: 'The balance says the lender owes you money' });
      for (const type of ['loan', 'mortgage'] as const) expect(check(inCredit, type)?.status).toBe('warn');
      expect(check(inCredit, 'current')).toBeUndefined();
      expect(check({ ...inCredit, balance: -250 })).toBeUndefined();
      expect(check({ ...inCredit, inCredit: true })).toMatchObject({ status: 'info' });
      const save = (s: Draft['sections'][number]) => svc.updateDraft(id, { ...of(id).draft!, sections: [s] });
      await save(inCredit);
      expect(svc.readiness(of(id)).reasons).toContain('the balance says the lender owes you money');
      await save({ ...inCredit, inCredit: true });
      expect(svc.readiness(of(id)).reasons).not.toContain('the balance says the lender owes you money');
      // Your word stays with the balance you said it of, wherever it goes…
      expect(move(id, { mode: 'existing', accountId: 'card' })).toMatchObject({ balance: 251.73, inCredit: true });
      // …and goes with it: a balance as read is owed on a debt.
      expect(move(id, { mode: 'existing', accountId: 'card' }, { balance: 250, readBalance: 250 })).not.toHaveProperty('inCredit');
    });

    it('a balance you typed stays as you typed it, even when it is the figure the document gives', async () => {
      const id = await waiting(overview());
      await start();
      const onCard = move(id, { mode: 'existing', accountId: 'card' });
      expect(onCard.balance).toBe(-250);
      // The card really is in credit, by the amount read. Your word goes with it to another account and back.
      const yours = { ...onCard, balance: 250, balanceSetBy: 'user' as const, inCredit: true };
      const onCurrent = svc.redraftSection({ ...yours, target: { mode: 'existing', accountId: 'current' } }, id);
      expect(onCurrent).toMatchObject({ balance: 250, readBalance: 250, balanceSetBy: 'user', inCredit: true });
      const back = svc.redraftSection({ ...onCurrent, target: { mode: 'existing', accountId: 'card' } }, id);
      expect(back).toMatchObject({ balance: 250, readBalance: -250, balanceSetBy: 'user', inCredit: true });
      await svc.commit(id, { ...of(id).draft!, sections: [back] });
      expect(store.balances('card').map((b) => [b.balance, b.enteredBy])).toEqual([[250, 'user']]);
    });

    it('a new account’s kind changed leaves the rows you left out, left out', async () => {
      await store.addTransactions([tx('tx_00000000000000c1', 'current', -5, { date: '2026-09-01', description: 'SHOP' })], 'test');
      const id = await waiting(reading([{ closingBalance: 95, rows: [], transactions: [{ date: '2026-09-01', amount: -5, description: 'SHOP', time: '10:15' }, { date: '2026-09-02', amount: -6, description: 'CAFE' }] }], { documentType: 'transactions_screenshot' }));
      await start();
      const fresh = (type: Account['type']) => ({ mode: 'new' as const, account: { id: 'made', name: 'Made', type, currency: 'GBP' } });
      const asNew = move(id, fresh('current'));
      const left = { ...asNew, transactions: asNew.transactions.map((t, i) => (i ? t : { ...t, include: false })) };
      const kindChanged = svc.redraftSection({ ...left, target: fresh('savings') }, id);
      expect(kindChanged.transactions.map((t) => [t.status, t.include])).toEqual([['new', false], ['new', true]]);
      // Into an account that has one of them, its ticks are that account's; asked about it again, they are yours.
      const onCurrent = svc.redraftSection({ ...kindChanged, target: { mode: 'existing', accountId: 'current' } }, id);
      expect(onCurrent.transactions.map((t) => [t.status, t.include, t.adds?.include])).toEqual([['duplicate', false, true], ['new', true, undefined]]);
      const yours = { ...onCurrent, transactions: onCurrent.transactions.map((t, i) => (i ? { ...t, include: false } : { ...t, adds: { ...t.adds!, include: false } })) };
      expect(svc.redraftSection(yours, id).transactions.map((t) => [t.status, t.include, t.adds?.include])).toEqual([['duplicate', false, false], ['new', false, undefined]]);
      // The lighter check, with no reading to go by, keeps them the same way.
      expect(svc.redraftSection({ ...left, target: fresh('savings') }).transactions.map((t) => t.include)).toEqual([false, true]);
    });

    it('after you kept your changes over a new reading, takes nothing from the reading you did not use', async () => {
      const id = await waiting(overview({ closingBalance: 40, rows: [['2026-09-01', -5, 'SHOP']] }));
      await start();
      inside(svc).readDocument = () => Promise.resolve(asRead(reading([{ closingBalance: 999, rows: [['2026-09-01', -7, 'OTHER']] }], { documentType: 'account_overview_screenshot' })));
      const mine = structuredClone(of(id));
      await svc.reprocess(id);
      await landed(id);
      expect(of(id).draft!.sections[0]!.balance).toBe(999);
      const onto = (section: Draft['sections'][number], accountId: string) => ({ ...section, target: { mode: 'existing' as const, accountId } });
      // Before they are saved, the page says which reading they are from…
      const before = svc.redraftSection(onto(mine.draft!.sections[0]!, 'card'), id, { runId: mine.runId ?? '' });
      expect(before).toMatchObject({ balance: -40, readBalance: -40 });
      // …and once they are, the import does.
      await svc.updateDraft(id, mine.draft!, { revision: of(id).revision, runId: mine.runId ?? '' });
      expect(of(id).draftRunId).toBe('');
      const onCard = svc.redraftSection(onto(of(id).draft!.sections[0]!, 'card'), id);
      expect(onCard).toMatchObject({ balance: -40, readBalance: -40, recordBalance: true });
      expect(onCard.transactions.map((t) => [t.description, t.amount])).toEqual([['SHOP', -5]]);
      expect(svc.redraftSection(onto(onCard, 'current'), id).balance).toBe(40);
      // Saved again it is still that reading's, and read once more it is the new one's.
      await svc.updateDraft(id, { ...of(id).draft!, sections: [onCard] }, { revision: of(id).revision, runId: of(id).draftRunId });
      expect(of(id)).toMatchObject({ draftRunId: '', draft: { sections: [{ balance: -40 }] } });
      const done = await svc.commit(id, undefined, { revision: of(id).revision });
      expect(done).not.toHaveProperty('draftRunId');
      expect(store.balances('card').map((b) => b.balance)).toEqual([-40]);
    });
  });

  describe('two imports that would each set up one account', () => {
    const everyday = (date: string, amount: number, extra: Read = {}) => reading([{ institutionName: 'Example Bank', accountName: 'Everyday', accountType: 'current', last4: '4321', rows: [[date, amount, 'SHOP']], ...extra }], { institutionName: 'Example Bank' });
    const pair = async (extra: Read = {}, other: Read = extra) => {
      const [a, b] = [await waiting(everyday('2026-08-01', -5, extra)), await waiting(everyday('2026-09-01', -6, other))];
      await start();
      // Saved for later, so it is not drafted again by itself.
      await svc.updateDraft(b, of(b).draft!);
      return { a, b };
    };

    it('set up one, whether committed in turn or at once', async () => {
      const { a, b } = await pair();
      const [first, second] = await Promise.all([svc.commit(a, of(a).draft), svc.commit(b, of(b).draft)]);
      const made = store.accounts.filter((x) => x.last4 === '4321');
      expect(made).toHaveLength(1);
      expect(first.result!.accountsCreated).toEqual([made[0]!.id]);
      expect(second.result).toMatchObject({ accountsCreated: [], accountIds: [made[0]!.id], transactionsAdded: 1 });
      expect(second.draft!.notes.at(-1)).toMatch(/ending 4321, was set up after this was uploaded/);
      expect(store.transactions(made[0]!.id)).toHaveLength(2);
    });

    it('ask which it is when only the name is the same, and set up another under another name', async () => {
      const { a, b } = await pair({ last4: null });
      await svc.commit(a);
      const { draft } = of(b);
      await expect(svc.commit(b, draft)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/“.*Everyday” at Example Bank was set up after this was uploaded.*Choose where its rows go/) as string });
      expect(svc.getPending(b)).toBeDefined();
      const renamed: Draft = { ...draft!, sections: draft!.sections.map((s) => (s.target.mode === 'new' ? { ...s, target: { ...s.target, account: { ...s.target.account, name: 'Everyday joint' } } } : s)) };
      expect((await svc.commit(b, renamed)).result!.accountsCreated).toHaveLength(1);
    });

    it('set up two with different numbers, and never go into one you had before', async () => {
      const { a, b } = await pair({}, { last4: '8765' });
      await svc.commit(a);
      expect((await svc.commit(b)).result!.accountsCreated).toHaveLength(1);
      // An account from before the upload, that you were shown and chose not to use.
      await store.setAccounts([...store.accounts, acct('old', 'current', { name: 'Older', institutionId: store.accounts.find((x) => x.last4 === '4321')!.institutionId!, last4: '1111' })]);
      const c = await waiting(everyday('2026-09-05', -7, { last4: '1111' }));
      await start();
      const section = of(c).draft!.sections[0]!;
      const chosen: Draft = { ...of(c).draft!, sections: [{ ...section, target: { mode: 'new', account: { id: 'mine', name: 'Newer', type: 'current', institutionId: store.account('old')!.institutionId!, currency: 'GBP', last4: '1111' } } }] };
      expect((await svc.commit(c, chosen)).result!.accountsCreated).toEqual(['mine']);
    });
  });

  it('“Commit all ready” and dismissing ask of each import, as they come to it, whether it adds anything now', async () => {
    const same = reading([{ rows: [['2026-09-01', -5, 'SHOP']], openingBalance: 100, closingBalance: 95, periodStart: '2026-08-01', periodEnd: '2026-09-19' }], { confidence: 'high' });
    const [x, y] = [await waiting(same, 'current'), await waiting({ ...same, accounts: [{ ...same.accounts[0]!, transactions: [...same.accounts[0]!.transactions] }] }, 'current')];
    await start();
    // Both are ready until one of them is committed: then the other has nothing new.
    const asked = svc.novelty.bind(svc);
    let first = true;
    svc.novelty = () => {
      if (!first) return asked();
      first = false;
      return new Map();
    };
    const out = await svc.commitReady();
    expect(out.committed).toHaveLength(1);
    const other = [x, y].find((id) => id !== out.committed[0])!;
    // The second becomes nothing new once the first commits, and Commit all ready files it automatically.
    expect(out.dismissed).toEqual([other]);
    expect(out.skipped).toEqual([]);
    svc.novelty = asked;
    // One whose file has gone is not filed, and says so; the others are.
    const w = await waiting(same, 'current');
    const z = await waiting(same, 'current');
    await start();
    const left = svc.listPending().map((r) => r.id);
    expect(left).toEqual(expect.arrayContaining([w, z]));
    await rm(work.filePath(of(z).document));
    expect(await svc.dismissNothingNew()).toEqual({ dismissed: left.filter((id) => id !== z), skipped: [], failed: [{ id: z, fileName: of(z).document.fileName, error: expect.stringMatching(/file is missing from the work area/) as string }] });
  });

  it('“Commit all ready” goes on past one that fails, and says what became of each', async () => {
    const row = (d: string, amount: number): Read => ({ rows: [[d, amount, 'SHOP']], openingBalance: 100, closingBalance: 100 + amount, periodStart: '2026-08-01', periodEnd: '2026-09-19' });
    const [gone, full, good, look] = [
      await waiting(reading([row('2026-09-01', -5)], { confidence: 'high' }), 'current'),
      await waiting(reading([row('2026-09-02', -6)], { confidence: 'high' }), 'card'),
      await waiting(reading([row('2026-09-02', -6)], { confidence: 'high' }), 'saver'),
      await waiting(reading([row('2026-09-03', -7)], { confidence: 'low' }), 'current'),
    ];
    await store.setAccounts([...store.accounts.filter((a) => a.id !== 'card'), acct('card', 'current')]);
    await start();
    // Failures that are not yours to look at: a file gone from the work area, and a disk with no room.
    await rm(work.filePath(of(gone).document));
    const save = store.saveImport.bind(store);
    store.saveImport = (record, ...rest) => (record.id === full ? Promise.reject(Object.assign(new Error("ENOSPC: no space left on device, write '/data/imports/x.json'"), { code: 'ENOSPC', syscall: 'write' })) : save(record, ...rest));
    const name = (id: string) => of(id).document.fileName;
    const failed = [
      { id: gone, fileName: name(gone), error: 'Its file is missing from the work area, so nothing was recorded. Discard it, then upload the file again.' },
      { id: full, fileName: name(full), error: 'ENOSPC: no space left on device' },
    ];
    const out = await svc.commitReady();
    expect(out.committed).toEqual([good]);
    expect(out.skipped.map((s) => s.id)).toEqual([look]);
    expect(out.failed).toHaveLength(2);
    expect(out.failed).toEqual(expect.arrayContaining(failed));
    expect(svc.listPending().map((r) => r.id).sort()).toEqual([gone, full, look].sort());
    // Nothing is recorded of a document there is no copy of to keep.
    expect(store.transactions('current')).toEqual([]);
    await expect(svc.commit(gone, of(gone).draft)).rejects.toMatchObject({ status: 404 });
    expect(store.transactions('current')).toEqual([]);
    // With room again, the other is committed, and what was written the first time is not written twice.
    store.saveImport = save;
    await svc.commit(full);
    expect(store.transactions('card')).toHaveLength(1);
  });
});

describe('the imports API, when several things happen at once', () => {
  let app: App;
  let dir: string;
  const req = (p: string, init: RequestInit = {}) => app.app.request(`http://localhost${p}`, { ...init, headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json', ...(init.headers ?? {}) } });
  const send = (method: string, p: string, body?: unknown) => req(p, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-integrity-api-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false });
    await app.ctx.store.setCategories(defaultCategories());
    await app.ctx.store.setAccounts([acct('current', 'current'), acct('saver', 'savings')]);
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** A bank export uploaded onto an account, read and waiting for review. */
  const upload = async (accountId: string, amount: number) => {
    const { record } = await app.ctx.imports.create({ fileName: `${accountId}.csv`, bytes: Buffer.from(`Date,Description,Amount\n01/09/2026,ROW OF ${accountId.toUpperCase()},${amount}\n02/09/2026,OTHER,-1.00\n`), origin: 'upload', hintAccountId: accountId });
    return until(() => (app.ctx.imports.getPending(record!.id)?.status === 'review' ? app.ctx.imports.getPending(record!.id) : undefined), 'read');
  };

  it('no import id in an address reaches outside the work area', async () => {
    const victim = path.join(dir, 'victim.json');
    await writeFile(victim, '{}');
    for (const id of ['..%2F..%2Fvictim', '..%5C..%5Cvictim', 'imp_%2F..%2F..%2F..%2Fvictim', 'imp_%00']) expect((await send('DELETE', `/api/imports/${id}/reread`)).status, id).toBe(404);
    expect(await readFile(victim, 'utf8')).toBe('{}');
    expect((await send('DELETE', '/api/imports/imp_20260920_120000_0001/reread')).status).toBe(200);
  });

  it('one file’s draft is never saved, committed or filed as another’s', async () => {
    const [a, b] = [await upload('current', -11.11), await upload('saver', -22.22)];
    const mine = { importId: a.id, revision: a.revision, runId: a.runId, draft: a.draft };
    for (const [method, action, body] of [['PUT', 'draft', mine], ['POST', 'commit', mine], ['POST', 'dismiss', { importId: a.id }], ['POST', 'hint', { importId: a.id, accountId: 'current' }], ['POST', 'sections/redraft', { importId: a.id, section: a.draft!.sections[0] }]] as const) {
      const res = await send(method, `/api/imports/${b.id}/${action}`, body);
      expect([action, res.status]).toEqual([action, 400]);
      expect(((await res.json()) as { error: string }).error).toMatch(/sent for another import/);
    }
    expect(app.ctx.store.transactions()).toEqual([]);
    expect((await send('POST', `/api/imports/${a.id}/commit`, mine)).status).toBe(200);
    expect(app.ctx.store.transactions().map((t) => [t.accountId, t.source.importId])).toEqual([['current', a.id], ['current', a.id]]);
    expect(app.ctx.imports.listPending().map((r) => r.id)).toEqual([b.id]);
  });

  it('columns mapped again are for the import, and the copy of it, they were chosen on, and make another reading of it', async () => {
    const rec = await upload('current', -11.11);
    const profile = { id: 'mine', name: 'Mine', headerSignature: ['date', 'description', 'amount'], columns: { date: 'Date', description: ['Description'], amount: 'Amount' }, dateOrder: 'DMY', amountSign: 'inverted' };
    const map = (body: object) => send('POST', `/api/imports/${rec.id}/mapping`, { importId: rec.id, profile, ...body });
    const { revision, runId } = structuredClone(rec);
    expect((await map({ importId: 'imp_20260920_120000_0001' })).status).toBe(400);
    expect((await map({ revision: revision! + 1 })).status).toBe(409);
    expect((await map({ revision })).status).toBe(200);
    const now = app.ctx.imports.getPending(rec.id)!;
    expect(now.draft!.sections[0]!.transactions.map((t) => t.amount)).toEqual([11.11, 1]);
    expect(now.runId).not.toBe(runId);
    expect((await map({ revision })).status).toBe(409);
    expect(await (await send('POST', '/api/imports/dismiss-nothing-new')).json()).toEqual({ dismissed: [], skipped: [], failed: [] });
  });

  it('a change from an older copy gets a 409 with the import as it is now; a draft on its own is still taken', async () => {
    const rec = await upload('current', -11.11);
    const { revision, draft } = structuredClone(rec);
    expect((await send('PUT', `/api/imports/${rec.id}/draft`, draft)).status).toBe(200);
    const stale = await send('POST', `/api/imports/${rec.id}/commit`, { importId: rec.id, revision, draft });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale', error: expect.stringMatching(/has changed since you opened it/) as string, latest: { id: rec.id, revision: revision! + 1, status: 'review', readiness: {} } });
    expect((await send('DELETE', `/api/imports/${rec.id}?revision=${revision}`)).status).toBe(409);
    expect((await send('DELETE', `/api/imports/${rec.id}?revision=x`)).status).toBe(400);
    expect((await send('POST', `/api/imports/${rec.id}/commit`, { draft: { sections: 1 } })).status).toBe(400);
    expect((await req(`/api/imports/${rec.id}/commit`, { method: 'POST', body: '{' })).status).toBe(400);
    const done = await send('POST', `/api/imports/${rec.id}/commit`);
    expect(done.status).toBe(200);
    expect((await send('POST', `/api/imports/${rec.id}/commit`)).status).toBe(409);
    expect((await send('POST', '/api/imports/imp_20260920_120000_0001/commit')).status).toBe(404);
  });
});

describe('what an agent token may do to an import waiting', () => {
  let app: App;
  let dir: string;
  const root = () => path.join(dir, 'data');
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-integrity-token-'));
    const env = { FINANCE_USERNAME: 'owner', FINANCE_PASSWORD_HASH: await hashPassword('correct horse') };
    const config = loadConfig({ FINANCE_DATA_DIR: root(), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', FINANCE_ALLOWED_HOSTS: 'finance.example.test', ...env });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env, inbox: false });
    await app.ctx.store.setCategories(defaultCategories());
    await app.ctx.store.setAccounts([acct('current', 'current'), acct('saver', 'savings')]);
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Every file in the data directory, by what is in it. */
  const data = async (): Promise<Record<string, string>> => {
    const files = (await readdir(root(), { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
    return Object.fromEntries((await Promise.all(files.sort().map(async (f) => [path.relative(root(), f), sha256(await readFile(f))] as const))));
  };
  const upload = async (accountId: string, amount: number) => {
    const svc = app.ctx.imports;
    const { record } = await svc.create({ fileName: `${accountId}.csv`, bytes: Buffer.from(`Date,Description,Amount\n01/09/2026,MISC ${accountId.toUpperCase()} 0042,${amount}\n02/09/2026,OTHER,-1.00\n`), origin: 'upload', hintAccountId: accountId });
    return until(() => (svc.getPending(record!.id)?.status === 'review' ? svc.getPending(record!.id) : undefined), 'read');
  };

  it('never changes a file of your data, whatever it does to a draft and its links; only you committing, filing or discarding it does', async () => {
    const svc = app.ctx.imports;
    const { store } = app.ctx;
    const authorization = `Bearer ${(await app.ctx.tokens.create({ name: 'upkeep', scopes: ['imports'], days: 30 })).token}`;
    const send = async (method: string, p: string, body?: unknown): Promise<Response> =>
      app.app.request(`http://finance.example.test/api/imports${p}`, { method, headers: { host: 'finance.example.test', 'x-forwarded-for': '100.64.0.2', 'x-forwarded-proto': 'https', 'x-finance-csrf': '1', authorization, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    // The state every write below could reach: one side recorded as a transfer, the other waiting.
    const [a, b] = [await upload('current', -500), await upload('saver', 500)];
    const key = 's0-t0';
    await svc.linkRow({ importId: a.id, key }, { importId: b.id, key });
    await svc.commit(a.id);
    const paid = store.transactions('current').find((t) => t.amount === -500)!;
    expect(paid).toMatchObject({ categorisedBy: 'transfer', counterpartyAccountId: 'saver' });
    const row = () => svc.getPending(b.id)!.draft!.sections[0]!.transactions[0]!;
    expect(row().transferMatch).toBe(paid.id);
    const read = () => until(() => (svc.getPending(b.id)!.status === 'review' ? true : undefined), 'read again');
    const before = await data();
    const sent = (change: Partial<Draft['sections'][number]>, rowChange: Partial<Draft['sections'][number]['transactions'][number]> = {}): Draft => {
      const d = structuredClone(svc.getPending(b.id)!.draft!);
      return { ...d, sections: d.sections.map((s) => ({ ...s, ...change, transactions: s.transactions.map((t, i) => (i ? t : { ...t, ...rowChange })) })) };
    };
    const extra = () => {
      const d = sent({});
      d.sections[0]!.transactions.push({ ...d.sections[0]!.transactions[0]!, key: 's0-t99', transferMatch: paid.id, transferMatchBy: 'user' });
      return d;
    };
    const link = `/${b.id}/rows/${key}/link`;
    const steps: [string, () => Promise<Response>, number][] = [
      ['a draft saved', () => send('PUT', `/${b.id}/draft`, sent({}, { category: 'gifts', categorisedBy: 'user' })), 200],
      ['a row moved to the account the other side is in', () => send('PUT', `/${b.id}/draft`, sent({ target: { mode: 'existing', accountId: 'current' } })), 200],
      ['a row that is not on it, linked', () => send('PUT', `/${b.id}/draft`, extra()), 400],
      ['back again', () => send('PUT', `/${b.id}/draft`, sent({ target: { mode: 'existing', accountId: 'saver' } })), 200],
      ['a link', () => send('POST', link, { transactionId: paid.id }), 200],
      ['a link again', () => send('POST', link, { transactionId: paid.id }), 200],
      ['a link taken away', () => send('DELETE', link), 200],
      ['a link', () => send('POST', link, { transactionId: paid.id }), 200],
      ['rows said to be from another reading, linked', () => send('PUT', `/${b.id}/draft`, { runId: 'run_made_up', draft: extra() }), 400],
      ['drafted again', () => send('POST', `/${b.id}/refresh`), 200],
      ['a link', () => send('POST', link, { transactionId: paid.id }), 200],
      ['another account chosen', () => send('POST', `/${b.id}/hint`, { accountId: 'current' }), 200],
      ['and back', () => send('POST', `/${b.id}/hint`, { accountId: 'saver' }), 200],
      ['a link', () => send('POST', link, { transactionId: paid.id }), 200],
      ['read again', () => send('POST', `/${b.id}/reprocess`, {}), 200],
      // What is yours alone.
      ['a section checked', () => send('POST', `/${b.id}/sections/redraft`, { section: sent({}).sections[0] }), 403],
      ['mapped', () => send('POST', `/${b.id}/mapping`, {}), 403],
      ['committed', () => send('POST', `/${b.id}/commit`), 403],
      ['filed', () => send('POST', `/${b.id}/dismiss`), 403],
      ['discarded', () => send('DELETE', `/${b.id}`), 403],
      ['all committed', () => send('POST', '/commit-ready'), 403],
      ['all filed', () => send('POST', '/dismiss-nothing-new'), 403],
    ];
    for (const [what, step, status] of steps) {
      const res = await step();
      expect([what, res.status, res.status === status ? '' : await res.text()]).toEqual([what, status, '']);
      await read();
      expect(await data(), what).toEqual(before);
    }
    // Its last link is taken away, so the side recorded first stays as it is until you decide.
    expect((await send('DELETE', link)).status).toBe(200);
    expect(await data()).toEqual(before);
    expect(svc.getPending(b.id)!.legsToRestore).toEqual([paid.id]);
    await svc.discard(b.id);
    expect(store.transaction(paid.id)!.categorisedBy).not.toBe('transfer');
    expect(await data()).not.toEqual(before);
  });

  it('a row or an account a draft does not have, or has once, is refused, and a link said to be on one goes nowhere', async () => {
    const svc = app.ctx.imports;
    const rec = await upload('current', -500);
    await app.ctx.store.addTransactions([{ id: 'tx_00000000000000f1', accountId: 'saver', date: '2026-09-02', amount: 500, currency: 'GBP', description: 'CREDIT', source: {}, createdAt: stamp }], 'test');
    const { draft, revision, runId } = structuredClone(rec);
    const [s0] = draft!.sections;
    const made = { ...s0!.transactions[0]!, transferMatch: 'tx_00000000000000f1', transferMatchBy: 'user' as const };
    for (const sections of [[{ ...s0!, transactions: [...s0!.transactions, { ...made, key: 's0-t7' }] }], [{ ...s0!, transactions: [...s0!.transactions, made] }], [s0!, { ...s0!, key: 's7', transactions: [] }], [s0!, s0!]]) {
      await expect(svc.updateDraft(rec.id, { ...draft!, sections })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/rows the import does not/) as string });
      await expect(svc.commit(rec.id, { ...draft!, sections })).rejects.toMatchObject({ status: 400 });
    }
    expect(svc.getPending(rec.id)!.revision).toBe(revision);
    // On rows from an earlier reading, which cannot be checked here, no link that is sent is taken.
    await svc.reprocess(rec.id);
    await until(() => (svc.getPending(rec.id)!.status === 'review' ? true : undefined), 'read again');
    const kept = await svc.updateDraft(rec.id, { ...draft!, sections: [{ ...s0!, transactions: [{ ...made, key: 's0-t7' }, { ...s0!.transactions[1]!, transferMatch: 'tx_00000000000000f1' }] }] }, { runId });
    for (const t of kept.draft!.sections[0]!.transactions) for (const k of ['transferMatch', 'transferMatchBy', 'pendingLink']) expect(t).not.toHaveProperty(k);
  });
});

it('a conflict says which kind it is', () => {
  expect(new ImportConflict('x', 'busy')).toMatchObject({ status: 409, code: 'busy' });
});
