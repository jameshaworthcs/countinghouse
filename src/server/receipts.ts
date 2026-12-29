// Receipts attached to transactions (docs/DATA_FORMAT.md, receipts.jsonl).
//
// The document is kept with your other documents (data/documents, served by id). When reading
// receipts is on (Settings → Models & import, off unless you turn it on), the model Settings →
// Models gives receipts reads it: the local model service (nothing leaves this machine), or Claude in
// a scratch directory holding only that file, with only the Read tool (the receipt and your category
// names go to Claude, and nothing else leaves). What it reads is a proposal: the split lines change
// only when you accept them.

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CategoryIndex } from '../shared/categories';
import { fromMinor } from '../shared/money';
import { ReceiptSchema, type InferenceProvenance, type Receipt, type Transaction } from '../shared/schema';
import { resolveTask, TASKS, type TaskChoice } from '../shared/tasks';
import { prepareImage } from './ingest/images';
import { renderPdfPages } from './ingest/inference-read';
import { type AgentRunOptions, type AgentRunResult } from './agents/claude';
import { fallbackChoiceOf } from './agents/run-model';
import type { Config } from './config';
import { currentActor } from './audit';
import { isDestinationApproved } from './models/registry';
import { isFallbackEligibleError, ModelRuntime } from './models/runtime';
import type { ModelAttachment } from './models/types';
import type { SessionLog } from './sessions';
import { nowISO, safeFileName, sha256 } from './fsutil';
import { documentId } from './ids';
import { StoreError, type Store } from './store';

export const RECEIPT_PROMPT_VERSION = 'receipt-2';
export const MAX_RECEIPT_BYTES = 15 * 1024 * 1024;
const TYPES: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/heic': '.heic', 'image/heif': '.heif', 'application/pdf': '.pdf' };

/** What the reader returns: the receipt as printed. */
const ReadingOutput = z.object({
  merchant: z.string().nullable(),
  date: z.string().nullable(),
  total: z.number().nullable(),
  lines: z.array(z.object({ description: z.string(), amount: z.number(), category: z.string().nullable() })).max(200),
  notes: z.array(z.string()).default([]),
});

export function receiptJsonSchema(categoryIds: string[]): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['merchant', 'date', 'total', 'lines', 'notes'],
    properties: {
      merchant: { type: ['string', 'null'], description: 'The shop or business, as printed' },
      date: { type: ['string', 'null'], description: 'The date on the receipt, YYYY-MM-DD' },
      total: { type: ['number', 'null'], description: 'The total paid, in pounds, as printed (positive)' },
      lines: {
        type: 'array',
        description: 'Every line that makes up the total, in order: items, and discounts, delivery or service charges as their own lines',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['description', 'amount', 'category'],
          properties: {
            description: { type: 'string' },
            amount: { type: 'number', description: 'In pounds as printed: positive for what was bought, negative for a discount or voucher' },
            category: { type: ['string', 'null'], enum: [...categoryIds, null], description: 'The category it belongs in, from the list, or null when unsure' },
          },
        },
      },
      notes: { type: 'array', items: { type: 'string' }, description: 'Anything that could not be read with certainty, in a few words each' },
    },
  };
}

export function receiptPrompt(t: Transaction, categories: { id: string; name: string; group?: string }[], attached = false): { system: string; user: string } {
  const system = `You read one shop receipt, bill or invoice and return its lines as JSON matching the schema exactly. Read only what is printed: never guess a line or an amount. Amounts are in pounds. Give every line that makes up the total, including discounts (negative), delivery and service charges. For each line choose the category it belongs in from the list given, or null when you are unsure. Say in notes anything you could not read with certainty.`;
  const user = [
    `${attached ? 'The receipt is attached (each image a page or a slice of it, in order).' : 'The receipt is the file in the current directory.'} It was attached to a payment of £${Math.abs(t.amount).toFixed(2)} on ${t.date}${t.payee ? ` to ${t.payee}` : ''}: its lines usually add up to that.`,
    '',
    'Categories (id: name):',
    ...categories.map((c) => `- ${c.id}: ${c.group ? `${c.group} › ` : ''}${c.name}`),
  ].join('\n');
  return { system, user };
}

const receiptId = (transactionId: string, sha: string) => `rct_${sha256(Buffer.from(`${transactionId}|${sha}`)).slice(0, 16)}`;

/**
 * Receipts to save, each worked out as it is written: the store goes through the list once nothing
 * else can write (`Store.upsertRecords`), so what `make` finds there is still so when it is saved. If
 * `make` throws, nothing is saved.
 */
function asWritten(make: () => Receipt): Receipt[] {
  const list: Receipt[] = [];
  list[Symbol.iterator] = function* () {
    yield make();
    return undefined;
  };
  return list;
}

