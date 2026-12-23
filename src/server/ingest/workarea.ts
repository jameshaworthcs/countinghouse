// The work area holds uploads that have not been reviewed yet: the file itself and its import
// record (status, extraction, draft). Nothing here is committed to git; on commit the document moves
// into data/documents and the record into data/imports.

import { mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Reread } from '../../shared/api';
import { ImportRecordSchema, type DocumentRef, type ImportRecord } from '../../shared/schema';
import { atomicWrite } from '../fsutil';
import { StoreError } from '../store';
import { KeyedLock } from './locks';

/** Ids come from web addresses and name files here, so nothing else is ever joined to a path. */
const IMPORT_ID = /^imp_[A-Za-z0-9_-]{1,80}$/;
const RUN_ID = /^[A-Za-z0-9_-]{1,40}$/;

function safeId(id: string): string {
  if (!IMPORT_ID.test(id)) throw new StoreError('Unknown import', 404);
  return id;
}

export class WorkArea {
  readonly filesDir: string;
  readonly importsDir: string;
  readonly extractDir: string;
  /** Stored documents read again, and how the reading compares (never committed). */
  readonly rereadsDir: string;
  /** Pictures of PDFs' pages, a directory for each import waiting: made again whenever they are asked for. */
  readonly pagesDir: string;
  /** An import's record is written, and taken away, in the order asked for: an older one never lands last. */
  private readonly writes = new KeyedLock();

  constructor(readonly dir: string) {
    this.filesDir = path.join(dir, 'files');
    this.importsDir = path.join(dir, 'imports');
    this.extractDir = path.join(dir, 'extract');
    this.rereadsDir = path.join(dir, 'rereads');
    this.pagesDir = path.join(dir, 'pages');
  }

  async init(): Promise<void> {
    for (const d of [this.filesDir, this.importsDir, this.extractDir, this.rereadsDir]) await mkdir(d, { recursive: true, mode: 0o700 });
    // Whatever was drawn before the app stopped: some of it may be of imports that are gone.
    await rm(this.pagesDir, { recursive: true, force: true, maxRetries: 3 });
    await mkdir(this.pagesDir, { recursive: true, mode: 0o700 });
  }

  async saveReread(reread: Reread): Promise<void> {
    const file = path.join(this.rereadsDir, `${safeId(reread.importId)}.json`);
    const text = JSON.stringify(reread, null, 2);
    await this.writes.run(`reread:${reread.importId}`, () => atomicWrite(file, text, 0o600));
  }

  async removeReread(importId: string): Promise<void> {
    const file = path.join(this.rereadsDir, `${safeId(importId)}.json`);
    await this.writes.run(`reread:${importId}`, () => rm(file, { force: true }));
  }

  async loadRereads(): Promise<Reread[]> {
    let files: string[] = [];
    try {
      files = (await readdir(this.rereadsDir)).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const out: Reread[] = [];
    for (const f of files) {
      try {
        const reread = JSON.parse(await readFile(path.join(this.rereadsDir, f), 'utf8')) as Reread;
        safeId(reread.importId);
        out.push(reread);
      } catch {
        console.warn(`[work] ignoring unreadable re-reading ${f}`);
      }
    }
    return out;
  }

  filePath(doc: Pick<DocumentRef, 'sha256' | 'fileName'>): string {
    if (!/^[0-9a-f]{64}$/.test(doc.sha256)) throw new StoreError('Document not available', 404);
    const ext = path.extname(doc.fileName).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin';
    return path.join(this.filesDir, `${doc.sha256}${ext}`);
  }

  async saveFile(doc: Pick<DocumentRef, 'sha256' | 'fileName'>, bytes: Buffer): Promise<string> {
    const p = this.filePath(doc);
    await writeFile(p, bytes, { mode: 0o600 });
    return p;
  }

  async readFile(doc: Pick<DocumentRef, 'sha256' | 'fileName'>): Promise<Buffer> {
    return readFile(this.filePath(doc));
  }

  /** Saved as it is now, whatever is done to it while earlier saves of it finish. */
  async saveRecord(record: ImportRecord): Promise<void> {
    const file = path.join(this.importsDir, `${safeId(record.id)}.json`);
    const text = JSON.stringify(ImportRecordSchema.parse(record), null, 2);
    await this.writes.run(record.id, () => atomicWrite(file, text));
  }

  async loadAll(): Promise<ImportRecord[]> {
    const out: ImportRecord[] = [];
    let files: string[] = [];
    try {
      files = (await readdir(this.importsDir)).filter((f) => f.endsWith('.json'));
    } catch {
      return out;
    }
    for (const f of files) {
      try {
        const parsed = ImportRecordSchema.safeParse(JSON.parse(await readFile(path.join(this.importsDir, f), 'utf8')));
        if (parsed.success) out.push(parsed.data);
        else console.warn(`[work] ignoring unreadable pending import ${f}`);
      } catch {
        console.warn(`[work] ignoring unreadable pending import ${f}`);
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Remove a pending record; its file too unless another pending record shares it (or `keepFile`).
   */
  async remove(record: ImportRecord, others: ImportRecord[], opts: { keepFile?: boolean } = {}): Promise<void> {
    const id = safeId(record.id);
    await this.writes.run(id, () => rm(path.join(this.importsDir, `${id}.json`), { force: true }));
    await this.clearScratch(id);
    await this.clearPages(id);
    if (!opts.keepFile && !others.some((o) => o.id !== record.id && o.document.sha256 === record.document.sha256)) {
      await rm(this.filePath(record.document), { force: true });
    }
  }

  /** Where pictures of an import's pages are kept while it waits. */
  pagesOf(importId: string): string {
    return path.join(this.pagesDir, safeId(importId));
  }

  async clearPages(importId: string): Promise<void> {
    await rm(this.pagesOf(importId), { recursive: true, force: true, maxRetries: 3 });
  }

  /** A fresh, empty scratch directory for one reading: one stopped can still be writing in its own. */
  async scratch(importId: string, run: string): Promise<string> {
    const dir = this.scratchDir(importId, run);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Clear one reading's scratch directory, or (with no `run`) all of an import's. */
  async clearScratch(importId: string, run?: string): Promise<void> {
    await rm(this.scratchDir(importId, run), { recursive: true, force: true, maxRetries: 3 });
    // The import's own goes with its last reading's; while another reading is in it, it stays.
    if (run) await rmdir(this.scratchDir(importId)).catch(() => undefined);
  }

  private scratchDir(importId: string, run?: string): string {
    if (run !== undefined && !RUN_ID.test(run)) throw new StoreError('Unknown reading', 404);
    return path.join(this.extractDir, safeId(importId), ...(run === undefined ? [] : [run]));
  }
}
