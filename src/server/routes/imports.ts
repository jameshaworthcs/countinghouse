// Upload, review and commit.

import { readFile } from 'node:fs/promises';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { ImportHistoryResponse, ImportListResponse, ImportPageLinesResponse, ImportPagesResponse, ImportView } from '../../shared/api';
import { isModelEngine } from '../../shared/providers';
import { CsvProfileSchema, DraftSchema, DraftSectionSchema, ExtractionEnginePreferenceSchema, SlugSchema, type Draft, type ImportRecord } from '../../shared/schema';
import { EFFORTS } from '../../shared/tasks';
import { readJson, type AppContext } from '../context';
import { detectKind } from '../ingest/detect';
import { nowISO } from '../fsutil';
import { promptVersion } from '../ingest/prompt';
import { ImportConflict, type Seen } from '../ingest/service';
import { sheetRowsSafe } from '../ingest/xlsx';
import { StoreError, type ImportSummary } from '../store';

/** A document's bytes; a 404 when its file is no longer on the disk. */
const readDocument = (file: string) =>
  readFile(file).catch((err: NodeJS.ErrnoException) => {
    throw err.code === 'ENOENT' ? new StoreError('That document’s file is no longer there.', 404) : err;
  });

/** Committed imports on a page of the Import page's History. */
const HISTORY_PAGE_SIZE = 25;

function contentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * The latest committed first, as History dates them. Imports committed together (Commit all ready)
 * go the latest uploaded first. Times are compared as instants: the offsets change with the clocks.
 */
function latestCommittedFirst(a: ImportSummary, b: ImportSummary): number {
  const at = (iso: string) => Date.parse(iso);
  return at(b.committedAt ?? b.createdAt) - at(a.committedAt ?? a.createdAt) || at(b.createdAt) - at(a.createdAt) || b.id.localeCompare(a.id);
}

/**
 * What a change was made from: the import, the `revision` of the copy it was made from and the
 * reading its rows are from (`runId`). The review page sends all three, and a change from an older
 * copy is refused (409); the terminal and older pages may leave them out.
 */
const SeenSchema = z.object({ importId: z.string().max(80).optional(), revision: z.number().int().nonnegative().optional(), runId: z.string().max(40).optional() });

/** What the sender saw, once it is sure the change is meant for this import and not another. */
function seenOf(c: Context, body: z.infer<typeof SeenSchema>): Seen {
  if (body.importId !== undefined && body.importId !== c.req.param('id')) throw new StoreError('This was sent for another import: reload the page, and check it before you save.', 400);
  return { revision: body.revision, runId: body.runId };
}

/** `?revision=`, for requests with no body. */
function seenInQuery(c: Context): Seen {
  const revision = c.req.query('revision');
  if (revision === undefined) return {};
  if (!/^\d{1,9}$/.test(revision)) throw new StoreError('revision: a whole number');
  return { revision: Number(revision) };
}

/** `{ importId?, revision?, runId?, draft? }`, a draft on its own, or nothing. */
async function readChange(c: Context): Promise<{ seen: Seen; draft?: Draft }> {
  const text = await c.req.text();
  if (!text.trim()) return { seen: {} };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new StoreError('Request body must be JSON');
  }
  const sent = SeenSchema.safeParse(body);
  if (!sent.success) throw new StoreError(`Invalid request: ${sent.error.issues[0]?.path.join('.') || 'body'}: ${sent.error.issues[0]?.message ?? ''}`);
  const seen = seenOf(c, sent.data);
  const asked = body as { draft?: unknown; sections?: unknown; documentType?: unknown };
  const draft = asked.sections !== undefined || asked.documentType !== undefined ? body : asked.draft;
  if (draft === undefined || draft === null) return { seen };
  const parsed = DraftSchema.safeParse(draft);
  if (!parsed.success) throw new StoreError(`Invalid draft: ${parsed.error.issues[0]?.message ?? ''}`);
  return { seen, draft: parsed.data };
}

