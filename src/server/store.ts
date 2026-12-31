// The data store: everything under data/ loaded into memory, with atomic, serialised writes.
//
// Guarantees:
//  - Every write goes through the schemas (validation + canonical key order) and is atomic.
//  - A record that fails validation on load is never lost: it is quarantined and written back
//    verbatim alongside the valid records, and reported as a data issue until fixed.
//  - A file that cannot be read as a whole is never written over: a change to it is refused until
//    it is put right.
//  - Edits made to the files outside the app (by hand, git checkout, Claude Code) are picked up
//    automatically by a file watcher.

import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { ChangeDiff } from '../shared/audit';
import { ACCOUNT_TYPE_META, balanceModeOf, sideOf } from '../shared/accounts';
import { companyMarkProblem, markMisfit } from '../shared/company';
import { addedBooksProblems } from '../shared/company-books';
import { codingPlace, codingProblems, companyLinkProblem, isBookRule, journalProblems, ledgerAccountId, linkGroups, ruleBooksProblems } from '../shared/ledger';
import { lockedMessage, lockedPostingsKey, sourceWith, type LedgerSource } from './analytics/ledger';
import { defaultCategories } from '../shared/categories';
import { earmarkAccountIds } from '../shared/earmarks';
import { sectionSpan } from '../shared/coverage';
import {
  AccountSchema,
  AssumptionSchema,
  BalanceSnapshotSchema,
  CategorySchema,
  ContextSchema,
  EmploymentSchema,
  CompanySchema,
  AgreementSchema,
  CoverageConfirmationSchema,
  PersonSchema,
  TaxReturnSchema,
  CgtAdjustmentSchema,
  EarmarksSchema,
  HmrcRecordSchema,
  JournalSchema,
  PayslipRecordSchema,
  TermsSchema,
  CsvProfileSchema,
  FigureSchema,
  CaptureItemSchema,
  ReviewActionSchema,
  GoalSchema,
  BudgetSchema,
  HoldingsSnapshotSchema,
  CommittedImportSchema,
  ImportRecordSchema,
  InsightSchema,
  InstitutionSchema,
  InstrumentSchema,
  MetaSchema,
  NoteSchema,
  ReceiptSchema,
  ProfileSchema,
  ProposalSchema,
  ResearchSchema,
  RuleSchema,
  SettingsSchema,
  TransactionSchema,
  type Account,
  type Assumption,
  type BalanceSnapshot,
  type Category,
  type ContextRecord,
  type Employment,
  type Company,
  type Agreement,
  type CoverageConfirmation,
  type Person,
  type TaxReturn,
  type CgtAdjustment,
  type HmrcRecord,
  type Journal,
  type PayslipRecord,
  type Terms,
  type CsvProfile,
  type Figure,
  type CaptureItem,
  type ReviewAction,
  type Goal,
  type Budget,
  type HoldingsSnapshot,
  type ImportRecord,
  type Insight,
  type Institution,
  type Instrument,
  type Meta,
  type Note,
  type Receipt,
  type Profile,
  type Proposal,
  type Research,
  type Rule,
  type Earmarks,
  type Settings,
  type Transaction,
} from '../shared/schema';
import { isMoney } from '../shared/money';
import { isModelEngine } from '../shared/providers';
import { parseTaxYear } from '../shared/uk';
import { diffById, DiffCollector, diffFields, listed } from './auditdiff';
import { atomicWrite, Mutex, nowISO, readTextIfExists, sha256 } from './fsutil';

/** Bump when the on-disk format changes, and add a migration in migrations.ts. */
export const FORMAT_VERSION = 13;

export interface DataIssue {
  file: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface ImportSummary {
  id: string;
  createdAt: string;
  committedAt?: string | undefined;
  fileName: string;
  mediaType: string;
  documentId: string;
  documentPath?: string | undefined;
  engine?: string | undefined;
  /** The reader or parser version that made it (e.g. "extract-9"). */
  engineVersion?: string | undefined;
  detail?: string | undefined;
  /** What the document was (a P60, a payslip, a statement…), as read. */
  documentType?: string | undefined;
  /** The name to find it by in History (ImportRecord.label), when it has one. */
  label?: ImportRecord['label'];
  result?: ImportRecord['result'];
  /** How Claude read it: model, cost, timing and its check (the Claude sessions page, for imports read before transcripts were kept). */
  reading?: Pick<ImportRecord['extraction'], 'model' | 'costUsd' | 'startedAt' | 'finishedAt' | 'durationMs' | 'verification'>;
  /**
   * The period each account's section covered (statement period, or the span of its rows), with
   * its opening and closing balances when read, and whether the start was printed (`fromStated`).
   * Coverage links a statement to the one before it by these (analytics/coverage.ts).
   */
  sections: { accountId: string; from: string; to: string; fromStated?: boolean; opening?: number; closing?: number }[];
  path: string;
}

/** A change to a recorded transaction: `undefined` in the patch clears the field. */
export interface TransactionUpdate {
  id: string;
  patch: Partial<Transaction>;
}

/** A proposed fix you applied or dismissed (data/proposals/<yyyy>/<id>.json). */
export interface DecidedProposalSummary {
  id: string;
  status: Proposal['status'];
  title: string;
  changes: number;
  applied: number;
  provenance: Proposal['provenance'];
  createdAt: string;
  decidedAt?: string | undefined;
  path: string;
}

export interface ChangeEvent {
  /** Short human description, used as the git commit message line. */
  message: string;
  /** Paths (relative to the data dir) that were written. */
  paths: string[];
  /** What changed, record by record (the audit log keeps it). */
  diff?: ChangeDiff | undefined;
  /** The audit log's entry for this change, once it has one (git.ts names it in the commit). */
  auditSeq?: number | undefined;
}

const ARRAY_FILES = {
  institutions: { file: 'institutions.json', key: 'institutions', schema: InstitutionSchema },
  accounts: { file: 'accounts.json', key: 'accounts', schema: AccountSchema },
  categories: { file: 'categories.json', key: 'categories', schema: CategorySchema },
  rules: { file: 'rules.json', key: 'rules', schema: RuleSchema },
  goals: { file: 'goals.json', key: 'goals', schema: GoalSchema },
  budgets: { file: 'budgets.json', key: 'budgets', schema: BudgetSchema },
  capture: { file: 'capture.json', key: 'items', schema: CaptureItemSchema },
  actions: { file: 'actions.json', key: 'actions', schema: ReviewActionSchema },
  csvProfiles: { file: 'csv-profiles.json', key: 'profiles', schema: CsvProfileSchema },
  instruments: { file: 'instruments.json', key: 'instruments', schema: InstrumentSchema },
  employments: { file: 'employments.json', key: 'employments', schema: EmploymentSchema },
  companies: { file: 'companies.json', key: 'companies', schema: CompanySchema },
  agreements: { file: 'agreements.json', key: 'agreements', schema: AgreementSchema },
  coverage: { file: 'coverage.json', key: 'confirmations', schema: CoverageConfirmationSchema },
  people: { file: 'people.json', key: 'people', schema: PersonSchema },
  returns: { file: 'returns.json', key: 'returns', schema: TaxReturnSchema },
  /** What your trades cannot say for Capital Gains Tax (optional: no file, none). */
  cgt: { file: 'cgt.json', key: 'adjustments', schema: CgtAdjustmentSchema },
} as const;

/** Single-file JSONL collections: one record per line. */
const JSONL_FILES = {
  assumptions: { file: 'assumptions.jsonl', schema: AssumptionSchema },
  research: { file: 'research.jsonl', schema: ResearchSchema },
  insights: { file: 'insights.jsonl', schema: InsightSchema },
  context: { file: 'context.jsonl', schema: ContextSchema },
  notes: { file: 'notes.jsonl', schema: NoteSchema },
  receipts: { file: 'receipts.jsonl', schema: ReceiptSchema },
  hmrc: { file: 'hmrc.jsonl', schema: HmrcRecordSchema },
  payslips: { file: 'payslips.jsonl', schema: PayslipRecordSchema },
  terms: { file: 'terms.jsonl', schema: TermsSchema },
  /** A company's journals: its books' entries that are not payments (optional: no file, none). */
  journals: { file: 'journals.jsonl', schema: JournalSchema },
} as const;

interface State {
  meta: Meta;
  profile: Profile;
  settings: Settings;
  institutions: Institution[];
  accounts: Account[];
  categories: Category[];
  rules: Rule[];
  goals: Goal[];
  budgets: Budget[];
  capture: CaptureItem[];
  /** What the months in review asked of you (actions.json). */
  actions: ReviewAction[];
  csvProfiles: CsvProfile[];
  instruments: Instrument[];
  employments: Employment[];
  companies: Company[];
  agreements: Agreement[];
  /** Stretches you confirmed nothing is missing from (coverage.json). */
  coverage: CoverageConfirmation[];
  /** People you send money to or get money from (people.json). */
  people: Person[];
  /** What you told the app for each tax year's Self Assessment return (returns.json). */
  returns: TaxReturn[];
  /** Holdings from before the records, splits, funds' kept income, sales and losses you gave for Capital Gains Tax (cgt.json). */
  cgt: CgtAdjustment[];
  /** Money set aside inside your everyday accounts (earmarks.json); null without the file. */
  earmarks: Earmarks | null;
  /** Append-only: every version of every assumption, in file order. */
  assumptions: Assumption[];
  /** Append-only: every research record, in file order. */
  research: Research[];
  insights: Insight[];
  context: ContextRecord[];
  notes: Note[];
  receipts: Receipt[];
  hmrc: HmrcRecord[];
  payslips: PayslipRecord[];
  terms: Terms[];
  /** Companies' journals (journals.jsonl): company data, never listed for you. */
  journals: Journal[];
  transactions: Map<string, Transaction[]>;
  balances: Map<string, BalanceSnapshot[]>;
  holdings: Map<string, HoldingsSnapshot[]>;
  figures: Figure[];
  imports: ImportSummary[];
  proposals: DecidedProposalSummary[];
}

function emptyState(): State {
  return {
    meta: { format: 'finance-data', version: FORMAT_VERSION, baseCurrency: 'GBP', createdAt: nowISO() },
    profile: ProfileSchema.parse({}),
    settings: SettingsSchema.parse({}),
    institutions: [],
    accounts: [],
    categories: [],
    rules: [],
    goals: [],
    budgets: [],
    capture: [],
    actions: [],
    csvProfiles: [],
    instruments: [],
    employments: [],
    companies: [],
    agreements: [],
    coverage: [],
    people: [],
    returns: [],
    cgt: [],
    earmarks: null,
    assumptions: [],
    research: [],
    insights: [],
    context: [],
    notes: [],
    receipts: [],
    hmrc: [],
    payslips: [],
    terms: [],
    journals: [],
    transactions: new Map(),
    balances: new Map(),
    holdings: new Map(),
    figures: [],
    imports: [],
    proposals: [],
  };
}

const byDate = <T extends { date: string }>(a: T, b: T) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

/** The fields of a row whose change can move a company's postings: what a lock guards (books.lockedThrough). */
const POSTING_FIELDS = ['books', 'companyLink', 'company', 'transferGroup', 'counterpartyAccountId', 'amount', 'date', 'currency', 'splits'] as const;

/** Stable sort by date, keeping source order within a day (it matters for running balances). */
function sortByDate<T extends { date: string }>(list: T[]): T[] {
  return list
    .map((v, i) => ({ v, i }))
    .sort((a, b) => byDate(a.v, b.v) || a.i - b.i)
    .map(({ v }) => v);
}

/** Are they one kind of account, so what was read for one can be recorded in the other: type, currency and whose it is? */
export const sameKindOfAccount = (a: Account, b: Account): boolean => a.type === b.type && a.currency === b.currency && a.companyId === b.companyId;

export class Store extends EventEmitter {
  private state: State = emptyState();
  private readonly mutex = new Mutex();
  private txById = new Map<string, Transaction>();
  /** A row of yours → the company rows whose link names it (`companyLink`). */
  private linkedBy = new Map<string, string[]>();
  /** Raw lines / items that failed validation, keyed by relative file path. */
  private quarantine = new Map<string, unknown[]>();
  /** Files whose contents could not be read as a whole, by relative path: nothing of them is in the state. */
  private unreadable = new Set<string>();
  /** Hash of the last content this process wrote, per relative path. */
  private selfWrites = new Map<string, string>();
  private watcher?: FSWatcher | undefined;
  private reloadTimer?: NodeJS.Timeout | undefined;
  private pendingPaths = new Set<string>();
  issues: DataIssue[] = [];
  /** Increments on every change; analytics caches key off it. */
  version = 0;
  /** True when this process created the data directory skeleton. */
  created = false;

  private constructor(readonly dataDir: string) {
    super();
  }

  /** Open (creating if needed) a data directory. */
  static async open(dataDir: string, opts: { watch?: boolean } = {}): Promise<Store> {
    const store = new Store(path.resolve(dataDir));
    await store.ensureInitialised();
    await store.load();
    if (opts.watch) store.startWatching();
    return store;
  }

  // ─── Paths ────────────────────────────────────────────────────────────────────────────────────

  abs(rel: string): string {
    const p = path.resolve(this.dataDir, rel);
    if (p !== this.dataDir && !p.startsWith(this.dataDir + path.sep)) throw new Error(`Path escapes data dir: ${rel}`);
    return p;
  }

  private txFile(accountId: string, year: string): string {
    return `transactions/${accountId}/${year}.jsonl`;
  }

  // ─── Initialisation & loading ───────────────────────────────────────────────────────────────

  private async ensureInitialised(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const metaText = await readTextIfExists(this.abs('meta.json'));
    if (metaText !== null) return;
    // meta.json is the first file a new directory gets, so data without one has lost it (a partial restore,
    // a copy cut short): setting it up as new would write empty files over the rest.
    const there = await this.dataFiles();
    if (there.length) {
      throw new StoreError(`${this.dataDir} has data in it (${there.slice(0, 3).join(', ')}${there.length > 3 ? ` and ${there.length - 3} more` : ''}) but no meta.json, so it was not set up as a new data directory and nothing in it was changed. Put meta.json back from your backup or its git history, then try again.`, 409);
    }
    this.created = true;
    const writes: [string, unknown][] = [
      ['meta.json', { format: 'finance-data', version: FORMAT_VERSION, baseCurrency: 'GBP', createdAt: nowISO() }],
      ['profile.json', ProfileSchema.parse({})],
      ['settings.json', SettingsSchema.parse({ models: { allowedDestinations: [], tasks: {} } })],
      ['institutions.json', { $schema: '../schemas/institutions.schema.json', institutions: [] }],
      ['accounts.json', { $schema: '../schemas/accounts.schema.json', accounts: [] }],
      ['categories.json', { $schema: '../schemas/categories.schema.json', categories: defaultCategories() }],
      ['rules.json', { $schema: '../schemas/rules.schema.json', rules: [] }],
      ['goals.json', { $schema: '../schemas/goals.schema.json', goals: [] }],
      ['budgets.json', { $schema: '../schemas/budgets.schema.json', budgets: [] }],
      ['csv-profiles.json', { $schema: '../schemas/csv-profiles.schema.json', profiles: [] }],
      ['instruments.json', { $schema: '../schemas/instruments.schema.json', instruments: [] }],
      ['employments.json', { $schema: '../schemas/employments.schema.json', employments: [] }],
      ['companies.json', { $schema: '../schemas/companies.schema.json', companies: [] }],
      ['agreements.json', { $schema: '../schemas/agreements.schema.json', agreements: [] }],
      ['coverage.json', { $schema: '../schemas/coverage.schema.json', confirmations: [] }],
      ['people.json', { $schema: '../schemas/people.schema.json', people: [] }],
      ['returns.json', { $schema: '../schemas/returns.schema.json', returns: [] }],
    ];
    for (const [rel, value] of writes) await this.writeJson(rel, value);
    for (const def of Object.values(JSONL_FILES)) await atomicWrite(this.abs(def.file), '');
    for (const dir of ['transactions', 'balances', 'holdings', 'imports', 'documents']) {
      await mkdir(this.abs(dir), { recursive: true });
      await atomicWrite(this.abs(`${dir}/.gitkeep`), '');
    }
    await atomicWrite(this.abs('figures.jsonl'), '');
    const readme = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../docs/DATA_README.md');
    try {
      await copyFile(readme, this.abs('README.md'));
    } catch {
      // Optional; the format is documented in docs/DATA_FORMAT.md regardless.
    }
  }

