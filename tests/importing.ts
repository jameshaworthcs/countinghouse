// An import service over a throwaway data directory, for tests that take a file all the way from
// upload to review. Everything written through it is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/server/config';
import { ImportService, type ProcessOptions } from '../src/server/ingest/service';
import { WorkArea } from '../src/server/ingest/workarea';
import { Store } from '../src/server/store';
import { defaultCategories } from '../src/shared/categories';
import type { Account, Extraction, ImportRecord } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
export const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });

/** What the service's reader gives back, in place of a model's reading. */
export type StubReader = (record: ImportRecord, kind: string, opts: ProcessOptions) => Promise<Extraction>;

export interface Importing {
  dir: string;
  store: Store;
  work: WorkArea;
  svc: ImportService;
  /** Upload a file and wait until it is read. */
  upload: (fileName: string, bytes: Buffer, hintAccountId?: string) => Promise<ImportRecord>;
  settled: (id: string) => Promise<ImportRecord>;
  /** Documents a model was asked to read, by file name. */
  asked: string[];
  close: () => Promise<void>;
}

/** With no `reader`, a document that reaches a model fails: nothing here may call one. */
export async function importing(accounts: Account[], reader?: StubReader): Promise<Importing> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-importing-'));
  const store = await Store.open(path.join(dir, 'data'));
  await store.setCategories(defaultCategories());
  await store.setAccounts(accounts);
  const work = new WorkArea(path.join(dir, 'work'));
  await work.init();
  const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
  const asked: string[] = [];
  (svc as unknown as { readDocument: unknown }).readDocument = async (record: ImportRecord, kind: string, _bytes: Buffer, _source: string, opts: ProcessOptions) => {
    asked.push(record.document.fileName);
    if (!reader) throw new Error('A model was asked to read it.');
    return { result: { extraction: await reader(record, kind, opts), warnings: [], durationMs: 1 }, engine: 'claude-cli', engineVersion: 'test-1' };
  };
  await svc.init();
  const settled = async (id: string) => {
    for (let i = 0; i < 1500; i++) {
      const r = svc.getPending(id);
      if (r && ['review', 'failed', 'needs_mapping'].includes(r.status)) return r;
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error(`${id} was not read`);
  };
  return {
    dir,
    store,
    work,
    svc,
    asked,
    settled,
    upload: async (fileName, bytes, hintAccountId) => {
      const { record, duplicateOf } = await svc.create({ fileName, bytes, origin: 'upload', ...(hintAccountId ? { hintAccountId } : {}) });
      return settled((record ?? duplicateOf)!.id);
    },
    close: async () => {
      store.stopWatching();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