export function importRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  const svc = ctx.imports;

  const viewOf = (rec: ImportRecord): ImportView => {
    const pending = svc.getPending(rec.id);
    const nothingNew = pending ? svc.novelty().get(pending.id) : undefined;
    const overlaps = pending ? svc.overlapViews(pending) : undefined;
    const others = pending?.status === 'review' ? (pending.draft?.sections ?? []).flatMap((s) => [svc.otherAccount(s)].flatMap((o) => (o ? [[s.key, o] as const] : []))) : [];
    return {
      ...rec,
      ...(pending ? { readiness: svc.readiness(pending, nothingNew), links: svc.linkViews(pending) } : {}),
      ...(overlaps && Object.keys(overlaps).length ? { overlaps } : {}),
      ...(others.length ? { otherAccounts: Object.fromEntries(others) } : {}),
      ...(nothingNew ? { nothingNew } : {}),
    };
  };

  // A change refused because the import moved on says how, and gives the import as it is now.
  app.onError((err, c) => {
    if (err instanceof ImportConflict) return c.json({ error: err.message, code: err.code, ...(err.record ? { latest: viewOf(err.record) } : {}) }, 409);
    throw err;
  });

  app.get('/', (c) => {
    const novelty = svc.novelty();
    const body: ImportListResponse = {
      pending: svc.listPending().map((r) => {
        const nothingNew = novelty.get(r.id);
        return { ...r, readiness: svc.readiness(r, nothingNew), ...(nothingNew ? { nothingNew } : {}) };
      }),
    };
    return c.json(body);
  });

  /**
   * Every committed import, a page at a time (`?page=`, from 1), for the Import page's History.
   * `?q=` keeps those whose name, file name, kind or accounts have every word of it.
   */
  app.get('/history', (c) => {
    const words = (c.req.query('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const haystack = (i: ImportSummary) =>
      [i.label?.text, i.fileName, i.documentType?.replace(/_/g, ' '), ...i.sections.map((s) => ctx.store.account(s.accountId)?.name)].filter(Boolean).join(' ').toLowerCase();
    const all = [...ctx.store.imports].filter((i) => !words.length || words.every((w) => haystack(i).includes(w))).sort(latestCommittedFirst);
    // A naming run you started, while it waits or runs: History's button says so rather than start another.
    const naming = ctx.runner?.list().find((j) => j.kind === 'label-imports' && j.trigger === 'owner' && (j.status === 'queued' || j.status === 'running'));
    const pages = Math.max(1, Math.ceil(all.length / HISTORY_PAGE_SIZE));
    const page = Math.min(pages, Math.max(1, Math.trunc(Number(c.req.query('page'))) || 1));
    const body: ImportHistoryResponse = {
      items: all.slice((page - 1) * HISTORY_PAGE_SIZE, page * HISTORY_PAGE_SIZE).map((i) => ({
        id: i.id,
        createdAt: i.createdAt,
        fileName: i.fileName,
        ...(i.label ? { label: { text: i.label.text, setBy: i.label.provenance.setBy } } : {}),
        mediaType: i.mediaType,
        documentId: i.documentId,
        ...(i.committedAt ? { committedAt: i.committedAt } : {}),
        ...(i.engine ? { engine: i.engine } : {}),
        ...(i.result ? { result: i.result } : {}),
      })),
      total: all.length,
      unnamed: ctx.store.imports.filter((i) => i.committedAt && !i.label).length,
      ...(naming ? { naming: naming.status as 'queued' | 'running' } : {}),
      page,
      pageSize: HISTORY_PAGE_SIZE,
    };
    return c.json(body);
  });

  /** multipart/form-data: file (repeatable), lastModified (repeatable, ms since epoch), accountId? */
  app.post('/', async (c) => {
    const form = await c.req.parseBody({ all: true });
    const files = ([] as unknown[]).concat(form.file ?? form['file[]'] ?? []).filter((f): f is File => f instanceof File);
    if (!files.length) throw new StoreError('No files uploaded (field name "file").');
    const lastModified = ([] as unknown[]).concat(form.lastModified ?? []).map(String);
    const accountId = typeof form.accountId === 'string' && form.accountId ? form.accountId : undefined;
    const force = form.force === '1';
    const results = [];
    for (const [i, file] of files.entries()) {
      try {
        const bytes = Buffer.from(await file.arrayBuffer());
        const lm = Number(lastModified[i] ?? file.lastModified);
        const res = await svc.create({
          fileName: file.name || `upload-${i + 1}`,
          bytes,
          origin: 'upload',
          hintAccountId: accountId,
          force,
          ...(Number.isFinite(lm) && lm > 0 ? { lastModified: new Date(lm).toISOString() } : {}),
        });
        results.push({ fileName: file.name, id: res.record?.id, duplicateOf: res.duplicateOf ? { id: res.duplicateOf.id } : undefined, ...(res.pinnedTo ? { pinnedTo: res.pinnedTo } : {}) });
      } catch (err) {
        results.push({ fileName: file.name, error: (err as Error).message });
      }
    }
    return c.json({ results }, 201);
  });

  /**
   * Committed documents worth reading again, and any re-reading of them: read by an older version of
   * the reader, or a CSV whose columns were worked out automatically (a layout may fit it now).
   */
  app.get('/rereads', (c) => {
    // The reader now: extract-14 when it reads everything a document prints (prompt.ts).
    const current = promptVersion(ctx.store.settings.extraction.readEverything);
    const number = (v: string | undefined) => Number(/extract-(\d+)/.exec(v ?? '')?.[1] ?? 0);
    return c.json({
      current,
      enabled: ctx.store.settings.extraction.rereadDocuments,
      older: ctx.store.imports
        .filter((i) => !i.result?.nothingNew && ((isModelEngine(i.engine) && number(i.engineVersion) < number(current)) || (i.engine === 'csv' && /auto-detected/.test(i.detail ?? ''))))
        .map((i) => ({ id: i.id, fileName: i.fileName, engineVersion: i.engineVersion ?? null, reason: i.engine === 'csv' ? 'columns worked out' : null, committedAt: i.committedAt ?? null, reread: svc.getReread(i.id)?.status ?? null })),
      rereads: svc.listRereads(),
    });
  });
  /** `{ committed, dismissed, skipped, failed }`: each import's own outcome (one that fails stops no other). */
  app.post('/commit-ready', async (c) => c.json(await svc.commitReady()));

  /** Dismiss every import that adds nothing new (their documents are filed, nothing recorded): `{ dismissed, skipped, failed }`. */
  app.post('/dismiss-nothing-new', async (c) => c.json(await svc.dismissNothingNew()));

  /** Re-draft every unedited import waiting for review from its stored reading (no model calls). */
  app.post('/redraft-waiting', async (c) => {
    await svc.redraftWaiting();
    const novelty = svc.novelty();
    return c.json({
      pending: svc.listPending().map((r) => {
        const nothingNew = novelty.get(r.id);
        return { ...r, readiness: svc.readiness(r, nothingNew), ...(nothingNew ? { nothingNew } : {}) };
      }),
    });
  });

  app.get('/:id', async (c) => {
    const rec = await svc.get(c.req.param('id'));
    if (!rec) throw new StoreError('Unknown import', 404);
    return c.json(viewOf(rec));
  });

  // ─── Linking the two legs of a transfer before commit (ingest/links.ts) ──────────────────────

  /** What a row could be linked to: rows of imports waiting for review, and recorded transactions. */
  app.get('/:id/rows/:key/links', (c) => c.json({ candidates: svc.linkCandidates({ importId: c.req.param('id'), key: c.req.param('key') }) }));

  /** Link a row to a row of an import waiting for review (`importId`, `key`) or a recorded transaction (`transactionId`). */
  app.post('/:id/rows/:key/link', async (c) => {
    // Here `importId` is the other row's import, so only the revision says what was seen.
    const revision = z.number().int().nonnegative().optional();
    const { revision: seen, ...to } = await readJson(c, z.union([z.object({ importId: z.string().min(1).max(80), key: z.string().min(1).max(40), revision }), z.object({ transactionId: z.string().min(1).max(80), revision })]));
    return c.json(await svc.linkRow({ importId: c.req.param('id'), key: c.req.param('key') }, to, { revision: seen }));
  });

  /** Take a row's link away: yours (from both rows) or the one the draft found. */
  app.delete('/:id/rows/:key/link', async (c) => c.json(await svc.unlinkRow({ importId: c.req.param('id'), key: c.req.param('key') }, seenInQuery(c))));

  /**
   * Your name for a committed import (`{ "text": "…" }`), which Claude never replaces; `null` takes
   * it away. Only you can: no token's scopes reach this route.
   */
  app.put('/:id/label', async (c) => {
    const body = await readJson(c, z.object({ text: z.string().max(200).nullable() }));
    const id = c.req.param('id');
    const rec = svc.getPending(id) ? undefined : await ctx.store.readImport(id);
    if (!rec) throw new StoreError('Only a committed import can be named.', 404);
    const text = body.text?.replace(/\s+/g, ' ').trim();
    if (text !== undefined && (text.length < 1 || text.length > 120)) throw new StoreError('A name is 1 to 120 characters.');
    const { label: _old, ...rest } = rec;
    await ctx.store.saveImport(text ? { ...rest, label: { text, provenance: { setBy: 'owner' }, at: nowISO() } } : rest, `import: ${id} ${text ? 'named' : 'name taken away'}`);
    return c.json({ id, ...(text ? { label: { text, setBy: 'owner' } } : {}) });
  });

  app.put('/:id/draft', async (c) => {
    const { seen, draft } = await readChange(c);
    if (!draft) throw new StoreError('Invalid draft: there is none to save');
    return c.json(await svc.updateDraft(c.req.param('id'), draft, seen));
  });

  app.post('/:id/commit', async (c) => {
    const { seen, draft } = await readChange(c);
    return c.json(await svc.commit(c.req.param('id'), draft, seen));
  });

  app.post('/:id/dismiss', async (c) => c.json(await svc.dismiss(c.req.param('id'), (await readChange(c)).seen)));
  /** A section as it would be in the account chosen for it on the review page. Nothing is saved. */
  app.post('/:id/sections/redraft', async (c) => {
    const body = await readJson(c, SeenSchema.extend({ section: DraftSectionSchema }));
    return c.json(svc.redraftSection(body.section, c.req.param('id'), seenOf(c, body)));
  });
  /** A document filed as adding nothing new, back in review as an import of its own. */
  app.post('/:id/reopen', async (c) => c.json(await svc.reopen(c.req.param('id')), 201));

  // ─── Reading a stored document again (docs/INGESTION.md): yours only, and off unless turned on ──

  app.get('/:id/reread', (c) => c.json(svc.getReread(c.req.param('id')) ?? null));
  app.post('/:id/reread', async (c) => c.json(await svc.startReread(c.req.param('id')), 202));
  app.post('/:id/reread/apply', async (c) => {
    const body = await readJson(c, z.object({ key: z.string().min(1).max(80) }));
    return c.json(await svc.applyReread(c.req.param('id'), body.key));
  });
  app.delete('/:id/reread', async (c) => {
    await svc.forgetReread(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/:id/reprocess', async (c) => {
    const body = await readJson(c, z.object({ engine: ExtractionEnginePreferenceSchema.optional(), model: z.string().max(120).optional(), verifyModel: z.string().max(120).optional(), effort: z.enum(EFFORTS).optional(), thinking: z.boolean().optional(), readAs: z.enum(['document', 'columns']).optional(), interrupt: z.boolean().optional(), revision: SeenSchema.shape.revision }));
    // Server-side destination consent check on BOTH resolved read and check routes (including default/empty
    // and interrupt/readAs-only requests) BEFORE interrupting or mutating the pending import.
    if (body.engine && isModelEngine(body.engine)) {
      ctx.models.assertAuthorized(body.engine, 'read-document', ctx.store.settings);
    }
    const resolved = await svc.readChoices(body);
    if (isModelEngine(resolved.read.engine)) {
      ctx.models.assertAuthorized(resolved.read.engine, 'read-document', ctx.store.settings);
    }
    if (isModelEngine(resolved.check.engine)) {
      ctx.models.assertAuthorized(resolved.check.engine, 'check-reading', ctx.store.settings);
    }
    return c.json(await svc.reprocess(c.req.param('id'), body));
  });

  app.post('/:id/refresh', async (c) => c.json(await svc.refreshDraft(c.req.param('id'), (await readChange(c)).seen)));

  app.post('/:id/hint', async (c) => {
    const body = await readJson(c, SeenSchema.extend({ accountId: SlugSchema.nullable() }));
    return c.json(await svc.setHint(c.req.param('id'), body.accountId ?? undefined, seenOf(c, body)));
  });

  app.post('/:id/mapping', async (c) => {
    const body = await readJson(c, SeenSchema.extend({ profile: CsvProfileSchema, saveAs: z.string().min(1).max(80).optional() }));
    return c.json(await svc.applyMapping(c.req.param('id'), body.profile, body.saveAs, seenOf(c, body)));
  });

  app.delete('/:id', async (c) => {
    await svc.discard(c.req.param('id'), seenInQuery(c));
    return c.json({ ok: true });
  });

  /** A spreadsheet's table (its first, or the sheet named by `?sheet=`), for side-by-side review. */
  app.get('/:id/table', async (c) => {
    const rec = await svc.get(c.req.param('id'));
    if (!rec) throw new StoreError('Unknown import', 404);
    const pending = svc.getPending(rec.id);
    const file = pending ? svc.workFile(pending) : rec.document.path ? ctx.store.documentAbsPath(rec.document.path) : null;
    if (!file) throw new StoreError('Document not available', 404);
    const bytes = await readDocument(file);
    if (detectKind(rec.document.fileName, bytes) !== 'xlsx') throw new StoreError('Not a spreadsheet', 404);
    const { rows, sheet, sheets } = await sheetRowsSafe(bytes, c.req.query('sheet') || undefined);
    return c.json({ sheet, sheets, rows: rows.slice(0, 500), total: rows.length });
  });

  // ─── A PDF's pages, for side-by-side review (ingest/pdf-pages.ts): reading only, by id ───────

  /** `:page`: a whole number from 1. Whether the document has it is for the service to say (404). */
  const pageParam = (c: Context): number => {
    const page = c.req.param('page') ?? '';
    if (!/^[1-9]\d{0,5}$/.test(page)) throw new StoreError('page: a whole number, from 1', 400);
    return Number(page);
  };

  /** How many pages the PDF has, and each one's size in points. 404 when it is not a PDF. */
  app.get('/:id/pages', async (c) => {
    const body: ImportPagesResponse = await svc.pdfPages(c.req.param('id'));
    return c.json(body);
  });

  /** One page as a PNG, at 150 dots an inch. (security.ts has every answer under /api kept by no browser.) */
  app.get('/:id/pages/:page', async (c) => {
    const png = await svc.pageImage(c.req.param('id'), pageParam(c));
    return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=300' } });
  });

  /** The lines of words on a page and where each is, or (`?q=`) those with it in: to mark what was read. */
  app.get('/:id/pages/:page/lines', async (c) => {
    const page = pageParam(c);
    const q = c.req.query('q');
    if (q !== undefined && q.length > 200) throw new StoreError('q: at most 200 characters', 400);
    const body: ImportPageLinesResponse = { page, lines: await svc.pageLines(c.req.param('id'), page, q) };
    return c.json(body);
  });

  /** The original document, for side-by-side review. */
  app.get('/:id/file', async (c) => {
    const rec = await svc.get(c.req.param('id'));
    if (!rec) throw new StoreError('Unknown import', 404);
    const pending = svc.getPending(rec.id);
    const file = pending ? svc.workFile(pending) : rec.document.path ? ctx.store.documentAbsPath(rec.document.path) : null;
    if (!file) throw new StoreError('Document not available', 404);
    const bytes = await readDocument(file);
    const mediaType = rec.document.mediaType.startsWith('text/') || rec.document.mediaType.includes('ofx') || rec.document.mediaType.includes('qif') ? 'text/plain; charset=utf-8' : rec.document.mediaType;
    return new Response(bytes, {
      headers: { 'Content-Type': mediaType, 'Content-Disposition': contentDisposition(rec.document.fileName), 'Cache-Control': 'private, max-age=300' },
    });
  });

  return app;
}

export function documentRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  app.get('/:docId', async (c) => {
    // A statement or screenshot an import filed, or a receipt on a transaction: by id, never by path.
    const id = c.req.param('docId');
    const summary = ctx.store.imports.find((i) => i.documentId === id);
    const receipt = summary ? undefined : ctx.store.receipts.find((r) => r.document.id === id);
    const doc = summary?.documentPath ? { path: summary.documentPath, mediaType: summary.mediaType, fileName: summary.fileName } : receipt?.document.path ? { path: receipt.document.path, mediaType: receipt.document.mediaType, fileName: receipt.document.fileName } : undefined;
    if (!doc) throw new StoreError('Unknown document', 404);
    const bytes = await readDocument(ctx.store.documentAbsPath(doc.path));
    const mediaType = doc.mediaType.startsWith('image/') || doc.mediaType === 'application/pdf' || /spreadsheet|ms-excel/.test(doc.mediaType) ? doc.mediaType : 'text/plain; charset=utf-8';
    return new Response(bytes, { headers: { 'Content-Type': mediaType, 'Content-Disposition': contentDisposition(doc.fileName), 'Cache-Control': 'private, max-age=3600' } });
  });
  return app;
}