/**
 * Take a document's file away once no receipt and no import keeps it, looked at by the file itself
 * (the same bytes under two names are one document in two files). Asked while nothing else can be
 * written (`Store.updateTransactions` with nothing to change), so none can come to keep it meanwhile.
 */
async function dropUnusedFile(store: Store, file: string): Promise<void> {
  await store.updateTransactions(() => {
    if (!store.receipts.some((r) => r.document.path === file) && !store.imports.some((i) => i.documentPath === file)) rmSync(store.documentAbsPath(file), { force: true });
    return [];
  }, 'receipt: file removed');
}

/** Which attaching of a receipt is the one there now: the same file attached again has the same id. */
const attachments = new Map<string, number>();
let attachedSoFar = 0;

/** Keep a receipt with your documents and attach it to a transaction. The same file twice is one receipt. */
export async function attachReceipt(store: Store, transactionId: string, file: { name: string; type: string; bytes: Buffer }): Promise<Receipt> {
  const t = store.transaction(transactionId);
  if (!t) throw new StoreError('Unknown transaction', 404);
  const ext = TYPES[file.type];
  if (!ext) throw new StoreError('A receipt is a photo (PNG, JPEG, WebP, HEIC) or a PDF.', 415);
  if (file.bytes.length > MAX_RECEIPT_BYTES) throw new StoreError('That file is over 15 MB.', 413);
  const sha = sha256(file.bytes);
  const id = receiptId(transactionId, sha);
  const there = () => store.receipts.find((r) => r.id === id);
  const existing = there();
  if (existing) return existing;
  const docPath = store.documentRel(sha, safeFileName(file.name || `receipt${ext}`), new Date());
  const stamp = nowISO();
  let receipt: Receipt | undefined;
  try {
    await store.upsertRecords(
      'receipts',
      // The file is put there in the same breath as the receipt that keeps it, so taking another receipt of the
      // same file off cannot take it from under this one.
      asWritten(() => {
        const same = there();
        if (same) return (receipt = same);
        const abs = store.documentAbsPath(docPath);
        if (!existsSync(abs)) {
          mkdirSync(path.dirname(abs), { recursive: true });
          writeFileSync(abs, file.bytes, { mode: 0o600 });
        }
        attachments.set(id, ++attachedSoFar);
        return (receipt = ReceiptSchema.parse({
          id,
          transactionId,
          document: { id: documentId(sha), sha256: sha, fileName: file.name || `receipt${ext}`, mediaType: file.type, size: file.bytes.length, path: docPath },
          status: 'attached',
          createdAt: stamp,
          updatedAt: stamp,
        }));
      }),
      `receipt: attached to ${t.payee ?? t.description} ${t.date}`,
    );
  } catch (err) {
    await dropUnusedFile(store, docPath).catch(() => undefined);
    throw err;
  }
  return receipt!;
}

export type ReceiptReader = (opts: AgentRunOptions) => Promise<AgentRunResult>;

/** Receipts being read now, each with its attaching (a "reading" one not here was cut off by a restart, and can be read again). */
const readingNow = new Map<string, number | undefined>();
const isBeingRead = (id: string) => readingNow.has(id) && readingNow.get(id) === attachments.get(id);

class ReceiptGone extends StoreError {
  constructor() {
    super('The receipt was taken off while it was being read.', 404);
  }
}

/**
 * Save what a reading makes of its receipt, as the receipt is when it is written. One taken off since
 * stays off, and the same file attached again meanwhile is another attaching, with a reading of its own.
 */
async function saveReading(store: Store, id: string, attaching: number | undefined, change: (receipt: Receipt) => Receipt, message: string): Promise<Receipt> {
  let saved: Receipt | undefined;
  await store.upsertRecords(
    'receipts',
    asWritten(() => {
      const receipt = attachments.get(id) === attaching ? store.receipts.find((r) => r.id === id) : undefined;
      if (!receipt) throw new ReceiptGone();
      return (saved = change(receipt));
    }),
    message,
  );
  return saved!;
}

/**
 * Read a receipt, when that is turned on, with the model Settings → Models gives receipts: its
 * lines, signed like the payment, each with a suggested category. A proposal: the transaction does
 * not change. Claude answers while you wait; the local model takes minutes, so its reading runs in
 * the background and the receipt says "reading" until it ends.
 */