  /** The files of the app's own that are in the data directory, meta.json aside: none in a new one. */
  private async dataFiles(): Promise<string[]> {
    const single = ['profile.json', 'settings.json', 'earmarks.json', 'figures.jsonl', ...[...Object.values(ARRAY_FILES), ...Object.values(JSONL_FILES)].map((def) => def.file)];
    const root = new Set(await listFiles(this.dataDir));
    const out = single.filter((f) => root.has(f));
    for (const dir of ['transactions', 'balances', 'holdings', 'imports', 'proposals', 'documents']) {
      const found = await readdir(this.abs(dir), { recursive: true, withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [];
        throw err;
      });
      if (found.some((e) => !e.isDirectory() && !e.name.startsWith('.'))) out.push(`${dir}/`);
    }
    return out;
  }

  async load(): Promise<void> {
    const next = emptyState();
    const issues: DataIssue[] = [];
    const quarantine = new Map<string, unknown[]>();
    const unreadable = new Set<string>();

    const readJson = async (rel: string): Promise<unknown> => {
      const text = await readTextIfExists(this.abs(rel));
      if (text === null) return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch (err) {
        issues.push({ file: rel, severity: 'error', message: `Not valid JSON: ${(err as Error).message}` });
        // An empty file has nothing in it to lose.
        if (text.trim()) unreadable.add(rel);
        return undefined;
      }
    };

    const single = async <T>(rel: string, schema: z.ZodType<T>, fallback: T): Promise<T> => {
      const raw = await readJson(rel);
      if (raw === undefined) return fallback;
      const parsed = schema.safeParse(raw);
      if (parsed.success) return parsed.data;
      issues.push({ file: rel, severity: 'error', message: formatZodError(parsed.error) });
      unreadable.add(rel);
      return fallback;
    };

    next.meta = await single('meta.json', MetaSchema, next.meta);
    next.profile = await single('profile.json', ProfileSchema, next.profile);
    next.settings = await single('settings.json', SettingsSchema, next.settings);

    const loadArray = async <T>(rel: string, key: string, schema: z.ZodType<T>): Promise<T[]> => {
      const raw = await readJson(rel);
      if (raw === undefined) return [];
      const items = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined;
      if (!Array.isArray(items)) {
        issues.push({ file: rel, severity: 'error', message: `Expected an object with a "${key}" array` });
        unreadable.add(rel);
        return [];
      }
      const out: T[] = [];
      items.forEach((item, i) => {
        const parsed = schema.safeParse(item);
        if (parsed.success) out.push(parsed.data);
        else {
          issues.push({ file: `${rel}#${i}`, severity: 'error', message: `${formatZodError(parsed.error)} (kept as-is, ignored by the app)` });
          (quarantine.get(rel) ?? quarantine.set(rel, []).get(rel)!).push(item);
        }
      });
      return out;
    };

    for (const [name, def] of Object.entries(ARRAY_FILES) as [keyof typeof ARRAY_FILES, (typeof ARRAY_FILES)[keyof typeof ARRAY_FILES]][]) {
      const list = await loadArray(def.file, def.key, def.schema as z.ZodType<unknown>);
      (next as unknown as Record<string, unknown[]>)[name] = list;
    }
    if (next.categories.length === 0) next.categories = defaultCategories();
    // Optional: no file, no feature (docs/FORMULAS.md §21).
    next.earmarks = await single<Earmarks | null>('earmarks.json', EarmarksSchema, null);

    const loadJsonl = async <T>(rel: string, schema: z.ZodType<T>): Promise<T[]> => {
      const text = await readTextIfExists(this.abs(rel));
      if (!text) return [];
      const out: T[] = [];
      text.split('\n').forEach((line, i) => {
        if (!line.trim()) return;
        let value: unknown;
        try {
          value = JSON.parse(line) as unknown;
        } catch {
          issues.push({ file: `${rel}:${i + 1}`, severity: 'error', message: 'Line is not valid JSON (kept as-is)' });
          (quarantine.get(rel) ?? quarantine.set(rel, []).get(rel)!).push(line);
          return;
        }
        const parsed = schema.safeParse(value);
        if (parsed.success) out.push(parsed.data);
        else {
          issues.push({ file: `${rel}:${i + 1}`, severity: 'error', message: `${formatZodError(parsed.error)} (kept as-is)` });
          (quarantine.get(rel) ?? quarantine.set(rel, []).get(rel)!).push(line);
        }
      });
      return out;
    };

    // Transactions: transactions/<account>/<year>.jsonl
    for (const accountId of await listDirs(this.abs('transactions'))) {
      const list: Transaction[] = [];
      const files = (await listFiles(this.abs(`transactions/${accountId}`))).filter((f) => f.endsWith('.jsonl')).sort();
      for (const f of files) {
        const rel = `transactions/${accountId}/${f}`;
        for (const t of await loadJsonl(rel, TransactionSchema)) {
          if (t.accountId !== accountId) {
            issues.push({ file: rel, severity: 'warning', message: `Transaction ${t.id} has accountId ${t.accountId} but lives under ${accountId}` });
          }
          list.push({ ...t, accountId });
        }
      }
      next.transactions.set(accountId, sortByDate(list));
    }

    for (const f of (await listFiles(this.abs('balances'))).filter((f) => f.endsWith('.jsonl'))) {
      const accountId = f.replace(/\.jsonl$/, '');
      next.balances.set(accountId, sortByDate(await loadJsonl(`balances/${f}`, BalanceSnapshotSchema)));
    }
    for (const f of (await listFiles(this.abs('holdings'))).filter((f) => f.endsWith('.jsonl'))) {
      const accountId = f.replace(/\.jsonl$/, '');
      next.holdings.set(accountId, sortByDate(await loadJsonl(`holdings/${f}`, HoldingsSnapshotSchema)));
    }
    next.figures = await loadJsonl('figures.jsonl', FigureSchema);
    for (const [name, def] of Object.entries(JSONL_FILES) as [keyof typeof JSONL_FILES, (typeof JSONL_FILES)[keyof typeof JSONL_FILES]][]) {
      (next as unknown as Record<string, unknown[]>)[name] = await loadJsonl(def.file, def.schema as z.ZodType<unknown>);
    }

    // Committed import records (summaries only; full records are read on demand).
    for (const year of await listDirs(this.abs('imports'))) {
      for (const f of (await listFiles(this.abs(`imports/${year}`))).filter((f) => f.endsWith('.json'))) {
        const rel = `imports/${year}/${f}`;
        const raw = await readJson(rel);
        const parsed = ImportRecordSchema.safeParse(raw);
        if (!parsed.success) {
          issues.push({ file: rel, severity: 'warning', message: formatZodError(parsed.error) });
          continue;
        }
        next.imports.push(summarise(parsed.data, rel));
      }
    }
    next.imports.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    // Proposed fixes you applied or dismissed (summaries only; full records are read on demand).
    for (const year of await listDirs(this.abs('proposals'))) {
      for (const f of (await listFiles(this.abs(`proposals/${year}`))).filter((f) => f.endsWith('.json'))) {
        const rel = `proposals/${year}/${f}`;
        const parsed = ProposalSchema.safeParse(await readJson(rel));
        if (!parsed.success) {
          issues.push({ file: rel, severity: 'warning', message: formatZodError(parsed.error) });
          continue;
        }
        next.proposals.push(summariseProposal(parsed.data, rel));
      }
    }
    next.proposals.sort(latestDecidedFirst);

    // Referential checks (warnings only).
    const accountIds = new Set(next.accounts.map((a) => a.id));
    for (const id of next.transactions.keys()) {
      if (!accountIds.has(id)) issues.push({ file: `transactions/${id}`, severity: 'warning', message: `Transactions for unknown account "${id}"` });
    }
    for (const id of next.balances.keys()) {
      if (!accountIds.has(id)) issues.push({ file: `balances/${id}.jsonl`, severity: 'warning', message: `Balances for unknown account "${id}"` });
    }
    if (next.earmarks) {
      for (const id of [...next.earmarks.everyday, ...next.earmarks.setAside]) {
        if (!accountIds.has(id)) issues.push({ file: 'earmarks.json', severity: 'warning', message: `Set aside names unknown account "${id}"` });
      }
      const categoryIds = new Set(next.categories.map((c) => c.id));
      for (const pot of next.earmarks.pots) {
        for (const r of pot.rules) {
          if (r.category && !categoryIds.has(r.category)) issues.push({ file: 'earmarks.json', severity: 'warning', message: `Rule "${r.name}" of ${pot.name} names unknown category "${r.category}"` });
          if (r.counterpartyAccountId && !accountIds.has(r.counterpartyAccountId)) issues.push({ file: 'earmarks.json', severity: 'warning', message: `Rule "${r.name}" of ${pot.name} names unknown account "${r.counterpartyAccountId}"` });
        }
      }
    }
    // Company accounts (docs/DATA_FORMAT.md, accounts.json): what a hand edit can get wrong.
    const companyIds = new Set(next.companies.map((c) => c.id));
    const accountsById = new Map(next.accounts.map((a) => [a.id, a]));
    for (const a of next.accounts) {
      if (a.companyId && !companyIds.has(a.companyId)) issues.push({ file: 'accounts.json', severity: 'warning', message: `Account "${a.id}" names unknown company "${a.companyId}"` });
      if (a.companyId && a.includeInNetWorth) issues.push({ file: 'accounts.json', severity: 'warning', message: `Account "${a.id}" is a company's (${a.companyId}) but says it counts in your estate: it never does` });
      if (a.companyId && a.ownershipShare !== undefined && a.ownershipShare !== 1) issues.push({ file: 'accounts.json', severity: 'warning', message: `Account "${a.id}" is a company's (${a.companyId}) but gives a share of it as yours: the share counts for nothing` });
      const older = a.continues ? accountsById.get(a.continues.accountId) : undefined;
      if (older && sideOf(older) !== sideOf(a)) issues.push({ file: 'accounts.json', severity: 'warning', message: `Account "${a.id}" carries on from "${older.id}" across the line between your money and a company's: link accounts on one side only` });
    }
    for (const c of next.companies) {
      if (c.accountId && accountsById.get(c.accountId)?.companyId) issues.push({ file: 'companies.json', severity: 'warning', message: `Company "${c.id}" carries your shares on "${c.accountId}", which is a company's own account` });
      const problem = c.directorLoanAccountId ? directorLoanLinkProblem(c, next.companies, next.accounts) : undefined;
      if (problem) issues.push({ file: 'companies.json', severity: 'warning', message: `Company "${c.id}": ${problem}` });
    }
    // Director's loans (docs/DATA_FORMAT.md): rows of their own, and marks a hand edit put where they do not fit.
    for (const a of next.accounts) {
      if (ACCOUNT_TYPE_META[a.type].derived && (next.transactions.get(a.id)?.length ?? 0) > 0) issues.push({ file: `transactions/${a.id}`, severity: 'warning', message: `Account "${a.id}" is a director's loan: its movements are the payments you mark, so its own rows are left out of its balance` });
    }
    for (const list of next.transactions.values()) {
      for (const t of list) {
        if (!t.company) continue;
        const problem = companyMarkProblem(t, t.company, { account: accountsById.get(t.accountId), company: next.companies.find((c) => c.id === t.company!.id), companyName: (id) => next.companies.find((c) => c.id === id)?.name });
        if (problem) issues.push({ file: `transactions/${t.accountId}`, severity: 'warning', message: `Transaction ${t.id} is marked as money with a company where it does not fit (${problem}): its mark counts for nothing` });
      }
    }
    const theirs = new Set(next.accounts.filter((a) => a.companyId).map((a) => a.id));
    for (const n of theirs.size ? recordsNaming(next, theirs) : []) issues.push({ file: n.file, severity: 'warning', message: `${n.what} names a company's own account (${n.accountId}): your records name only accounts of yours, so it is left out of your figures` });
    // A company's books (docs/DATA_FORMAT.md): codings, links, book rules and journals a hand edit got wrong.
    const marks = { account: (id: string) => accountsById.get(id), company: (id: string | undefined) => next.companies.find((c) => c.id === id) };
    const rowsById = new Map([...next.transactions.values()].flat().map((t) => [t.id, t]));
    for (const list of next.transactions.values()) {
      for (const t of list) {
        if (!t.books) continue;
        const place = codingPlace(t, marks);
        const problem = 'problem' in place ? place.problem : codingProblems(t.amount, t.books, place.row)[0];
        if (problem) issues.push({ file: `transactions/${t.accountId}`, severity: 'warning', message: `Transaction ${t.id} is coded where it does not fit (${problem}): its coding counts for nothing until it is put right` });
      }
    }
    for (const c of next.companies) {
      const own = new Set(next.accounts.filter((a) => a.companyId === c.id).map((a) => a.id));
      const rows = [...own].flatMap((id) => next.transactions.get(id) ?? []);
      for (const g of linkGroups(rows)) {
        const problem = companyLinkProblem(g, (id) => rowsById.get(id), marks);
        if (problem) issues.push({ file: `transactions/${rowsById.get(g.companyIds[0]!)?.accountId ?? ''}`, severity: 'warning', message: `Transaction ${g.companyIds.join(', ')} is linked to rows of yours where it does not fit (${problem}): the link counts for nothing` });
      }
    }
    for (const r of next.rules.filter(isBookRule)) {
      const problem = [...ruleBooksProblems(r), ...bookRuleAccountProblems(r, (id) => accountsById.get(id), (id) => companyIds.has(id))][0];
      if (problem) issues.push({ file: 'rules.json', severity: 'warning', message: `The rule "${r.name ?? r.match.value}" codes a company's rows but does not fit (${problem}): it codes nothing` });
    }
    for (const j of next.journals) {
      const problem = !next.companies.some((c) => c.id === j.companyId) ? `there is no company "${j.companyId}"` : journalProblems(j, (id) => accountsById.get(id)?.companyId === j.companyId)[0];
      if (problem) issues.push({ file: 'journals.jsonl', severity: 'warning', message: `Journal ${j.id} does not fit (${problem}): it is left out of the company's books` });
    }
    if (next.meta.version > FORMAT_VERSION) {
      issues.push({ file: 'meta.json', severity: 'error', message: `Data format v${next.meta.version} is newer than this app understands (v${FORMAT_VERSION}). Update the app before editing.` });
    }

    const txById = new Map<string, Transaction>();
    for (const list of next.transactions.values()) {
      for (const t of list) {
        if (txById.has(t.id)) issues.push({ file: `transactions/${t.accountId}`, severity: 'warning', message: `Duplicate transaction id ${t.id}` });
        txById.set(t.id, t);
      }
    }

    this.state = next;
    this.txById = txById;
    this.indexLinks();
    this.issues = issues;
    this.quarantine = quarantine;
    this.unreadable = unreadable;
    // Put right by going back to exactly what the app last wrote, such a file must still be read again.
    for (const rel of unreadable) this.selfWrites.delete(rel);
    this.version++;
    this.emit('reload');
  }

