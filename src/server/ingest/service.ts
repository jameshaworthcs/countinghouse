// The import pipeline: upload → (queue) → parse or extract → draft → review → commit.

import { EventEmitter } from 'node:events';
import { copyFile, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ACCOUNT_TYPE_META, sideOf, slugify } from '../../shared/accounts';
import { fallbackPayeeOf, type CategoriseResult } from '../../shared/categorise';
import type { DraftLinkView, DraftOverlapView, LinkCandidate, Reread } from '../../shared/api';
import { CategoryIndex } from '../../shared/categories';
import { catalogInstitution, findInstitution } from '../../shared/institutions';
import { diffDays, today } from '../../shared/dates';
import { formatMoney, toMinor } from '../../shared/money';
import { tidyPlace } from '../../shared/places';
import { isCancelled, isReinvested, sectionChecks } from '../../shared/review';
import {
  CsvProfileSchema,
  DraftSchema,
  type AccountType,
  type CsvProfile,
  type Draft,
  type DraftSection,
  type DraftTransaction,
  type EngineId,
  type Extraction,
  type ExtractionEnginePreference,
  type ImportRecord,
  type Transaction,
} from '../../shared/schema';
import { currentActor, runAs } from '../audit';
import { categoriserFor } from '../categoriser';
import type { Config } from '../config';
import { Limiter, msSince, Mutex, nowISO, randomHex, sha256 } from '../fsutil';
import { balanceId, documentId, importId, transactionId } from '../ids';
import { recordInstrumentsFromHoldings } from '../instruments';
import type { SessionRecord } from '../../shared/sessions';
import type { SessionLog, TranscriptSink } from '../sessions';
import { StoreError, type ImportSummary, type Store } from '../store';
import { coveredSpans } from '../../shared/coverage';
import { spaceMove } from '../../shared/spaces';
import { giftAidReceiptDay } from '../../shared/tax-figures';
import { hasNumberInDoubt, markNotPrinted, numbersInDoubt } from './account-number';
import { readEmptyList, readsNothing, type EmptyList } from './empty-list';
import { GOVUK_ENGINE_VERSION, pdfText, readGovUkPage, readHmrcForm } from './govuk';
import { II_PDF_ENGINE_VERSION, readIiTransactions } from './ii-pdf';
import { PAYSLIP_ENGINE_VERSION, readPayslipPage } from './payslips';
import { balanceByYou, commitDraft, reuseNewAccounts } from './commit';
import { linkTransfers } from '../enrich';
import { BUILTIN_CSV_PROFILES } from './csv-profiles';
import { candidateOf, classifyDuplicates, recheckDraft, sameClockImports, sameTradeFund } from './dedup';
import { compareReading, newPrinted } from './reread';
import { CSV_ENGINE_VERSION, csvProblemNotes, findProfile, learnDirection, normHeader, parseWithProfile, readCsvRows, suggestMapping, withCardSigns } from './csv';
import { HOLDINGS_CSV_VERSION, parseHoldingsCsv } from './holdings-csv';
import { INVESTMENT_CSV_VERSION, parseInvestmentCsv } from './investment-csv';
import { PENSION_CSV_VERSION, parseContributionsCsv, parseFundTradesCsv } from './pension-csv';
import { decodeTextFile, detectKind, MAX_UPLOAD_BYTES, mediaTypeFor } from './detect';
import { buildDraft, emptyListDraft, draftIsClean, exportDate, fitsStoreAccount, matchBatchRows, movedTo, otherAccountOf, providerOf, rowInAccount, type BatchEvidence, type ChosenAccount } from './draft';
import { onlyKind } from './match';
import { asTransferLeg, checkPlaces, findRow, hasYourLinks, keepLinks, keepLinksAcross, keepYourLinks, linkCandidates, linkedDraft, linkViews, notATransfer, notTwoSides, oppositeAmounts, placesOf, replaceRow, restoreLegs, sameAccount, sectionAccount, withoutLink, yourMatches, type FoundRow, type RowRef, type SectionAccount } from './links';
import { KeyedLock } from './locks';
import { assessNovelty, mentionedPayments, type NothingNew } from './novelty';
import { assessReading, chooseReading, compareReadings, mayBeAnOffer, sameText, shortModel } from './verify';
import type { EngineResult } from './engines';
import { normaliseExtraction } from './normalise';
import { fallbackChoiceOf } from '../agents/run-model';
import { ORDERS_CSV_VERSION, parseOrdersCsv } from '../feeds/t212-orders';
import { isPartFilled } from '../../shared/feeds';
import { isDestinationApproved } from '../models/registry';
import { isFallbackEligibleError, ModelRuntime } from '../models/runtime';
import type { ModelAttachment } from '../models/types';
import { isDeterministicEngine } from '../../shared/providers';
import { claudeChoice, choiceName, isInferenceAlias, providerFitsTask, resolveInstitutionOverrides, resolveTask, TASKS, type Effort, type InstitutionOverride, type TaskChoice, type TaskEngine } from '../../shared/tasks';
import { captureDate, imageInfo, prepareImage } from './images';
import { extractWithOcr, OCR_ENGINE_VERSION } from './ocr';
import { OFX_ENGINE_VERSION, parseOfx } from './ofx';
import { extractionJsonSchema, readerVersion, systemPrompt, userPrompt } from './prompt';
import { indexText, rowsInFull, totalsOnly, type TextIndex } from './pdf-grounding';
import { hasFormFields, pageLines, pdfInfo, renderPage, type PageLine, type PdfInfo } from './pdf-pages';
import { parseQif, QIF_ENGINE_VERSION } from './qif';
import { parseSantanderTxt, SANTANDER_ENGINE_VERSION } from './santander';
import { WorkArea } from './workarea';
import { checkEarnedPay } from './timesheet';
import { looksLikeLedger, sheetRowsSafe, workbookSheetsSafe, workbookText, XLSX_ENGINE_VERSION, type Sheet, type SheetTable } from './xlsx';

export interface CreateImportInput {
  fileName: string;
  bytes: Buffer;
  lastModified?: string | undefined;
  origin: ImportRecord['origin'];
  hintAccountId?: string | undefined;
  /** Import even if this exact file was committed before. */
  force?: boolean;
}

export interface CreateImportResult {
  record?: ImportRecord;
  duplicateOf?: ImportSummary | ImportRecord;
  /** The file was waiting already, and now goes to the account this upload was pinned to. */
  pinnedTo?: string;
}

/**
 * What a change was made from: the import as it was then, by its `revision`, and the reading its rows
 * are from (`runId`; empty for one from before readings had ids).
 */
export interface Seen {
  revision?: number | undefined;
  runId?: string | undefined;
}

/** As many earlier readings as an import remembers: a page open since before the last of them is refused. */
const PAST_READINGS = 20;

/** Give an import another reading's id, and remember the one it had: changes kept over the new one are from it. */
function startRun(record: ImportRecord, runId: string): void {
  record.pastRunIds = [...new Set([...(record.pastRunIds ?? []), record.runId ?? ''])].slice(-PAST_READINGS);
  record.runId = runId;
}

/** The reading an import's draft has its rows from: the latest, unless you kept your changes over it. */
const readingOf = (record: ImportRecord) => record.draftRunId ?? record.runId ?? '';

const INTERRUPTED = 'Interrupted while reading when the server stopped — click Read again to retry.';

/**
 * A change refused because of what happened to the import meanwhile (409), with the import as it is:
 * - `stale`: it changed since the copy the change was made from, and nothing of yours was saved;
 * - `kept`: your draft was saved, with something marked on it to check;
 * - `busy`: it is being committed.
 */
export class ImportConflict extends StoreError {
  constructor(
    message: string,
    readonly code: 'stale' | 'kept' | 'busy',
    readonly record?: ImportRecord,
  ) {
    super(message, 409);
  }
}

/** What became of each import, when several are committed or dismissed at once. */
export interface Outcomes {
  /** Left for you to look at, and why. */
  skipped: { id: string; reasons: string[] }[];
  /** Could not be done, though nothing on them needed a look: each still waits. */
  failed: { id: string; fileName: string; error: string }[];
}
export type CommitReadyResult = Outcomes & { committed: string[]; dismissed: string[] };
export type DismissNothingNewResult = Outcomes & { dismissed: string[] };

/** What is said of the rows a reader on this machine left out as it could not read them: a warning, so the import waits for you. */
const notHere = (rows: readonly string[]): string[] => (rows.length ? [`${rows.length === 1 ? 'A row is' : `${rows.length} rows are`} not here, as ${rows.length === 1 ? 'it' : 'they'} could not be read (${rows.slice(0, 10).join('; ')}${rows.length > 10 ? `; and ${rows.length - 10} more` : ''}): check the file.`] : []);

const CARD_STYLE_WARNING = 'The amounts were read card style, money out positive: the file is for a credit card, and its purchases and payments only have the right signs that way round.';

/** Screenshots uploaded within this long of each other were uploaded together. */
const UPLOADED_TOGETHER_MS = 2 * 60_000;
/** Statements/exports and screenshots uploaded within this long are part of one upload session. */
const SESSION_UPLOAD_MS = 3 * 60_000;
/** Max gap (days) between a statement's dates and a follow-on screenshot uploaded in the same session. */
const SESSION_CONTINUITY_DAYS = 40;
/** Screenshots taken within this long of each other, on one phone, were taken together. */
const TAKEN_TOGETHER_MS = 10 * 60_000;

/** The earliest and latest date shown on a document's first section or raw extraction. */
function dateBoundsOf(record: ImportRecord): { from: string; to: string } | undefined {
  const dates: string[] = [];
  const rawAcc = record.extraction.raw?.accounts[0];
  if (rawAcc) {
    for (const t of rawAcc.transactions) dates.push(t.date);
    if (rawAcc.periodStart) dates.push(rawAcc.periodStart);
    if (rawAcc.periodEnd) dates.push(rawAcc.periodEnd);
    if (rawAcc.balanceDate) dates.push(rawAcc.balanceDate);
    if (rawAcc.listShows?.from) dates.push(rawAcc.listShows.from);
    if (rawAcc.listShows?.to) dates.push(rawAcc.listShows.to);
  }
  const sec = record.draft?.sections.find((s) => s.target.mode !== 'skip');
  if (sec) {
    for (const t of sec.transactions) dates.push(t.date);
    if (sec.periodStart) dates.push(sec.periodStart);
    if (sec.periodEnd) dates.push(sec.periodEnd);
    if (sec.balanceDate) dates.push(sec.balanceDate);
  }
  if (!dates.length && record.document.capturedOn) dates.push(record.document.capturedOn);
  if (!dates.length) return undefined;
  dates.sort();
  return { from: dates[0]!, to: dates.at(-1)! };
}

/** Two date ranges overlap, or sit within `maxDays` of each other. */
function spansNear(a: { from: string; to: string } | undefined, b: { from: string; to: string } | undefined, maxDays: number): boolean {
  if (!a || !b) return true;
  if (a.from <= b.to && b.from <= a.to) return true;
  const gap = a.to < b.from ? diffDays(b.from, a.to) : diffDays(a.from, b.to);
  return gap <= maxDays;
}

/** Taken and uploaded together, on the same phone (docs/INGESTION.md, "Screenshots taken together"). */
export function takenTogether(a: ImportRecord, b: ImportRecord): boolean {
  const [x, y] = [a.document, b.document];
  if (a.id === b.id || !x.capturedAt || !y.capturedAt || !x.image || !y.image) return false;
  if (Math.abs(Date.parse(a.createdAt) - Date.parse(b.createdAt)) > UPLOADED_TOGETHER_MS) return false;
  if (Math.abs(Date.parse(x.capturedAt) - Date.parse(y.capturedAt)) > TAKEN_TOGETHER_MS) return false;
  return x.image.width === y.image.width && (!x.image.device || !y.image.device || x.image.device === y.image.device);
}

/** The one account a screenshot shows by itself (not by another screenshot's evidence), if any. */
function accountShown(r: ImportRecord): string | undefined {
  if (!r.draft || r.draft.batchMatch) return undefined;
  const sections = r.draft.sections.filter((s) => s.target.mode !== 'skip');
  if (sections.length !== 1) return undefined;
  const s = sections[0]!;
  // A committed screenshot may have created its account.
  const committed = r.result?.sections?.find((x) => x.key === s.key)?.accountId;
  return committed ?? (s.target.mode === 'existing' ? s.target.accountId : undefined);
}

/** The provider, of those listed, whose document a reading says this is (by name, or Premium Bonds). */
function weakProvider(extraction: Extraction, providers: string[]): string | undefined {
  if (!providers.length) return undefined;
  const names = [extraction.institutionName, ...extraction.accounts.map((a) => a.institutionName)];
  for (const n of names) {
    const inst = findInstitution(n);
    if (inst && providers.includes(inst.id)) return inst.name;
  }
  if (providers.includes('ns-and-i') && extraction.accounts.some((a) => a.accountType === 'premium_bonds')) return 'NS&I';
  return undefined;
}

/** Short provider name for user-facing notices ("Claude" for Claude CLI/API, else provider label). */
function providerNoticeName(meta: { id: string; label: string } | undefined, fallbackId: string): string {
  if (!meta) return fallbackId;
  return meta.id === 'claude-cli' || meta.id === 'claude-api' ? 'Claude' : meta.label;
}

/**
 * A reading's reader, as a verification records it: Claude's model id (shortened to "Sonnet" where
 * it is shown), or the local model's alias ("vision-extract", "vision-extract, thinking").
 */
function readerName(c: TaskChoice, r: EngineResult): string {
  if ((r.engine ?? c.engine) === 'inference') return choiceName({ engine: 'inference', model: r.inference?.alias ?? c.model, thinking: r.inference?.thinking ?? c.thinking });
  return r.model ?? c.model;
}

export interface ProcessOptions {
  engine?: ExtractionEnginePreference | undefined;
  model?: string | undefined;
  /** The model that checks the reading; empty to skip the check. Defaults to the setting. */
  verifyModel?: string | undefined;
  /** For an engine or model asked for: how hard it works, and whether it thinks first. */
  effort?: Effort | undefined;
  thinking?: boolean | undefined;
  /**
   * A spreadsheet: read by Claude like a document, or its columns mapped like a CSV. Unset, a
   * spreadsheet that is not a list of payments is read by Claude (ingest/xlsx.ts, `looksLikeLedger`).
   */
  readAs?: 'document' | 'columns' | undefined;
  /** Who asked for the reading, and why (its Claude sessions say so). Set by the service. */
  startedBy?: SessionRecord['startedBy'] | undefined;
}

/**
 * A PDF read from its text on this machine: one of HMRC's gov.uk pages, a P60, a P45 or an SA302 (ingest/govuk.ts), a payslip in
 * a layout known here (ingest/payslips.ts), or interactive investor's list of transactions
 * (ingest/ii-pdf.ts). Null for anything else, which a model reads.
 */
async function readTextPdf(file: string): Promise<{ extraction: Extraction; engine: 'govuk' | 'payslip' | 'ii-pdf'; engineVersion: string; detail: string } | null> {
  const text = await pdfText(file, path.dirname(file));
  if (!text) return null;
  const ii = readIiTransactions(text.layout, text.pictures);
  if (ii) return { extraction: ii, engine: 'ii-pdf', engineVersion: II_PDF_ENGINE_VERSION, detail: 'interactive investor transactions, read on this machine' };
  const govuk = readGovUkPage(text);
  if (govuk) return { extraction: govuk, engine: 'govuk', engineVersion: GOVUK_ENGINE_VERSION, detail: 'gov.uk page, read on this machine' };
  const form = readHmrcForm(text);
  if (form) return { extraction: form.extraction, engine: 'govuk', engineVersion: GOVUK_ENGINE_VERSION, detail: `${form.name}, read on this machine` };
  const payslip = readPayslipPage(text);
  if (payslip) return { extraction: payslip.extraction, engine: 'payslip', engineVersion: PAYSLIP_ENGINE_VERSION, detail: `${payslip.layout === 'sap' ? 'SAP paystub' : 'payslip'}, read on this machine` };
  return null;
}

/** An engine or model asked for by name reads the document, whatever could be read of it by rule: you saw that reading, and want another. */
const askedForEngine = (opts: ProcessOptions) => Boolean((opts.engine && opts.engine !== 'auto') || opts.model);

/** What of a request to read it is kept with the import, for a restart to ask for again. */
function readOptionsOf(opts: ProcessOptions): NonNullable<ImportRecord['readOptions']> | undefined {
  const { engine, model, verifyModel, effort, thinking, readAs } = opts;
  const out = Object.fromEntries(Object.entries({ engine: engine === 'auto' ? undefined : engine, model: model || undefined, verifyModel, effort, thinking, readAs }).filter(([, v]) => v !== undefined));
  return Object.keys(out).length ? out : undefined;
}

/** Was this thrown because the reading was stopped, not because it failed? */
const wasStopped = (err: unknown, signal: AbortSignal | undefined) => Boolean(signal?.aborted) || (err as Error | undefined)?.name === 'AbortError';

/** A failure as it is shown: the system's own ("ENOSPC: no space left on device, write '/…'") without its paths. */
const failureInWords = (err: NodeJS.ErrnoException) => (err.code && err.syscall ? err.message.split(',')[0]! : err.message);

const amountOf = ({ section, row }: FoundRow) => ({ amount: row.amount, currency: section.currency });

/** A CSV's rows, and what was wrong with the file itself: a character or quotes that could not be read. */
function csvRowsOf(bytes: Uint8Array): { rows: string[][]; problems: string[] } {
  const { text, note } = decodeTextFile(bytes);
  const { rows, problems } = readCsvRows(text);
  return { rows, problems: [...csvProblemNotes(problems), ...(note ? [note] : [])] };
}

/** Do a section's own balances or printed totals check its rows? */
const confirmedByBalances = (s: DraftSection) => sectionChecks(s, { latest: '9999-12-31' }).some((c) => (c.id === 'reconcile' || c.id === 'totals') && c.status === 'ok');

const newRunId = () => `run_${randomHex(8)}`;

/** Why a row of yours is never linked as a transfer with a company's (enrich.ts, "Company accounts"). */
const ACROSS_THE_LINE = 'A transfer links two accounts on one side: yours with yours, or one company’s with its own. Money between you and a company is not one.';

/** A document as a model (or offline OCR) read it, and how it was checked. */
interface DocumentReading {
  result: EngineResult & { ocrText?: string; candidates?: { amounts: number[]; dates: string[] } };
  engine: EngineId;
  engineVersion: string;
  verified?: Awaited<ReturnType<ImportService['verifyReading']>> | undefined;
}