export async function readReceipt(store: Store, config: Config, id: string, opts: { reader?: ReceiptReader; bin?: string; sessions?: SessionLog | undefined; models?: ModelRuntime | undefined; fetch?: typeof fetch; wait?: boolean } = {}): Promise<Receipt> {
  const settings = store.settings.extraction;
  if (!settings.readReceipts) throw new StoreError('Reading receipts is off: turn it on in Settings → Models & import.', 409);
  const receipt = store.receipts.find((r) => r.id === id);
  if (!receipt) throw new StoreError('Unknown receipt', 404);
  const t = store.transaction(receipt.transactionId);
  if (!t) throw new StoreError('The receipt’s transaction no longer exists', 404);
  if (isBeingRead(id)) return receipt;
  const attaching = attachments.get(id);
  const models = opts.models ?? ModelRuntime.fromConfig(config);
  const summaries = await models.registry.summaries();
  const choice = resolveTask('read-receipt', store.settings.models.tasks, summaries);
  const provider = models.registry.get(choice.engine);
  if (!provider && !opts.reader) throw new StoreError(`Model provider "${choice.engine}" is not configured on this server.`, 503);
  if (provider && !opts.reader) {
    models.assertAuthorized(choice.engine, 'read-receipt', store.settings);
    if (provider.meta.locality !== 'local' && !choice.fallback) {
      const st = await models.registry.statusOf(choice.engine);
      if (!st.available) throw new StoreError(`${provider.meta.label} is not available: ${st.detail}`, 503);
    }
  }
  const isLocal = provider?.meta.locality === 'local' || choice.engine === 'inference';
  if (!isLocal || opts.wait) return read(store, config, receipt, attaching, t, choice, models, opts);
  // Asked again while the models were looked at.
  if (isBeingRead(id)) return store.receipts.find((r) => r.id === id) ?? receipt;
  readingNow.set(id, attaching);
  const done = () => {
    if (readingNow.get(id) === attaching) readingNow.delete(id);
  };
  let marked: Receipt | undefined;
  try {
    marked = await saveReading(
      store,
      id,
      attaching,
      (now) => {
        const next = ReceiptSchema.parse({ ...now, status: 'reading', updatedAt: nowISO() });
        delete next.error;
        return next;
      },
      'receipt: reading',
    );
  } finally {
    // Not marked, so not read: it can be asked for again.
    if (!marked) done();
  }
  void read(store, config, marked, attaching, t, choice, models, opts)
    .catch((err: unknown) => {
      if (!(err instanceof ReceiptGone)) console.error('[receipts] A reading could not be saved:', err);
    })
    .finally(done);
  return marked;
}