  // ─── Watching for external edits ──────────────────────────────────────────────────────────────

  startWatching(): void {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.dataDir, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = filename.split(path.sep).join('/');
        if (rel.startsWith('documents/') || rel.includes('.tmp-') || rel.startsWith('.git') || rel.endsWith('.gitkeep')) return;
        this.pendingPaths.add(rel);
        clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => void this.checkExternalChanges(), 400);
      });
    } catch (err) {
      console.warn(`File watching unavailable: ${(err as Error).message}`);
    }
  }

  stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearTimeout(this.reloadTimer);
  }

  private async checkExternalChanges(): Promise<void> {
    const paths = [...this.pendingPaths];
    this.pendingPaths.clear();
    let external = false;
    for (const rel of paths) {
      const text = await readTextIfExists(this.abs(rel)).catch(() => null);
      const hash = text === null ? 'deleted' : sha256(text);
      if (this.selfWrites.get(rel) !== hash) {
        external = true;
        // What is there now is not the app's: if the edit is undone, back to what the app wrote, that is a change too.
        this.selfWrites.delete(rel);
      }
    }
    if (!external) return;
    this.emit('external', paths);
    await this.mutex.run(async () => {
      console.log(`[store] external change detected (${paths.slice(0, 3).join(', ')}${paths.length > 3 ? '…' : ''}); reloading`);
      await this.load();
    });
  }

  // ─── Low-level writes ───────────────────────────────────────────────────────────────────────

  /** The state has nothing of a file that could not be read, so writing it would lose all that is in it. */
  private refuseUnreadable(rel: string): void {
    if (this.unreadable.has(rel)) throw new StoreError(`${rel} cannot be read, so nothing is saved over it. Put it right first: Settings → Data health says what is wrong.`, 409);
  }

  private async writeText(rel: string, text: string): Promise<void> {
    this.refuseUnreadable(rel);
    this.selfWrites.set(rel, sha256(text));
    await atomicWrite(this.abs(rel), text);
  }

  private async writeJson(rel: string, value: unknown): Promise<void> {
    await this.writeText(rel, `${JSON.stringify(value, null, 2)}\n`);
  }

  private async writeJsonl(rel: string, records: unknown[]): Promise<void> {
    const lines = records.map((r) => JSON.stringify(r));
    for (const q of this.quarantine.get(rel) ?? []) lines.push(typeof q === 'string' ? q : JSON.stringify(q));
    await this.writeText(rel, lines.length ? `${lines.join('\n')}\n` : '');
  }

  private async writeArrayFile(name: keyof typeof ARRAY_FILES, items: unknown[]): Promise<string> {
    const def = ARRAY_FILES[name];
    const canonical = items.map((i) => (def.schema as z.ZodType<unknown>).parse(i));
    const all = [...canonical, ...(this.quarantine.get(def.file) ?? [])];
    await this.writeJson(def.file, { $schema: `../schemas/${def.file.replace('.json', '.schema.json')}`, [def.key]: all });
    return def.file;
  }

  /** The accounts something is being recorded to (`updateAccounts`). */
  private readonly holds = new Set<ReadonlySet<string>>();
  private isHeld(accountId: string): boolean {
    return [...this.holds].some((h) => h.has(accountId));
  }

  private changed(message: string, paths: string[], diff?: ChangeDiff): void {
    this.version++;
    this.emit('change', { message, paths, ...(diff && Object.keys(diff).length ? { diff } : {}) } satisfies ChangeEvent);
  }

  /** Run a mutation exclusively. Data written by a newer version of the app is read-only. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state.meta.version > FORMAT_VERSION) {
      return Promise.reject(new StoreError(`The data is format v${this.state.meta.version}, newer than this app understands (v${FORMAT_VERSION}); it is read-only until the app is updated.`, 409));
    }
    return this.mutex.run(async () => {
      try {
        return await fn();
      } catch (err) {
        // A write the disk refused can leave the change in memory: nothing worked out before it still stands.
        this.version++;
        throw err;
      }
    });
  }

  // ─── Reads ──────────────────────────────────────────────────────────────────────────────────

  get meta(): Meta {
    return this.state.meta;
  }
  get profile(): Profile {
    return this.state.profile;
  }
  get settings(): Settings {
    return this.state.settings;
  }
  /**
   * The providers of your accounts, and any no account names: not one only a company's accounts
   * are at (its business bank is not a bank of yours).
   */
  get institutions(): Institution[] {
    if (this.wide) return this.state.institutions;
    const theirs = new Set(this.state.accounts.filter((a) => a.companyId && a.institutionId).map((a) => a.institutionId!));
    if (!theirs.size) return this.state.institutions;
    for (const a of this.scope().personal) if (a.institutionId) theirs.delete(a.institutionId);
    return this.state.institutions.filter((i) => !theirs.has(i.id));
  }
  /** Every provider, a company's accounts' too: for infrastructure only (ESLint's allowlist). */
  get allInstitutions(): Institution[] {
    return this.state.institutions;
  }
  /**
   * A provider by its name (any case), whoever's accounts are at it: a provider typed by name is
   * the one already there, not a second of the same name (a company's provider is not among yours).
   */
  institutionNamed(name: string): Institution | undefined {
    const key = name.trim().toLowerCase();
    return key ? this.state.institutions.find((i) => i.name.trim().toLowerCase() === key) : undefined;
  }
  /** Every provider's id: the ids a new one's must differ from. */
  institutionIds(): string[] {
    return this.state.institutions.map((i) => i.id);
  }

  // ─── Scope: your money, not a company's ─────────────────────────────────────────────────────
  //
  // An account with a `companyId` is a company's (its bank account, its card), and its money is
  // never yours. The accessors that list across accounts (`accounts`, `transactions()`,
  // `balances()`, `holdings()`, `figures`, `terms()`, `coverageConfirmations`, `institutions`,
  // `transactionCount()`) give your own only, so every figure built on them is personal without a
  // filter of its own.
  // Infrastructure that must see everything (ingestion, enrichment, transfer linking, validation)
  // asks for it by name (`allAccounts`, `allTransactions()`…), and company code for one company
  // (`companyAccounts`, `companyTransactions`). ESLint allows those names only in the files listed
  // in eslint.config.js (docs/ARCHITECTURE.md, "Company accounts"). A lookup by id (`account(id)`,
  // `transaction(id)`, `transactions(accountId)`) finds any record: a lookup is not a total.

  /** Test only: every accessor sees company data too (tests/company-scope.test.ts's canary). */
  private wide = false;
  private sides?: { accounts: Account[]; company: Map<string, string>; personal: Account[] };

  /** Company account id → its company, worked out once per accounts list. */
  private scope(): { company: Map<string, string>; personal: Account[] } {
    if (this.sides?.accounts !== this.state.accounts) {
      const company = new Map<string, string>();
      for (const a of this.state.accounts) if (a.companyId) company.set(a.id, a.companyId);
      this.sides = { accounts: this.state.accounts, company, personal: this.state.accounts.filter((a) => !a.companyId) };
    }
    return this.sides;
  }

  /** Is the account yours: not a company's (an account not known is yours). */
  private personal(accountId: string | undefined): boolean {
    return this.wide || !accountId || !this.scope().company.has(accountId);
  }

  /**
   * Your own records (goals, agreements, rules, set aside) are about your money: one that names a
   * company's account would carry the company's money into a personal figure, so it is refused.
   */
  private refuseCompanyAccounts(ids: readonly string[], what: string): void {
    const theirs = ids.map((id) => this.state.accounts.find((a) => a.id === id)).find((a) => a?.companyId);
    if (theirs) throw new StoreError(`${what} names ${theirs.name}, a company's own account: it can only name accounts of yours.`);
  }

  /** What is recorded for an account needs it to be there, checked as it is written: one just deleted takes no more. */
  private requireAccount(id: string): void {
    if (!this.state.accounts.some((a) => a.id === id)) throw new StoreError(`There is no account "${id}".`, 404);
  }

  /**
   * A record that comes to name an account needs it to be there, checked as it is written (under the
   * lock, as `deleteAccount` checks what names one). One it named already, gone since (a hand edit,
   * or an older version), does not stop the rest of it being saved.
   */
  private refuseUnknownAccounts(ids: readonly string[], named: readonly string[], what: string): void {
    const missing = ids.find((id) => !named.includes(id) && !this.state.accounts.some((a) => a.id === id));
    if (missing) throw new StoreError(`${what}: there is no account "${missing}".`);
  }

  /**
   * The canary of the test that company data changes no personal figure: from now on the store's
   * accessors no longer keep company data out, so that test must fail. Refused outside Vitest, and
   * ESLint refuses it outside tests/.
   */
  widenScopeForTest(): void {
    if (process.env.VITEST !== 'true') throw new Error('widenScopeForTest is for tests only');
    this.wide = true;
    this.version++;
  }

  /** Your accounts: not a company's. */
  get accounts(): Account[] {
    return this.wide ? this.state.accounts : this.scope().personal;
  }
  /** Every account, a company's too: for infrastructure only (ESLint's allowlist). */
  get allAccounts(): Account[] {
    return this.state.accounts;
  }
  /** Every account's id, a company's too: the ids a new account's must differ from. */
  accountIds(): string[] {
    return this.state.accounts.map((a) => a.id);
  }
  /** One company's own accounts (`Account.companyId`). */
  companyAccounts(companyId: string): Account[] {
    return this.state.accounts.filter((a) => a.companyId === companyId);
  }
  /**
   * The accounts on the same side as this one (shared/accounts.ts, `sideOf`): yours for one of
   * yours, its company's for a company's. For what an account's own page or a row's neighbours
   * need, without ever mixing the two.
   */
  accountsBeside(accountId: string): Account[] {
    const companyId = this.wide ? undefined : this.scope().company.get(accountId);
    return companyId ? this.companyAccounts(companyId) : this.accounts;
  }
  get categories(): Category[] {
    return this.state.categories;
  }
  /** Your rules: those that categorise your rows (not a company's book rules). */
  get rules(): Rule[] {
    return this.state.rules.filter((r) => !isBookRule(r));
  }
  /** A company's book rules (`set.books`), or every company's: company data, for its own pages and enrichment. */
  bookRules(companyId?: string): Rule[] {
    return this.state.rules.filter((r) => isBookRule(r) && (!companyId || r.match.company?.id === companyId));
  }
  get goals(): Goal[] {
    return this.state.goals;
  }
  /** Monthly spending budgets (docs/FORMULAS.md §15). */
  get budgets(): Budget[] {
    return this.state.budgets;
  }
  /** The capture list: what to collect from each provider (docs/DATA_FORMAT.md). */
  get capture(): CaptureItem[] {
    return this.state.capture;
  }

  /** What the months in review asked of you (docs/DATA_FORMAT.md, actions.json). */
  get actions(): ReviewAction[] {
    return this.state.actions;
  }
  get csvProfiles(): CsvProfile[] {
    return this.state.csvProfiles;
  }
  /** Your figures: not those of a company's account. */
  get figures(): Figure[] {
    return this.state.figures.filter((f) => this.personal(f.accountId));
  }
  /** Every figure, those of a company's accounts too: for infrastructure only. */
  get allFigures(): Figure[] {
    return this.state.figures;
  }
  get companies(): Company[] {
    return this.state.companies;
  }
  company(id: string | undefined): Company | undefined {
    return id ? this.state.companies.find((c) => c.id === id) : undefined;
  }
  get agreements(): Agreement[] {
    return this.state.agreements;
  }
  agreement(id: string | undefined): Agreement | undefined {
    return id ? this.state.agreements.find((a) => a.id === id) : undefined;
  }
  get people(): Person[] {
    return this.state.people;
  }
  /** Money set aside inside your everyday accounts; null without earmarks.json. */
  get earmarks(): Earmarks | null {
    return this.state.earmarks;
  }
  get returns(): TaxReturn[] {
    return this.state.returns;
  }
  /** What you told the app for a tax year's return ("2025/26"), if anything. */
  taxReturn(taxYear: string): TaxReturn | undefined {
    return this.state.returns.find((r) => r.taxYear === taxYear);
  }
  /** Your records for Capital Gains Tax: about holdings of yours, never a company's (its accounts are in no pool of yours). */
  get cgtAdjustments(): CgtAdjustment[] {
    return this.state.cgt;
  }

  /** Stretches you confirmed nothing is missing from, of your accounts. */
  get coverageConfirmations(): CoverageConfirmation[] {
    return this.state.coverage.filter((c) => this.personal(c.accountId));
  }
  /** Every confirmation, a company account's too: what a write of coverage.json starts from. */
  get allCoverageConfirmations(): CoverageConfirmation[] {
    return this.state.coverage;
  }
  get employments(): Employment[] {
    return this.state.employments;
  }
  employment(id: string | undefined): Employment | undefined {
    return id ? this.state.employments.find((e) => e.id === id) : undefined;
  }
  get hmrc(): HmrcRecord[] {
    return this.state.hmrc;
  }
  /** Each of your accounts' terms, or one account's, oldest first. */
  terms(accountId?: string): Terms[] {
    const list = accountId ? this.state.terms.filter((t) => t.accountId === accountId) : this.state.terms.filter((t) => this.personal(t.accountId));
    return [...list].sort((a, b) => a.asOf.localeCompare(b.asOf) || a.createdAt.localeCompare(b.createdAt));
  }
  get payslips(): PayslipRecord[] {
    return this.state.payslips;
  }
  get instruments(): Instrument[] {
    return this.state.instruments;
  }
  /** Every version of every assumption, oldest first (resolve with shared/assumptions.ts). */
  get assumptions(): Assumption[] {
    return this.state.assumptions;
  }
  get research(): Research[] {
    return this.state.research;
  }
  get insights(): Insight[] {
    return this.state.insights;
  }
  get context(): ContextRecord[] {
    return this.state.context;
  }
  get notes(): Note[] {
    return this.state.notes;
  }
  /** Receipts attached to transactions. */
  get receipts(): Receipt[] {
    return this.state.receipts;
  }
  /** One company's journals (journals.jsonl), by date: company data, for its books only (ESLint's allowlist). */
  companyJournals(companyId: string): Journal[] {
    return sortByDate(this.state.journals.filter((j) => j.companyId === companyId));
  }
  /** A journal by its id, whichever company's it is. */
  journal(id: string): Journal | undefined {
    return this.state.journals.find((j) => j.id === id);
  }
  /** The company rows whose link names a row of yours (`companyLink`): a lookup by the row's id. */
  companyLinksTo(transactionId: string): Transaction[] {
    return (this.linkedBy.get(transactionId) ?? []).map((id) => this.txById.get(id)).filter((t): t is Transaction => t !== undefined);
  }
  get imports(): ImportSummary[] {
    return this.state.imports;
  }
  /** An import of a company's accounts alone (every section of it is a company account's): no document of yours. */
  companyImport(summary: Pick<ImportSummary, 'sections'>): boolean {
    return !this.wide && summary.sections.length > 0 && summary.sections.every((s) => !this.personal(s.accountId));
  }
  /** Proposed fixes you applied or dismissed, the latest decided first. */
  get proposals(): DecidedProposalSummary[] {
    return this.state.proposals;
  }

  account(id: string): Account | undefined {
    return this.state.accounts.find((a) => a.id === id);
  }

  institution(id: string | undefined): Institution | undefined {
    return id ? this.state.institutions.find((i) => i.id === id) : undefined;
  }

  instrument(id: string | undefined): Instrument | undefined {
    return id ? this.state.instruments.find((i) => i.id === id) : undefined;
  }

  transaction(id: string): Transaction | undefined {
    return this.txById.get(id);
  }

  /** Rows of the accounts `keep` lets through, sorted by date (source order within a day). */
  private rowsOf<T extends { date: string }>(map: Map<string, T[]>, keep: (accountId: string) => boolean): T[] {
    const out: T[] = [];
    for (const [accountId, list] of map) if (keep(accountId)) out.push(...list);
    return sortByDate(out);
  }

  /** One account's transactions (sorted by date), whoever's it is; or all of yours. */
  transactions(accountId?: string): Transaction[] {
    if (accountId) return this.state.transactions.get(accountId) ?? [];
    return this.rowsOf(this.state.transactions, (id) => this.personal(id));
  }
  /**
   * The transactions of the accounts named, whoever's they are, in the order `transactions()` gives:
   * a list asked for by account (an account's own page), which is a lookup, not a total.
   */
  transactionsOf(accountIds: ReadonlySet<string>): Transaction[] {
    return this.rowsOf(this.state.transactions, (id) => accountIds.has(id));
  }
  /** Every transaction, a company's too: for infrastructure only (ESLint's allowlist). */
  allTransactions(): Transaction[] {
    return this.rowsOf(this.state.transactions, () => true);
  }
  /** One company's transactions: its own accounts' rows. */
  companyTransactions(companyId: string): Transaction[] {
    const ids = new Set(this.companyAccounts(companyId).map((a) => a.id));
    return this.rowsOf(this.state.transactions, (id) => ids.has(id));
  }
  /** The transactions on the same side as this account (`accountsBeside`): yours, or its company's. */
  transactionsBeside(accountId: string): Transaction[] {
    const companyId = this.wide ? undefined : this.scope().company.get(accountId);
    return companyId ? this.companyTransactions(companyId) : this.transactions();
  }

  /** How many transactions of yours. */
  transactionCount(): number {
    if (this.wide) return this.txById.size;
    let n = 0;
    for (const [accountId, list] of this.state.transactions) if (this.personal(accountId)) n += list.length;
    return n;
  }

  /** One account's balances, whoever's it is; or all of yours. */
  balances(accountId?: string): BalanceSnapshot[] {
    if (accountId) return this.state.balances.get(accountId) ?? [];
    return this.rowsOf(this.state.balances, (id) => this.personal(id));
  }
  /** Every balance, a company account's too: for infrastructure only. */
  allBalances(): BalanceSnapshot[] {
    return this.rowsOf(this.state.balances, () => true);
  }
  /** One account's figures, whoever's account it is. */
  figuresOf(accountId: string): Figure[] {
    return this.state.figures.filter((f) => f.accountId === accountId);
  }

  /** A balance by its id, whoever's account it is of. */
  balance(id: string): BalanceSnapshot | undefined {
    for (const list of this.state.balances.values()) {
      const found = list.find((b) => b.id === id);
      if (found) return found;
    }
    return undefined;
  }

  /** One account's holdings, whoever's it is; or all of yours. */
  holdings(accountId?: string): HoldingsSnapshot[] {
    if (accountId) return this.state.holdings.get(accountId) ?? [];
    return this.rowsOf(this.state.holdings, (id) => this.personal(id));
  }
  /** Every holdings snapshot, a company account's too: for infrastructure only. */
  allHoldings(): HoldingsSnapshot[] {
    return this.rowsOf(this.state.holdings, () => true);
  }

  /** What was recorded from an import, in any account: a lookup by its id, as `transaction(id)` is. */
  recordedFrom(importId: string): { transactions: Transaction[]; balances: BalanceSnapshot[]; holdings: HoldingsSnapshot[]; figures: Figure[] } {
    const from = <T extends { source: { importId?: string | undefined } }>(list: readonly T[]) => list.filter((x) => x.source.importId === importId);
    return { transactions: from([...this.txById.values()]), balances: from([...this.state.balances.values()].flat()), holdings: from([...this.state.holdings.values()].flat()), figures: from(this.state.figures) };
  }

  async readImport(id: string): Promise<ImportRecord | undefined> {
    const summary = this.state.imports.find((i) => i.id === id);
    if (!summary) return undefined;
    const text = await readTextIfExists(this.abs(summary.path));
    if (!text) return undefined;
    return ImportRecordSchema.parse(JSON.parse(text));
  }

  async readProposal(id: string): Promise<Proposal | undefined> {
    const summary = this.state.proposals.find((p) => p.id === id);
    if (!summary) return undefined;
    const text = await readTextIfExists(this.abs(summary.path));
    if (!text) return undefined;
    return ProposalSchema.parse(JSON.parse(text));
  }

  // ─── Writes: settings-like files ────────────────────────────────────────────────────────────

  setProfile(profile: Profile): Promise<void> {
    return this.exclusive(async () => {
      const p = ProfileSchema.parse(profile);
      await this.writeJson('profile.json', p);
      const before = this.state.profile;
      this.state.profile = p;
      this.changed('profile: update', ['profile.json'], { fields: diffFields(before, p) });
    });
  }

  setSettings(settings: Settings): Promise<void> {
    return this.exclusive(async () => {
      const s = SettingsSchema.parse(settings);
      await this.writeJson('settings.json', s);
      const before = this.state.settings;
      this.state.settings = s;
      await this.applyDocumentTracking();
      this.changed('settings: update', ['settings.json'], { fields: diffFields(before, s) });
    });
  }

  /** Money set aside inside your everyday accounts (docs/FORMULAS.md §21); null removes the file. */
  setEarmarks(earmarks: Earmarks | null, message = 'set aside: update'): Promise<void> {
    return this.updateEarmarks(() => earmarks, message);
  }

  /**
   * Change set aside from what it is at the moment of writing, under the lock: two changes at once
   * each build on the other rather than one being lost. `change` may throw to refuse.
   */
  updateEarmarks(change: (current: Earmarks | null) => Earmarks | null, message = 'set aside: update'): Promise<void> {
    return this.exclusive(() => this.writeEarmarks(this.checkedEarmarks(change(this.state.earmarks)), message));
  }

  /** What set aside would be written as, or why it cannot be: nothing is written yet. */
  private checkedEarmarks(next: Earmarks | null): Earmarks | null {
    const e = next ? EarmarksSchema.parse(next) : null;
    const named = (x: Earmarks | null) => (x ? earmarkAccountIds(x) : []);
    const was = new Set(named(this.state.earmarks));
    if (e) this.refuseUnknownAccounts(named(e), [...was], 'Money set aside');
    if (e) this.refuseCompanyAccounts(named(e).filter((id) => !was.has(id)), 'Money set aside');
    if (!e) this.refuseUnreadable('earmarks.json');
    return e;
  }

  /** Write set aside, checked already, for a caller that holds the lock. */
  private async writeEarmarks(e: Earmarks | null, message: string): Promise<void> {
    if (e) await this.writeJson('earmarks.json', e);
    else {
      this.selfWrites.set('earmarks.json', 'deleted');
      await rm(this.abs('earmarks.json'), { force: true });
    }
    const before = this.state.earmarks;
    this.state.earmarks = e;
    this.changed(message, ['earmarks.json'], { fields: diffFields(before ?? {}, e ?? {}) });
  }

  setMeta(meta: Meta): Promise<void> {
    return this.exclusive(async () => {
      const m = MetaSchema.parse(meta);
      await this.writeJson('meta.json', m);
      const before = this.state.meta;
      this.state.meta = m;
      this.changed(`data: format v${m.version}`, ['meta.json'], { fields: diffFields(before, m) });
    });
  }

  /** When documents are not tracked, a .gitignore inside documents/ keeps them out of git. */
  private async applyDocumentTracking(): Promise<void> {
    const ignore = 'documents/.gitignore';
    if (this.state.settings.git.trackDocuments) await rm(this.abs(ignore), { force: true });
    else await this.writeText(ignore, '*\n!.gitignore\n!.gitkeep\n');
  }

  private setArray<K extends keyof typeof ARRAY_FILES>(name: K, items: State[K], message: string): Promise<void> {
    return this.exclusive(() => this.writeArray(name, items, message));
  }

  /** An account something is being recorded to stays the account it was read for: only the rest of it can change. */
  private refuseHeldChanges(after: Account[], before: Account[]): void {
    if (!this.holds.size) return;
    const next = new Map(after.map((a) => [a.id, a]));
    for (const a of before) {
      if (!this.isHeld(a.id)) continue;
      const now = next.get(a.id);
      if (!now || !sameKindOfAccount(now, a)) throw new StoreError(`${a.name} is being recorded to, so its type, currency and company stay as they are for now: try again in a moment.`, 409);
    }
  }

  /** `setArray`'s work, for a caller that holds the lock already (`updateCompany`). */
  private async writeArray<K extends keyof typeof ARRAY_FILES>(name: K, items: State[K], message: string): Promise<void> {
    const def = ARRAY_FILES[name];
    const before = this.state[name] as unknown[];
    const after = (items as unknown[]).map((i) => (def.schema as z.ZodType<unknown>).parse(i));
    // Company accounts stay apart from yours: refused before anything is written.
    if (name === 'accounts') {
      this.refuseHeldChanges(after as Account[], before as Account[]);
      checkCompanyAccounts(after as Account[], before as Account[], this.state.companies);
      // An account that changes side may not leave your records naming it (a goal reading a
      // company's rows by id): refused, with the records to change first.
      const was = new Map((before as Account[]).map((a) => [a.id, a]));
      for (const a of after as Account[]) {
        const prior = was.get(a.id);
        // Balances and cash flow use the account's currency for its entire history.
        if (prior && prior.currency !== a.currency && this.hasAccountData(a.id)) {
          throw new StoreError(`${prior.name} already has payments, balances or holdings in ${prior.currency}. Create a separate account for ${a.currency}.`, 409);
        }
        if (!prior || sideOf(prior) === sideOf(a)) continue;
        const naming = recordsNaming(this.state, new Set([a.id]), { all: true });
        if (naming.length) throw new StoreError(`${a.name} cannot ${a.companyId ? 'become a company’s account' : 'become yours again'} while ${listNaming(naming.map((n) => n.what))}`);
      }
    }
    if (name === 'accounts') {
      checkDirectorLoanAccounts(after as Account[], before as Account[], this.state.companies, (id) => (this.state.transactions.get(id)?.length ?? 0) > 0);
      checkMarksStillFit(after as Account[], before as Account[], (id) => this.state.transactions.get(id) ?? [], (id) => this.state.companies.some((c) => c.id === id));
    }
    if (name === 'companies') {
      for (const c of after as Company[]) {
        if (c.accountId) this.refuseUnknownAccounts([c.accountId], [(before as Company[]).find((x) => x.id === c.id)?.accountId ?? ''], `Your shares in ${c.name}`);
      }
      checkCompanyEstateAccounts(after as Company[], before as Company[], this.state.accounts);
      checkDirectorLoanLinks(after as Company[], before as Company[], this.state.accounts);
      checkCompanyBooks(after as Company[], before as Company[]);
    }
    // Only what this write adds or changes: one stored before (a hand edit) does not block the rest.
    const fresh = <T extends { id: string }>(list: T[]) => {
      const was = new Map((before as T[]).map((x) => [x.id, JSON.stringify(x)]));
      return list.filter((x) => was.get(x.id) !== JSON.stringify(x));
    };
    // What a record named before this write, by its id.
    const priorOf = <T extends { id: string }>(x: T) => (before as T[]).find((b) => b.id === x.id);
    if (name === 'accounts') {
      const there = new Set((after as Account[]).map((a) => a.id));
      for (const a of fresh(after as Account[])) {
        const older = a.continues?.accountId;
        if (older && !there.has(older) && priorOf(a)?.continues?.accountId !== older) throw new StoreError(`${a.name}: there is no account "${older}".`);
      }
    }
    if (name === 'goals') {
      for (const g of fresh(after as Goal[])) {
        this.refuseUnknownAccounts(g.accountIds, priorOf(g)?.accountIds ?? [], g.name);
        this.refuseCompanyAccounts(g.accountIds, `The goal "${g.name}"`);
      }
    }
    if (name === 'agreements') {
      const named = (a: Agreement | undefined) => (a?.accountId ? [a.accountId] : []);
      for (const a of fresh(after as Agreement[])) {
        this.refuseUnknownAccounts(named(a), named(priorOf(a)), `The agreement "${a.name}"`);
        this.refuseCompanyAccounts(named(a), `The agreement "${a.name}"`);
      }
    }
    if (name === 'employments') {
      const named = (e: Employment | undefined) => (e?.pensionAccountId ? [e.pensionAccountId] : []);
      for (const e of fresh(after as Employment[])) this.refuseUnknownAccounts(named(e), named(priorOf(e)), `The job at ${e.employer}`);
    }
    if (name === 'rules') {
      for (const r of fresh(after as Rule[])) {
        if (!isBookRule(r)) {
          const prior = priorOf(r);
          this.refuseUnknownAccounts(ruleAccountIds(r), prior ? ruleAccountIds(prior) : [], `The rule "${r.name ?? r.match.value}"`);
          this.refuseCompanyAccounts(ruleAccountIds(r), `The rule "${r.name ?? r.match.value}"`);
        } else {
          const problem = [...ruleBooksProblems(r), ...bookRuleAccountProblems(r, (id) => this.state.accounts.find((a) => a.id === id), (id) => this.state.companies.some((x) => x.id === id))][0];
          if (problem) throw new StoreError(`The rule "${r.name ?? r.match.value}": ${problem}`);
        }
      }
    }
    const file = await this.writeArrayFile(name, items);
    (this.state as unknown as Record<string, unknown>)[name] = after;
    this.changed(message, [file], diffById(before, after));
  }

  setCategories(list: Category[], message = 'categories: update'): Promise<void> {
    return this.setArray('categories', list, message);
  }
  /** Replace your rules; companies' book rules stay as they are (they are written with `setBookRules`). */
  setRules(list: Rule[], message = 'rules: update'): Promise<void> {
    return this.exclusive(() => {
      if (list.some(isBookRule)) throw new StoreError('A rule that codes a company’s rows is kept on the company’s page.');
      return this.writeArray('rules', [...list, ...this.state.rules.filter(isBookRule)], message);
    });
  }
  /** Replace one company's book rules; yours and other companies' stay as they are. */
  setBookRules(companyId: string, list: Rule[], message = 'book rules: update'): Promise<void> {
    return this.exclusive(() => {
      if (list.some((r) => r.match.company?.id !== companyId || !r.set.books)) throw new StoreError('A company’s book rules name it and code its rows.');
      return this.writeArray('rules', [...this.state.rules.filter((r) => !isBookRule(r) || r.match.company?.id !== companyId), ...list], message);
    });
  }
  setGoals(list: Goal[], message = 'goals: update'): Promise<void> {
    return this.setArray('goals', list, message);
  }
  setBudgets(list: Budget[], message = 'budgets: update'): Promise<void> {
    return this.setArray('budgets', list, message);
  }
  setCapture(list: CaptureItem[], message = 'capture list: update'): Promise<void> {
    return this.setArray('capture', list, message);
  }

  setActions(list: ReviewAction[], message = 'actions: update'): Promise<void> {
    return this.setArray('actions', list, message);
  }
  setCsvProfiles(list: CsvProfile[], message = 'csv profiles: update'): Promise<void> {
    return this.setArray('csvProfiles', list, message);
  }
  setInstitutions(list: Institution[], message = 'institutions: update'): Promise<void> {
    return this.setArray('institutions', list, message);
  }
  setAccounts(list: Account[], message = 'accounts: update'): Promise<void> {
    return this.setArray('accounts', list, message);
  }
  setInstruments(list: Instrument[], message = 'instruments: update'): Promise<void> {
    return this.setArray('instruments', list, message);
  }
  setEmployments(list: Employment[], message = 'jobs: update'): Promise<void> {
    return this.setArray('employments', list, message);
  }
  setCompanies(list: Company[], message = 'companies: update'): Promise<void> {
    return this.setArray('companies', list, message);
  }
  /**
   * Add or replace one record of a list as it is at the moment of writing, under the lock: worked out
   * before it, the list could put back what another write has just taken away. `replacing`: what
   * takes the place of one already there, when not the record as given.
   */
  private upsertOne<K extends 'accounts' | 'agreements' | 'companies' | 'employments'>(name: K, record: State[K][number], message: (existing: boolean) => string, replacing = record): Promise<void> {
    return this.exclusive(() => {
      const list = this.state[name] as { id: string }[];
      const existing = list.some((x) => x.id === record.id);
      return this.writeArray(name, (existing ? list.map((x) => (x.id === record.id ? replacing : x)) : [...list, record]) as State[K], message(existing));
    });
  }
  upsertCompany(company: Company, message?: string): Promise<void> {
    return this.upsertOne('companies', company, (existing) => message ?? `${existing ? 'company: update' : 'company: add'} ${company.name}`);
  }
  /**
   * Change one company from what it is at the moment of writing, under the lock: two changes at once
   * (a filing recorded while a proposal applies) each build on the other rather than one being lost.
   * `change` gets the company as it is now (undefined: none) and may throw to refuse.
   */
  updateCompany(id: string, change: (current: Company | undefined) => Company, message: string): Promise<void> {
    return this.exclusive(async () => {
      const current = this.state.companies.find((c) => c.id === id);
      const next = change(current);
      // The lock (books.lockedThrough): nothing filed moves. The owner may move the lock itself; the
      // books are compared through the earlier of the lock before and after (none once it is taken away).
      const was = current?.books?.lockedThrough;
      const now = next.books?.lockedThrough;
      const through = was && now ? (was < now ? was : now) : undefined;
      if (current?.books && next.books && through && lockedPostingsKey(this, id, through) !== lockedPostingsKey(sourceWith(this, { company: next }), id, through)) throw new StoreError(lockedMessage(next, through), 409);
      const list = this.state.companies.some((c) => c.id === id) ? this.state.companies.map((c) => (c.id === id ? next : c)) : [...this.state.companies, next];
      await this.writeArray('companies', list, message);
    });
  }
  /**
   * Your director's loan account moves from one company to another, under the lock: the first stops
   * naming it and the second names it, in one write (one added to the wrong company, say). Its balances
   * go with it. Its name follows, in a second write, when it is still the one it was given when added
   * (`Director’s loan: <company>`); a name of yours stays, and a rename that fails leaves the move made.
   * Refused, writing nothing, unless the first names a director's loan account of yours and the second
   * names none that is in your data.
   */
  moveDirectorLoan(fromId: string, toId: string): Promise<{ from: Company; to: Company; accountId: string; renamed: boolean }> {
    return this.exclusive(async () => {
      const from = this.state.companies.find((c) => c.id === fromId);
      const to = this.state.companies.find((c) => c.id === toId);
      if (!from || !to) throw new StoreError('No such company', 404);
      if (from.id === to.id) throw new StoreError(`It is your director’s loan with ${from.name} already.`, 400);
      const accountId = from.directorLoanAccountId;
      if (!accountId || !this.state.accounts.some((a) => a.id === accountId)) throw new StoreError(`${from.name} has no director’s loan account to move.`, 409);
      if (to.directorLoanAccountId && this.state.accounts.some((a) => a.id === to.directorLoanAccountId)) throw new StoreError(`${to.name} has a director’s loan account already.`, 409);
      const stamp = nowISO();
      const { directorLoanAccountId: _moved, ...rest } = from;
      const next = { from: { ...rest, updatedAt: stamp } as Company, to: { ...to, directorLoanAccountId: accountId, updatedAt: stamp } };
      await this.writeArray(
        'companies',
        this.state.companies.map((c) => (c.id === from.id ? next.from : c.id === to.id ? next.to : c)),
        `company: director’s loan moved from ${from.name} to ${to.name}`,
      );
      const account = this.state.accounts.find((a) => a.id === accountId)!;
      let renamed = false;
      if (account.name === `Director’s loan: ${from.name}`) {
        const name = `Director’s loan: ${to.name}`;
        try {
          await this.writeArray('accounts', this.state.accounts.map((a) => (a.id === accountId ? { ...a, name, updatedAt: stamp } : a)), `account: rename ${account.name} to ${name}`);
          renamed = true;
        } catch {
          // The name only: the move stands, and the account keeps its old name for you to change.
        }
      }
      return { ...next, accountId, renamed };
    });
  }
  setAgreements(list: Agreement[], message = 'agreements: update'): Promise<void> {
    return this.setArray('agreements', list, message);
  }
  setPeople(list: Person[], message = 'people: update'): Promise<void> {
    return this.setArray('people', list, message);
  }
  async setReturns(list: TaxReturn[], message = 'returns: update'): Promise<void> {
    // What you paid on account is money, but no box of the forms whose kind says so. One already kept is left be.
    for (const r of list) {
      const paid = r.entries['owed:poa-made']?.value;
      if (typeof paid === 'number' && !isMoney(paid) && paid !== this.taxReturn(r.taxYear)?.entries['owed:poa-made']?.value) throw new StoreError('Give what you paid on account in pounds and whole pence, such as 1250.50.');
    }
    return this.setArray('returns', list, message);
  }
  /** Change your Capital Gains Tax records from what they are at the moment of writing, under the lock. `change` may throw to refuse. */
  updateCgtAdjustments(change: (current: readonly CgtAdjustment[]) => CgtAdjustment[], message = 'capital gains: update'): Promise<void> {
    return this.exclusive(() => this.writeArray('cgt', change(this.state.cgt), message));
  }

  /**
   * Add stretches you confirmed nothing is missing from. Kept beside every other confirmation, a
   * company account's too: the readable list (`coverageConfirmations`) is yours alone, so a write is
   * never built from it.
   */
  addCoverageConfirmations(list: CoverageConfirmation[], message = 'coverage: update'): Promise<void> {
    return this.setArray('coverage', [...this.state.coverage, ...list], message);
  }
  /** Withdraw a confirmation by its id (any account's). */
  removeCoverageConfirmation(id: string, message = 'coverage: update'): Promise<void> {
    return this.setArray(
      'coverage',
      this.state.coverage.filter((c) => c.id !== id),
      message,
    );
  }
  /** One account's confirmations, whoever's account it is. */
  coverageConfirmationsOf(accountId: string): CoverageConfirmation[] {
    return this.state.coverage.filter((c) => c.accountId === accountId);
  }
  /** A confirmation by its id, whoever's account it is of. */
  coverageConfirmation(id: string): CoverageConfirmation | undefined {
    return this.state.coverage.find((c) => c.id === id);
  }
  upsertAgreement(agreement: Agreement, message?: string): Promise<void> {
    return this.upsertOne('agreements', agreement, (existing) => message ?? `${existing ? 'agreement: update' : 'agreement: add'} ${agreement.name}`);
  }
  upsertEmployment(employment: Employment, message?: string): Promise<void> {
    return this.upsertOne('employments', employment, (existing) => message ?? `${existing ? 'job: update' : 'job: add'} ${employment.employer}`);
  }

  // ─── Writes: agent-maintained collections (assumptions, research, insights, context, notes) ──

  /**
   * Append records to an append-only collection (assumptions, research). Existing ids are skipped.
   * Returns the records added.
   */
  appendRecords<K extends 'assumptions' | 'research'>(name: K, records: State[K], message: string): Promise<State[K]> {
    return this.exclusive(async () => {
      const def = JSONL_FILES[name];
      const list = this.state[name] as unknown as { id: string }[];
      const ids = new Set(list.map((r) => r.id));
      const added: unknown[] = [];
      for (const raw of records as unknown as unknown[]) {
        const r = (def.schema as z.ZodType<{ id: string }>).parse(raw);
        if (ids.has(r.id)) continue;
        ids.add(r.id);
        list.push(r);
        added.push(r);
      }
      if (added.length) {
        await this.writeJsonl(def.file, list);
        this.changed(message, [def.file], listed('added', added));
      }
      return added as State[K];
    });
  }

  /** Remove records by id from a JSONL collection that is not append-only (receipts, terms). */
  removeRecords<K extends 'receipts' | 'terms'>(name: K, ids: string[], message: string): Promise<number> {
    return this.exclusive(async () => {
      const def = JSONL_FILES[name];
      const before = this.state[name] as unknown as { id: string }[];
      const list = before.filter((r) => !ids.includes(r.id));
      if (list.length === before.length) return 0;
      await this.writeJsonl(def.file, list);
      (this.state as unknown as Record<string, unknown>)[name] = list;
      this.changed(message, [def.file], listed('removed', before.filter((r) => ids.includes(r.id))));
      return before.length - list.length;
    });
  }

  /**
   * Insert or replace records by id in a rewritable collection (insights, context, notes, …), taking
   * away those with an id in `gone` in the same write: all of it is kept, or none.
   */
  upsertRecords<K extends 'insights' | 'context' | 'notes' | 'receipts' | 'hmrc' | 'payslips' | 'terms'>(name: K, records: State[K], message: string, gone: readonly string[] = []): Promise<void> {
    return this.exclusive(async () => {
      const def = JSONL_FILES[name];
      const before = this.state[name] as unknown as { id: string }[];
      const list = before.filter((r) => !gone.includes(r.id));
      const diff = new DiffCollector();
      for (const r of before) if (gone.includes(r.id)) diff.op('removed', r);
      for (const raw of records as unknown as unknown[]) {
        const r = (def.schema as z.ZodType<{ id: string }>).parse(raw);
        const i = list.findIndex((x) => x.id === r.id);
        if (i >= 0) {
          diff.changed(list[i]!, r);
          list[i] = r;
        } else {
          diff.op('added', r);
          list.push(r);
        }
      }
      await this.writeJsonl(def.file, list);
      (this.state as unknown as Record<string, unknown>)[name] = list;
      this.changed(message, [def.file], diff.result());
    });
  }

  // ─── Writes: a company's journals (journals.jsonl) ──────────────────────────────────────────────

  /**
   * Add or replace a company's journal, checked against the chart and its company's own accounts
   * (shared/ledger.ts, `journalProblems`). `was`: the journal's `updatedAt` the change was made against
   * (an edit), so a change made meanwhile is not lost.
   */
  putJournal(journal: Journal, message: string, opts: { was?: string } = {}): Promise<Journal> {
    return this.exclusive(async () => {
      const j = JournalSchema.parse(journal);
      if (!this.state.companies.some((c) => c.id === j.companyId)) throw new StoreError(`There is no company "${j.companyId}" in your data.`, 404);
      const problems = journalProblems(j, (id) => this.state.accounts.find((a) => a.id === id)?.companyId === j.companyId);
      if (problems.length) throw new StoreError(problems.join(' '), 422);
      this.checkLock(j.companyId, { journals: { add: [j] } });
      const list = [...this.state.journals];
      const i = list.findIndex((x) => x.id === j.id);
      if (i >= 0 && list[i]!.companyId !== j.companyId) throw new StoreError('That journal is another company’s.', 409);
      if (opts.was !== undefined && (i < 0 || list[i]!.updatedAt !== opts.was)) throw new StoreError('The journal changed since you opened it: reload and make your change again.', 409);
      const diff = new DiffCollector();
      if (i >= 0) {
        diff.changed(list[i]!, j);
        list[i] = j;
      } else {
        diff.op('added', j);
        list.push(j);
      }
      await this.writeJsonl(JSONL_FILES.journals.file, list);
      this.state.journals = list;
      this.changed(message, [JSONL_FILES.journals.file], diff.result());
      return j;
    });
  }

  /** Take a journal away. */
  deleteJournal(id: string, message: string): Promise<Journal> {
    return this.exclusive(async () => {
      const gone = this.state.journals.find((j) => j.id === id);
      if (!gone) throw new StoreError('No such journal', 404);
      this.checkLock(gone.companyId, { journals: { remove: new Set([id]) } });
      const list = this.state.journals.filter((j) => j.id !== id);
      await this.writeJsonl(JSONL_FILES.journals.file, list);
      this.state.journals = list;
      this.changed(message, [JSONL_FILES.journals.file], listed('removed', [gone]));
      return gone;
    });
  }

  async upsertInstitution(inst: Institution): Promise<void> {
    const list = this.state.institutions.filter((i) => i.id !== inst.id);
    list.push(inst);
    list.sort((a, b) => a.name.localeCompare(b.name));
    await this.setInstitutions(list, `institutions: ${inst.name}`);
  }

  upsertAccount(account: Account, message?: string): Promise<void> {
    return this.upsertOne('accounts', account, (existing) => message ?? `${existing ? 'account: update' : 'account: add'} ${account.name}`, { ...account, updatedAt: nowISO() });
  }

  /**
   * Change one account from what it is at the moment of writing, under the lock: one deleted since it was
   * read is not put back (a 404), and two changes at once each build on the other. `change` gets the
   * account as it is now and may throw to refuse.
   */
  updateAccount(id: string, change: (current: Account) => Account, message?: string): Promise<void> {
    return this.exclusive(async () => {
      const current = this.state.accounts.find((a) => a.id === id);
      if (!current) throw new StoreError('Unknown account', 404);
      const next = { ...change(current), updatedAt: nowISO() };
      await this.writeArray('accounts', this.state.accounts.map((a) => (a.id === id ? next : a)), message ?? `account: update ${next.name}`);
    });
  }

  /**
   * Change several accounts at once, under the lock: all of them are written, or none. `change` gets the
   * accounts as they are now and gives those to put, changed or new; it may throw to refuse, and then
   * nothing is written. What goes with them is checked before anything is written too: `earmarks`
   * (as `updateEarmarks`) and new `institutions`. The accounts in `hold` cannot be deleted from then until
   * `releaseAccounts`, nor given another type, currency or company, so what is still to be recorded in
   * them has somewhere to go, and is what they hold. Any other edit of them is taken.
   */
  updateAccounts(change: (current: readonly Account[]) => Account[], message: string, opts: { earmarks?: ((current: Earmarks | null) => Earmarks | null) | undefined; institutions?: Institution[]; hold?: ReadonlySet<string> } = {}): Promise<void> {
    return this.exclusive(async () => {
      const stamp = nowISO();
      const put = new Map(change(this.state.accounts).map((a) => [a.id, { ...a, updatedAt: stamp }]));
      const earmarks = opts.earmarks ? this.checkedEarmarks(opts.earmarks(this.state.earmarks)) : undefined;
      const institutions = (opts.institutions ?? []).map((i) => InstitutionSchema.parse(i)).filter((i, n, all) => !this.institution(i.id) && all.findIndex((x) => x.id === i.id) === n);
      const there = new Set(this.state.accounts.map((a) => a.id));
      if (put.size) await this.writeArray('accounts', [...this.state.accounts.map((a) => put.get(a.id) ?? a), ...[...put.values()].filter((a) => !there.has(a.id))], message);
      if (opts.hold) this.holds.add(opts.hold);
      if (institutions.length) await this.writeArray('institutions', [...this.state.institutions, ...institutions].sort((a, b) => a.name.localeCompare(b.name)), message);
      if (earmarks !== undefined) await this.writeEarmarks(earmarks, message);
    });
  }

  /**
   * Add an account, never in place of one there. `build` gets the ids taken at the moment of writing,
   * under the lock, to give it one of its own. With `hold`, it is held as `updateAccounts` says.
   */
  async addAccount(build: (taken: string[]) => Account, message: string, opts: { institutions?: Institution[]; hold?: Set<string> } = {}): Promise<Account> {
    let added!: Account;
    await this.updateAccounts(
      (current) => {
        added = build(current.map((a) => a.id));
        if (current.some((a) => a.id === added.id)) throw new StoreError(`There is an account "${added.id}" already.`, 409);
        opts.hold?.add(added.id);
        return [added];
      },
      message,
      opts,
    );
    return added;
  }

  /** What `updateAccounts` held is recorded (or was refused): the accounts can be deleted, or changed in any way, again. */
  releaseAccounts(hold: ReadonlySet<string>): void {
    this.holds.delete(hold);
  }

  hasAccountData(accountId: string): boolean {
    return (
      (this.state.transactions.get(accountId)?.length ?? 0) > 0 ||
      (this.state.balances.get(accountId)?.length ?? 0) > 0 ||
      (this.state.holdings.get(accountId)?.length ?? 0) > 0
    );
  }

  /**
   * Delete an empty account. Asked under the lock what still needs it, as every record that names one
   * is checked when it is written: neither can come between the other's check and its write.
   */
  deleteAccount(accountId: string): Promise<void> {
    return this.exclusive(async () => {
      if (this.isHeld(accountId)) throw new StoreError(`${this.account(accountId)?.name ?? accountId} is being recorded to: try again in a moment.`, 409);
      const linked = this.state.companies.find((c) => c.directorLoanAccountId === accountId);
      if (linked) throw new StoreError(`${linked.name} names it as your director’s loan account: take that link away first.`, 409);
      if (this.hasAccountData(accountId)) {
        throw new StoreError('Account still has transactions, balances or holdings. Close it instead, or delete its data first.', 409);
      }
      // Nothing may be left naming an account that is not there: refused, with what to change first.
      const naming = [
        ...recordsNaming(this.state, new Set([accountId]), { all: true }).map((n) => n.what),
        ...this.state.accounts.filter((a) => a.id !== accountId && a.continues?.accountId === accountId).map((a) => `${a.name} (continuation account)`),
        ...this.state.companies.filter((c) => c.accountId === accountId).map((c) => `${c.name} (your shares in it)`),
      ];
      if (naming.length) throw new StoreError(`${this.account(accountId)?.name ?? accountId} cannot be deleted while ${listNaming(naming)}`, 409);
      await this.writeArray(
        'accounts',
        this.state.accounts.filter((a) => a.id !== accountId),
        `account: delete ${accountId}`,
      );
    });
  }

  // ─── Writes: transactions ───────────────────────────────────────────────────────────────────

  private async writeTransactionYears(accountId: string, years: Set<string>): Promise<string[]> {
    const list = this.state.transactions.get(accountId) ?? [];
    const written: string[] = [];
    for (const year of years) {
      const rel = this.txFile(accountId, year);
      const records = list.filter((t) => t.date.startsWith(year)).map((t) => TransactionSchema.parse(t));
      if (records.length === 0 && !(this.quarantine.get(rel)?.length ?? 0)) {
        await rm(this.abs(rel), { force: true });
        this.selfWrites.set(rel, 'deleted');
      } else {
        await this.writeJsonl(rel, records);
      }
      written.push(rel);
    }
    return written;
  }

  /** Add new transactions. Ids that already exist are skipped. Returns the number added. */
  addTransactions(txs: Transaction[], message: string): Promise<number> {
    return this.exclusive(async () => {
      const touched = new Map<string, Set<string>>();
      let added = 0;
      const diff = new DiffCollector();
      // Every row is checked before any is added: a refused one leaves nothing half-written.
      const fresh: Transaction[] = [];
      const taken = new Set<string>();
      for (const raw of txs) {
        const t = TransactionSchema.parse(raw);
        if (this.txById.has(t.id) || taken.has(t.id)) continue;
        this.requireAccount(t.accountId);
        this.checkRow(t, undefined);
        fresh.push(t);
        taken.add(t.id);
      }
      // A new company row that names rows of yours must make a link that fits (none is dropped: nothing changed under it).
      if (fresh.some((t) => t.companyLink)) this.linkUpkeep(new Map(fresh.map((t) => [t.id, t])));
      for (const t of fresh) {
        if (this.txById.has(t.id)) continue;
        diff.op('added', t);
        const list = this.state.transactions.get(t.accountId) ?? [];
        list.push(t);
        this.state.transactions.set(t.accountId, list);
        this.txById.set(t.id, t);
        (touched.get(t.accountId) ?? touched.set(t.accountId, new Set()).get(t.accountId)!).add(t.date.slice(0, 4));
        added++;
      }
      const paths: string[] = [];
      for (const [accountId, years] of touched) {
        this.state.transactions.set(accountId, sortByDate(this.state.transactions.get(accountId) ?? []));
        paths.push(...(await this.writeTransactionYears(accountId, years)));
      }
      if (added) {
        this.indexLinks();
        this.changed(message, paths, diff.result());
      }
      return added;
    });
  }

  /**
   * Apply patches to existing transactions (enrichment or corrections). A company's lock
   * (books.lockedThrough) refuses a write that would change its postings on or before it; with
   * `locked: 'skip'` (enrichment, book rules, automatic links) what would is left out of the patches
   * instead: rows dated within the lock keep their coding, links, marks and pairing. With
   * `locked: 'leave'` those rows are left as they are altogether, never half changed.
   *
   * `updates` as a function is asked while nothing else can be written, so what it reads of a row to
   * decide its patch (a category that is not yours, say) is still so when the patch is applied.
   */
  updateTransactions(updates: TransactionUpdate[] | (() => TransactionUpdate[]), message: string, opts: { locked?: 'refuse' | 'skip' | 'leave' } = {}): Promise<Transaction[]> {
    return this.exclusive(async () => {
      const touched = new Map<string, Set<string>>();
      const out: Transaction[] = [];
      const stamp = nowISO();
      const diff = new DiffCollector();
      // Every patch is worked out and checked before any is applied: a refused one leaves nothing
      // half-written. A row patched twice takes both, in order.
      const stageAll = (list: { id: string; patch: Partial<Transaction> }[]) => {
        const staged = new Map<string, Transaction>();
        const plan: { id: string; current: Transaction; next: Transaction }[] = [];
        for (const { id, patch } of list) {
          const current = staged.get(id) ?? this.txById.get(id);
          if (!current) throw new StoreError(`Unknown transaction ${id}`, 404);
          const { id: _i, accountId: _a, ...rest } = patch;
          const merged: Record<string, unknown> = { ...current, ...rest, updatedAt: stamp };
          // `undefined` in a patch means "clear this field".
          for (const [k, v] of Object.entries(rest)) if (v === undefined) delete merged[k];
          const next = TransactionSchema.parse(merged);
          this.checkRow(next, this.txById.get(id));
          staged.set(id, next);
          plan.push({ id, current, next });
        }
        // Links between the company's rows and yours still fit, or an automatic one broken by this write goes with it.
        for (const next of this.linkUpkeep(staged)) {
          const current = staged.get(next.id) ?? this.txById.get(next.id)!;
          const stamped = { ...next, updatedAt: stamp };
          staged.set(next.id, stamped);
          plan.push({ id: next.id, current, next: stamped });
        }
        return { staged, plan };
      };
      let list = typeof updates === 'function' ? updates() : updates;
      const whole = opts.locked === 'leave';
      const lenient = whole || opts.locked === 'skip';
      if (lenient) list = this.unlocked(list, (c) => this.txInLock(c), whole);
      let { staged, plan } = stageAll(list);
      let tripped = this.lockTripped(staged);
      if (tripped.length && lenient) {
        // Still moving a locked period (a link to a row of yours within it): leave that company's rows out whole.
        const blocked = new Set(tripped.map((c) => c.id));
        list = this.unlocked(list, (t) => this.companiesOfRow(t).some((id) => blocked.has(id)), whole);
        ({ staged, plan } = stageAll(list));
        tripped = this.lockTripped(staged);
      }
      if (tripped.length) throw new StoreError(lockedMessage(tripped[0]!, tripped[0]!.books!.lockedThrough!), 409);
      for (const { id, current, next } of plan) {
        diff.changed(current, next);
        const list = this.state.transactions.get(current.accountId)!;
        list[list.indexOf(current)] = next;
        this.txById.set(id, next);
        const years = touched.get(current.accountId) ?? touched.set(current.accountId, new Set()).get(current.accountId)!;
        years.add(current.date.slice(0, 4));
        years.add(next.date.slice(0, 4));
        out.push(next);
      }
      const paths: string[] = [];
      for (const [accountId, years] of touched) {
        this.state.transactions.set(accountId, sortByDate(this.state.transactions.get(accountId) ?? []));
        paths.push(...(await this.writeTransactionYears(accountId, years)));
      }
      if (out.length) {
        this.indexLinks();
        this.changed(message, paths, diff.result());
      }
      return out;
    });
  }

  /**
   * A row a write adds or changes: never on a director's loan account (its movements are worked out
   * from the payments you mark), and a mark of money with a company (`company`) only where it fits
   * (shared/company.ts, `companyMarkProblem`). Checked when the row is new, or when its mark, link,
   * amount, currency or split changes: a row stored before (a hand edit) does not block the rest.
   */
  private checkRow(next: Transaction, current: Transaction | undefined): void {
    const account = this.state.accounts.find((a) => a.id === next.accountId);
    if (!current && account && ACCOUNT_TYPE_META[account.type].derived) throw new StoreError(`${account.name} is a director’s loan account: its movements are the payments you mark as paid for or lent to its company, never rows of its own.`);
    const changed = (keys: readonly (keyof Transaction)[]) => !current || keys.some((k) => JSON.stringify(current[k]) !== JSON.stringify(next[k]));
    if (next.company && changed(['company', 'transferGroup', 'amount', 'currency', 'splits'])) {
      const problem = companyMarkProblem(next, next.company, { account, company: this.company(next.company.id), companyName: (id) => this.company(id)?.name });
      if (problem) throw new StoreError(problem);
    }
    // A coding only where it applies (shared/ledger.ts, `codingPlace`), and only one that fits its row.
    if (next.books && changed(['books', 'amount', 'currency', 'company', 'transferGroup', 'counterpartyAccountId', 'splits'])) {
      const place = codingPlace(next, this.markContext());
      if ('problem' in place) throw new StoreError(place.problem);
      const problems = codingProblems(next.amount, next.books, place.row);
      if (problems.length) throw new StoreError(problems.join(' '), 422);
    }
    // A link is on a company account's row, naming each row of yours once; the group it makes is checked whole (`linkUpkeep`).
    if (next.companyLink && changed(['companyLink'])) {
      if (!account?.companyId) throw new StoreError('A link to rows of yours is on a company account’s row.');
      if (new Set(next.companyLink.rows).size !== next.companyLink.rows.length) throw new StoreError('A link names each row of yours once.');
    }
  }

  /** The companies a row is in the books of: its account's, and the one its mark names. */
  private companiesOfRow(t: Transaction): string[] {
    const own = this.state.accounts.find((a) => a.id === t.accountId)?.companyId;
    return [...new Set([own, t.company?.id].filter((x): x is string => Boolean(x)))];
  }

  /** Whether a row is dated within the lock of a company it is in the books of. */
  private txInLock(t: Transaction): boolean {
    return this.companiesOfRow(t).some((id) => {
      const lock = this.company(id)?.books?.lockedThrough;
      return lock !== undefined && t.date <= lock;
    });
  }

  /**
   * Patches without what would move a company's postings (`POSTING_FIELDS`) on the rows `skip` says,
   * before or after the patch: both legs of a pair go together, so a transfer is never half made.
   * `whole`: nothing of the patches of those rows is kept.
   */
  private unlocked(updates: TransactionUpdate[], skip: (t: Transaction) => boolean, whole = false): TransactionUpdate[] {
    const hit = (id: string, patch: Partial<Transaction>) => {
      const t = this.txById.get(id);
      return t !== undefined && (skip(t) || skip({ ...t, ...patch }));
    };
    const groups = new Set(updates.filter((u) => u.patch.transferGroup && hit(u.id, u.patch)).map((u) => u.patch.transferGroup!));
    return updates.flatMap((u) => {
      if (!hit(u.id, u.patch) && !(u.patch.transferGroup && groups.has(u.patch.transferGroup))) return [u];
      if (whole) return [];
      const patch = { ...u.patch };
      for (const k of POSTING_FIELDS) delete patch[k];
      return [{ id: u.id, patch }];
    });
  }

  /**
   * The refusal `updateTransactions` would give these patches for a company's lock once `added` are
   * recorded, if any, with nothing written: for a write that comes after others, which being refused then
   * would leave half done. The new rows count, as a transfer posts only when both its sides are there.
   */
  lockRefusal(added: readonly Transaction[], updates: readonly TransactionUpdate[]): string | undefined {
    const extra = added.filter((t) => !this.txById.has(t.id));
    const companyOf = (t: Transaction) => this.state.accounts.find((a) => a.id === t.accountId)?.companyId;
    const src: LedgerSource = {
      account: (id) => this.account(id),
      company: (id) => this.company(id),
      transaction: (id) => this.txById.get(id) ?? extra.find((t) => t.id === id),
      transactions: (accountId) => [...this.transactions(accountId), ...extra.filter((t) => (accountId === undefined ? !companyOf(t) : t.accountId === accountId))],
      companyAccounts: (id) => this.companyAccounts(id),
      companyTransactions: (id) => [...this.companyTransactions(id), ...extra.filter((t) => companyOf(t) === id)],
      companyJournals: (id) => this.companyJournals(id),
      bookRules: (id) => this.bookRules(id),
      balances: (id) => this.balances(id),
    };
    const rows = new Map<string, Transaction>();
    for (const { id, patch } of updates) {
      const current = rows.get(id) ?? src.transaction(id);
      if (current) rows.set(id, { ...current, ...patch });
    }
    for (const c of rows.size ? this.state.companies : []) {
      const lock = c.books?.lockedThrough;
      if (lock && lockedPostingsKey(src, c.id, lock) !== lockedPostingsKey(sourceWith(src, { rows }), c.id, lock)) return lockedMessage(c, lock);
    }
    return undefined;
  }

  /** The locked companies whose postings on or before their lock a staged write would change. */
  private lockTripped(staged: ReadonlyMap<string, Transaction | null>): Company[] {
    const out: Company[] = [];
    for (const c of this.state.companies) {
      const lock = c.books?.lockedThrough;
      if (!lock) continue;
      const relevant = [...staged].some(([id, next]) => {
        const current = this.txById.get(id);
        const inBooks = [...(current ? this.companiesOfRow(current) : []), ...(next ? this.companiesOfRow(next) : [])].includes(c.id) || Boolean(current?.companyLink || next?.companyLink);
        return inBooks && POSTING_FIELDS.some((k) => JSON.stringify(current?.[k]) !== JSON.stringify(next?.[k]));
      });
      if (relevant && lockedPostingsKey(this, c.id, lock) !== lockedPostingsKey(sourceWith(this, { rows: staged }), c.id, lock)) out.push(c);
    }
    return out;
  }

  /** Refuse a change to a company's journals that would move its postings on or before its lock. */
  private checkLock(companyId: string, change: Parameters<typeof sourceWith>[1]): void {
    const company = this.company(companyId);
    const lock = company?.books?.lockedThrough;
    if (company && lock && lockedPostingsKey(this, companyId, lock) !== lockedPostingsKey(sourceWith(this, change), companyId, lock)) throw new StoreError(lockedMessage(company, lock), 409);
  }

  /** Where a mark or a coding is judged: any account by id, and the companies in your data. */
  private markContext() {
    return { account: (id: string) => this.state.accounts.find((a) => a.id === id), company: (id: string | undefined) => this.company(id) };
  }

  /** Each row of yours that a company row's link names → those company rows. */
  private indexLinks(): void {
    const by = new Map<string, string[]>();
    for (const t of this.txById.values()) for (const id of t.companyLink?.rows ?? []) (by.get(id) ?? by.set(id, []).get(id)!).push(t.id);
    this.linkedBy = by;
  }

  /**
   * The links a write touches (shared/ledger.ts, `companyLinkProblem`), with `staged` the rows it writes
   * (null: removed). A link the write sets must fit, or the write is refused. One that a change to a row
   * breaks (a mark taken away, an amount corrected, a row removed) goes with the change when the app made
   * it (`auto`, worked out again with the rows); one you or a proposal made refuses the change, which
   * says to unlink it first. Returns the company rows whose automatic links go.
   */
  private linkUpkeep(staged: ReadonlyMap<string, Transaction | null>): Transaction[] {
    const companyOf = (accountId: string) => this.state.accounts.find((a) => a.id === accountId)?.companyId;
    const row = (id: string) => (staged.has(id) ? (staged.get(id) ?? undefined) : this.txById.get(id));
    const differs = (a: Transaction | undefined | null, b: Transaction | undefined | null, keys: readonly (keyof Transaction)[]) => !a || !b || keys.some((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    const companies = new Set<string>();
    const touched = new Set<string>();
    const setting = new Set<string>();
    for (const [id, next] of staged) {
      const prev = this.txById.get(id);
      const t = next ?? prev;
      if (!t) continue;
      const companyId = companyOf(t.accountId);
      if (companyId) {
        if ((prev?.companyLink || next?.companyLink) && differs(prev, next, ['companyLink', 'amount', 'date', 'books', 'transferGroup', 'counterpartyAccountId'])) {
          companies.add(companyId);
          touched.add(id);
        }
        if (next?.companyLink && JSON.stringify(prev?.companyLink) !== JSON.stringify(next.companyLink)) setting.add(id);
      } else {
        const by = this.linkedBy.get(id) ?? [];
        if (!by.length || !differs(prev, next, ['company', 'amount', 'currency', 'date', 'transferGroup', 'splits'])) continue;
        touched.add(id);
        for (const c of by) {
          const ct = this.txById.get(c);
          const cid = ct ? companyOf(ct.accountId) : undefined;
          if (cid) companies.add(cid);
        }
      }
    }
    const drops: Transaction[] = [];
    const ctx = this.markContext();
    for (const companyId of companies) {
      const ids = new Set(this.state.accounts.filter((a) => a.companyId === companyId).map((a) => a.id));
      const rows: Transaction[] = [];
      for (const accountId of ids) for (const t of this.state.transactions.get(accountId) ?? []) if (row(t.id)) rows.push(row(t.id)!);
      for (const [id, t] of staged) if (t && ids.has(t.accountId) && !this.txById.has(id)) rows.push(t);
      for (const g of linkGroups(rows)) {
        if (![...g.companyIds, ...g.personalIds].some((id) => touched.has(id))) continue;
        const problem = companyLinkProblem(g, row, ctx);
        if (!problem) continue;
        if (g.companyIds.some((id) => setting.has(id))) throw new StoreError(problem, 422);
        const linkedRows = g.companyIds.map((id) => row(id)!);
        if (linkedRows.every((t) => t.companyLink?.setBy === 'auto')) {
          for (const t of linkedRows) {
            const { companyLink: _l, ...rest } = t;
            drops.push(rest);
          }
        } else throw new StoreError(`${problem} The company’s row is linked to it by hand: unlink them in the company’s books first.`, 409);
      }
    }
    return drops;
  }

  deleteTransactions(ids: string[], message: string): Promise<number> {
    return this.exclusive(async () => {
      const touched = new Map<string, Set<string>>();
      let removed = 0;
      const diff = new DiffCollector();
      // A row of yours a company row's link names: an automatic link goes with it, one made by hand refuses it.
      const drops = this.linkUpkeep(new Map(ids.filter((id) => this.txById.has(id)).map((id) => [id, null])));
      const stamp = nowISO();
      for (const next of drops) {
        if (ids.includes(next.id)) continue;
        const current = this.txById.get(next.id)!;
        const stamped = { ...next, updatedAt: stamp };
        diff.changed(current, stamped);
        const list = this.state.transactions.get(current.accountId)!;
        list[list.indexOf(current)] = stamped;
        this.txById.set(next.id, stamped);
        (touched.get(current.accountId) ?? touched.set(current.accountId, new Set()).get(current.accountId)!).add(current.date.slice(0, 4));
      }
      for (const id of ids) {
        const t = this.txById.get(id);
        if (!t) continue;
        diff.op('removed', t);
        const list = this.state.transactions.get(t.accountId)!;
        list.splice(list.indexOf(t), 1);
        this.txById.delete(id);
        (touched.get(t.accountId) ?? touched.set(t.accountId, new Set()).get(t.accountId)!).add(t.date.slice(0, 4));
        removed++;
      }
      const paths: string[] = [];
      for (const [accountId, years] of touched) paths.push(...(await this.writeTransactionYears(accountId, years)));
      if (removed) {
        this.indexLinks();
        this.changed(message, paths, diff.result());
      }
      return removed;
    });
  }

  // ─── Writes: balances, holdings, figures ─────────────────────────────────────────────────────

  addBalances(snaps: BalanceSnapshot[], message: string): Promise<number> {
    return this.exclusive(async () => {
      for (const x of snaps) checkTaxYear(x.taxYear);
      const touched = new Set<string>();
      let added = 0;
      const diff = new DiffCollector();
      for (const raw of snaps) {
        const s = BalanceSnapshotSchema.parse(raw);
        const list = this.state.balances.get(s.accountId) ?? [];
        if (list.some((b) => b.id === s.id)) continue;
        this.requireAccount(s.accountId);
        diff.op('added', s);
        list.push(s);
        this.state.balances.set(s.accountId, sortByDate(list));
        touched.add(s.accountId);
        added++;
      }
      const paths: string[] = [];
      for (const accountId of touched) {
        const rel = `balances/${accountId}.jsonl`;
        await this.writeJsonl(rel, this.state.balances.get(accountId)!);
        paths.push(rel);
      }
      if (added) this.changed(message, paths, diff.result());
      return added;
    });
  }

  updateBalance(id: string, patch: Partial<BalanceSnapshot>, message: string): Promise<BalanceSnapshot> {
    return this.exclusive(async () => {
      for (const [accountId, list] of this.state.balances) {
        const i = list.findIndex((b) => b.id === id);
        if (i < 0) continue;
        const { id: _id, accountId: _acc, ...rest } = patch;
        checkTaxYear(rest.taxYear);
        const next = BalanceSnapshotSchema.parse({ ...list[i], ...rest });
        const diff = new DiffCollector();
        diff.changed(list[i]!, next);
        list[i] = next;
        this.state.balances.set(accountId, sortByDate(list));
        const rel = `balances/${accountId}.jsonl`;
        await this.writeJsonl(rel, this.state.balances.get(accountId)!);
        this.changed(message, [rel], diff.result());
        return next;
      }
      throw new StoreError(`Unknown balance ${id}`, 404);
    });
  }

  /** Move balances to the accounts they are of (a proposal applied): each keeps its id and all else. */
  moveBalances(moves: { id: string; accountId: string }[], message: string): Promise<BalanceSnapshot[]> {
    return this.exclusive(async () => {
      const touched = new Set<string>();
      const out: BalanceSnapshot[] = [];
      const diff = new DiffCollector();
      for (const { id, accountId } of moves) {
        const from = [...this.state.balances].find(([, list]) => list.some((b) => b.id === id));
        if (!from) throw new StoreError(`Unknown balance ${id}`, 404);
        const [fromId, list] = from;
        const was = list.find((b) => b.id === id)!;
        if (fromId === accountId) continue;
        this.requireAccount(accountId);
        list.splice(list.indexOf(was), 1);
        const next = BalanceSnapshotSchema.parse({ ...was, accountId });
        diff.changed(was, next);
        this.state.balances.set(accountId, sortByDate([...(this.state.balances.get(accountId) ?? []), next]));
        touched.add(fromId).add(accountId);
        out.push(next);
      }
      const paths: string[] = [];
      for (const accountId of touched) {
        const rel = `balances/${accountId}.jsonl`;
        await this.writeJsonl(rel, this.state.balances.get(accountId)!);
        paths.push(rel);
      }
      if (out.length) this.changed(message, paths, diff.result());
      return out;
    });
  }

  deleteBalance(id: string, message: string): Promise<void> {
    return this.exclusive(async () => {
      for (const [accountId, list] of this.state.balances) {
        const i = list.findIndex((b) => b.id === id);
        if (i < 0) continue;
        const [gone] = list.splice(i, 1);
        const rel = `balances/${accountId}.jsonl`;
        await this.writeJsonl(rel, list);
        this.changed(message, [rel], listed('removed', [gone]));
        return;
      }
      throw new StoreError(`Unknown balance ${id}`, 404);
    });
  }

  /** Add holdings snapshots; `replaces` are snapshots they supersede (same account and day, merged into them). */
  addHoldings(snaps: HoldingsSnapshot[], message: string, replaces: string[] = []): Promise<number> {
    return this.exclusive(async () => {
      const touched = new Set<string>();
      let added = 0;
      const diff = new DiffCollector();
      for (const [accountId, list] of this.state.holdings) {
        const kept = list.filter((h) => !replaces.includes(h.id));
        if (kept.length === list.length) continue;
        for (const h of list) if (replaces.includes(h.id)) diff.op('removed', h);
        this.state.holdings.set(accountId, kept);
        touched.add(accountId);
      }
      for (const raw of snaps) {
        const s = HoldingsSnapshotSchema.parse(raw);
        const list = this.state.holdings.get(s.accountId) ?? [];
        if (list.some((h) => h.id === s.id)) continue;
        this.requireAccount(s.accountId);
        diff.op('added', s);
        list.push(s);
        this.state.holdings.set(s.accountId, sortByDate(list));
        touched.add(s.accountId);
        added++;
      }
      const paths: string[] = [];
      for (const accountId of touched) {
        const rel = `holdings/${accountId}.jsonl`;
        await this.writeJsonl(rel, this.state.holdings.get(accountId)!);
        paths.push(rel);
      }
      if (added || paths.length) this.changed(message, paths, diff.result());
      return added;
    });
  }

  deleteHoldings(id: string, message: string): Promise<void> {
    return this.exclusive(async () => {
      for (const [accountId, list] of this.state.holdings) {
        const i = list.findIndex((h) => h.id === id);
        if (i < 0) continue;
        const [gone] = list.splice(i, 1);
        const rel = `holdings/${accountId}.jsonl`;
        await this.writeJsonl(rel, list);
        this.changed(message, [rel], listed('removed', [gone]));
        return;
      }
      throw new StoreError(`Unknown holdings snapshot ${id}`, 404);
    });
  }

  addFigures(figs: Figure[], message: string): Promise<number> {
    return this.exclusive(async () => {
      for (const x of figs) checkTaxYear(x.taxYear);
      let added = 0;
      const diff = new DiffCollector();
      for (const raw of figs) {
        const f = FigureSchema.parse(raw);
        if (this.state.figures.some((x) => x.id === f.id)) continue;
        this.state.figures.push(f);
        diff.op('added', f);
        added++;
      }
      if (added) {
        const key = (f: Figure) => f.periodEnd ?? f.date ?? f.periodStart ?? '';
        this.state.figures.sort((a, b) => key(a).localeCompare(key(b)));
        await this.writeJsonl('figures.jsonl', this.state.figures);
        this.changed(message, ['figures.jsonl'], diff.result());
      }
      return added;
    });
  }

  updateFigure(id: string, patch: Partial<Figure>, message: string): Promise<Figure> {
    return this.exclusive(async () => {
      const i = this.state.figures.findIndex((f) => f.id === id);
      if (i < 0) throw new StoreError(`Unknown figure ${id}`, 404);
      const { id: _id, ...rest } = patch;
      checkTaxYear(rest.taxYear);
      const next = FigureSchema.parse({ ...this.state.figures[i], ...rest });
      const diff = new DiffCollector();
      diff.changed(this.state.figures[i]!, next);
      this.state.figures[i] = next;
      await this.writeJsonl('figures.jsonl', this.state.figures);
      this.changed(message, ['figures.jsonl'], diff.result());
      return next;
    });
  }

  /** Put a figure in place of the stored one with its id: unlike `updateFigure`, a field it leaves out is removed. */
  replaceFigure(figure: Figure, message: string): Promise<Figure> {
    return this.exclusive(async () => {
      const i = this.state.figures.findIndex((f) => f.id === figure.id);
      if (i < 0) throw new StoreError(`Unknown figure ${figure.id}`, 404);
      const next = FigureSchema.parse(figure);
      const diff = new DiffCollector();
      diff.changed(this.state.figures[i]!, next);
      this.state.figures[i] = next;
      await this.writeJsonl('figures.jsonl', this.state.figures);
      this.changed(message, ['figures.jsonl'], diff.result());
      return next;
    });
  }

  deleteFigure(id: string, message: string): Promise<void> {
    return this.exclusive(async () => {
      const gone = this.state.figures.filter((f) => f.id === id);
      if (!gone.length) throw new StoreError(`Unknown figure ${id}`, 404);
      this.state.figures = this.state.figures.filter((f) => f.id !== id);
      await this.writeJsonl('figures.jsonl', this.state.figures);
      this.changed(message, ['figures.jsonl'], listed('removed', gone));
    });
  }

  // ─── Writes: imports & documents ─────────────────────────────────────────────────────────────

  /** Where an original document is kept. */
  documentRel(sha: string, fileName: string, date: Date): string {
    const yyyy = String(date.getFullYear());
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    return `documents/${yyyy}/${mm}/${sha.slice(0, 12)}-${fileName}`;
  }

  /** Copy an original document into data/documents/<yyyy>/<mm>/ and return its relative path. */
  async storeDocument(sourceFile: string, sha: string, fileName: string, date = new Date()): Promise<string> {
    const rel = this.documentRel(sha, fileName, date);
    const abs = this.abs(rel);
    try {
      await stat(abs);
      return rel; // identical content already stored
    } catch {
      await mkdir(path.dirname(abs), { recursive: true });
      await copyFile(sourceFile, abs);
      return rel;
    }
  }

  documentAbsPath(rel: string): string {
    return this.abs(rel);
  }

  /**
   * `first` runs before it is saved, while nothing else can be written: if it throws, nothing is saved.
   * An import that recorded something is never replaced by one filed as adding nothing new: its
   * record is the only one of what it added.
   */
  saveImport(record: ImportRecord, message: string, extraPaths: string[] = [], first?: () => Promise<void>): Promise<void> {
    return this.exclusive(async () => {
      const recorded = this.state.imports.find((i) => i.id === record.id)?.result;
      if (recorded && !recorded.nothingNew && (record.result?.nothingNew || !record.result)) throw new StoreError('This import is committed already: what it recorded is kept.', 409);
      await first?.();
      const r: ImportRecord = CommittedImportSchema.parse(record);
      const rel = `imports/${r.id.slice(4, 8)}/${r.id}.json`;
      await this.writeJson(rel, r);
      const was = this.state.imports.find((i) => i.id === r.id);
      this.state.imports = [summarise(r, rel), ...this.state.imports.filter((i) => i.id !== r.id)];
      this.changed(message, [rel, ...extraPaths], { [was ? 'changed' : 'added']: 1, items: [{ id: r.id, op: was ? 'changed' : 'added', label: `${r.status} ${r.document.fileName}` }] });
    });
  }

  /** Keep a proposed fix you applied or dismissed: the record of what changed, why, and who said so. */
  saveProposal(record: Proposal, message: string): Promise<void> {
    return this.exclusive(async () => {
      const p = ProposalSchema.parse(record);
      if (p.status === 'pending') throw new StoreError('Only a proposal you applied or dismissed is kept in the data.', 500);
      const rel = `proposals/${p.id.slice(5, 9)}/${p.id}.json`;
      await this.writeJson(rel, p);
      this.state.proposals = [summariseProposal(p, rel), ...this.state.proposals.filter((x) => x.id !== p.id)].sort(latestDecidedFirst);
      this.changed(message, [rel], { added: 1, items: [{ id: p.id, op: 'added', label: `${p.status} ${p.title}`.slice(0, 160) }] });
    });
  }
}

/** The accounts a rule names: those it is limited to, and the one it sends money to. */
function ruleAccountIds(r: Rule): string[] {
  return [...(r.match.accountIds ?? []), ...(r.set.counterpartyAccountId ? [r.set.counterpartyAccountId] : [])];
}

/**
 * The accounts a book rule is limited to are those whose rows it codes: its company's own (rows `own`),
 * yours (rows of yours `paid-for`), or either (`both`); its company is in your data. Problems in words.
 */
export function bookRuleAccountProblems(r: Rule, account: (id: string) => Account | undefined, companyKnown: (id: string) => boolean): string[] {
  const c = r.match.company;
  if (!c) return [];
  const out: string[] = [];
  if (!companyKnown(c.id)) out.push(`there is no company "${c.id}" in your data.`);
  for (const id of r.match.accountIds ?? []) {
    const a = account(id);
    if (!a) out.push(`there is no account "${id}".`);
    else if (a.companyId ? a.companyId !== c.id || c.rows === 'paid-for' : c.rows === 'own') out.push(`${a.name} is not an account whose rows it codes (${c.rows === 'own' ? 'the company’s own' : c.rows === 'paid-for' ? 'yours' : 'the company’s own or yours'}).`);
  }
  return out;
}

/**
 * Your records that name one of `ids`: goals, agreements, rules and money set aside. A company's
 * account must never be among them (a goal would read its rows by id), so an account named here
 * cannot change side, and one found on load is reported. With `all`, for an account that changes
 * side or is deleted, also what may name any account: a company's book rules and journals, by
 * design, and the pension account a job's pay goes into.
 */
export function recordsNaming(state: Pick<State, 'goals' | 'agreements' | 'rules' | 'earmarks' | 'employments' | 'journals'>, ids: ReadonlySet<string>, opts: { all?: boolean } = {}): { file: string; what: string; accountId: string }[] {
  const out: { file: string; what: string; accountId: string }[] = [];
  const hit = (file: string, what: string, named: readonly string[]) => {
    const accountId = named.find((id) => ids.has(id));
    if (accountId) out.push({ file, what, accountId });
  };
  for (const g of state.goals) hit('goals.json', `the goal "${g.name}"`, g.accountIds);
  for (const a of state.agreements) hit('agreements.json', `the agreement "${a.name}"`, a.accountId ? [a.accountId] : []);
  for (const r of state.rules) if (opts.all || !isBookRule(r)) hit('rules.json', `the rule "${r.name ?? r.match.value}"`, ruleAccountIds(r));
  if (state.earmarks) hit('earmarks.json', 'money set aside', earmarkAccountIds(state.earmarks));
  if (!opts.all) return out;
  for (const e of state.employments) hit('employments.json', `the job at ${e.employer} (its pension)`, e.pensionAccountId ? [e.pensionAccountId] : []);
  for (const j of state.journals) hit('journals.jsonl', `the journal "${j.memo}" of ${j.date}`, j.lines.flatMap((l) => ledgerAccountId(l.ledger) ?? []));
  return out;
}

/** The end of a refusal: what names the account, a few when there are many, and what to do about it. */
function listNaming(what: readonly string[]): string {
  const shown = what.slice(0, 5).join(', ');
  return `${shown}${what.length > 5 ? ` and ${what.length - 5} more` : ''} ${what.length === 1 ? 'names it: change that' : 'name it: change those'} first.`;
}

/**
 * The rules that keep a company's accounts apart from yours (docs/DATA_FORMAT.md, accounts.json),
 * for each account a write adds or changes (or that carries on from one it changes): it names a
 * company that exists; it is never in your estate; it is not the account that carries your shares
 * in a company in your estate (that one is yours); and it carries on only from an account on its own
 * side. Throws a 400 naming the first problem.
 */
export function checkCompanyAccounts(next: readonly Account[], before: readonly Account[], companies: readonly Company[]): void {
  const was = new Map(before.map((a) => [a.id, JSON.stringify(a)]));
  const byId = new Map(next.map((a) => [a.id, a]));
  const changed = new Set(next.filter((a) => was.get(a.id) !== JSON.stringify(a)).map((a) => a.id));
  for (const a of next) {
    const older = a.continues ? byId.get(a.continues.accountId) : undefined;
    if (!changed.has(a.id) && !(older && changed.has(older.id))) continue;
    if (a.companyId) {
      const company = companies.find((c) => c.id === a.companyId);
      if (!company) throw new StoreError(`${a.name} names a company that is not in your data ("${a.companyId}").`);
      if (a.includeInNetWorth) throw new StoreError(`${a.name} is ${company.name}'s account: its money is the company's, so it is never counted in your estate.`);
      if (a.ownershipShare !== undefined && a.ownershipShare !== 1) throw new StoreError(`${a.name} is ${company.name}'s account: none of it is yours, so it takes no share of a joint account.`);
      if (companies.some((c) => c.accountId === a.id)) throw new StoreError(`${a.name} carries your shares in a company in your estate: it is yours, not the company's.`);
    }
    if (older && sideOf(older) !== sideOf(a)) throw new StoreError(`${a.name} cannot carry on from ${older.name}: one is a company's account and the other is not, or they are two companies'.`);
  }
}

/** A company's `accountId` (its shares in your estate) is yours: never an account of a company. Checked for the companies a write adds or changes. */
export function checkCompanyEstateAccounts(companies: readonly Company[], before: readonly Company[], accounts: readonly Account[]): void {
  const was = new Map(before.map((c) => [c.id, JSON.stringify(c)]));
  for (const c of companies) {
    if (was.get(c.id) === JSON.stringify(c)) continue;
    const account = c.accountId ? accounts.find((a) => a.id === c.accountId) : undefined;
    if (account?.companyId) throw new StoreError(`${account.name} is a company's own account, so it cannot carry your shares in ${c.name} in your estate.`);
  }
}

/**
 * Director's loan accounts (docs/DATA_FORMAT.md, accounts.json), for each account a write adds or
 * changes: yours (never a company's own), moving with its movements (ledger, in pounds), with no rows
 * of its own; and an account a company names as its director's loan stays one. Throws a 400.
 */
export function checkDirectorLoanAccounts(next: readonly Account[], before: readonly Account[], companies: readonly Company[], hasRows: (id: string) => boolean): void {
  const was = new Map(before.map((a) => [a.id, a]));
  for (const a of next) {
    const prior = was.get(a.id);
    if (prior && JSON.stringify(prior) === JSON.stringify(a)) continue;
    if (ACCOUNT_TYPE_META[a.type].derived) {
      if (a.companyId) throw new StoreError(`${a.name} is a director’s loan: it is yours (what the company owes you), never one of the company’s own accounts.`);
      if (balanceModeOf(a) !== 'ledger') throw new StoreError(`${a.name} is a director’s loan: it moves with its movements, never at market.`);
      if (a.currency !== 'GBP') throw new StoreError(`${a.name} is a director’s loan: it is kept in pounds.`);
      if (prior && !ACCOUNT_TYPE_META[prior.type].derived && hasRows(a.id)) throw new StoreError(`${a.name} has rows of its own: a director’s loan’s movements are the payments you mark, so it cannot become one.`);
    } else if (prior && ACCOUNT_TYPE_META[prior.type].derived) {
      const linked = companies.find((c) => c.directorLoanAccountId === a.id);
      if (linked) throw new StoreError(`${linked.name} names ${a.name} as your director’s loan account: take that link away before changing its type.`);
    }
  }
}

/**
 * An account whose type, valuation (`balanceMode`) or side (`companyId`) a write changes must leave
 * every mark of money with a company on its rows fitting (shared/company.ts): a payment on an account
 * now valued at market, or now a company's own, would otherwise keep a mark that counts for nothing.
 * Refused with the marks to take away first, as a side change is refused while your records name it.
 */
export function checkMarksStillFit(next: readonly Account[], before: readonly Account[], rowsOf: (id: string) => readonly Transaction[], companyKnown: (id: string) => boolean): void {
  const was = new Map(before.map((a) => [a.id, a]));
  for (const a of next) {
    const prior = was.get(a.id);
    if (!prior || (prior.type === a.type && prior.balanceMode === a.balanceMode && prior.companyId === a.companyId)) continue;
    const broken = rowsOf(a.id).filter((t) => t.company && !markMisfit(t, t.company, prior, companyKnown(t.company.id)) && markMisfit(t, t.company, a, companyKnown(t.company.id)));
    if (!broken.length) continue;
    const listed = broken.slice(0, 3).map((t) => `${t.description} on ${t.date}`).join('; ');
    throw new StoreError(`${a.name} cannot change like that while ${broken.length === 1 ? 'a payment on it is' : `${broken.length} payments on it are`} marked as money with your company (${listed}${broken.length > 3 ? '…' : ''}): the mark${broken.length === 1 ? '' : 's'} would no longer count. Take ${broken.length === 1 ? 'it' : 'them'} away first.`);
  }
}

/** Why a company's director's loan account cannot be the one it names, or undefined. */
export function directorLoanLinkProblem(c: Company, companies: readonly Company[], accounts: readonly Account[]): string | undefined {
  if (!c.directorLoanAccountId) return undefined;
  const account = accounts.find((a) => a.id === c.directorLoanAccountId);
  if (!account) return `its director’s loan account "${c.directorLoanAccountId}" is not in your data.`;
  if (!ACCOUNT_TYPE_META[account.type].derived) return `${account.name} is a ${ACCOUNT_TYPE_META[account.type].label.toLowerCase()}, not a director’s loan account.`;
  if (account.companyId) return `${account.name} is a company’s own account: your director’s loan is yours.`;
  if (c.accountId === account.id) return `${account.name} carries your shares in ${c.name}: a director’s loan is an account of its own.`;
  const other = companies.find((x) => x.id !== c.id && x.directorLoanAccountId === account.id);
  if (other) return `${account.name} is your director’s loan with ${other.name} already: each company has its own.`;
  return undefined;
}

/** For each company a write adds or changes: its director's loan account fits (`directorLoanLinkProblem`). Throws a 400. */
export function checkDirectorLoanLinks(companies: readonly Company[], before: readonly Company[], accounts: readonly Account[]): void {
  const was = new Map(before.map((c) => [c.id, JSON.stringify(c)]));
  for (const c of companies) {
    if (was.get(c.id) === JSON.stringify(c)) continue;
    const problem = directorLoanLinkProblem(c, companies, accounts);
    if (problem) throw new StoreError(`${c.name}: ${problem}`);
  }
}

/**
 * For each company a write adds or changes: its books gain no problem (`addedBooksProblems`: periods
 * within the Acts' limits, in order, filings once each and after their periods). A problem already
 * there (a hand edit) does not block the write, so the app can fix one at a time; one the write adds
 * is refused. Throws a 422.
 */
export function checkCompanyBooks(companies: readonly Company[], before: readonly Company[]): void {
  const was = new Map(before.map((c) => [c.id, c.books]));
  for (const c of companies) {
    const prior = was.get(c.id);
    if (!c.books || JSON.stringify(prior ?? null) === JSON.stringify(c.books)) continue;
    const added = addedBooksProblems(prior, c.books);
    if (added.length) throw new StoreError(`${c.name}: ${added.join(' ')}`, 422);
  }
}

function summariseProposal(p: Proposal, rel: string): DecidedProposalSummary {
  return {
    id: p.id,
    status: p.status,
    title: p.title,
    changes: p.changes.length,
    applied: p.applied?.length ?? 0,
    provenance: p.provenance,
    createdAt: p.createdAt,
    decidedAt: p.decidedAt,
    path: rel,
  };
}

const latestDecidedFirst = (a: DecidedProposalSummary, b: DecidedProposalSummary) => Date.parse(b.decidedAt ?? b.createdAt) - Date.parse(a.decidedAt ?? a.createdAt);

export class StoreError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    /** What else the answer says, beside `error`: a code, and what it is about. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function sectionsOf(r: ImportRecord): ImportSummary['sections'] {
  if (r.status !== 'committed' || !r.draft) return [];
  const out: ImportSummary['sections'] = [];
  for (const s of r.draft.sections) {
    if (s.target.mode === 'skip') continue;
    const accountId = r.result?.sections?.find((x) => x.key === s.key)?.accountId ?? (s.target.mode === 'existing' ? s.target.accountId : s.target.account.id);
    const span = sectionSpan(s, r.draft.documentType);
    if (!span) continue;
    const { from, to } = span;
    // With an investment app's activity list, the balances are its cash, and so is `cash`.
    const closing = s.cashLedger ? s.cash : s.balance;
    out.push({
      accountId,
      from,
      to,
      ...(span.fromStated ? { fromStated: true } : {}),
      ...(s.openingBalance !== undefined ? { opening: s.openingBalance } : {}),
      ...(closing !== undefined ? { closing } : {}),
    });
  }
  return out;
}

function summarise(r: ImportRecord, rel: string): ImportSummary {
  return {
    sections: sectionsOf(r),
    id: r.id,
    createdAt: r.createdAt,
    committedAt: r.committedAt,
    fileName: r.document.fileName,
    mediaType: r.document.mediaType,
    documentId: r.document.id,
    documentPath: r.document.path,
    engine: r.extraction.engine,
    engineVersion: r.extraction.engineVersion,
    detail: r.extraction.detail,
    documentType: r.draft?.documentType,
    label: r.label,
    result: r.result,
    ...(isModelEngine(r.extraction.engine)
      ? { reading: { model: r.extraction.model, costUsd: r.extraction.costUsd, startedAt: r.extraction.startedAt, finishedAt: r.extraction.finishedAt, durationMs: r.extraction.durationMs, verification: r.extraction.verification } }
      : {}),
    path: rel,
  };
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

async function listDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

async function listFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isFile()).map((d) => d.name);
  } catch {
    return [];
  }
}

/** Refuse a tax year that cannot be ("2025/27"): no year's page would ever count what is kept under it. */
function checkTaxYear(taxYear: string | undefined): void {
  if (taxYear !== undefined && parseTaxYear(taxYear)?.label !== taxYear) throw new StoreError(`${taxYear} is not a tax year: give one such as 2025/26.`);
}