export class ImportService extends EventEmitter {
  private pending = new Map<string, ImportRecord>();
  /** Stored documents read again: the latest reading of each, kept in the work area. */
  private rereads = new Map<string, Reread>();
  /**
   * PDFs' own text, what it says when they list no transactions, and every amount and day on it to look
   * a reading up in, by their file's hash. Kept while the app runs (it is small): two readings of one
   * file can need it at once. `form`: it has boxes filled in on screen, whose words may not be in its text.
   */
  private readonly pages = new Map<string, { text: string; emptyList: EmptyList | null; index: TextIndex; form: boolean }>();
  private readonly limiter: Limiter;
  private readonly aborts = new Map<string, AbortController>();
  /**
   * What is done to an import (saving it, linking its rows, committing, discarding) is done in turn,
   * never while a model reads: a reading holds no lock, and takes its import's only to save.
   * An operation that also changes the imports linked to it holds theirs too (`withLinked`).
   */
  private readonly locks = new KeyedLock();
  /**
   * Imports are committed one at a time, as each is checked against what the last recorded. Taken
   * before any import's lock, never while holding one.
   */
  private readonly commits = new Mutex();
  /** Being committed or dismissed now: asked for again, it is refused rather than done twice. */
  private readonly committing = new Set<string>();
  /** One file is taken in at a time, by its hash: the same one dropped twice at once is one import. */
  private readonly files = new KeyedLock();

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    readonly work: WorkArea,
    /** Where each model reading is recorded, with its transcript (sessions.ts). */
    private readonly sessions?: SessionLog,
    private readonly models: ModelRuntime = ModelRuntime.fromConfig(config),
  ) {
    super();
    this.limiter = new Limiter(store.settings.extraction.maxConcurrent);
  }

  async init(): Promise<void> {
    await this.work.init();
    const waiting = await this.work.loadAll();
    for (const r of waiting) {
      if (await this.dropCommitted(r, waiting)) continue;
      this.pending.set(r.id, r);
      if (r.status !== 'queued' && r.status !== 'processing') continue;
      // Whatever its last reading left behind.
      await this.work.clearScratch(r.id);
      if (r.status === 'processing') {
        // Reading it may be what stopped the app: read again by itself, it could stop it at every start.
        const { waiting: _waiting, ...extraction } = r.extraction;
        r.status = 'failed';
        r.extraction = { ...extraction, error: INTERRUPTED, finishedAt: nowISO() };
        await this.save(r).catch((err: Error) => console.warn(`[imports] ${r.id}: that its reading was interrupted could not be saved: ${err.message}`));
        continue;
      }
      // Not begun: read as you asked for it to be.
      startRun(r, newRunId());
      this.schedule(r.id, r.runId!, { ...r.readOptions, startedBy: { actor: { type: 'app', task: 'start-up' }, reason: 'An upload not yet read when the app stopped' } });
    }
    for (const r of await this.work.loadRereads()) {
      // A reading the app stopped in the middle of is not coming back.
      this.rereads.set(r.importId, r.status === 'running' ? { ...r, status: 'failed', error: 'Stopped when the app restarted: read it again.' } : r);
    }
    // A draft you changed is not drafted again, but what its page shows is still checked (readiness).
    for (const r of this.pending.values()) {
      if (r.status !== 'review') continue;
      await this.checkPage(r);
      // Its account number is checked too: only a doubtful one is marked.
      if (!r.draft || !r.draftEditedAt) continue;
      const marked = this.markNotPrinted(r, r.draft);
      if (marked === r.draft) continue;
      await this.locks.run(r.id, async () => {
        r.draft = marked;
        await this.save(r);
      });
    }
    await this.redraftWaiting();
  }

  /**
   * A record still in the work area after its import was committed (the app stopped between the two)
   * is not waiting: it is taken away, and what was committed stands. The file goes with it only once
   * the data has its own copy.
   */
  private async dropCommitted(record: ImportRecord, waiting: ImportRecord[]): Promise<boolean> {
    const committed = this.store.imports.find((i) => i.id === record.id);
    if (!committed) return false;
    const archived = committed.documentPath ? await stat(this.store.documentAbsPath(committed.documentPath)).then((f) => f.size === record.document.size, () => false) : false;
    await this.work.remove(record, waiting, { keepFile: !archived });
    console.warn(`[imports] ${record.id} is committed already: its copy in the work area was ${archived ? 'taken away' : 'taken away, and its file kept, as the data has no copy of it'}`);
    return true;
  }

  /**
   * Drafts you have not edited are drafted again from their readings when the app starts, so what a
   * newer version matches, categorises or checks applies to imports already waiting; after a commit
   * sets up an account or a job, teaches a job, adds HMRC's records, records an agreement or adds
   * data to an account another waiting import targets, or a gift another one may say again; and after a
   * proposal you applied changes an account or adds an agreement. Nothing is read again, and a draft you saved changes to is left alone.
   */
  async redraftWaiting(accounts?: ReadonlySet<string>, committed?: ImportRecord): Promise<void> {
    const committedAt = committed ? Date.parse(committed.createdAt) : NaN;
    const gifts = committed ? this.giftsOf(committed) : [];
    const waiting = [...this.pending.values()]
      .filter((r) => {
        if (r.status !== 'review' || !r.draft || !r.extraction.raw || r.draftEditedAt) return false;
        if (!accounts) return true;
        if (r.draft.sections.some((s) => s.target.mode === 'existing' && accounts.has(s.target.accountId))) return true;
        // A copy of the receipt just committed is no longer ticked. One with a day is looked at again only for a
        // gift on that day: one with no day would match every equal gift waiting, and leave them all out.
        const { figures, documentDate } = r.draft;
        if (gifts.length && figures.some((f) => f.kind === 'gift_aid_donation' && [undefined, ...gifts].includes(giftAidReceiptDay(f, documentDate)))) return true;
        // A waiting unmatched screenshot uploaded beside the document just committed may now match it.
        if (committed && !committed.document.image && r.document.image && !Number.isNaN(committedAt) && Math.abs(Date.parse(r.createdAt) - committedAt) <= SESSION_UPLOAD_MS) return true;
        return false;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const r of waiting) {
      try {
        await this.withLinked(r.id, async () => {
          // Committed, discarded, read again or changed by you while the others were drafted.
          if (this.pending.get(r.id) !== r || r.status !== 'review' || !r.extraction.raw || r.draftEditedAt) return;
          const batch = r.document.image ? await this.batchEvidence(r) : undefined;
          await this.checkPage(r);
          await this.redraw(r, batch);
        });
      } catch (err) {
        console.warn(`[imports] ${r.id} could not be drafted again: ${(err as Error).message}`);
      }
    }
  }

  /** The day of each Gift Aid donation a committed import recorded, undefined for one whose day is not known. */
  private giftsOf(committed: ImportRecord): (string | undefined)[] {
    return this.store.figures.filter((f) => f.kind === 'gift_aid_donation' && f.source.importId === committed.id).map((f) => giftAidReceiptDay(f, f.date));
  }

  // ─── Queries ─────────────────────────────────────────────────────────────────────────────────

  listPending(): ImportRecord[] {
    return [...this.pending.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getPending(id: string): ImportRecord | undefined {
    return this.pending.get(id);
  }

  async get(id: string): Promise<ImportRecord | undefined> {
    return this.pending.get(id) ?? (await this.store.readImport(id));
  }

  workFile(record: ImportRecord): string {
    return this.work.filePath(record.document);
  }

  // ─── A PDF's pages, for the review page to show (./pdf-pages.ts) ─────────────────────────────

  /** An import's PDF: in the work area while it waits, else the document it archived. */
  private async pdfOf(id: string): Promise<{ record: ImportRecord; file: string; waiting: boolean }> {
    const record = await this.get(id);
    if (!record) throw new StoreError('Unknown import', 404);
    if (record.document.mediaType !== 'application/pdf') throw new StoreError('Not a PDF', 404);
    const waiting = this.pending.get(id) === record;
    const file = waiting ? this.workFile(record) : record.document.path ? this.store.documentAbsPath(record.document.path) : undefined;
    if (!file || !(await stat(file).then((f) => f.isFile(), () => false))) throw new StoreError('Document not available', 404);
    return { record, file, waiting };
  }

  /** What `pdfinfo` says of each file's pages, by its hash: asked for with every page shown. */
  private readonly pdfInfos = new Map<string, PdfInfo>();
  private async infoOf(record: ImportRecord, file: string): Promise<PdfInfo> {
    const known = this.pdfInfos.get(record.document.sha256);
    if (known) return known;
    const found = await pdfInfo(file);
    this.pdfInfos.set(record.document.sha256, found);
    return found;
  }

  private async pageOf(id: string, page: number) {
    const found = await this.pdfOf(id);
    const { pageCount } = await this.infoOf(found.record, found.file);
    if (!Number.isInteger(page) || page < 1 || page > pageCount) throw new StoreError(`It has ${pageCount === 1 ? '1 page' : `${pageCount} pages`}: there is no page ${page}.`, 404);
    return found;
  }

  async pdfPages(id: string): Promise<PdfInfo> {
    const { record, file } = await this.pdfOf(id);
    return this.infoOf(record, file);
  }

  /** A page as a PNG. One of an import waiting is kept until that goes; a committed one's is drawn each time. */
  async pageImage(id: string, page: number): Promise<Buffer> {
    const { waiting, file } = await this.pageOf(id, page);
    const dir = waiting ? this.work.pagesOf(id) : this.work.pagesOf(`${id}_${randomHex(4)}`);
    try {
      return await renderPage(file, page, dir);
    } finally {
      // Committed or discarded while it was drawn: its pictures went before this one was put there.
      if (!waiting || !this.pending.has(id)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async pageLines(id: string, page: number, query?: string): Promise<PageLine[]> {
    const { file } = await this.pageOf(id, page);
    return pageLines(file, page, query);
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.pending.values()) out[r.status] = (out[r.status] ?? 0) + 1;
    return out;
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────────────────────────

  /** Save a change to an import still waiting. One that is gone, or replaced, is not brought back. */
  private async save(record: ImportRecord): Promise<void> {
    if (this.pending.get(record.id) !== record) return;
    record.updatedAt = nowISO();
    const revision = (record.revision ?? 0) + 1;
    record.revision = revision;
    try {
      await this.work.saveRecord(record);
    } catch (err) {
      // Not written: whoever asked still has the latest copy, so asking again is not refused as stale.
      if (record.revision === revision) record.revision = revision - 1;
      throw err;
    }
    this.emit('update', record);
  }

  /**
   * Change an import only once the change is written: refused by the disk, it is as it was. Its lock
   * is held.
   */
  private async change(record: ImportRecord, make: (next: ImportRecord) => void): Promise<void> {
    const next = structuredClone(record);
    make(next);
    next.updatedAt = nowISO();
    next.revision = (record.revision ?? 0) + 1;
    await this.work.saveRecord(next);
    for (const k of Object.keys(record) as (keyof ImportRecord)[]) if (!(k in next)) delete record[k];
    Object.assign(record, next);
    this.emit('update', record);
  }

  /**
   * Save imports changed together. Each has its new revision before any is written, so none is ever
   * seen changed under its old one.
   */
  private async saveAll(records: readonly ImportRecord[]): Promise<void> {
    await Promise.all([...new Set(records)].map((r) => this.save(r)));
  }

  /** The imports whose rows are linked to this one's, or its to theirs. */
  private linkedTo(id: string): string[] {
    const linksOf = (r: ImportRecord | undefined) => (linkedDraft(r)?.sections ?? []).flatMap((s) => s.transactions.flatMap((t) => (t.pendingLink ? [t.pendingLink.importId] : [])));
    return [...linksOf(this.pending.get(id)), ...[...this.pending.values()].filter((r) => linksOf(r).includes(id)).map((r) => r.id)];
  }

  /** Runs `fn` with these imports, and every one linked to them, held: linking keeps both sides the same. */
  private async withLinked<T>(ids: string | string[], fn: () => Promise<T>): Promise<T> {
    const own = typeof ids === 'string' ? [ids] : ids;
    const all = () => [...own, ...own.flatMap((id) => this.linkedTo(id))];
    for (;;) {
      const held = new Set(all());
      const done = await this.locks.run(held, async () => {
        // Linked to another while waiting its turn: that one is needed too.
        if (all().some((id) => !held.has(id))) return undefined;
        return { value: await fn() };
      });
      if (done) return done.value;
    }
  }

  /** Refuse a change made from a copy of the import older than it is now. */
  private checkSeen(record: ImportRecord, seen: Seen): void {
    if (seen.revision === undefined || seen.revision === (record.revision ?? 0)) return;
    throw new ImportConflict('This import has changed since you opened it, so this was not saved: look at it as it is now.', 'stale', record);
  }

  /** Why there is no such import waiting: it is committed already, or never was. */
  private notWaiting(id: string): StoreError {
    return this.store.imports.some((i) => i.id === id) ? new StoreError('This import is committed already.', 409) : new StoreError('Unknown import', 404);
  }

  async create(input: CreateImportInput): Promise<CreateImportResult> {
    if (input.bytes.length === 0) throw new StoreError('The file is empty.');
    if (input.bytes.length > MAX_UPLOAD_BYTES) throw new StoreError(`Files up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB are accepted.`, 413);
    const kind = detectKind(input.fileName, input.bytes);
    if (kind === 'unsupported') throw new StoreError(`"${input.fileName}" is not a supported file (CSV, OFX, QIF, TXT, PDF, PNG, JPEG, WebP).`, 415);
    const sha = sha256(input.bytes);
    return this.files.run(sha, () => this.takeIn(input, kind, sha));
  }

  /** The import waiting that this file is, if there is one. */
  private waitingFor(sha: string): ImportRecord | undefined {
    return [...this.pending.values()].find((r) => r.document.sha256 === sha && r.status !== 'discarded');
  }

  /** `create`, with the file's hash held. */
  private async takeIn(input: CreateImportInput, kind: ReturnType<typeof detectKind>, sha: string): Promise<CreateImportResult> {
    const docId = documentId(sha);
    const pinned = input.hintAccountId && this.store.account(input.hintAccountId) ? input.hintAccountId : undefined;
    const pendingDup = this.waitingFor(sha);
    if (pendingDup) {
      const moved = pinned !== undefined && (await this.pin(pendingDup.id, pinned));
      if (moved && pendingDup.document.image) await this.refreshBatch(pendingDup);
      return { duplicateOf: pendingDup, ...(moved ? { pinnedTo: pinned } : {}) };
    }
    const committedDup = this.store.imports.find((i) => i.documentId === docId);
    if (committedDup && !input.force) return { duplicateOf: committedDup };

    const mediaType = mediaTypeFor(input.fileName, input.bytes);
    const stamp = nowISO();
    const record: ImportRecord = {
      id: this.freshId(),
      status: 'queued',
      createdAt: stamp,
      updatedAt: stamp,
      origin: input.origin,
      runId: newRunId(),
      document: {
        id: docId,
        sha256: sha,
        fileName: path.basename(input.fileName).slice(0, 200),
        mediaType,
        size: input.bytes.length,
        ...(input.lastModified ? { lastModified: input.lastModified } : {}),
      },
      extraction: { warnings: [] },
      ...(pinned ? { hintAccountId: pinned } : {}),
    };
    if (kind === 'image') await describeCapture(record, input.bytes);
    await this.add(record, input.bytes);
    const from = { upload: 'Uploaded', inbox: 'Dropped in the inbox folder', cli: 'Queued with npm run import', feed: 'Read by a live feed' }[input.origin];
    this.schedule(record.id, record.runId!, { startedBy: { actor: currentActor(), reason: `${from}: ${record.document.fileName}` } });
    return { record };
  }

  /** An id no import has: two made in one second can draw the same digits. */
  private freshId(): string {
    let id = importId();
    while (this.pending.has(id) || this.store.imports.some((i) => i.id === id)) id = importId();
    return id;
  }

  /** Put a new import, and its file, in the queue. */
  private async add(record: ImportRecord, bytes: Buffer): Promise<void> {
    await this.work.saveFile(record.document, bytes);
    this.pending.set(record.id, record);
    try {
      await this.save(record);
    } catch (err) {
      // Not listed as waiting when it could not be put there: nothing would ever read it.
      this.pending.delete(record.id);
      await this.work.remove(record, [...this.pending.values()]).catch(() => undefined);
      throw err;
    }
  }

  /**
   * A file already waiting, uploaded again onto an account: that account is the one it goes to. A
   * draft you have not changed is drafted again for it; one you have keeps your changes, with its
   * section moved there. False when it goes there already, or shows several accounts.
   */
  private async pin(id: string, accountId: string): Promise<boolean> {
    return this.withLinked(id, async () => {
      const record = this.pending.get(id);
      if (!record) return false;
      const already = record.hintAccountId === accountId;
      record.hintAccountId = accountId;
      if (record.status !== 'review' || !record.draft || !record.extraction.raw) {
        if (!already) await this.save(record);
        return !already;
      }
      // An export split by currency (./csv.ts) goes there when the part in the account's own does.
      const there = (s: DraftSection) => s.target.mode === 'existing' && s.target.accountId === accountId;
      const goesThere = () => (record.draft!.sections.length === 1 || record.draft!.documentType === 'csv_export') && record.draft!.sections.some(there);
      if (goesThere()) {
        if (!already) await this.save(record);
        return !already;
      }
      if (record.draftEditedAt) {
        const own = record.draft;
        const { draft: possible, broken } = this.withPossibleLinks(record, own.sections.length === 1 ? { ...own, sections: own.sections.map((s) => this.redraftSection({ ...s, target: { mode: 'existing', accountId } }, id)) } : own);
        this.setLinkedDraft(record, possible);
        await this.saveAll([record, ...this.breakLinksTo(record, broken)]);
      } else {
        const batch = await this.batchEvidence(record);
        await this.checkPage(record);
        if (!(await this.redraw(record, batch))) await this.save(record);
      }
      return goesThere();
    });
  }

  private schedule(id: string, runId: string, opts: ProcessOptions = {}): void {
    this.limiter.setLimit(this.store.settings.extraction.maxConcurrent);
    // Reading is the app's work (the audit log), whoever's upload queued it.
    this.limiter
      .run(() => runAs({ type: 'app', task: 'reading imports' }, () => this.process(id, runId, opts)))
      .catch((err: Error) => console.error(`[imports] ${id} could not be saved while it was read: ${err.message}`));
  }

  /**
   * Read it again. The links you made on its draft are kept for the new reading. `interrupt`: a
   * reading under way is stopped first (Read with Claude while the local model is busy or away);
   * whatever it still does, it is no longer the import's reading, so it saves nothing.
   */
  async reprocess(id: string, opts: ProcessOptions & { interrupt?: boolean } & Seen = {}): Promise<ImportRecord> {
    if (!this.pending.has(id)) throw new StoreError('Only imports that have not been committed can be re-processed.', 404);
    return this.locks.run(id, async () => {
      const record = this.pending.get(id);
      if (!record) throw this.notWaiting(id);
      this.checkSeen(record, opts);
      if (record.status === 'processing' && !opts.interrupt) throw new StoreError('Already processing.', 409);
      const { revision: _revision, runId: _runId, interrupt: _interrupt, ...reading } = opts;
      const runId = newRunId();
      const asked = readOptionsOf(reading);
      await this.change(record, (next) => {
        const before = linkedDraft(next);
        for (const k of ['draft', 'draftRunId', 'draftEditedAt', 'mapping', 'previousDraft', 'readOptions'] as const) delete next[k];
        if (before && hasYourLinks(before)) next.previousDraft = before;
        if (asked) next.readOptions = asked;
        startRun(next, runId);
        next.status = 'queued';
        next.extraction = { warnings: [] };
      });
      // Stopped once there is another to take its place: from here, what it saves is refused.
      this.aborts.get(id)?.abort();
      this.schedule(id, runId, { ...reading, startedBy: { actor: currentActor(), reason: `Read again before review${opts.readAs ? ` (as ${opts.readAs === 'document' ? 'a document' : 'columns'})` : ''}${opts.model ? ` with ${opts.model}` : ''}` } });
      return record;
    });
  }

  /** The import `runId` is reading, while it is: not once it was discarded, stopped or asked for again. */
  private beingRead(id: string, runId: string): ImportRecord | undefined {
    const record = this.pending.get(id);
    return record && record.runId === runId && (record.status === 'queued' || record.status === 'processing') ? record : undefined;
  }

  private async process(id: string, runId: string, opts: ProcessOptions): Promise<void> {
    const abort = new AbortController();
    const started = performance.now();
    const record = await this.locks.run(id, () => {
      const r = this.beingRead(id, runId);
      if (r) this.aborts.set(id, abort);
      return Promise.resolve(r);
    });
    if (!record) return;
    const hintedAt = record.hintAccountId;
    /** What this reading found out about the import besides its draft: put on it only as it is saved. */
    let mapping: ImportRecord['mapping'];
    // While the local model cannot take the reading, the import says so.
    const waiting = async (w: { reason: string; until?: string } | undefined) => {
      await this.locks.run(id, async () => {
        if (this.beingRead(id, runId) !== record || (!w && !record.extraction.waiting)) return;
        const { waiting: was, ...rest } = record.extraction;
        record.extraction = w ? { ...rest, waiting: { since: was?.since ?? nowISO(), reason: `The local model cannot take it yet: ${w.reason}`, ...(w.until ? { until: w.until } : {}) } } : rest;
        await this.save(record);
      });
    };
    try {
      const begun = await this.locks.run(id, async () => {
        if (this.beingRead(id, runId) !== record) return false;
        record.status = 'processing';
        record.extraction = { ...record.extraction, startedAt: nowISO(), warnings: [] };
        await this.save(record);
        return true;
      });
      if (!begun) return;
      const bytes = await this.work.readFile(record.document);
      const kind = detectKind(record.document.fileName, bytes);
      // Screenshots uploaded before the capture time and screen size were kept get them now.
      if (kind === 'image' && !record.document.image) await describeCapture(record, bytes);
      let result: EngineResult & { ocrText?: string; candidates?: { amounts: number[]; dates: string[] } };
      let engine: EngineId;
      let detail: string | undefined;
      let engineVersion: string;
      let verified: Awaited<ReturnType<ImportService['verifyReading']>> | undefined;
      // A spreadsheet that is not a list of payments (a timesheet, a sheet a month) is read by Claude,
      // like a PDF, when Claude is available; otherwise its first table is mapped like a CSV.
      let sheets: Sheet[] | undefined;
      let xlsxTable: SheetTable | undefined;
      let noClaude: string | undefined;
      let local: Awaited<ReturnType<typeof readTextPdf>> = null;
      if (kind === 'xlsx' && opts.readAs !== 'columns') {
        xlsxTable = await sheetRowsSafe(bytes, undefined, { signal: abort.signal });
        const { rows } = xlsxTable;
        const known = opts.readAs === 'document' ? false : Boolean(findProfile(rows, this.store.csvProfiles) ?? parseInvestmentCsv(rows) ?? parseFundTradesCsv(rows) ?? parseHoldingsCsv(rows, record.document.fileName) ?? parseContributionsCsv(rows, record.document.fileName));
        if (!known) {
          const all = await workbookSheetsSafe(bytes, { signal: abort.signal });
          if (opts.readAs === 'document' || !looksLikeLedger(suggestMapping(rows, { accountType: record.hintAccountId ? this.store.account(record.hintAccountId)?.type : undefined }), all.length)) {
            if (await this.modelReaderAvailable(opts)) sheets = all;
            else if (opts.readAs === 'document') throw new Error('Reading a spreadsheet as a document needs a model: see Settings → Models.');
            else noClaude = 'This spreadsheet does not look like a list of payments, but no model is set up to read it: map its columns, or choose a model in Settings → Models and read it again.';
          }
        }
      }
      if (sheets) {
        const read = await this.readDocument(record, 'sheet', bytes, this.work.filePath(record.document), opts, abort.signal, runId, sheets, 'reading', waiting);
        ({ result, engine, engineVersion, verified } = read);
        detail = `${sheets.length} sheet${sheets.length === 1 ? '' : 's'}${result.model ? `, ${result.model}` : ''}`;
      } else if (kind === 'csv' || kind === 'xlsx') {
        // A spreadsheet's first table goes through the same profiles and mapping as a CSV.
        const table = kind === 'xlsx' ? (xlsxTable ?? (await sheetRowsSafe(bytes, undefined, { signal: abort.signal }))) : undefined;
        // What is wrong with the file holds the import back until you have looked.
        const { rows, problems: damage } = table ? { rows: table.rows, problems: [] } : csvRowsOf(bytes);
        // Filled orders a live feed read from the provider's API, in its export's layout (feeds/t212-orders.ts).
        const orders = parseOrdersCsv(rows);
        const match = orders ? null : findProfile(rows, this.store.csvProfiles);
        const goingTo = record.hintAccountId ? this.store.account(record.hintAccountId)?.type : undefined;
        // An export with no date in it is as at the day it was downloaded.
        const asOf = exportDate(record.document, record.createdAt.slice(0, 10))?.date;
        // An investment platform's own list of trades, dividends and money in and out.
        const ledger = match ? null : (orders ?? parseInvestmentCsv(rows));
        // A pension or fund provider's trades, with their units and prices.
        const left = { trades: [] as string[], holdings: [] as string[], contributions: [] as string[] };
        const trades = match || ledger ? null : parseFundTradesCsv(rows, { asOf, left: left.trades });
        // A platform's portfolio export lists holdings, not transactions.
        const holdings = match || ledger || trades ? null : parseHoldingsCsv(rows, record.document.fileName, left.holdings);
        // A provider's summary of what you and your employer have paid in.
        const contributions = match || ledger || trades || holdings ? null : parseContributionsCsv(rows, record.document.fileName, { asOf, left: left.contributions });
        const own = trades ?? contributions;
        // Rows of those it left out as they could not be read: they hold it back too.
        const unread = trades ? left.trades : holdings ? left.holdings : contributions ? left.contributions : [];
        damage.push(...notHere(unread));
        if (holdings) {
          result = { extraction: holdings, warnings: damage, durationMs: msSince(started) };
          detail = 'holdings export';
        } else if (ledger) {
          result = { extraction: ledger.extraction, warnings: [...damage, ...ledger.problems], durationMs: msSince(started) };
          detail = ledger.detail;
        } else if (own) {
          result = { extraction: own, warnings: damage, durationMs: msSince(started) };
          detail = trades ? 'fund trades' : 'contributions summary';
        } else if (match) {
          const layout = withCardSigns(rows, match, goingTo);
          const parsed = parseWithProfile(rows, layout, goingTo);
          const flipped = layout.profile.amountSign === 'inverted' && match.profile.amountSign !== 'inverted';
          result = { extraction: parsed.extraction, warnings: [...(flipped ? [CARD_STYLE_WARNING] : []), ...(layout.asPrinted ? [layout.asPrinted] : []), ...(layout.byColumn ? [layout.byColumn] : []), ...damage, ...parsed.problems], durationMs: msSince(started) };
          // Signs chosen for you can be changed on the review page, as with columns worked out. A saved
          // column not followed is there as you saved it, to be applied after all.
          if (flipped || layout.asPrinted || layout.byColumn) mapping = { profile: flipped ? layout.profile : match.profile, headers: rows[layout.headerIndex]!, sample: rows.slice(layout.headerIndex + 1).filter((r) => r.length >= 2).slice(0, 8), headerIndex: layout.headerIndex };
          detail = match.profile.id;
        } else {
          const suggestion = suggestMapping(rows, { accountType: goingTo });
          if (!suggestion) throw new Error(noClaude ?? 'Could not find a date and description column in this CSV.');
          if (!suggestion.confident) {
            await this.locks.run(id, async () => {
              if (this.beingRead(id, runId) !== record) return;
              record.mapping = { profile: suggestion.profile, headers: suggestion.headers, sample: suggestion.sample, headerIndex: suggestion.headerIndex };
              record.status = 'needs_mapping';
              record.extraction = { ...record.extraction, engine: 'csv', finishedAt: nowISO(), durationMs: msSince(started), warnings: [...(noClaude ? [noClaude] : []), ...damage] };
              await this.save(record);
            });
            return;
          }
          const parsed = parseWithProfile(rows, { profile: suggestion.profile, headerIndex: suggestion.headerIndex, headerless: false }, goingTo);
          result = {
            extraction: parsed.extraction,
            warnings: [
              'This CSV layout was not recognised; columns were detected automatically. Check signs and dates carefully, then save the mapping for next time.',
              ...(noClaude ? [noClaude] : []),
              ...(suggestion.profile.amountSign === 'inverted' ? [CARD_STYLE_WARNING] : []),
              ...damage,
              ...parsed.problems,
            ],
            durationMs: msSince(started),
          };
          mapping = { profile: suggestion.profile, headers: suggestion.headers, sample: suggestion.sample, headerIndex: suggestion.headerIndex };
          detail = 'auto-detected';
        }
        engine = 'csv';
        engineVersion = holdings ? HOLDINGS_CSV_VERSION : orders ? ORDERS_CSV_VERSION : ledger ? INVESTMENT_CSV_VERSION : own ? PENSION_CSV_VERSION : CSV_ENGINE_VERSION;
        if (table) {
          engineVersion = `${XLSX_ENGINE_VERSION}+${engineVersion}`;
          detail = `sheet “${table.sheet}”${detail ? `, ${detail}` : ''}`;
        }
      } else if (kind === 'ofx') {
        const { text, note } = decodeTextFile(bytes);
        const left: string[] = [];
        const problems: string[] = [];
        const extraction = parseOfx(text, left, problems);
        result = { extraction, warnings: [...(note ? [note] : []), ...notHere(left), ...problems], durationMs: msSince(started) };
        engine = 'ofx';
        engineVersion = OFX_ENGINE_VERSION;
      } else if (kind === 'qif') {
        const { text, note } = decodeTextFile(bytes);
        const left: string[] = [];
        const extraction = parseQif(text, left);
        result = { extraction, warnings: [...(note ? [note] : []), ...notHere(left)], durationMs: msSince(started) };
        engine = 'qif';
        engineVersion = QIF_ENGINE_VERSION;
      } else if (kind === 'santander-txt') {
        const { text, note } = decodeTextFile(bytes);
        const left: string[] = [];
        const extraction = parseSantanderTxt(text, left);
        result = { extraction, warnings: [...(note ? [note] : []), ...notHere(left)], durationMs: msSince(started) };
        engine = 'santander-txt';
        engineVersion = SANTANDER_ENGINE_VERSION;
      } else if (kind === 'pdf' && !askedForEngine(opts) && (local = await readTextPdf(this.work.filePath(record.document)))) {
        // Read from its text on this machine. That text is kept, for drafting an empty list's days.
        await this.readPage(record.document, this.work.filePath(record.document));
        result = { extraction: local.extraction, warnings: [], durationMs: msSince(started) };
        engine = local.engine;
        engineVersion = local.engineVersion;
        detail = local.detail;
      } else if (kind === 'pdf' || kind === 'image') {
        const read = await this.readDocument(record, kind, bytes, this.work.filePath(record.document), opts, abort.signal, runId, undefined, 'reading', waiting);
        ({ result, engine, engineVersion, verified } = read);
        detail = result.model;
      } else {
        throw new Error('Unsupported file type');
      }

      const landed = await this.withLinked(id, async () => {
        // Discarded, or asked for again, while it was read: there is nothing to save it to.
        if (this.beingRead(id, runId) !== record) return false;
        const batch = kind === 'image' ? await this.batchEvidence(record) : undefined;
        const draft = verified?.draft ?? this.draftOf(record, { ...result, engine }, batch);
        if (result.ocrText) draft.ocrText = result.ocrText;
        if (result.candidates) draft.candidates = result.candidates;
        const { waiting: _waiting, ...extraction } = record.extraction;
        record.extraction = {
          ...extraction,
          engine,
          engineVersion,
          finishedAt: nowISO(),
          durationMs: msSince(started),
          warnings: result.warnings,
          raw: result.extraction,
          ...(detail ? { detail } : {}),
          ...(result.model ? { model: result.model } : {}),
          ...(result.costUsd !== undefined || verified?.otherCostUsd ? { costUsd: Math.round(((result.costUsd ?? 0) + (verified?.otherCostUsd ?? 0)) * 10000) / 10000 } : {}),
          ...(result.inference ? { inference: result.inference } : {}),
          ...(verified ? { verification: verified.verification } : {}),
          ...(verified?.alternative ? { alternative: verified.alternative } : {}),
        };
        if (mapping) record.mapping = mapping;
        record.status = 'review';
        // Pinned to another account while it was read: its draft was made for the one it had.
        const kept = record.hintAccountId === hintedAt ? draft : { ...this.freshDraft(record, batch), ...(draft.ocrText ? { ocrText: draft.ocrText } : {}), ...(draft.candidates ? { candidates: draft.candidates } : {}) };
        await this.putDraft(record, kept);
        return true;
      });
      if (landed && kind === 'image') await this.refreshBatch(record);
    } catch (err) {
      await this.locks.run(id, async () => {
        if (this.beingRead(id, runId) !== record) {
          // Read, and it waits for review, but it could not be written down: the next change to it is.
          if (this.pending.get(id) === record && record.runId === runId) console.error(`[imports] ${id} was read, but could not be saved: ${(err as Error).message}`);
          return;
        }
        record.status = 'failed';
        const { waiting: _waiting, ...extraction } = record.extraction;
        record.extraction = { ...extraction, error: failureInWords(err as NodeJS.ErrnoException), finishedAt: nowISO(), durationMs: msSince(started) };
        await this.save(record);
      });
    } finally {
      if (this.aborts.get(id) === abort) this.aborts.delete(id);
      // Gone while it was read: what this reading left in the work area goes too.
      if (!this.pending.has(id)) await this.work.clearScratch(id, runId).catch(() => undefined);
    }
  }

  /**
   * Make `fresh`, drafted from a reading of the document, the import's draft, and save it. The links
   * you made stay on the rows that are the same payment (./links.ts, `followRows`), and rows of other
   * imports linked to them follow. Its lock, and theirs, are held.
   */
  private async putDraft(record: ImportRecord, fresh: Draft): Promise<void> {
    const before = linkedDraft(record);
    const { draft, moved } = keepYourLinks(before, fresh, this.pointedAt(record.id));
    const { draft: possible, broken } = this.withPossibleLinks(record, draft);
    // Keep any notice explaining a transfer link that was taken away on an earlier commit/edit.
    const linkNotes = (before?.notes ?? []).filter((n) => /: the link was taken away\.$/.test(n) && !possible.notes.includes(n));
    const next = linkNotes.length ? { ...possible, notes: [...possible.notes, ...linkNotes] } : possible;
    // Its rows are not all where the draft it takes the place of had them (a statement split between
    // two accounts linked since, or an earlier reading's rows): a page still showing that one is told
    // apart, as after another reading.
    if (record.draft && (record.draftRunId !== undefined || placesOf(record.draft).join() !== placesOf(next).join())) startRun(record, newRunId());
    this.noteLegs(record, before, next);
    record.draft = next;
    delete record.previousDraft;
    // From the latest reading, whichever the last one was from.
    delete record.draftRunId;
    await this.saveAll([record, ...this.moveLinks(record, moved), ...this.breakLinksTo(record, broken)]);
  }

  /**
   * A draft without links that cannot be transfers where its sections go now: one moved into the
   * account the other side is in, or across the line between yours and a company's (or two
   * companies'). `broken` are its rows that rows of other imports were linked to: they lose the link
   * too (`breakLinksTo`).
   */
  private withPossibleLinks(record: ImportRecord, draft: Draft): { draft: Draft; broken: Map<string, string> } {
    const broken = new Map<string, string>();
    const notes: string[] = [];
    let out = draft;
    for (const section of draft.sections) {
      const mine = sectionAccount(this.store, section);
      if (!mine) continue;
      for (const row of section.transactions) {
        const link = row.pendingLink;
        const tx = row.transferMatch ? this.store.transaction(row.transferMatch) : undefined;
        const other = link ? findRow(link.importId === record.id ? draft : linkedDraft(this.pending.get(link.importId)), link.key) : undefined;
        const theirs = other ? sectionAccount(this.store, other.section) : tx ? this.store.account(tx.accountId) : undefined;
        const why = theirs ? notTwoSides(mine, theirs) : undefined;
        if (!why) continue;
        const { transferMatchBy: _yours, ...plain } = this.unlinked(section, row);
        const yours = link !== undefined || row.transferMatchBy === 'user';
        out = replaceRow(out, yours ? { ...plain, transferMatchBy: 'user' } : plain);
        if (yours) notes.push(`The row of ${formatMoney(row.amount, { currency: section.currency })} on ${row.date} was linked as a transfer, but ${why}: the link was taken away.`);
        if (link && link.importId !== record.id) broken.set(row.key, why);
      }
    }
    return { draft: notes.length ? { ...out, notes: [...out.notes, ...notes] } : out, broken };
  }

  /** Rows of other imports linked to rows of `record` (`broken`, with why) lose the link, with a note. Returns those changed, for the caller to save. */
  private breakLinksTo(record: ImportRecord, broken: ReadonlyMap<string, string>): ImportRecord[] {
    return this.changeLinksTo(record, (row, section) => {
      const why = broken.get(row.pendingLink!.key);
      return why === undefined ? undefined : { row: this.unlinked(section, row), note: `The row of ${formatMoney(row.amount, { currency: section.currency })} on ${row.date} was linked to a row of ${record.document.fileName}, but ${why}: the link was taken away.` };
    });
  }

  /**
   * Keep which recorded payments rows of an import were linked to by you and are not any more
   * (`legsToRestore`), before its draft changes from `before` to `after`. Linked again, they are not.
   * Nothing recorded changes here: a token may change a draft, and no token may change the data.
   */
  private noteLegs(record: ImportRecord, before: Draft | undefined, after: Draft): void {
    const now = yourMatches(after);
    const left = [...new Set([...(record.legsToRestore ?? []), ...yourMatches(before)])].filter((id) => !now.has(id));
    if (left.length) record.legsToRestore = left;
    else delete record.legsToRestore;
  }

  /** Recorded payments an import's rows are, or were, linked to by you (and `more`), but for one a row of another still waiting is linked to. */
  private legsLeft(record: ImportRecord, more: readonly string[]): string[] {
    const wanted = new Set([...this.pending.values()].flatMap((r) => (r === record ? [] : [...yourMatches(linkedDraft(r))])));
    return [...(record.legsToRestore ?? []), ...yourMatches(linkedDraft(record)), ...more].filter((id) => !wanted.has(id));
  }

  /**
   * An import has left the queue: recorded payments it leaves alone (`legsLeft`, and `more`) that made
   * no transfer go back to what the rules say (./links.ts, `restoreLegs`). Only for committing, dismissing and discarding, which are yours alone:
   * nothing a token may do writes to the data. It is gone whatever happens here.
   */
  private async restoreLegs(record: ImportRecord, more: readonly string[] = []): Promise<void> {
    try {
      await restoreLegs(this.store, this.legsLeft(record, more), `import: ${record.document.fileName} (payments no longer one side of a transfer)`);
    } catch (err) {
      console.warn(`[imports] ${record.id}: payments whose transfer link was taken away keep its category: ${(err as Error).message}`);
    }
  }

  /** The rows of an import that rows of any import waiting are linked to. */
  private pointedAt(id: string): Set<string> {
    return new Set([...this.pending.values()].flatMap((r) => (linkedDraft(r)?.sections ?? []).flatMap((s) => s.transactions.flatMap((t) => (t.pendingLink?.importId === id ? [t.pendingLink.key] : [])))));
  }

  /**
   * Links to rows of `record` that have new keys follow them; one to a row that is not there any more
   * goes, with a note. Returns the imports changed, for the caller to save.
   */
  private moveLinks(record: ImportRecord, moved: ReadonlyMap<string, string>): ImportRecord[] {
    return this.changeLinksTo(record, (row, section) => {
      const key = moved.get(row.pendingLink!.key);
      if (key === row.pendingLink!.key) return undefined;
      if (key) return { row: { ...row, pendingLink: { importId: record.id, key } } };
      return { row: this.unlinked(section, row), note: `The row of ${formatMoney(row.amount, { currency: section.currency })} on ${row.date} was linked to a row of ${record.document.fileName}, which was read again and no longer shows it: the link was taken away.` };
    });
  }

  /** Change rows of any import waiting (this one too) that are linked to rows of `record`. Returns the imports changed. */
  private changeLinksTo(record: ImportRecord, change: (row: DraftTransaction, section: DraftSection) => { row: DraftTransaction; note?: string } | undefined): ImportRecord[] {
    const changed: ImportRecord[] = [];
    for (const r of this.pending.values()) {
      const was = linkedDraft(r);
      if (!was) continue;
      let draft = was;
      const notes: string[] = [];
      for (const section of was.sections) {
        for (const row of section.transactions) {
          const next = row.pendingLink?.importId === record.id ? change(row, section) : undefined;
          if (!next) continue;
          draft = replaceRow(draft, next.row);
          if (next.note) notes.push(next.note);
        }
      }
      if (draft === was) continue;
      this.setLinkedDraft(r, notes.length ? { ...draft, notes: [...draft.notes, ...notes] } : draft);
      changed.push(r);
    }
    return changed;
  }

  private setLinkedDraft(record: ImportRecord, draft: Draft): void {
    this.noteLegs(record, linkedDraft(record), draft);
    if (record.draft) record.draft = draft;
    else record.previousDraft = draft;
  }

  /** Can a model read documents now (a spreadsheet that is not a list of payments needs one)? */
  private async modelReaderAvailable(opts: ProcessOptions): Promise<boolean> {
    const { read } = await this.readChoices(opts);
    if (read.engine === 'ocr' || read.engine === 'off') return false;
    const providerAvailable = async (engineId: string): Promise<boolean> => {
      const p = this.models.registry.get(engineId);
      if (!p || !providerFitsTask(p.meta, 'read-document')) return false;
      // A local model counts while set up: work for it waits when it is down.
      if (p.meta.locality === 'local') return p.configured();
      if (!isDestinationApproved(p.meta, this.store.settings)) return false;
      const resolved = await this.models.registry.resolveSameDestination(engineId, 'read-document');
      if (!resolved) return false;
      return (await this.models.registry.statusOf(resolved.meta.id)).available;
    };
    if (await providerAvailable(read.engine)) return true;
    const fb = fallbackChoiceOf('read-document', read, this.store.settings);
    if (fb && (await providerAvailable(fb.engine))) return true;
    return false;
  }

  /**
   * The models that read and check a document: Settings → Models (src/shared/tasks.ts), unless
   * this reading asks for others. An engine asked for reads and checks with it; a model asked for
   * picks its engine; `verifyModel` empty turns the check off.
   */
  async readChoices(opts: Pick<ProcessOptions, 'engine' | 'model' | 'verifyModel' | 'effort' | 'thinking'>): Promise<{ read: TaskChoice; check: TaskChoice }> {
    const tasks = this.store.settings.models.tasks;
    const summaries = await this.models.registry.summaries();
    let read = resolveTask('read-document', tasks, summaries);
    let check = resolveTask('check-reading', tasks, summaries);
    const defaultClaude = (await this.models.registry.resolveSameDestination('claude-cli', 'read-document'))?.meta.id ?? 'claude-cli';
    const engineOf = (model: string): TaskEngine => {
      if (isInferenceAlias(model)) return 'inference';
      const byModel = summaries.find((s) => s.models?.some((m) => m.id === model));
      return byModel?.meta.id ?? defaultClaude;
    };
    const forced = opts.engine && opts.engine !== 'auto' ? opts.engine : opts.model ? engineOf(opts.model) : undefined;
    const how = { ...(opts.effort ? { effort: opts.effort } : {}), ...(opts.thinking !== undefined ? { thinking: opts.thinking } : {}) };
    // Asked for with no engine or model, they are of the ones the settings give.
    if (!forced) read = { ...read, ...how };
    else {
      read = resolveTask('read-document', { 'read-document': { engine: forced, ...(opts.model ? { model: opts.model } : {}), ...how } }, summaries);
      if (forced !== 'inference' && forced !== 'ocr' && forced !== 'off' && check.engine !== 'off') {
        if (forced === 'claude-cli' || forced === 'claude-api') {
          check = claudeChoice('check-reading', forced);
        } else {
          const forcedProvider = this.models.registry.get(forced);
          if (forcedProvider && providerFitsTask(forcedProvider.meta, 'check-reading')) {
            check = resolveTask('check-reading', { 'check-reading': { engine: forced, ...(opts.model ? { model: opts.model } : {}) } }, summaries);
          }
        }
      }
    }
    if (opts.verifyModel !== undefined) {
      check =
        opts.verifyModel === ''
          ? { ...check, engine: 'off' }
          : resolveTask('check-reading', { 'check-reading': { engine: engineOf(opts.verifyModel), model: opts.verifyModel } }, summaries);
    }
    return { read, check };
  }

  /** Resolve a provider ID to an available, destination-approved provider (allowing same-destination swap). */
  private async resolveUsableProvider(providerId: string, task: 'read-document' | 'check-reading', model?: string) {
    const resolved = await this.models.registry.resolveSameDestination(providerId, task, model);
    if (!resolved) return null;
    if (!providerFitsTask(resolved.meta, task)) return null;
    if (!isDestinationApproved(resolved.meta, this.store.settings)) return null;
    const st = await this.models.registry.statusOf(resolved.meta.id);
    if (!st.available && resolved.meta.locality !== 'local') return null;
    return resolved;
  }

  /**
   * Read a PDF, image or spreadsheet (its sheets as text) with the model Settings → Models gives
   * reading documents, checked by a second reading when the checks ask for one (docs/INGESTION.md,
   * "Checking every figure"). For an upload, and for reading a stored document again. Work for the local model waits while it cannot take it,
   * and falls back only where Settings → Models allows that and the destination is approved.
   */
  private async readDocument(
    record: ImportRecord,
    kind: 'pdf' | 'image' | 'sheet',
    bytes: Buffer,
    source: string,
    opts: ProcessOptions,
    signal: AbortSignal,
    /** The reading's scratch directory, in its import's. */
    run: string,
    sheets?: Sheet[],
    sessionKind: 'reading' | 'reread' = 'reading',
    /** Told when the local model cannot take it yet, and (with nothing) when it no longer waits. */
    waiting?: (w: { reason: string; until?: string } | undefined) => Promise<void>,
  ): Promise<DocumentReading> {
    const scratch = await this.work.scratch(record.id, run);
    try {
      return await this.readIn(scratch, record, kind, bytes, source, opts, signal, sheets, sessionKind, waiting);
    } finally {
      await this.work.clearScratch(record.id, run).catch((err: Error) => console.warn(`[imports] ${record.id}: its scratch directory was not cleared: ${err.message}`));
    }
  }

  /** `readDocument`, in a scratch directory of its own that is cleared however it ends. */
  private async readIn(
    scratch: string,
    record: ImportRecord,
    kind: 'pdf' | 'image' | 'sheet',
    bytes: Buffer,
    source: string,
    opts: ProcessOptions,
    signal: AbortSignal,
    sheets: Sheet[] | undefined,
    sessionKind: 'reading' | 'reread',
    waiting: ((w: { reason: string; until?: string } | undefined) => Promise<void>) | undefined,
  ): Promise<DocumentReading> {
    let result: DocumentReading['result'];
    let engineVersion: string;
    let verified: DocumentReading['verified'];
    const settings = this.store.settings.extraction;
    const choices = await this.readChoices(opts);
    let readChoice = choices.read;
    let checkChoice = choices.check;
    if (kind === 'sheet' && readChoice.engine === 'ocr') throw new Error('A spreadsheet that is not a list of payments is read by a model, and documents are set to offline OCR. See Settings → Models.');
    let files: { path: string; mediaType: string }[];
    let tiled = false;
    if (kind === 'image') {
      const prepared = await prepareImage(bytes, scratch, 'page');
      files = prepared.files.map((p) => ({ path: p, mediaType: 'image/png' }));
      tiled = prepared.tiled;
    } else if (kind === 'sheet') {
      sheets ??= await workbookSheetsSafe(bytes, { signal });
      const p = path.join(scratch, 'workbook.txt');
      await writeFile(p, workbookText(sheets, record.document.fileName), 'utf8');
      files = [{ path: p, mediaType: 'text/plain' }];
    } else {
      const p = path.join(scratch, 'document.pdf');
      await copyFile(source, p);
      files = [{ path: p, mediaType: 'application/pdf' }];
      await this.readPage(record.document, p);
    }
    const hint = record.hintAccountId ? this.store.account(record.hintAccountId) : undefined;
    const promptCtx = {
      fileName: record.document.fileName,
      tiled,
      capturedOn: record.document.capturedOn,
      capturedOnSource: record.document.capturedOnSource,
      uploadedOn: record.createdAt.slice(0, 10),
      categoryIds: new CategoryIndex(this.store.categories).list.filter((c) => c.parent).map((c) => c.id),
      accountHint: hint ? `${hint.name} (${hint.type}${hint.last4 ? `, ending ${hint.last4}` : ''})` : undefined,
      spreadsheet: kind === 'sheet',
    };
    const timeoutMs = settings.timeoutSeconds * 1000;
    // Everything the document prints, when that is turned on (prompt.ts, extract-14).
    const everything = settings.readEverything;
    const isInlineProvider = (engineId: string) => {
      const p = this.models.registry.get(engineId);
      return p ? p.meta.capabilities.fileMode === 'inline' : engineId === 'inference';
    };
    const engineVersionOf = (engineId: string) => {
      const inline = isInlineProvider(engineId);
      return kind === 'sheet' ? `${XLSX_ENGINE_VERSION}+${readerVersion(everything, inline)}` : readerVersion(everything, inline);
    };
    const attachments: ModelAttachment[] = files.map((f) => ({
      kind: f.mediaType === 'application/pdf' ? 'pdf' : f.mediaType === 'text/plain' ? 'text' : 'image',
      path: f.path,
      mediaType: f.mediaType,
      name: path.basename(f.path),
      source: { importId: record.id },
    }));
    const onWait = waiting ? (w: { reason: string; until?: string }) => void waiting(w).catch((err: Error) => console.warn(`[imports] ${record.id}: could not say it is waiting: ${err.message}`)) : undefined;
    const readOnce = async (c: TaskChoice, task: 'read-document' | 'check-reading', providerId: string, transcript: TranscriptSink | undefined): Promise<EngineResult> => {
      const def = TASKS[task];
      const inline = isInlineProvider(providerId);
      const sys = systemPrompt(everything, inline);
      const up = userPrompt(inline ? promptCtx : { ...promptCtx, files: files.map((f) => `./${path.basename(f.path)}`) });
      const schema = extractionJsonSchema(everything);
      const res = await this.models.run(
        {
          providerId,
          model: c.model,
          task,
          privacy: 'personal',
          systemPrompt: sys,
          prompt: up,
          attachments,
          scratchDir: scratch,
          schema: { name: 'extraction', schema },
          tools: inline ? [] : ['scratch-read'],
          thinking: c.thinking,
          effort: c.effort,
          maxTokens: def.maxTokens,
          priority: def.priority,
          runMinutes: def.runMinutes,
          timeoutMs,
          signal,
          transcript,
          onWait,
          describe: { model: c.model, systemPrompt: sys, prompt: up, schema },
        },
        this.store.settings,
      );
      const { extraction, warnings, notices } = normaliseExtraction(res.output);
      return {
        extraction,
        warnings,
        ...(notices.length ? { notices } : {}),
        model: res.model,
        ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
        durationMs: res.durationMs,
        engine: res.engine,
        ...(res.inference ? { inference: res.inference } : {}),
      };
    };
    // Each reading is a session of its own, with its transcript (sessions.ts).
    let lastSession: string | undefined;
    const session = async (c: TaskChoice, providerId: string, role: 'first' | 'second', task: 'read-document' | 'check-reading', fallback?: { fallbackOf?: string; fallbackReason: string }): Promise<EngineResult> => {
      const provider = this.models.registry.get(providerId);
      const isToggle = provider ? provider.meta.capabilities.reasoning === 'toggle' : providerId === 'inference';
      const inline = isInlineProvider(providerId);
      const s = await this.sessions?.start({
        kind: sessionKind,
        title: `${role === 'first' ? (sessionKind === 'reread' ? 'Read again' : 'Read') : 'Check by a second reading of'} ${record.document.fileName}`,
        role,
        importId: record.id,
        engine: providerId,
        model: c.model,
        ...(isToggle ? { thinking: c.thinking } : { effort: c.effort }),
        promptVersion: engineVersionOf(providerId),
        tools: providerId === 'claude-cli' ? ['Read'] : inline ? [] : ['scratch-read'],
        privacy: 'personal',
        ...(opts.startedBy ? { startedBy: opts.startedBy } : {}),
        ...(fallback?.fallbackOf ? { fallbackOf: fallback.fallbackOf } : {}),
        ...(fallback ? { fallbackReason: fallback.fallbackReason } : {}),
      });
      lastSession = s?.id;
      const run = (transcript: TranscriptSink | undefined) => readOnce(c, task, providerId, transcript);
      return s ? s.run(run, signal) : run(undefined);
    };
    // A reading by the chosen model; falls back only when the task allows it and destination is approved.
    const readWith = async (c: TaskChoice, role: 'first' | 'second', task: 'read-document' | 'check-reading' = role === 'first' ? 'read-document' : 'check-reading'): Promise<EngineResult> => {
      const resolved = await this.models.registry.resolveSameDestination(c.engine, task, c.model);
      const engine = resolved?.meta.id ?? c.engine;
      try {
        return await session(c, engine, role, task);
      } catch (err) {
        if (!c.fallback || !isFallbackEligibleError(err, signal)) throw err;
        const fb = fallbackChoiceOf(task, c, this.store.settings, await this.models.registry.summaries());
        if (!fb) throw err;
        const fbProvider = await this.resolveUsableProvider(fb.engine, task, fb.model);
        if (!fbProvider) {
          const label = providerNoticeName(this.models.registry.get(fb.engine)?.meta, fb.engine);
          throw new Error(`${(err as Error).message} ${label} is not available to read it instead.`);
        }
        const fbChoice: TaskChoice = { ...fb, engine: fbProvider.meta.id };
        const fbName = providerNoticeName(fbProvider.meta, fbProvider.meta.id);
        const r = await session(fbChoice, fbProvider.meta.id, role, task, { ...(lastSession ? { fallbackOf: lastSession } : {}), fallbackReason: (err as Error).message });
        return { ...r, notices: [`${(err as Error).message} ${fbName} read it instead, as Settings → Models allows for ${TASKS[task].label.toLowerCase()}.`, ...(r.notices ?? [])] };
      } finally {
        await waiting?.(undefined);
      }
    };
    if (readChoice.engine === 'ocr') {
      result = await extractWithOcr(files[0]!, scratch, Number(today().slice(0, 4)));
      engineVersion = OCR_ENGINE_VERSION;
    } else {
      // Institution overrides (e.g. NS&I): known before reading when the document was dropped onto
      // its account, else from the first reading itself. Destination consent is checked before routing.
      const instOverrides = readChoice.engine === 'inference' ? resolveInstitutionOverrides('read-document', this.store.settings.models.tasks['read-document']) : [];
      const summariesForOverride = instOverrides.length ? await this.models.registry.summaries() : [];
      const applyOverride = (ov: InstitutionOverride, providerId: string, why: string) => {
        readChoice = {
          ...resolveTask(
            'read-document',
            { 'read-document': { engine: providerId, ...(ov.model ? { model: ov.model } : {}), ...(ov.effort ? { effort: ov.effort } : {}), ...(ov.thinking !== undefined ? { thinking: ov.thinking } : {}) } },
            summariesForOverride,
          ),
          fallback: false,
          claudeFor: [],
        };
        if (checkChoice.engine !== 'off') {
          checkChoice =
            providerId === 'claude-cli' || providerId === 'claude-api'
              ? claudeChoice('check-reading', providerId)
              : {
                  ...resolveTask(
                    'check-reading',
                    { 'check-reading': { engine: providerId, ...(ov.model ? { model: ov.model } : {}), ...(ov.effort ? { effort: ov.effort } : {}), ...(ov.thinking !== undefined ? { thinking: ov.thinking } : {}) } },
                    summariesForOverride,
                  ),
                  fallback: false,
                  claudeFor: [],
                };
        }
        return why;
      };
      let routed: string | undefined;
      // The account's provider by its catalogue id ("ns-and-i"); Premium Bonds are NS&I's whatever they are named.
      const hintInst = hint?.institutionId ? this.store.institution(hint.institutionId) : undefined;
      const hintProvider = !hint
        ? undefined
        : hint.type === 'premium_bonds'
          ? 'ns-and-i'
          : (hint.institutionId ? catalogInstitution(hint.institutionId)?.id : undefined) ?? findInstitution(hintInst?.name ?? hint.name)?.id ?? hint.institutionId;
      if (hintProvider && instOverrides.length) {
        const match = instOverrides.find((ov) => ov.engine !== readChoice.engine && ov.institutions.includes(hintProvider));
        if (match) {
          const target = await this.resolveUsableProvider(match.engine, 'read-document', match.model);
          if (target) {
            const targetName = providerNoticeName(target.meta, target.meta.id);
            routed = applyOverride(match, target.meta.id, `${targetName} read it: it was dropped onto ${hint!.name}, and Settings → Models has ${targetName} read that provider's documents.`);
          }
        }
      }
      result = await readWith(readChoice, 'first');
      if (readChoice.engine === 'inference' && result.engine === 'inference' && instOverrides.length) {
        for (const ov of instOverrides) {
          if (ov.engine === readChoice.engine) continue;
          const weak = weakProvider(result.extraction, ov.institutions);
          if (!weak) continue;
          const target = await this.resolveUsableProvider(ov.engine, 'read-document', ov.model);
          if (target) {
            const targetName = providerNoticeName(target.meta, target.meta.id);
            routed = applyOverride(ov, target.meta.id, `The local model read it as ${weak}'s, whose documents ${targetName} reads (Settings → Models): ${targetName} read it again, and its reading is the one kept.`);
            result = await readWith(readChoice, 'first');
          } else {
            const label = providerNoticeName(this.models.registry.get(ov.engine)?.meta, ov.engine);
            result = { ...result, notices: [`It is ${weak}'s, whose documents ${label} reads (Settings → Models), but ${label} is not available or not enabled for personal data: the local model's reading is kept.`, ...(result.notices ?? [])] };
          }
          break;
        }
      }
      if (routed) result = { ...result, notices: [routed, ...(result.notices ?? [])] };
      engineVersion = engineVersionOf(result.engine ?? readChoice.engine);
      const same =
        checkChoice.engine === readChoice.engine &&
        checkChoice.model === readChoice.model &&
        checkChoice.thinking === readChoice.thinking &&
        checkChoice.effort === readChoice.effort;
      if (checkChoice.engine !== 'off' && !same) {
        const checked = await this.verifyReading(record, result, { read: readChoice, check: checkChoice, readWith, batch: await this.batchEvidence(record), sheets, signal });
        result = checked.result;
        verified = checked;
      }
      // What the spreadsheet's own cells still contradict in the reading kept, for the review page.
      if (sheets) {
        const kept = verified?.draft ?? this.draftOf(record, result);
        const problems = checkEarnedPay(kept.figures, sheets).problems;
        if (problems.length) result = { ...result, warnings: [...result.warnings, ...problems] };
      }
    }
    // What was put right or done another way goes with the warnings, once the checks are done.
    if (result.notices?.length) result = { ...result, warnings: [...result.notices, ...result.warnings] };
    // The reading kept may be the check's, on another engine: its version is the one recorded.
    if (readChoice.engine !== 'ocr') engineVersion = engineVersionOf(result.engine ?? readChoice.engine);
    return { result, engine: result.engine ?? readChoice.engine, engineVersion, verified };
  }

  // ─── Reading a stored document again (docs/INGESTION.md, "Reading a stored document again") ──

  /** A stored document's latest re-reading, if one was made. */
  getReread(importId: string): Reread | undefined {
    return this.rereads.get(importId);
  }

  listRereads(): Reread[] {
    return [...this.rereads.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /**
   * Read a committed document again and compare the reading with what the import recorded. Nothing
   * in the data changes.
   * - A PDF or screenshot: with the current reader (and its check), in the background, only while
   *   reading stored documents again is turned on (it uses Claude).
   * - A CSV or spreadsheet: parsed again on this machine with the layout that fits it now, at once,
   *   whatever that setting says. Its rows pair with what they recorded by their line in the file.
   */
  async startReread(importId: string): Promise<Reread> {
    const record = await this.store.readImport(importId);
    if (!record || record.status !== 'committed' || !record.document.path) throw new StoreError('Only a committed import’s document can be read again.', 404);
    if (record.result?.nothingNew) throw new StoreError('This document was filed as adding nothing new: there is nothing recorded to compare with.', 409);
    if (this.rereads.get(importId)?.status === 'running') throw new StoreError('It is being read again already.', 409);
    const reread: Reread = { importId, status: 'running', startedAt: nowISO(), sections: [], notes: [], ...(record.extraction.engineVersion ? { previousVersion: record.extraction.engineVersion } : {}) };
    if (record.extraction.engine === 'csv') {
      await this.saveReread(reread);
      await this.runCsvReread(record, reread);
      return this.rereads.get(importId)!;
    }
    if (!record.extraction.engine || isDeterministicEngine(record.extraction.engine)) throw new StoreError('OFX, QIF and Santander text files are parsed the same way every time: there is nothing new to read them with.', 409);
    if (!this.store.settings.extraction.rereadDocuments) throw new StoreError('Reading stored documents again is off: turn it on in Settings → Models & import.', 409);
    await this.saveReread(reread);
    const startedBy = { actor: currentActor(), reason: 'Read a stored document again, to compare with what was recorded' };
    void this.limiter.run(() => this.runReread(record, reread, startedBy));
    return reread;
  }

  /**
   * A CSV or spreadsheet parsed again: with a layout that fits it now (one you saved, or a built-in
   * bank's), else the columns you chose for this import, else columns worked out afresh.
   */
  private async runCsvReread(record: ImportRecord, reread: Reread): Promise<void> {
    try {
      const bytes = await readFile(this.store.documentAbsPath(record.document.path!));
      const table = detectKind(record.document.fileName, bytes) === 'xlsx' ? await sheetRowsSafe(bytes) : undefined;
      const { rows } = table ?? csvRowsOf(bytes);
      const orders = parseOrdersCsv(rows);
      const match = orders ? null : findProfile(rows, this.store.csvProfiles);
      const own = !/auto-detected|holdings export/.test(record.extraction.detail ?? '') && record.mapping?.profile ? { profile: record.mapping.profile, headerIndex: record.mapping.headerIndex, headerless: false } : undefined;
      // The account it went to, as if you had pinned the upload to it.
      const accountIds = record.result?.accountIds ?? [];
      const ctx: ImportRecord = { ...record, ...(accountIds.length === 1 ? { hintAccountId: accountIds[0] } : {}) };
      let layout: string;
      let parsed: ReturnType<typeof parseWithProfile>;
      let trades: Extraction | null;
      let ledger: ReturnType<typeof parseInvestmentCsv>;
      let version = CSV_ENGINE_VERSION;
      const wentTo = ctx.hintAccountId ? this.store.account(ctx.hintAccountId)?.type : undefined;
      if (match) {
        const signed = withCardSigns(rows, match, wentTo);
        parsed = parseWithProfile(rows, signed, wentTo);
        layout = `the ${match.profile.name} layout${signed.profile.amountSign === 'inverted' && match.profile.amountSign !== 'inverted' ? ', with card-style signs' : signed.asPrinted ? ', with its signs as printed' : ''}`;
      } else if (own) {
        parsed = parseWithProfile(rows, own, wentTo);
        layout = 'the columns you chose';
      } else if ((ledger = orders ?? parseInvestmentCsv(rows))) {
        parsed = { extraction: ledger.extraction, rowCount: ledger.extraction.accounts.reduce((n, a) => n + a.transactions.length, 0), skipped: 0, problems: [] };
        layout = `the ${ledger.detail} layout`;
        version = orders ? ORDERS_CSV_VERSION : INVESTMENT_CSV_VERSION;
      } else if ((trades = parseFundTradesCsv(rows, { asOf: exportDate(record.document, record.createdAt.slice(0, 10))?.date }))) {
        parsed = { extraction: trades, rowCount: trades.accounts[0]!.transactions.length, skipped: 0, problems: [] };
        layout = 'a fund trade history';
        version = PENSION_CSV_VERSION;
      } else {
        if (parseHoldingsCsv(rows, record.document.fileName)) throw new Error('It lists holdings, not transactions: there are no rows to compare.');
        if (parseContributionsCsv(rows, record.document.fileName)) throw new Error('It sums up contributions, not transactions: there are no rows to compare.');
        const suggestion = suggestMapping(rows, { accountType: wentTo });
        if (!suggestion) throw new Error('Could not find a date and description column in it.');
        parsed = parseWithProfile(rows, { profile: suggestion.profile, headerIndex: suggestion.headerIndex, headerless: false }, wentTo);
        layout = suggestion.profile.amountSign === 'inverted' ? 'columns worked out afresh, with card-style signs' : 'columns worked out afresh';
      }
      const draft = this.draftOf(ctx, { extraction: parsed.extraction, warnings: [] });
      const { sections, notes } = compareReading(this.store, record, draft, { byRow: true });
      await this.saveReread({ ...reread, status: 'done', finishedAt: nowISO(), engine: 'csv', engineVersion: table ? `${XLSX_ENGINE_VERSION}+${version}` : version, layout, sections, notes });
    } catch (err) {
      await this.saveReread({ ...reread, status: 'failed', finishedAt: nowISO(), error: (err as Error).message.slice(0, 500) });
    }
  }

  private async runReread(record: ImportRecord, reread: Reread, startedBy: SessionRecord['startedBy']): Promise<void> {
    const abort = new AbortController();
    try {
      const file = this.store.documentAbsPath(record.document.path!);
      const bytes = await readFile(file);
      const kind = detectKind(record.document.fileName, bytes);
      if (kind !== 'pdf' && kind !== 'image' && kind !== 'xlsx') throw new Error('Only PDFs, screenshots and spreadsheets are read again.');
      // The account it went to, as if you had pinned the upload to it.
      const accountIds = record.result?.accountIds ?? [];
      const ctx: ImportRecord = { ...record, ...(accountIds.length === 1 ? { hintAccountId: accountIds[0] } : {}) };
      const read = await this.readDocument(ctx, kind === 'xlsx' ? 'sheet' : kind, bytes, file, { startedBy }, abort.signal, 'reread', undefined, 'reread');
      const draft = read.verified?.draft ?? this.draftOf(ctx, read.result);
      const { sections, notes } = compareReading(this.store, record, draft);
      // What it prints that the import does not keep: a reader from before "read everything" kept none.
      const printed = newPrinted(record, read.result.extraction.printed);
      await this.saveReread({
        ...reread,
        status: 'done',
        finishedAt: nowISO(),
        engine: read.engine,
        ...(read.result.model ? { model: read.result.model } : {}),
        ...(read.result.inference ? { inference: read.result.inference } : {}),
        engineVersion: read.engineVersion,
        costUsd: Math.round(((read.result.costUsd ?? 0) + (read.verified?.otherCostUsd ?? 0)) * 1000) / 1000,
        sections,
        ...(printed.length ? { printed } : {}),
        notes: [...notes, ...read.result.warnings, ...(read.verified?.verification.disagreements.length ? [`The two readings disagreed: ${read.verified.verification.disagreements.join('; ')}`] : [])],
      });
    } catch (err) {
      await this.saveReread({ ...reread, status: 'failed', finishedAt: nowISO(), error: (err as Error).message.slice(0, 500) });
    }
  }

  /**
   * Apply one difference a re-reading found, as you chose: a changed row is corrected (what was
   * recorded is kept in its corrections), a row read now is added, a balance is set to the new
   * reading, and the values it prints that the import did not keep are kept with it (`printed`).
   * Never a deletion: a row missing from the new reading is yours to look at.
   */
  async applyReread(importId: string, key: string): Promise<Reread> {
    // Clicked twice, it is applied once.
    return this.locks.run(importId, () => this.applyDifference(importId, key));
  }

  private async applyDifference(importId: string, key: string): Promise<Reread> {
    const reread = this.rereads.get(importId);
    if (!reread || reread.status !== 'done') throw new StoreError('Nothing read again to apply.', 404);
    const record = await this.store.readImport(importId);
    if (!record) throw new StoreError('Unknown import', 404);
    const note = reread.layout ? `Read again with ${reread.layout}` : `Read again with ${reread.engineVersion ?? 'the current reader'}${reread.model ? ` (${shortModel(reread.model)})` : ''}`;
    const at = nowISO();
    if (key === 'printed' && reread.printed?.length && !reread.printedApplied) {
      // Only what is still not kept: the same reading applied twice, or another applied meanwhile.
      const printed = newPrinted(record, reread.printed);
      if (printed.length) {
        const added = { at, engineVersion: reread.engineVersion ?? 'the current reader', ...(reread.model ? { model: reread.model } : {}), ...(reread.inference ? { inference: reread.inference } : {}), printed };
        await this.store.saveImport({ ...record, readAgain: [...(record.readAgain ?? []), added] }, `import: ${importId} printed values kept from reading it again`);
      }
      reread.printedApplied = true;
      await this.saveReread(reread);
      return reread;
    }
    for (const section of reread.sections) {
      if (key === `balance:${section.accountId}` && section.balance?.read && section.balance.changed && !section.balance.applied) {
        const b = section.balance;
        // The reading's figure, as you chose: no longer one you typed, and seen when the document says.
        if (b.stored) await this.store.updateBalance(b.stored.id, { balance: b.read!.balance, date: b.read!.date, note: `${note}: was ${b.stored.balance.toFixed(2)} on ${b.stored.date}`, enteredBy: undefined, ...(b.read!.date !== b.stored.date ? { at: undefined } : {}) }, `balance: ${section.accountName} read again`);
        else await this.store.addBalances([{ id: balanceId(section.accountId, b.read!.date, b.read!.balance, 'reread', importId), accountId: section.accountId, date: b.read!.date, balance: b.read!.balance, currency: this.store.account(section.accountId)?.currency ?? 'GBP', kind: record.document.mediaType.startsWith('image/') ? 'screenshot' : 'statement', dateSource: 'document', note, source: { importId, documentId: record.document.id }, createdAt: at }], `balance: ${section.accountName} read again`);
        b.applied = true;
        await this.saveReread(reread);
        return reread;
      }
      const row = section.rows.find((r) => r.key === key);
      if (!row || row.applied) continue;
      if (row.kind === 'changed' && row.stored && row.read) {
        const current = this.store.transaction(row.stored.id);
        if (!current) throw new StoreError('That transaction no longer exists.', 409);
        const fields = row.changes ?? [];
        const patch: Partial<Transaction> = { corrections: [...(current.corrections ?? []), ...fields.map((f) => ({ field: f, from: current[f], to: row.read![f], at, note }))] };
        for (const f of fields) (patch as Record<string, unknown>)[f] = row.read[f];
        if (row.read.type && !current.type) patch.type = row.read.type;
        // What was worked out from the old description or amount is worked out again, except what
        // you set yourself and what a transfer link decided.
        const account = this.store.account(current.accountId)!;
        const categoriser = categoriserFor(this.store);
        const input = { accountId: account.id, description: row.read.description, amount: row.read.amount, date: row.read.date, type: row.read.type ?? current.type, bankCategory: current.bankCategory };
        // A company's row is not categorised: only its payee follows the new description.
        const cat: CategoriseResult = account.companyId ? { payee: fallbackPayeeOf(input) } : categoriser.categorise(input);
        if (current.payeeSetBy !== 'user' && cat.payee) patch.payee = cat.payee;
        if (!current.transferGroup && current.categorisedBy !== 'user' && current.categorisedBy !== 'transfer') {
          patch.category = cat.category;
          patch.categorisedBy = cat.categorisedBy;
          patch.ruleId = cat.ruleId;
        }
        await this.store.updateTransactions([{ id: current.id, patch }], `transaction: corrected from ${record.document.fileName} read again`);
        // Now it says where it went, it may be one leg of a transfer already recorded.
        if (!current.transferGroup && current.categorisedBy !== 'user') await linkTransfers(this.store, [current.id], `transaction: corrected from ${record.document.fileName} read again (transfer linked)`);
      } else if (row.kind === 'added' && row.read) {
        const account = this.store.account(section.accountId)!;
        const categoriser = categoriserFor(this.store);
        const { date, amount, description, payee, balanceAfter, ...detail } = row.read;
        const input = { accountId: account.id, description, amount, date, payee, aiPayee: payee, type: detail.type, bankCategory: detail.bankCategory };
        const cat: CategoriseResult = account.companyId ? { payee: fallbackPayeeOf(input) } : categoriser.categorise(input);
        const place = tidyPlace(detail.merchant);
        let occurrence = 0;
        let id = transactionId(account.id, date, amount, description, occurrence, `${importId}:reread`);
        while (this.store.transaction(id)) id = transactionId(account.id, date, amount, description, ++occurrence, `${importId}:reread`);
        await this.store.addTransactions(
          [{ id, accountId: account.id, date, amount, currency: account.currency, description, ...detail, ...(place ? { place } : {}), ...(balanceAfter !== undefined ? { balanceAfter } : {}), ...(cat.payee ? { payee: cat.payee } : {}), ...(cat.category ? { category: cat.category } : {}), ...(cat.categorisedBy ? { categorisedBy: cat.categorisedBy } : {}), notes: note, source: { importId, documentId: record.document.id }, createdAt: at }],
          `transaction: added from ${record.document.fileName} read again`,
        );
      } else {
        throw new StoreError('Only a changed row, a row read now, a changed balance or the printed values can be applied.', 409);
      }
      row.applied = true;
      await this.saveReread(reread);
      return reread;
    }
    throw new StoreError('Nothing to apply there.', 404);
  }

  async forgetReread(importId: string): Promise<void> {
    this.rereads.delete(importId);
    await this.work.removeReread(importId);
  }

  private async saveReread(reread: Reread): Promise<void> {
    this.rereads.set(reread.importId, reread);
    await this.work.saveReread(reread);
  }

  /** Rebuild the draft from the stored extraction (after adding accounts, rules, etc.). */
  async refreshDraft(id: string, seen: Seen = {}): Promise<ImportRecord> {
    const record = await this.withLinked(id, async () => {
      const r = this.pending.get(id);
      // Being read again, it is drafted when that reading is in.
      if (!r?.extraction.raw) throw new StoreError('Nothing to refresh', 404);
      this.checkSeen(r, seen);
      await this.draftAgain(r);
      return r;
    });
    if (record.document.image) await this.refreshBatch(record);
    return record;
  }

  /** Its draft made again from its reading, over any changes to it. Its lock, and its links', are held. */
  private async draftAgain(record: ImportRecord): Promise<void> {
    const batch = await this.batchEvidence(record);
    await this.checkPage(record);
    delete record.draftEditedAt;
    await this.putDraft(record, this.freshDraft(record, batch));
  }

  /** The draft made again as the app would make it now, saved only when that changes it. */
  private async redraw(record: ImportRecord, batch: BatchEvidence | undefined): Promise<boolean> {
    const fresh = this.freshDraft(record, batch);
    if (JSON.stringify(keepYourLinks(record.draft, fresh).draft) === JSON.stringify(record.draft)) return false;
    await this.putDraft(record, fresh);
    return true;
  }

  /**
   * The draft again from the stored reading, as it would be built now: the rows the two readings
   * disagreed on are marked again, from the reading that was not kept. Without the links you made
   * (`putDraft` keeps them).
   */
  private freshDraft(record: ImportRecord, batch: BatchEvidence | undefined, chosen?: ChosenAccount): Draft {
    const raw = record.extraction.raw!;
    const { engine } = record.extraction;
    const draft = this.draftOf(record, { extraction: raw, warnings: record.extraction.warnings, ...(engine ? { engine } : {}) }, batch, record.extraction.alternative, record.extraction.verification?.numbersInDoubt, chosen);
    const v = record.extraction.verification;
    const other = record.extraction.alternative;
    if (v?.method === 'second-reading' && v.secondModel && other) {
      const otherDraft = this.draftOf(record, { extraction: other, warnings: [], ...(engine ? { engine } : {}) }, batch, raw, v.numbersInDoubt);
      const [first, second] = [shortModel(v.firstModel), shortModel(v.secondModel)];
      const names = v.kept === 'second' ? { first, second } : { first: second, second: first };
      markDisagreements(draft, compareReadings(otherDraft, draft, names, { first: other, second: raw }).rowNotes);
    }
    if (record.draft?.ocrText) draft.ocrText = record.draft.ocrText;
    if (record.draft?.candidates) draft.candidates = record.draft.candidates;
    return draft;
  }

  /**
   * The account another import of the same moment or upload session shows, as evidence for matching
   * (docs/INGESTION.md):
   * 1. Screenshots taken and uploaded together on the same phone (nearest before and after must agree).
   * 2. A statement or export uploaded in the same session, of the same account kind and currency,
   *    when unique in the session and contiguous in dates (for brandless generic app screens).
   * 3. Rows pooled across screenshots taken together that match recorded rows of one open account.
   */
  async batchEvidence(record: ImportRecord): Promise<BatchEvidence | undefined> {
    if (!record.document.image) return undefined;
    const created = Date.parse(record.createdAt);
    const at = record.document.capturedAt ? Date.parse(record.document.capturedAt) : NaN;
    // Tier 1: screenshots taken and uploaded together on the same phone.
    if (!Number.isNaN(at)) {
      const committed = await Promise.all(
        this.store.imports.filter((i) => i.mediaType.startsWith('image/') && Math.abs(Date.parse(i.createdAt) - created) <= UPLOADED_TOGETHER_MS).map((i) => this.store.readImport(i.id)),
      );
      const shown = [...[...this.pending.values()].filter((r) => r.status === 'review'), ...committed.filter((r): r is ImportRecord => r !== undefined)]
        .filter((r) => takenTogether(record, r))
        .flatMap((r) => {
          const accountId = accountShown(r);
          return accountId && this.store.account(accountId) ? [{ r, accountId, dt: Date.parse(r.document.capturedAt!) - at }] : [];
        });
      const before = shown.filter((x) => x.dt <= 0).sort((a, b) => b.dt - a.dt)[0];
      const after = shown.filter((x) => x.dt > 0).sort((a, b) => a.dt - b.dt)[0];
      if (before && after && before.accountId !== after.accountId) return undefined;
      const nearest = [before, after].filter((x) => x !== undefined).sort((a, b) => Math.abs(a.dt) - Math.abs(b.dt))[0];
      if (nearest) {
        return { accountId: nearest.accountId, importId: nearest.r.id, fileName: nearest.r.document.fileName, minutes: Math.round(-nearest.dt / 60_000), via: 'phone' };
      }
    }

    const raw = record.extraction.raw;
    if (!raw || raw.accounts.length !== 1) return undefined;
    const acc = raw.accounts[0]!;
    const detected = {
      institutionName: providerOf(acc, raw),
      accountName: acc.accountName ?? undefined,
      accountType: acc.accountType ?? undefined,
      last4: acc.last4 ?? undefined,
      currency: acc.currency ?? undefined,
    };

    // Tier 2: non-image statement/export uploaded in the same session, for a generic brandless screen.
    if (detected.accountType && onlyKind(detected) && !Number.isNaN(created)) {
      const committedDocs = await Promise.all(
        this.store.imports
          .filter((i) => !i.mediaType.startsWith('image/') && Math.abs(Date.parse(i.createdAt) - created) <= SESSION_UPLOAD_MS)
          .map((i) => this.store.readImport(i.id)),
      );
      const docs = [...[...this.pending.values()].filter((r) => r.status === 'review' && !r.document.image), ...committedDocs.filter((r): r is ImportRecord => r !== undefined)]
        .filter((r) => r.id !== record.id && Math.abs(Date.parse(r.createdAt) - created) <= SESSION_UPLOAD_MS)
        .flatMap((r) => {
          const accountId = accountShown(r);
          const account = accountId ? this.store.account(accountId) : undefined;
          if (!account || account.status === 'closed' || !fitsStoreAccount(this.store, detected, account)) return [];
          return [{ r, accountId: account.id, dt: created - Date.parse(r.createdAt) }];
        });
      const distinct = new Set(docs.map((d) => d.accountId));
      if (distinct.size === 1) {
        const myBounds = dateBoundsOf(record);
        const continuous = docs.filter((d) => spansNear(myBounds, dateBoundsOf(d.r), SESSION_CONTINUITY_DAYS)).sort((a, b) => Math.abs(a.dt) - Math.abs(b.dt))[0];
        if (continuous) {
          return {
            accountId: continuous.accountId,
            importId: continuous.r.id,
            fileName: continuous.r.document.fileName,
            minutes: Math.round(continuous.dt / 60_000),
            via: 'session',
          };
        }
      }
    }

    // Tier 3: pool settled transactions across screenshots taken together on the same phone and
    // match against recorded transactions (`recordedEvidence`), when each screenshot alone has too few.
    if (!Number.isNaN(at) && !detected.institutionName && !detected.last4) {
      const peers = [...this.pending.values()].filter((r) => {
        if (r.id === record.id || r.status !== 'review' || !takenTogether(record, r)) return false;
        const a = r.extraction.raw?.accounts[0];
        if (!a || r.extraction.raw!.accounts.length !== 1) return false;
        if (detected.accountType && a.accountType && a.accountType !== detected.accountType) return false;
        if (detected.currency && a.currency && a.currency !== detected.currency) return false;
        return !providerOf(a, r.extraction.raw!) && !a.last4;
      });
      if (peers.length) {
        const seenRow = new Set<string>();
        const pooled = [record, ...peers].flatMap((r) =>
          (r.extraction.raw?.accounts[0]?.transactions ?? []).filter((t) => {
            if (t.pending) return false;
            const k = `${t.date}|${toMinor(t.amount)}|${t.description.toLowerCase()}`;
            if (seenRow.has(k)) return false;
            seenRow.add(k);
            return true;
          }),
        );
        const winner = matchBatchRows(this.store, detected, pooled);
        if (winner) {
          return {
            accountId: winner.accountId,
            importId: record.id,
            fileName: record.document.fileName,
            minutes: 0,
            via: 'batch-rows',
            matchedRows: winner.rows,
          };
        }
      }
    }

    return undefined;
  }

  /**
   * An import was read (or dropped, or its account chosen): screenshots taken or uploaded with it
   * that could use what it shows are drafted again. Never one you have edited.
   */
  private async refreshBatch(changed: ImportRecord): Promise<void> {
    const changedAt = Date.parse(changed.createdAt);
    const related = (r: ImportRecord) =>
      this.pending.get(r.id) === r &&
      r.status === 'review' &&
      r.draft &&
      r.extraction.raw &&
      !r.draftEditedAt &&
      (takenTogether(changed, r) || (!changed.document.image && Boolean(r.document.image) && Math.abs(Date.parse(r.createdAt) - changedAt) <= SESSION_UPLOAD_MS));
    for (const r of [...this.pending.values()]) {
      if (!related(r)) continue;
      await this.withLinked(r.id, async () => {
        if (!related(r) || !r.draft) return;
        if (!r.draft.batchMatch && r.draft.sections.every((s) => s.target.mode === 'existing')) return;
        const evidence = await this.batchEvidence(r);
        const now = r.draft.batchMatch;
        if (evidence?.accountId === now?.accountId && (!evidence || evidence.importId === now?.importId)) return;
        await this.redraw(r, evidence);
      });
    }
  }

  /** Save the draft as you have it. `seen`: the copy of the import you changed (`checkSeen`). */
  async updateDraft(id: string, draft: Draft, seen: Seen = {}): Promise<ImportRecord> {
    const record = await this.withLinked(id, async () => {
      const r = this.pending.get(id);
      if (!r || r.status !== 'review') throw new StoreError('This import is not awaiting review.', 409);
      this.checkSeen(r, seen);
      const before = r.draft;
      const { draft: linked, moved } = this.withItsLinks(r, draft, seen);
      const { draft: possible, broken } = this.withPossibleLinks(r, linked);
      this.setReading(r, seen);
      const next = this.markNotPrinted(r, possible);
      // An empty list's draft keeps only what committing it would record (draft.ts).
      const kept = this.emptyListDraft(r, next).draft ?? next;
      this.noteLegs(r, before, kept);
      r.draft = kept;
      // Yours now: it is never drafted again by itself.
      r.draftEditedAt = nowISO();
      await this.saveAll([r, ...(moved ? this.moveLinks(r, moved) : []), ...this.breakLinksTo(r, broken)]);
      return r;
    });
    await this.refreshBatch(record);
    return record;
  }

  /**
   * A draft you sent, with its links as they are here. One whose rows are from an earlier reading
   * (you kept your changes when a new one came in) has other rows under the same keys, so its links
   * go by what each payment is, and `moved` says where the rows they are on are now.
   */
  private withItsLinks(record: ImportRecord, sent: Draft, seen: Seen): { draft: Draft; moved?: Map<string, string> } {
    const draft = DraftSchema.parse(sent);
    const sameReading = seen.runId === undefined || seen.runId === readingOf(record);
    // Rows are checked against the reading they are from, so one the import never had is no way past that.
    if (!sameReading && seen.runId !== (record.runId ?? '') && !record.pastRunIds?.includes(seen.runId!)) throw new StoreError('This draft says it is from a reading this import never had, so it was not saved: open the import again and change it as it is now.', 400);
    checkPlaces(sameReading ? record.draft : undefined, draft);
    if (!record.draft || sameReading) return { draft: keepLinks(record.draft, draft) };
    return keepLinksAcross(record.draft, draft, this.pointedAt(record.id), (section, row) => this.unlinked(section, row));
  }

  /** Keep which reading the rows of the draft you sent are from: once saved, nothing else says it is not the latest. */
  private setReading(record: ImportRecord, seen: Seen): void {
    if (seen.runId === undefined) return;
    if (seen.runId === (record.runId ?? '')) delete record.draftRunId;
    else record.draftRunId = seen.runId;
  }

  // ─── Linking transfers before commit (./links.ts) ────────────────────────────────────────────

  /** A row of an import waiting for review, to link: in an account, and not one recorded already. */
  private linkable(ref: RowRef): { record: ImportRecord; found: FoundRow; account: SectionAccount } {
    const record = this.pending.get(ref.importId);
    if (!record || record.status !== 'review' || !record.draft) throw new StoreError('That import is not waiting for review.', 409);
    const found = findRow(record.draft, ref.key);
    if (!found) throw new StoreError('No such row in that import.', 404);
    const account = sectionAccount(this.store, found.section);
    if (!account) throw new StoreError('Choose the account this row goes into first.', 409);
    if (found.row.status === 'duplicate') throw new StoreError('This row is recorded already: link the recorded transaction instead, from its account.', 409);
    return { record, found, account };
  }

  linkCandidates(ref: RowRef): LinkCandidate[] {
    const self = this.pending.get(ref.importId);
    if (!self) throw new StoreError('Unknown import', 404);
    return linkCandidates(this.store, [...this.pending.values()], self, ref.key);
  }

  linkViews(record: ImportRecord): Record<string, DraftLinkView> {
    return linkViews(this.store, this.pending, record);
  }

  /**
   * Rows of `record` that also appear on another import waiting for review (same target account or
   * same screenshot batch, same date and exact amount, matching description, time or fund). Shown
   * on the review page so overlapping scrolled screenshots are clear before commit.
   */
  overlapViews(record: ImportRecord): Record<string, DraftOverlapView[]> {
    if (!record.draft || record.status !== 'review') return {};
    const out: Record<string, DraftOverlapView[]> = {};
    const peers = [...this.pending.values()].filter((r) => r.id !== record.id && r.status === 'review' && r.draft);
    if (!peers.length) return out;
    const sectionKey = (s: DraftSection) => (s.target.mode === 'existing' ? `existing:${s.target.accountId}` : s.target.mode === 'new' ? `new:${s.target.account.id}` : undefined);
    const sameRow = (a: DraftTransaction, b: DraftTransaction) => {
      if (a.date !== b.date || toMinor(a.amount) !== toMinor(b.amount)) return false;
      if (sameText(a.description, b.description)) return true;
      if (a.detail?.time && b.detail?.time && a.detail.time.slice(0, 5) === b.detail.time.slice(0, 5)) return true;
      if (toMinor(a.amount) % 100 !== 0) {
        return sameTradeFund(a.description, b.description);
      }
      return false;
    };
    for (const s of record.draft.sections) {
      const k = sectionKey(s);
      for (const other of peers) {
        const together = takenTogether(record, other);
        for (const os of other.draft!.sections) {
          const ok = sectionKey(os);
          const sameTarget = (k && ok && k === ok) || (together && s.currency === os.currency && (!s.detected.accountType || !os.detected.accountType || s.detected.accountType === os.detected.accountType));
          if (!sameTarget) continue;
          for (const t of s.transactions) {
            if (t.status !== 'new') continue;
            const match = os.transactions.find((o) => o.status !== 'duplicate' && sameRow(t, o));
            if (!match) continue;
            const list = (out[t.key] ??= []);
            if (!list.some((x) => x.importId === other.id && x.key === match.key)) {
              list.push({ importId: other.id, fileName: other.document.fileName, key: match.key });
            }
          }
        }
      }
    }
    return out;
  }

  /** Change rows of imports waiting for review (several at once, maybe in one import), saving each import once. */
  private async changeRows(changes: { importId: string; row: DraftTransaction }[]): Promise<void> {
    const touched = new Set<ImportRecord>();
    for (const { importId, row } of changes) {
      const record = this.pending.get(importId);
      const draft = linkedDraft(record);
      if (!record || !draft) continue;
      this.setLinkedDraft(record, replaceRow(draft, row));
      touched.add(record);
    }
    await this.saveAll([...touched]);
  }

  /**
   * Link a row as one leg of a transfer: to a row of an import waiting for review (or another
   * account's row in this one), linked as a transfer once both are committed, or to a recorded
   * transaction, linked when this one is. What either was linked to before is unlinked.
   */
  async linkRow(ref: RowRef, to: RowRef | { transactionId: string }, seen: Seen = {}): Promise<ImportRecord> {
    return this.withLinked('transactionId' in to ? ref.importId : [ref.importId, to.importId], () => this.link(ref, to, seen));
  }

  private async link(ref: RowRef, to: RowRef | { transactionId: string }, seen: Seen): Promise<ImportRecord> {
    const mine = this.linkable(ref);
    this.checkSeen(mine.record, seen);
    if ('transactionId' in to) {
      const tx = this.store.transaction(to.transactionId);
      if (!tx) throw new StoreError('Unknown transaction', 404);
      if (tx.transferGroup) throw new StoreError('That transaction is linked to another already.', 409);
      if (tx.company) throw new StoreError('That transaction is marked as money with a company of yours, not a transfer between your accounts: take the mark away first.', 409);
      if (tx.companyLink?.rows.length) throw new StoreError('That row of the company’s is linked to money between you and it, not a transfer between its accounts: unlink it in the company’s books first.', 409);
      if (tx.books?.setBy === 'user') throw new StoreError('You coded that row of the company’s in its books, so it is not a transfer between its accounts: take its coding away in the company’s books first, then link it.', 409);
      if (!oppositeAmounts(tx, amountOf(mine.found))) throw new StoreError('The two legs of a transfer are the same amount in one currency, one in and one out.');
      if (sameAccount(mine.account, { id: tx.accountId })) throw new StoreError('A transfer is between two of your accounts: these are in the same one.');
      const otherAccount = this.store.account(tx.accountId);
      if (!otherAccount) throw new StoreError('Unknown account', 404);
      if (sideOf(otherAccount) !== sideOf(mine.account)) throw new StoreError(ACROSS_THE_LINE);
      await this.unlink(ref, { quiet: true });
      const row = findRow(this.pending.get(ref.importId)!.draft, ref.key)!.row;
      await this.changeRows([{ importId: ref.importId, row: { ...asTransferLeg(withoutLink(row), mine.account, otherAccount), transferMatch: tx.id } }]);
      return this.pending.get(ref.importId)!;
    }
    if (to.importId === ref.importId && to.key === ref.key) throw new StoreError('A row cannot be linked to itself.');
    const theirs = this.linkable(to);
    if (!oppositeAmounts(amountOf(theirs.found), amountOf(mine.found))) throw new StoreError('The two legs of a transfer are the same amount in one currency, one in and one out.');
    if ((to.importId === ref.importId && theirs.found.section.key === mine.found.section.key) || sameAccount(mine.account, theirs.account)) throw new StoreError('A transfer is between two of your accounts: these are in the same one.');
    if (sideOf(theirs.account) !== sideOf(mine.account)) throw new StoreError(ACROSS_THE_LINE);
    await this.unlink(ref, { quiet: true });
    await this.unlink(to, { quiet: true });
    // Read again: unlinking may have changed either draft.
    const a = findRow(this.pending.get(ref.importId)!.draft, ref.key)!.row;
    const b = findRow(this.pending.get(to.importId)!.draft, to.key)!.row;
    await this.changeRows([
      { importId: ref.importId, row: { ...asTransferLeg(withoutLink(a), mine.account, theirs.account), pendingLink: { importId: to.importId, key: to.key } } },
      { importId: to.importId, row: { ...asTransferLeg(withoutLink(b), theirs.account, mine.account), pendingLink: { importId: ref.importId, key: ref.key } } },
    ]);
    return this.pending.get(ref.importId)!;
  }

  /**
   * Take a row's link away (yours, or the one the draft found): the other row of a pending link
   * loses it too. A category the link set goes back to what the rules say. `quiet`: a row with no
   * link is left as it is (relinking), rather than marked as having none.
   */
  async unlinkRow(ref: RowRef, seen: Seen = {}): Promise<ImportRecord> {
    return this.withLinked(ref.importId, () => this.unlink(ref, { seen }));
  }

  private async unlink(ref: RowRef, opts: { quiet?: boolean; seen?: Seen } = {}): Promise<ImportRecord> {
    const record = this.pending.get(ref.importId);
    if (!record || record.status !== 'review' || !record.draft) throw new StoreError('That import is not waiting for review.', 409);
    if (opts.seen) this.checkSeen(record, opts.seen);
    const found = findRow(record.draft, ref.key);
    if (!found) throw new StoreError('No such row in that import.', 404);
    if (opts.quiet && !found.row.pendingLink && !found.row.transferMatch) return record;
    const changes = [{ importId: ref.importId, row: this.unlinked(found.section, found.row) }];
    const link = found.row.pendingLink;
    const other = link ? this.pending.get(link.importId) : undefined;
    const back = other ? findRow(linkedDraft(other), link!.key) : undefined;
    if (other && back && back.row.pendingLink?.importId === ref.importId && back.row.pendingLink.key === ref.key) {
      changes.push({ importId: other.id, row: this.unlinked(back.section, back.row) });
    }
    await this.changeRows(changes);
    return this.pending.get(ref.importId)!;
  }

  /** A row with no link, the transfer category and the other account a link gave it back to what the rules say. */
  private unlinked(section: DraftSection, row: DraftTransaction): DraftTransaction {
    const out = withoutLink(row);
    // Linked to nothing: with no transfer category, the other account may still be the link's.
    if (row.categorisedBy !== 'transfer' && !row.pendingLink && !row.transferMatch) return out;
    const accountId = section.target.mode === 'existing' ? section.target.accountId : '';
    // A company's row is not categorised (enrich.ts, "Company accounts").
    const cat = this.store.account(accountId)?.companyId ? undefined : categoriserFor(this.store).categorise({ accountId, description: row.description, amount: row.amount, date: row.date, type: row.detail?.type, payee: row.payee, bankCategory: row.detail?.bankCategory });
    delete out.counterpartyAccountId;
    if (cat?.counterpartyAccountId) out.counterpartyAccountId = cat.counterpartyAccountId;
    // A category of yours stays.
    if (row.categorisedBy !== 'transfer') return out;
    delete out.category;
    delete out.categorisedBy;
    delete out.ruleId;
    return { ...out, ...(cat?.category ? { category: cat.category } : {}), ...(cat?.categorisedBy ? { categorisedBy: cat.categorisedBy } : {}), ...(cat?.ruleId ? { ruleId: cat.ruleId } : {}) };
  }

  /**
   * An import left the queue (committed, dismissed or discarded): rows of imports still waiting that
   * were linked to its rows now link to the transactions they recorded, to be linked as a transfer
   * when they are committed. A link to a row it did not record, or that cannot be its other leg (moved
   * to the same account or across the line, or its amount changed), goes, with a note saying so.
   * Returns the transactions it recorded as one side of a transfer whose other side will not come now
   * (`restoreLegs`). Their locks are held.
   */
  private async settleLinks(goneId: string, fileName: string, how: 'committed' | 'dismissed' | 'discarded', rowIds: ReadonlyMap<string, string> = new Map()): Promise<string[]> {
    const settled: ImportRecord[] = [];
    const alone: string[] = [];
    for (const record of this.pending.values()) {
      const was = linkedDraft(record);
      if (!was) continue;
      let draft = was;
      const notes: string[] = [];
      for (const section of was.sections) {
        for (const row of section.transactions) {
          if (row.pendingLink?.importId !== goneId) continue;
          const txId = rowIds.get(row.pendingLink.key);
          const tx = txId ? this.store.transaction(txId) : undefined;
          const mine = sectionAccount(this.store, section);
          const otherAccount = tx ? this.store.account(tx.accountId) : undefined;
          const free = tx && !tx.transferGroup && !tx.company && !tx.companyLink?.rows.length && tx.books?.setBy !== 'user';
          const cannot = tx && mine && otherAccount ? notATransfer({ ...amountOf({ section, row }), account: mine }, { ...tx, account: otherAccount }) : undefined;
          if (tx && free && mine && otherAccount && !cannot) {
            draft = replaceRow(draft, { ...asTransferLeg(withoutLink(row), mine, otherAccount), transferMatch: tx.id });
          } else {
            draft = replaceRow(draft, this.unlinked(section, row));
            if (tx) alone.push(tx.id);
            const why = how !== 'committed' ? `${fileName} was ${how}` : !tx ? `${fileName} was committed without it` : (cannot ?? `the transaction ${fileName} recorded for it is in another transfer now`);
            notes.push(`The row of ${formatMoney(row.amount, { currency: section.currency })} on ${row.date} was linked to a row of another import, but ${why}: the link was taken away.`);
          }
        }
      }
      if (draft === was) continue;
      this.setLinkedDraft(record, { ...draft, notes: [...draft.notes, ...notes] });
      settled.push(record);
    }
    await this.saveAll(settled);
    return alone;
  }

  async setHint(id: string, accountId: string | undefined, seen: Seen = {}): Promise<ImportRecord> {
    const record = await this.withLinked(id, async () => {
      const r = this.pending.get(id);
      if (!r) throw this.notWaiting(id);
      this.checkSeen(r, seen);
      if (accountId) r.hintAccountId = accountId;
      else delete r.hintAccountId;
      if (r.extraction.raw) await this.draftAgain(r);
      else await this.save(r);
      return r;
    });
    if (record.document.image) await this.refreshBatch(record);
    return record;
  }

  /** Apply a user-confirmed CSV mapping, optionally saving it as a profile for next time. */
  async applyMapping(id: string, profileInput: CsvProfile, saveAs?: string, seen: Seen = {}): Promise<ImportRecord> {
    return this.withLinked(id, () => this.mapColumns(id, profileInput, saveAs, seen));
  }

  private async mapColumns(id: string, profileInput: CsvProfile, saveAs: string | undefined, seen: Seen): Promise<ImportRecord> {
    const record = this.pending.get(id);
    if (!record) throw this.notWaiting(id);
    this.checkSeen(record, seen);
    if (record.status === 'queued' || record.status === 'processing') throw new StoreError('It is being read: map its columns once that is done.', 409);
    const profile = CsvProfileSchema.parse(profileInput);
    const bytes = await this.work.readFile(record.document);
    const { rows, problems } = detectKind(record.document.fileName, bytes) === 'xlsx' ? { rows: (await sheetRowsSafe(bytes)).rows, problems: [] } : csvRowsOf(bytes);
    const headerIndex = record.mapping?.headerIndex ?? 0;
    const parsed = parseWithProfile(rows, { profile, headerIndex, headerless: false }, record.hintAccountId ? this.store.account(record.hintAccountId)?.type : undefined);
    if (!parsed.rowCount) throw new StoreError('No rows could be read with this mapping; check the date and amount columns.');
    if (saveAs) {
      const headerSignature = (record.mapping?.headers ?? profile.headerSignature).filter(Boolean).map((h) => h.trim().toLowerCase());
      // A file goes by the first layout with its headings, so one saved for the same ones takes that one's place.
      const headings = (list: readonly string[]) => [...new Set(list.map(normHeader))].sort().join('\n');
      const others = this.store.csvProfiles.filter((p) => p.headerless || headings(p.headerSignature) !== headings(headerSignature));
      const saved: CsvProfile = {
        // This file is read by its own signs, as you saw it; a later one may print none.
        ...learnDirection(rows, headerIndex, profile),
        id: slugify(saveAs, [...others.map((p) => p.id), ...BUILTIN_CSV_PROFILES.map((p) => p.id)]),
        name: saveAs,
        builtin: false,
        headerSignature,
        createdAt: nowISO(),
      };
      await this.store.setCsvProfiles([...others, saved], `csv profile: ${saveAs}`);
    }
    // Drafted afresh from the columns you chose, so the warning about ones worked out automatically
    // no longer applies. What is wrong with the file itself still does.
    const warnings = [...problems, ...parsed.problems];
    const fresh = this.draftOf(record, { extraction: parsed.extraction, warnings });
    delete record.draftEditedAt;
    record.extraction = { ...record.extraction, engine: 'csv', engineVersion: CSV_ENGINE_VERSION, detail: saveAs ?? 'custom mapping', warnings, raw: parsed.extraction };
    record.mapping = { ...(record.mapping ?? { headers: [], sample: [], headerIndex }), profile };
    // Another reading of the file: rows of the one before are not at the same places in it.
    startRun(record, newRunId());
    record.status = 'review';
    await this.putDraft(record, fresh);
    return record;
  }

  /**
   * Commit an import, with your draft or (with none) the one here. One at a time: each is checked
   * against what the last recorded. Asked for twice at once, the second is refused, so an import is
   * recorded once, and its record says what that one added.
   */
  async commit(id: string, draft?: Draft, seen: Seen = {}): Promise<ImportRecord> {
    return this.inTurn(id, async () => {
      const committed = await this.withFile(id, () => this.commitNow(id, draft, seen));
      // An account or job it set up may be the one other waiting documents are about (a letter
      // uploaded with the new account's first statement, a P60 beside HMRC's page for the same job),
      // and HMRC's records it added match payslips to their job: drafts you have not edited are matched
      // again, so they are not committed into another account or job, or into a second new one.
      // Likewise, committing transactions/balances/holdings into an account refreshes unedited waiting
      // imports targeting that account so overlapping rows immediately reflect what is now stored.
      // A gift does the same for the waiting ones with gifts, so a copy of its receipt is not counted too.
      const touchedAccounts = new Set((committed.result?.sections ?? []).map((s) => s.accountId));
      if (committed.result?.accountsCreated.length || committed.result?.jobs?.length || committed.result?.hmrcAdded || committed.result?.agreementsAdded) {
        await this.redraftWaiting();
      } else if (touchedAccounts.size || this.giftsOf(committed).length) {
        await this.redraftWaiting(touchedAccounts, committed);
      }
      // Funds on it become instruments. The import is committed whatever happens here: the app
      // records any it missed when it next starts.
      if (committed.result?.holdingsAdded) {
        try {
          await recordInstrumentsFromHoldings(this.store);
        } catch (err) {
          console.warn(`[imports] ${id}: its funds were not recorded as instruments: ${(err as Error).message}`);
        }
      }
      this.emit('update', committed);
      return committed;
    });
  }

  /** Commit or dismiss an import once, in turn with the others. */
  private async inTurn<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.committing.has(id)) throw new ImportConflict('This import is being committed already.', 'busy', this.pending.get(id));
    if (!this.pending.has(id)) throw this.notWaiting(id);
    this.committing.add(id);
    try {
      return await this.commits.run(fn);
    } finally {
      this.committing.delete(id);
    }
  }

  /**
   * `withLinked`, holding the import's file too: the same file uploaded again while this import and its
   * copy of it are taken away waits, and puts its own there after. Taken after `commits` and before
   * any import's lock, as an upload takes it.
   */
  private async withFile<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const sha = this.pending.get(id)?.document.sha256;
    if (!sha) throw this.notWaiting(id);
    return this.files.run(sha, () => this.withLinked(id, fn));
  }

  /** Its document is archived last, after what it says is recorded: with no file, nothing is. */
  private async checkFile(record: ImportRecord): Promise<void> {
    const there = await stat(this.work.filePath(record.document)).then((f) => f.isFile(), () => false);
    if (!there) throw new StoreError('Its file is missing from the work area, so nothing was recorded. Discard it, then upload the file again.', 404);
  }

  /**
   * An import that is in the data now is not waiting. It is committed whatever becomes of its copy in
   * the work area: one that could not be taken away is when the app next starts (`dropCommitted`).
   */
  private async putAway(record: ImportRecord): Promise<void> {
    this.pending.delete(record.id);
    try {
      await this.work.remove(record, [...this.pending.values()]);
    } catch (err) {
      console.warn(`[imports] ${record.id} is committed, but its copy in the work area could not be taken away: ${(err as Error).message}`);
    }
  }

  /** `commit`, in its turn and with its lock (and those of the imports linked to it) held. */
  private async commitNow(id: string, draft: Draft | undefined, seen: Seen): Promise<ImportRecord> {
    const record = this.pending.get(id);
    if (!record || this.store.imports.some((i) => i.id === id)) throw this.notWaiting(id);
    if (record.status !== 'review') throw new StoreError(`Cannot commit an import that is ${record.status}.`, 409);
    this.checkSeen(record, seen);
    await this.checkFile(record);
    await this.checkPage(record);
    const before = record.draft;
    let asked = record.draft;
    if (draft) {
      const { draft: linked, moved } = this.withItsLinks(record, draft, seen);
      asked = linked;
      if (moved) {
        // Its rows are from an earlier reading: the rows linked to them follow before any is recorded.
        this.setLinkedDraft(record, linked);
        this.setReading(record, seen);
        record.draftEditedAt = nowISO();
        await this.saveAll([record, ...this.moveLinks(record, moved)]);
        asked = record.draft;
      }
    }
    if (!asked) throw new StoreError('Nothing to commit', 409);
    // Links its sections cannot have where they go now are gone before it is recorded; the rows of
    // other imports they were with lose them as it is (`settleLinks`).
    const possible = this.withPossibleLinks(record, asked);
    asked = possible.draft;
    const { broken } = possible;
    const finalDraft = this.markNotPrinted(record, asked);
    /** Your draft, marked with something to check, kept as the import's for the page to show. */
    const keep = async (kept: Draft, why: string) => {
      this.setLinkedDraft(record, kept);
      if (draft) {
        record.draftEditedAt = nowISO();
        this.setReading(record, seen);
      }
      await this.saveAll([record, ...this.breakLinksTo(record, broken)]);
      return new ImportConflict(why, 'kept', record);
    };
    // A page opened before its numbers were checked sends a draft you have not seen marked: the marked
    // one is kept, your changes with it, and the page shows it. Committing that is your answer.
    if (finalDraft !== asked) throw await keep(finalDraft, 'An account number read isn’t in the document’s own text. The import is now marked: check the account, then commit it again.');
    // Only after you have looked: the review page sends the draft.
    if (!draft && hasNumberInDoubt(finalDraft)) throw new StoreError('Its account number isn’t in the document’s own text: check the account, then commit it from its review page.', 409);
    // Rows another import has recorded since this draft was made are not recorded twice.
    // An account it would set up may be there now: its rows are checked against that one's.
    // Rows of its own, from an attempt that stopped part way, are not another import's.
    const placed = this.withPossibleLinks(record, reuseNewAccounts(this.store, finalDraft, record));
    for (const [key, why] of placed.broken) broken.set(key, why);
    const sameClock = sameClockImports(this.store.imports, placed.draft.documentType);
    const checked = recheckDraft(placed.draft, (accountId) => this.store.transactions(accountId).filter((t) => t.source.importId !== id), { sameClock });
    if (checked.toCheck.length) {
      const n = checked.toCheck.length;
      throw await keep(checked.draft, `${n} row${n === 1 ? '' : 's'} may already be recorded: another import added similar ${n === 1 ? 'one' : 'ones'} after this draft was made. ${n === 1 ? 'It is' : 'They are'} marked and left out; check, then commit.`);
    }
    if (checked.alreadyStored) {
      const n = checked.alreadyStored;
      checked.draft.notes.push(`${n} row${n === 1 ? ' was' : 's were'} already recorded when this was committed (by another import, after this draft was made), so ${n === 1 ? 'it was' : 'they were'} left out.`);
    }
    const empty = this.emptyListDraft(record, checked.draft);
    if (!empty.draft) throw new StoreError(empty.problem ?? 'This import cannot be committed as it is.', 409);
    // Only after you have looked at the page beside its days: the review page sends the draft.
    if (empty.page && !draft && coveredSpans(empty.draft).length) throw new StoreError('Look at its page and the days it covers first: commit it from its review page.', 409);
    // An empty list's days are all it records, in one write, so a payment cannot come in between.
    const check = empty.page ? () => this.emptyListDraft(record, checked.draft).problem : undefined;
    const rowIds = new Map<string, string>();
    const legsToRestore = this.legsLeft(record, [...yourMatches(before), ...yourMatches(asked)]);
    const committed = await commitDraft(this.store, { record, draft: empty.draft, workFile: this.work.filePath(record.document), rowIds, check, legsToRestore });
    await this.putAway(record);
    // Rows of other imports linked to this one's now link to what it recorded.
    await this.restoreLegs(record, await this.settleLinks(id, record.document.fileName, 'committed', rowIds));
    return committed;
  }

  /** `other`: the other reading kept, which must agree before a page counts as an empty list, and whose doubts about account numbers are this one's too; `aside`: those only a reading set aside had. */
  private draftOf(record: ImportRecord, result: Pick<EngineResult, 'extraction' | 'warnings' | 'engine'>, batch?: BatchEvidence, other?: Extraction, aside?: readonly string[], chosen?: ChosenAccount): Draft {
    const page = this.pages.get(record.document.sha256);
    // What a model read is looked up in the PDF's text, unless parts of it are not text at all. What was
    // read from that text by rule, or by offline OCR, needs no such check: only the pages are given.
    const grounding = page && { index: page.index, doubt: !page.form && result.engine !== 'ocr' && !isDeterministicEngine(result.engine) };
    return buildDraft(result.extraction, { store: this.store, grounding, document: record.document, hintAccountId: record.hintAccountId, uploadedOn: record.createdAt.slice(0, 10), warnings: result.warnings, batch, emptyList: this.emptyListOf(record, [result.extraction, other]), pageText: page?.text, otherReadings: { other, aside }, chosen, ...(this.store.imports.some((i) => i.id === record.id) ? {} : { resuming: record.id }) });
  }

  /** A draft with the account numbers its PDF's text does not print marked (./account-number.ts). */
  private markNotPrinted(record: ImportRecord, draft: Draft): Draft {
    const { raw, alternative, verification } = record.extraction;
    // An empty list's account is its page's own, whatever the readings gave.
    if (raw && this.emptyListOf(record, [raw, alternative])) return draft;
    // Rows and figures of an earlier reading are not at the places this one has them.
    if (record.draftRunId !== undefined) return markNotPrinted(draft, this.pages.get(record.document.sha256)?.text, undefined, { aside: verification?.numbersInDoubt });
    return markNotPrinted(draft, this.pages.get(record.document.sha256)?.text, raw, { other: alternative, aside: verification?.numbersInDoubt });
  }

  /** What the PDF's text says of its empty list, when every reading of it agrees. */
  private emptyListOf(record: ImportRecord, readings: (Extraction | undefined)[]): EmptyList | undefined {
    const page = this.pages.get(record.document.sha256)?.emptyList;
    return page && readings.every((e) => !e || readsNothing(e, page)) ? page : undefined;
  }

  /** What committing a draft records now, or why it cannot, when its page is an empty list (draft.ts). */
  private emptyListDraft(record: ImportRecord, draft: Draft): { page: boolean; draft?: Draft; problem?: string } {
    const { raw, alternative } = record.extraction;
    const page = raw && this.emptyListOf(record, [raw, alternative]);
    return { page: Boolean(page), ...emptyListDraft(this.store, draft, raw, page, { uploadedOn: record.createdAt.slice(0, 10), hintAccountId: record.hintAccountId }) };
  }

  /** A PDF's own text, for drafting it (`draftOf`): the account numbers it prints, and whether it lists no transactions. */
  private async readPage(document: Pick<ImportRecord['document'], 'sha256'>, file: string): Promise<void> {
    if (this.pages.has(document.sha256)) return;
    const [text, form] = await Promise.all([pdfText(file, path.dirname(file)), hasFormFields(file)]);
    if (text) this.pages.set(document.sha256, { text: text.layout, emptyList: readEmptyList(text.layout), index: indexText(text.layout), form });
  }

  /** Before drafting a PDF again from its stored reading: what was read is looked up in its text. */
  private async checkPage(record: ImportRecord): Promise<void> {
    if (record.document.mediaType === 'application/pdf' && record.extraction.raw) await this.readPage(record.document, this.work.filePath(record.document));
  }

  /** What a PDF's own text settles of a reading by itself (./pdf-grounding.ts), when every figure read is in it. */
  private textSettles(record: ImportRecord, draft: Draft): { rowsInFull: Set<string>; totalsOnly: boolean } | undefined {
    const page = this.pages.get(record.document.sha256);
    if (!page || page.form || !page.index.searchable) return undefined;
    const all = !draft.textLayer || draft.textLayer.found === draft.textLayer.checked;
    const yours = (s: DraftSection) => {
      const type = this.typeOf(s) ?? s.detected.accountType;
      return type !== undefined && !ACCOUNT_TYPE_META[type].liability;
    };
    return { rowsInFull: all ? rowsInFull(page.index, draft, yours) : new Set(), totalsOnly: totalsOnly(page.index) };
  }

  /** The kind of account a section goes to; undefined when none is chosen for it. */
  private typeOf({ target }: DraftSection): AccountType | undefined {
    return target.mode === 'existing' ? this.store.account(target.accountId)?.type : target.mode === 'new' ? target.account.type : undefined;
  }

  private assess(record: ImportRecord, draft: Draft, warnings: string[], sheets?: Sheet[]) {
    return assessReading(draft, {
      text: this.textSettles(record, draft),
      accountTypeOf: (s) => this.typeOf(s),
      latest: record.createdAt.slice(0, 10),
      warnings,
      sheetCheck: sheets ? checkEarnedPay(draft.figures, sheets) : undefined,
    });
  }

  /**
   * Check a model's reading (docs/INGESTION.md, "Checking every figure"). A reading the document's
   * own arithmetic confirms is kept. Otherwise (a check failed, or some figures have nothing to be
   * checked against) the document is read again with the checking model, the two readings are
   * compared figure by figure, the better one is kept, and rows they disagree on are marked.
   */
  private async verifyReading(
    record: ImportRecord,
    first: EngineResult,
    opts: { read: TaskChoice; check: TaskChoice; readWith: (c: TaskChoice, role: 'first' | 'second') => Promise<EngineResult>; batch?: BatchEvidence | undefined; sheets?: Sheet[] | undefined; signal?: AbortSignal | undefined },
  ) {
    const firstDraft = this.draftOf(record, first, opts.batch);
    const a1 = this.assess(record, firstDraft, first.warnings, opts.sheets);
    const firstModel = readerName(opts.read, first);
    const firstInference = first.inference ? { firstInference: first.inference } : {};
    if (!a1.problems.length && !a1.unconfirmed.length) {
      // What the document's text confirmed, and what it settled that would else have been read again.
      const checked = firstDraft.textLayer && firstDraft.textLayer.found === firstDraft.textLayer.checked ? firstDraft.textLayer.checked : undefined;
      const settles = this.textSettles(record, firstDraft);
      const instead = !firstDraft.sections.length && settles?.totalsOnly ? ('totals-only' as const) : firstDraft.sections.some((s) => settles?.rowsInFull.has(s.key) && !confirmedByBalances(s)) ? ('rows' as const) : undefined;
      const textLayer = checked !== undefined || instead ? { textLayer: { checked: checked ?? 0, ...(instead ? { instead } : {}) } } : {};
      return { result: first, draft: firstDraft, otherCostUsd: 0, alternative: undefined, verification: { method: 'checks' as const, firstModel, ...firstInference, ...textLayer, reasons: [], disagreements: [], kept: 'first' as const } };
    }
    const reasons = [...a1.problems, ...a1.unconfirmed.map((u) => `Nothing on the document confirms: ${u}`)];
    let second: EngineResult;
    try {
      second = await opts.readWith(opts.check, 'second');
    } catch (err) {
      // Stopped with its import (discarded, or read again another way): there is no reading to keep.
      if (wasStopped(err, opts.signal)) throw err;
      // Without a second reading the first stands; the review page says it is unchecked.
      return { result: first, draft: firstDraft, otherCostUsd: 0, alternative: undefined, verification: { method: 'second-reading' as const, firstModel, ...firstInference, secondModel: choiceName(opts.check), reasons, disagreements: [], kept: 'first' as const, error: (err as Error).message.slice(0, 300) } };
    }
    const secondDraft = this.draftOf(record, second, opts.batch);
    const a2 = this.assess(record, secondDraft, second.warnings, opts.sheets);
    let kept = chooseReading(a1, a2);
    let escalatedChoice: TaskChoice | undefined;
    let byClaude = false;
    let otherCost = 0;
    let asideDoubts: string[] = [];
    // Both readings on the primary checker still fail a check, and checking may fall back: the
    // fallback provider reads it, and stands in for the second reading when it finds no more wrong
    // than the better of the two.
    const best = kept === 'second' ? a2 : a1;
    const fb = best.problems.length && opts.check.fallback ? fallbackChoiceOf('check-reading', opts.check, this.store.settings, await this.models.registry.summaries()) : null;
    if (fb) {
      const fbProvider = await this.resolveUsableProvider(fb.engine, 'check-reading', fb.model);
      if (fbProvider && fbProvider.meta.id !== opts.check.engine && second.engine !== fbProvider.meta.id) {
        const thirdChoice: TaskChoice = { ...fb, engine: fbProvider.meta.id };
        try {
          const third = await opts.readWith(thirdChoice, 'second');
          const thirdDraft = this.draftOf(record, third, opts.batch);
          const a3 = this.assess(record, thirdDraft, third.warnings, opts.sheets);
          // Keep the doubts from whichever reading is set aside, including a rejected fallback.
          const useFallback = chooseReading(best, a3) === 'second';
          const aside = useFallback ? (kept === 'second' ? first : second) : third;
          asideDoubts = numbersInDoubt(aside.extraction, this.pages.get(record.document.sha256)?.text);
          if (useFallback) {
            if (kept === 'second') {
              otherCost += first.costUsd ?? 0;
              first = second;
            }
            const fbName = providerNoticeName(fbProvider.meta, fbProvider.meta.id);
            const bothLocal = first.engine === 'inference' && second.engine === 'inference';
            second = { ...third, notices: [`${bothLocal ? 'Both readings by the local model' : 'Both readings'} failed a check, so ${fbName} read it too, as Settings → Models allows for checking.`, ...(third.notices ?? [])] };
            kept = 'second';
            escalatedChoice = thirdChoice;
            byClaude = fbProvider.meta.destinationKey === 'anthropic';
          } else otherCost += third.costUsd ?? 0;
        } catch (err) {
          if (wasStopped(err, opts.signal)) throw err;
          // Fallback could not read it either: the two readings stand.
        }
      }
    }
    const firstFinal = this.draftOf(record, first, opts.batch, second.extraction, asideDoubts);
    const secondFinal = this.draftOf(record, second, opts.batch, first.extraction, asideDoubts);
    const stored = { first: readerName(opts.read, first), second: escalatedChoice ? readerName(escalatedChoice, second) : readerName(opts.check, second) };
    const names = { first: shortModel(stored.first), second: shortModel(stored.second) };
    if (names.first === names.second) names.second = `${names.second} (second reading)`;
    const [keptResult, keptDraft, other, otherDraft] = kept === 'second' ? [second, secondFinal, first, firstFinal] : [first, firstFinal, second, secondFinal];
    const comparisonNames = kept === 'second' ? names : { first: names.second, second: names.first };
    const cmp = compareReadings(otherDraft, keptDraft, comparisonNames, { first: other.extraction, second: keptResult.extraction });
    markDisagreements(keptDraft, cmp.rowNotes);
    return {
      result: keptResult,
      draft: keptDraft,
      otherCostUsd: (other.costUsd ?? 0) + otherCost,
      alternative: other.extraction,
      verification: {
        method: 'second-reading' as const,
        firstModel: stored.first,
        secondModel: stored.second,
        ...(first.inference ? { firstInference: first.inference } : {}),
        ...(second.inference ? { secondInference: second.inference } : {}),
        ...(byClaude ? { byClaude: true } : {}),
        ...(asideDoubts.length ? { numbersInDoubt: asideDoubts } : {}),
        reasons,
        disagreements: cmp.disagreements,
        kept,
      },
    };
  }

  /** What `novelty` last said, and what it was worked out from. */
  private noveltyKnown?: { from: readonly unknown[]; says: ReadonlyMap<string, NothingNew> };

  /**
   * Everything `novelty` reads: the data, and each import waiting. Compared by identity, as a draft or a reading is
   * always replaced and never changed in place. Its revision alone would not do: one that could not be saved goes
   * back to the revision it had, with the draft it has now.
   */
  private noveltyFrom(): unknown[] {
    return [this.store.version, ...[...this.pending.values()].flatMap((r) => [r, r.revision, r.status, r.draft, r.extraction, r.hintAccountId, this.pages.get(r.document.sha256)])];
  }

  /**
   * The imports waiting for review that add nothing new, and why (./novelty.ts). Every read of the Import page asks,
   * so it is worked out again only when the data or an import waiting has changed.
   */
  novelty(): ReadonlyMap<string, NothingNew> {
    const from = this.noveltyFrom();
    const known = this.noveltyKnown;
    if (known?.from.length === from.length && from.every((x, i) => x === known.from[i])) return known.says;
    const says = this.findNovelty();
    this.noveltyKnown = { from, says };
    return says;
  }

  private findNovelty(): Map<string, NothingNew> {
    const cannotCommit = new Set<string>();
    // Each as committing it would record it: an empty list's days, and nothing else on its draft.
    const pending = [...this.pending.values()].map((r) => {
      if (r.status !== 'review' || !r.draft) return r;
      const { draft, problem } = this.emptyListDraft(r, r.draft);
      if (problem) cannotCommit.add(r.id);
      return draft && draft !== r.draft ? { ...r, draft } : r;
    });
    return assessNovelty(pending, this.store, cannotCommit);
  }

  /**
   * Put away an import that adds nothing new: its document is archived with the other documents
   * and its import record says why, and nothing else is written. It must still add nothing now.
   */
  async dismiss(id: string, seen: Seen = {}): Promise<ImportRecord> {
    return this.inTurn(id, async () => {
      const filed = await this.withFile(id, () => this.dismissNow(id, seen));
      this.emit('update', filed);
      return filed;
    });
  }

  private async dismissNow(id: string, seen: Seen): Promise<ImportRecord> {
    const record = this.pending.get(id);
    if (!record || this.store.imports.some((i) => i.id === id)) throw this.notWaiting(id);
    if (!record.draft || record.status !== 'review') throw new StoreError('Only an import waiting for review can be dismissed.', 409);
    this.checkSeen(record, seen);
    await this.checkFile(record);
    const nothing = this.novelty().get(id);
    if (!nothing) throw new StoreError('This import has something new now: review it instead.', 409);
    const draft: Draft = {
      ...record.draft,
      // Nothing is created either: a section that would have made a new account is left out.
      sections: record.draft.sections.map((s) => ({ ...s, ...(s.target.mode === 'new' ? { target: { mode: 'skip' as const } } : {}), recordBalance: false, recordHoldings: false, transactions: s.transactions.map((t) => ({ ...t, include: false })) })),
      figures: record.draft.figures.map((f) => ({ ...f, include: false })),
      // Nor any HMRC record, so no job is set up for one either, nor an agreement.
      ...(record.draft.hmrc ? { hmrc: record.draft.hmrc.map((h) => ({ ...h, include: false })) } : {}),
      ...(record.draft.agreements ? { agreements: record.draft.agreements.map((a) => ({ ...a, include: false })) } : {}),
    };
    const filed = await commitDraft(this.store, { record, draft, workFile: this.work.filePath(record.document), nothingNew: nothing.reason });
    await this.putAway(record);
    await this.restoreLegs(record, await this.settleLinks(id, record.document.fileName, 'dismissed'));
    return filed;
  }

  /**
   * A document filed as adding nothing new, back in review as an import of its own (docs/INGESTION.md,
   * "Nothing new"): its stored reading drafted again as it would be drafted now, with no Claude, so a
   * newer app finds what an older one had no place for. The filing stays in History as it was. When
   * the stored reading is not enough (an older reader put a schedule only in its remarks), "Read it
   * again" on the review page reads the document afresh.
   */
  async reopen(filedId: string): Promise<ImportRecord> {
    const filed = await this.store.readImport(filedId);
    if (!filed || filed.status !== 'committed' || !filed.result?.nothingNew || !filed.document.path) throw new StoreError('Only a document filed as adding nothing new can be opened again.', 409);
    // Opened twice at once, or uploaded meanwhile: one import.
    return this.files.run(filed.document.sha256, async () => this.waitingFor(filed.document.sha256) ?? (await this.openAgain(filed)));
  }

  /** `reopen`, with its file's hash held. */
  private async openAgain(filed: ImportRecord): Promise<ImportRecord> {
    if (!filed.document.path) throw new StoreError('Document not available', 404);
    const bytes = await readFile(this.store.documentAbsPath(filed.document.path));
    const stamp = nowISO();
    const { path: _stored, ...document } = filed.document;
    const record: ImportRecord = {
      id: this.freshId(),
      runId: newRunId(),
      status: filed.extraction.raw ? 'review' : 'queued',
      createdAt: stamp,
      updatedAt: stamp,
      origin: filed.origin,
      document,
      extraction: filed.extraction,
      reopens: filed.id,
      ...(filed.hintAccountId ? { hintAccountId: filed.hintAccountId } : {}),
      ...(filed.label ? { label: filed.label } : {}),
    };
    // Its page is checked from its file, so that goes in the work area first.
    await this.work.saveFile(record.document, bytes);
    await this.checkPage(record);
    if (filed.extraction.raw) record.draft = this.freshDraft(record, await this.batchEvidence(record));
    await this.add(record, bytes);
    if (!filed.extraction.raw) this.schedule(record.id, record.runId!, { startedBy: { actor: currentActor(), reason: `Opened again: ${record.document.fileName}` } });
    return record;
  }

  /** Dismiss every import that adds nothing new. The ones that cover them stay. One that fails stops no other. */
  async dismissNothingNew(): Promise<DismissNothingNewResult> {
    const out: DismissNothingNewResult = { dismissed: [], skipped: [], failed: [] };
    for (const id of this.novelty().keys()) {
      const record = this.pending.get(id);
      // One dismissed before it may have been what covered it: it has something new now.
      if (!record || !this.novelty().has(id)) continue;
      await this.outcome(record, out, async () => {
        await this.dismiss(id, { revision: record.revision ?? 0 });
        out.dismissed.push(id);
      });
    }
    return out;
  }

  /** One of several imports done at once: what became of it, if not what was asked. */
  private async outcome(record: ImportRecord, out: Outcomes, act: () => Promise<void>): Promise<void> {
    try {
      await act();
    } catch (err) {
      // Rows another import recorded meanwhile, to check: it waits for you like any other.
      if (err instanceof ImportConflict && err.code === 'kept') out.skipped.push({ id: record.id, reasons: ['possible duplicates to check'] });
      else if (err instanceof StoreError && err.status === 409) out.skipped.push({ id: record.id, reasons: [err.message] });
      else out.failed.push({ id: record.id, fileName: record.document.fileName, error: failureInWords(err as NodeJS.ErrnoException) });
    }
  }

  /**
   * A section as it would be in the account you chose for it (docs/INGESTION.md, "Review"), drafted
   * from its reading like any other, with the account given: which rows are recorded there already
   * and which are new, each ticked accordingly, what they add to those, and the sign of a balance
   * owed, whether or not it has rows. What you changed on it is kept (./draft.ts, `movedTo`). A
   * section from an earlier reading than the latest (`seen.runId`, else the reading the draft here is
   * from) is only checked again: the latest is the one you chose not to use.
   */
  redraftSection(section: DraftSection, importId?: string, seen: Seen = {}): DraftSection {
    const record = importId ? this.pending.get(importId) : undefined;
    const moved = this.sectionInAccount(section, importId, seen);
    return record ? this.withOtherAccount(record, moved) : moved;
  }

  /**
   * A section with another account of yours that has recorded more of it than the one it is going to
   * (docs/INGESTION.md, "Uploaded to the wrong account"). Worked out whenever it is asked for, never
   * taken from the draft: what is recorded changes while an import waits. An order list a provider's
   * API gave is the account's its key is for, and a document that prints the account's number is its.
   */
  private withOtherAccount(record: ImportRecord, section: DraftSection): DraftSection {
    const { otherAccount: _before, ...rest } = section;
    if (section.target.mode === 'skip' || record.origin === 'feed') return rest;
    const other = otherAccountOf(this.store, section, this.pages.get(record.document.sha256)?.text);
    return other ? { ...rest, otherAccount: other } : rest;
  }

  /** An import waiting as its review page shows it: each section with what `withOtherAccount` says of it now. */
  withOtherAccounts(record: ImportRecord): ImportRecord {
    return record.status === 'review' && record.draft ? { ...record, draft: { ...record.draft, sections: record.draft.sections.map((s) => this.withOtherAccount(record, s)) } } : record;
  }

  private sectionInAccount(section: DraftSection, importId: string | undefined, seen: Seen): DraftSection {
    const { target } = section;
    if (target.mode === 'skip') return section;
    const record = importId ? this.pending.get(importId) : undefined;
    const raw = record?.extraction.raw;
    if (record && raw) {
      // An empty list is of the one account its page names (`emptyListDraft`).
      if (this.emptyListOf(record, [raw, record.extraction.alternative])) return section;
      if ((seen.runId ?? readingOf(record)) !== (record.runId ?? '')) return this.recheckRows(section, importId);
      const fresh = this.freshDraft(record, undefined, { key: section.key, target, rows: section.transactions }).sections.find((s) => s.key === section.key);
      // Not from an account the reading gives (a loan's rows from its schedule): checked as it is.
      const rows = new Set(fresh?.transactions.map((t) => t.key));
      if (fresh && !fresh.fromSchedule && section.transactions.some((t) => rows.has(t.key)) === section.transactions.length > 0) return movedTo(section, fresh, balanceByYou(section, raw));
    }
    return this.recheckRows(section, importId);
  }

  /** A section's rows checked again against its account, with no reading to draft it from. */
  private recheckRows(section: DraftSection, importId?: string): DraftSection {
    const target = section.target;
    const account = target.mode === 'existing' ? this.store.account(target.accountId) : undefined;
    const recorded = account ? this.store.transactions(account.id).filter((t) => !importId || t.source.importId !== importId) : [];
    const record = importId ? this.pending.get(importId) : undefined;
    const sameClock = sameClockImports(this.store.imports, record?.draft?.documentType);
    const dups = account ? classifyDuplicates(section.transactions.map(candidateOf), recorded, 3, { sameClock }) : section.transactions.map(() => ({ status: 'new' as const, duplicateOf: undefined }));
    const { readAsOwed, ...rest } = section;
    return {
      ...rest,
      ...this.owedOrNot(section, account?.type ?? (target.mode === 'new' ? target.account.type : undefined)),
      ...(readAsOwed && balanceByYou(section, undefined) ? { readAsOwed } : {}),
      transactions: section.transactions.map((t, i) => {
        const { status, duplicateOf } = dups[i]!;
        const insideAccount = spaceMove(account, { description: t.description, type: t.detail?.type, counterpartyName: t.detail?.counterpartyName })?.slice(0, 80);
        // What it adds is known only for the payment it was matched to before.
        const adds = duplicateOf && duplicateOf === t.duplicateOf ? t.adds : undefined;
        return rowInAccount(t, { status, include: status === 'new' && !t.pending && !insideAccount && !isCancelled(t) && !isReinvested(t) && !isPartFilled(t.detail?.attributes), duplicateOf, adds, insideAccount });
      }),
      ...(section.extraCopies ? { extraCopies: account ? section.extraCopies.filter((c) => !c.accountId || c.accountId === account.id) : [] } : {}),
    };
  }

  /**
   * The sign a section's balance takes in an account of this type, by how it was read: a positive
   * number is money you owe on a debt, and is yours again in an account of your money. One you typed
   * is as you typed it, and one the document's running balances give is as they give it.
   */
  private owedOrNot(section: DraftSection, type: AccountType | undefined): Partial<DraftSection> {
    const { balance, readAsOwed } = section;
    if (!type || balance === undefined || balanceByYou(section, undefined)) return {};
    const { liability } = ACCOUNT_TYPE_META[type];
    if (liability && balance > 0 && !section.transactions.some((t) => t.balanceAfter !== undefined)) return { balance: -balance, readBalance: -balance, readAsOwed: true };
    if (readAsOwed) return liability ? { readAsOwed } : { balance: -balance, readBalance: -balance };
    return {};
  }

  /** Why an import is (not) safe to commit without review. */
  readiness(record: ImportRecord, nothingNew?: NothingNew): { ready: boolean; reasons: string[] } {
    if (record.status !== 'review' || !record.draft) return { ready: false, reasons: [record.status] };
    // Nothing to commit: it is dismissed, not committed.
    if (nothingNew) return { ready: false, reasons: ['nothing new'] };
    const { clean, reasons } = draftIsClean(record.draft);
    // Every check that asks for a look (the review page shows the same ones) holds the import back.
    for (const s of record.draft.sections) {
      if (s.target.mode === 'skip') continue;
      const account = s.target.mode === 'existing' ? this.store.account(s.target.accountId) : s.target.account;
      // The account a page was uploaded to says whose its terms are only when it is of one account.
      const uploadedTo = record.draft.sections.length === 1 && (record.extraction.raw?.accounts.length ?? 1) === 1 ? record.hintAccountId : undefined;
      if (s.target.mode === 'existing' && mayBeAnOffer(s, this.store.account(s.target.accountId), uploadedTo)) reasons.push('rates or a limit alone, with no account number: check they are your account’s');
      for (const c of sectionChecks(this.withOtherAccount(record, s), { accountType: account?.type, latest: record.createdAt.slice(0, 10), periodFromRows: record.draft.documentType === 'csv_export', openedOn: account?.openedOn, closedOn: account?.closedOn })) if (c.status === 'warn') reasons.push(c.title.toLowerCase());
    }
    const empty = this.emptyListDraft(record, record.draft);
    if (empty.problem) reasons.push('its days cannot be recorded as they are');
    else if (empty.page && empty.draft && coveredSpans(empty.draft).length) reasons.push('a page with no transactions: look at it beside its days');
    if (record.extraction.warnings.length) reasons.push('warnings from reading the document');
    // A schedule recorded for the first time files your payments under it: look at it once.
    if (record.draft.agreements?.some((a) => a.include && a.target.mode === 'new')) reasons.push('a new schedule to check');
    // Payments it mentions, recorded already, that its reading had no place for: read it again.
    const d = record.draft;
    if (!d.sections.length && !d.figures.length && !d.hmrc?.length && !d.payslips?.length && !d.agreements?.length && d.documentType !== 'annual_summary') {
      const mentioned = mentionedPayments(record, this.store);
      if (mentioned.length) reasons.push(`it mentions ${mentioned.length === 1 ? 'a payment' : `${mentioned.length} payments`} already recorded that its reading had no place for: read it again`);
    }
    if (record.extraction.verification?.disagreements.length) reasons.push('the two readings disagreed');
    if (record.extraction.verification?.error) reasons.push('the figures could not be checked');
    if (record.extraction.engine === 'ocr') reasons.push('read with offline OCR');
    return { ready: clean && reasons.length === 0, reasons: [...new Set(reasons)] };
  }

  /**
   * Commit every import that needs no look, one after another, and file any remaining imports that
   * add nothing new once everything covering them is recorded. One that cannot be committed stops
   * none of the others: what was committed, filed, left for you and failed are all said.
   */
  async commitReady(): Promise<CommitReadyResult> {
    const out: CommitReadyResult = { committed: [], dismissed: [], skipped: [], failed: [] };
    for (const record of this.listPending()) {
      if (this.pending.get(record.id) !== record || record.status !== 'review') continue;
      await this.outcome(record, out, async () => {
        // Asked again for each: one committed before it may have recorded all it adds.
        const r = this.readiness(record, this.novelty().get(record.id));
        if (!r.ready) {
          out.skipped.push({ id: record.id, reasons: r.reasons });
          return;
        }
        await this.commit(record.id, undefined, { revision: record.revision ?? 0 });
        out.committed.push(record.id);
      });
    }
    // File imports that add nothing new when everything covering them is already stored (never one
    // covered only by another import still waiting for review).
    const afterNovelty = this.novelty();
    for (const [id, info] of afterNovelty) {
      if (info.coveredBy.length > 0) continue;
      const record = this.pending.get(id);
      if (!record || record.status !== 'review') continue;
      const skipIdx = out.skipped.findIndex((s) => s.id === id);
      await this.outcome(record, out, async () => {
        await this.dismiss(id, { revision: record.revision ?? 0 });
        if (skipIdx >= 0) out.skipped.splice(skipIdx, 1);
        out.dismissed.push(id);
      });
    }
    return out;
  }

  /** Take an import away, with its file. Its reading is stopped first: discarding never waits for a model. */
  async discard(id: string, seen: Seen = {}): Promise<void> {
    const waiting = this.pending.get(id);
    if (!waiting) throw new StoreError('Unknown import', 404);
    this.checkSeen(waiting, seen);
    this.aborts.get(id)?.abort();
    const record = await this.withFile(id, async () => {
      const r = this.pending.get(id);
      if (!r) throw this.notWaiting(id);
      this.pending.delete(id);
      await this.work.remove(r, [...this.pending.values()]);
      await this.restoreLegs(r, await this.settleLinks(id, r.document.fileName, 'discarded'));
      return r;
    });
    this.emit('update', { ...record, status: 'discarded' });
    // Screenshots that took their account from it no longer can.
    await this.refreshBatch(record);
  }
}

/** When a screenshot was taken, and on what screen: its date for the balance, the rest for batches. */
async function describeCapture(record: ImportRecord, bytes: Buffer): Promise<void> {
  const doc = record.document;
  const cap = await captureDate(bytes, doc.fileName, doc.lastModified);
  if (cap) {
    doc.capturedOn = cap.date;
    doc.capturedOnSource = cap.source;
    if (cap.at) doc.capturedAt = cap.at;
    else delete doc.capturedAt;
  }
  const info = await imageInfo(bytes);
  if (info) doc.image = info;
}

/** Mark the rows two readings disagreed on, so they are checked against the document. */
function markDisagreements(draft: Draft, rowNotes: Map<string, string>): void {
  for (const s of draft.sections) {
    for (const t of s.transactions) {
      const n = rowNotes.get(t.key);
      if (n) t.uncertain = (t.uncertain ? `${t.uncertain}; ${n}` : n).slice(0, 300);
    }
  }
}