async function read(store: Store, config: Config, receipt: Receipt, attaching: number | undefined, t: Transaction, choice: TaskChoice, models: ModelRuntime, opts: { reader?: ReceiptReader; bin?: string; sessions?: SessionLog | undefined; fetch?: typeof fetch }): Promise<Receipt> {
  const id = receipt.id;
  const settings = store.settings.extraction;
  const cats = new CategoryIndex(store.categories);
  const categories = store.categories.filter((c) => (c.kind === 'expense' || c.kind === 'income') && !c.hidden && c.parent).map((c) => ({ id: c.id, name: c.name, group: cats.get(c.parent)?.name }));
  // Its own directory: the reading of one attached before may still be using another.
  const scratch = path.join(config.workDir, 'extract', attaching === undefined ? id : `${id}-${attaching}`);
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const ext = TYPES[receipt.document.mediaType] ?? path.extname(receipt.document.fileName);
  const file = path.join(scratch, `receipt${ext}`);
  const stamp = nowISO();
  const schema = receiptJsonSchema(categories.map((c) => c.id));
  try {
    await copyFile(store.documentAbsPath(receipt.document.path!), file).catch((err: NodeJS.ErrnoException) => {
      throw err.code === 'ENOENT' ? new StoreError('Its file is no longer there.', 404) : err;
    });
    // Each reading is a session, with its transcript (sessions.ts).
    let lastSession: string | undefined;
    const once = async (c: TaskChoice, fallback?: { fallbackOf?: string; fallbackReason: string }): Promise<AgentRunResult & { engine: string; inference?: InferenceProvenance }> => {
      const provider = models.registry.get(c.engine);
      const inlineFiles = provider ? provider.meta.capabilities.fileMode === 'inline' : c.engine === 'inference';
      const local = provider?.meta.locality === 'local' || c.engine === 'inference';
      const { system, user } = receiptPrompt(t, categories, inlineFiles);
      const session = await opts.sessions?.start({
        kind: 'receipt',
        title: `Read a receipt for ${t.payee ?? t.description} on ${t.date}`,
        receiptId: receipt.id,
        transactionId: t.id,
        engine: c.engine,
        model: c.model,
        ...(local ? { thinking: c.thinking } : { effort: c.effort }),
        promptVersion: RECEIPT_PROMPT_VERSION,
        tools: inlineFiles ? [] : ['Read'],
        privacy: 'personal',
        startedBy: { actor: currentActor(), reason: 'Read the receipt attached to this payment' },
        ...(fallback?.fallbackOf ? { fallbackOf: fallback.fallbackOf } : {}),
        ...(fallback ? { fallbackReason: fallback.fallbackReason } : {}),
      });
      lastSession = session?.id;
      const run = async (transcript: AgentRunOptions['transcript']): Promise<AgentRunResult & { engine: string; inference?: InferenceProvenance }> => {
        if (!inlineFiles && opts.reader) {
          const r = await opts.reader({ bin: opts.bin ?? 'claude', cwd: scratch, prompt: user, systemPrompt: system, schema, tools: ['Read'], model: c.model, effort: c.effort, timeoutMs: Math.min(settings.timeoutSeconds, 600) * 1000, transcript });
          return { ...r, engine: c.engine };
        }
        const def = TASKS['read-receipt'];
        const attachments: ModelAttachment[] = [];
        if (inlineFiles) {
          const images = receipt.document.mediaType === 'application/pdf' ? await renderPdfPages(file, scratch) : (await prepareImage(await readFile(file), scratch, 'receipt')).files;
          for (const [i, f] of images.entries()) {
            attachments.push({ kind: 'image', mediaType: 'image/png', data: await readFile(f), name: path.basename(f), source: { receiptId: receipt.id, page: i + 1 } });
          }
        }
        const res = await models.run(
          {
            providerId: c.engine,
            model: c.model,
            task: 'read-receipt',
            privacy: 'personal',
            systemPrompt: system,
            prompt: user,
            attachments,
            scratchDir: scratch,
            schema: { name: 'receipt', schema },
            tools: inlineFiles ? [] : ['scratch-read'],
            thinking: c.thinking,
            effort: c.effort,
            maxTokens: def.maxTokens,
            priority: def.priority,
            runMinutes: def.runMinutes,
            timeoutMs: Math.min(settings.timeoutSeconds, 600) * 1000,
            transcript,
            describe: { model: c.model, systemPrompt: system, prompt: user, schema },
            ...(opts.fetch ? { fetch: opts.fetch } : {}),
          },
          store.settings,
        );
        return {
          output: res.output,
          model: res.model,
          ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
          durationMs: res.durationMs,
          engine: res.engine,
          ...(res.inference ? { inference: res.inference } : {}),
        };
      };
      return session ? session.run(run) : run(undefined);
    };
    let result: AgentRunResult & { engine: string; inference?: InferenceProvenance };
    try {
      result = await once(choice);
    } catch (err) {
      const fb = fallbackChoiceOf('read-receipt', choice, store.settings, await models.registry.summaries());
      const fbProvider = fb ? models.registry.get(fb.engine) : undefined;
      const fbOk = Boolean(opts.reader) || (Boolean(fbProvider) && (await models.registry.statusOf(fbProvider!.meta.id)).available && isDestinationApproved(fbProvider!.meta, store.settings));
      if (!fb || !fbOk || !isFallbackEligibleError(err)) throw err;
      result = await once(fb, { ...(lastSession ? { fallbackOf: lastSession } : {}), fallbackReason: (err as Error).message });
    }
    const out = ReadingOutput.parse(result.output);
    const sign = t.amount < 0 ? -1 : 1;
    const known = new Set(categories.map((c) => c.id));
    const money = (v: number) => fromMinor(Math.round(v * 100));
    const reading = {
      engine: result.engine,
      model: result.model,
      promptVersion: RECEIPT_PROMPT_VERSION,
      at: stamp,
      ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      ...(result.inference ? { inference: result.inference } : {}),
      merchant: out.merchant,
      date: out.date && /^\d{4}-\d{2}-\d{2}$/.test(out.date) ? out.date : null,
      total: out.total === null ? null : money(Math.abs(out.total)),
      lines: out.lines.map((l) => ({ description: l.description.slice(0, 200), amount: money(sign * l.amount), category: l.category && known.has(l.category) ? l.category : null })),
      notes: out.notes.map((n) => n.slice(0, 300)),
    };
    return await saveReading(
      store,
      id,
      attaching,
      (now) => {
        const next = ReceiptSchema.parse({ ...now, status: 'read', reading, updatedAt: stamp });
        delete next.error;
        return next;
      },
      `receipt: read (${reading.lines.length} lines)`,
    );
  } catch (err) {
    if (err instanceof ReceiptGone) throw err;
    return await saveReading(store, id, attaching, (now) => ReceiptSchema.parse({ ...now, status: 'failed', error: (err as Error).message.slice(0, 500), updatedAt: stamp }), 'receipt: could not be read');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Take a receipt off its transaction. Its file goes too, unless something else keeps it. */
export async function detachReceipt(store: Store, id: string): Promise<void> {
  const receipt = store.receipts.find((r) => r.id === id);
  if (!receipt) throw new StoreError('Unknown receipt', 404);
  await store.removeRecords('receipts', [id], 'receipt: removed');
  if (receipt.document.path) await dropUnusedFile(store, receipt.document.path);
}
