// The app's fixed lists (kinds, classes, engines, models) and what tells them apart, with no Zod in
// them. The web app takes them from here, so that the validation library never reaches the browser;
// `schema.ts`, `tasks.ts` and `providers.ts` build their schemas on them and export them again for the
// server. A list the browser needs belongs here (tests/client-bundle.test.ts checks the built app).

// ─── The data format's lists (shared/schema.ts) ───────────────────────────────────────────────────────────────────

/** The ages a final-salary pension can be set to be paid from (`pension.payableAge` on its account, and in Planning). */
export const PAYABLE_AGE = { min: 50, max: 100 } as const;

/** The yearly rates a final-salary pension's rule can have, as a cap, a least or a fixed rise (`pension.revaluation`, `pension.increases`): 0.025 is 2.5%. */
export const PENSION_INCREASE_RATE = { min: 0, max: 0.2 } as const;

/**
 * The source fields another document can fill in on a recorded payment when they are empty
 * (shared/detail.ts). Never the date, amount or description: those are what the payment was
 * recorded by. `pending` is the one that is taken away rather than filled in: a document showing the
 * payment settled says it is pending no more.
 */
export const DETAIL_FIELDS = ['transactionDate', 'transactionTime', 'time', 'sourceId', 'type', 'reference', 'counterpartyName', 'merchant', 'bankCategory', 'cardLast4', 'balanceAfter', 'original', 'exchangeRate', 'fee', 'attributes', 'pending'] as const;
export type DetailField = (typeof DETAIL_FIELDS)[number];

/**
 * What a payment of yours was to a company of yours (docs/DATA_FORMAT.md, transactions): `paid-for`, a
 * cost of the company you paid (or its refund to you); `loan`, money you lent it or it paid you back;
 * `pay` and `dividend`, what it paid you. The first two move your director's loan and are not your
 * spending or income; the last two stay your income.
 */
export const COMPANY_MARKS = ['paid-for', 'loan', 'pay', 'dividend'] as const;
export type CompanyMarkKind = (typeof COMPANY_MARKS)[number];

/**
 * How VAT treats a supply: the standard or reduced rate, zero rate, exempt, outside the scope (`outside`:
 * not a supply at all, no consideration: a grant, compensation, a fine), supplied outside the UK
 * (`abroad`: a supply outside the scope of UK VAT by its place of supply, such as a sale of services to
 * a business abroad or a hotel abroad, which a VAT return still counts in box 6 or 7), or a reverse
 * charge (the buyer accounts for it). `abroad` was added after `outside`; a sale on `turnover` coded
 * `outside` before it is still read as one abroad (docs/FORMULAS.md §22, "VAT returns").
 */
export const VAT_TREATMENTS = ['standard', 'reduced', 'zero', 'exempt', 'outside', 'abroad', 'reverse-charge'] as const;
export type VatTreatment = (typeof VAT_TREATMENTS)[number];

export const ASSET_CLASSES = ['equity', 'bond', 'mixed', 'property', 'cash', 'commodity', 'crypto', 'other'] as const;

export const FIGURE_KINDS = [
  'interest_paid',
  'interest_tax_deducted',
  'dividends_paid',
  'gross_pay',
  'tax_deducted',
  'national_insurance',
  'pension_contribution_employee',
  'pension_contribution_employer',
  'pension_tax_relief',
  'student_loan_deducted',
  'benefit_in_kind',
  'gift_aid_donation',
  'child_benefit',
  'self_employment_income',
  'self_employment_expenses',
  'capital_gain',
  'capital_loss',
  'rental_income',
  'other_income',
  /** Pay earned for work done (a timesheet), not paid yet: never income for tax, which counts pay when it is paid. */
  'earned_pay',
  /**
   * A State Pension or defined-benefit pension's forecast income per year, as at `date`, on its
   * account: a forecast has no balance to carry it (FORMULAS.md §9). Never income for tax.
   */
  'pension_income_forecast',
  'other',
] as const;
export type FigureKind = (typeof FIGURE_KINDS)[number];

/** What each filing is: accounts, a Corporation Tax return or payment, a VAT return, a confirmation statement. */
export const COMPANY_FILING_KINDS = ['accounts', 'ct600', 'ct-payment', 'vat', 'confirmation'] as const;
export type CompanyFilingKind = (typeof COMPANY_FILING_KINDS)[number];

/** A micro-entity's balance sheet lines (Small Companies Regulations 2008, Sch 1 Part 1 Section C, format 1), in whole pounds. */
export const MICRO_ENTITY_LINES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'] as const;

/** The part of the United Kingdom a company is registered in (CA 2006 s88: England and Wales, Wales, Scotland, Northern Ireland). */
export const REGISTERED_IN = ['england-and-wales', 'wales', 'scotland', 'northern-ireland'] as const;

/** A micro-entity's kind of company, as its accounts state it (s396(A1)(c)). */
export const COMPANY_TYPES = ['private-limited-by-shares', 'private-limited-by-guarantee'] as const;

export const GOAL_KINDS = ['savings', 'emergency-fund', 'home-deposit'] as const;

/**
 * What a payment in an everyday account does to a pot (docs/FORMULAS.md §21). Only the first four
 * move the money set aside in the everyday accounts, by the payment's signed amount; the rest are
 * your own money and only say why.
 */
export const EARMARK_EFFECTS = ['source', 'use', 'from-pot', 'to-pot', 'topped-up', 'own-back', 'own'] as const;
export type EarmarkEffect = (typeof EARMARK_EFFECTS)[number];

/** The effects that move the money set aside in the everyday accounts. */
export const POT_EFFECTS: readonly EarmarkEffect[] = ['source', 'use', 'from-pot', 'to-pot'];

export const INSTRUMENT_TYPES = ['fund', 'etf', 'investment_trust', 'share', 'bond', 'gilt', 'money_market', 'crypto', 'other'] as const;

export const CONTEXT_KINDS = ['holding', 'plan', 'goal', 'preference', 'income', 'household', 'property', 'fact'] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];

// ─── Model engines and providers (shared/providers.ts, shared/tasks.ts) ──────────────────────────

/** Deterministic file parsers, offline OCR and sentinel routing values: never a model provider. */
export const DETERMINISTIC_ENGINES = ['csv', 'ofx', 'qif', 'santander-txt', 'govuk', 'payslip', 'ii-pdf', 'manual'] as const;
export type DeterministicEngine = (typeof DETERMINISTIC_ENGINES)[number];

/** Every built-in non-model engine id stored in data/ or settings.json. */
export const NON_MODEL_ENGINES = [...DETERMINISTIC_ENGINES, 'ocr', 'off'] as const;
export type NonModelEngine = (typeof NON_MODEL_ENGINES)[number];

/** Reserved ids that a configured model provider may never take. */
export const RESERVED_PROVIDER_IDS = new Set<string>([...NON_MODEL_ENGINES, 'auto']);

const NON_MODEL_SET = new Set<string>(NON_MODEL_ENGINES);
const DETERMINISTIC_SET = new Set<string>(DETERMINISTIC_ENGINES);

/** Slug identifier for any model provider (e.g. "inference", "claude-cli", "claude-api", "antigravity"). */
export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
export type ProviderId = string;

/** True when `id` is a valid slug and not one of the reserved non-model engine ids. */
export function isValidProviderId(id: string | undefined): id is ProviderId {
  return typeof id === 'string' && PROVIDER_ID_RE.test(id) && !RESERVED_PROVIDER_IDS.has(id);
}

/** True when `engine` names a model provider (rather than a deterministic parser, OCR, off, or auto). */
export function isModelEngine(engine: string | undefined): boolean {
  return Boolean(engine) && !NON_MODEL_SET.has(engine!) && engine !== 'auto';
}

/** True when `engine` is a deterministic file parser whose output never changes without code changes. */
export function isDeterministicEngine(engine: string | undefined): boolean {
  return Boolean(engine) && DETERMINISTIC_SET.has(engine!);
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const BUILTIN_TASK_ENGINES = ['inference', 'claude-cli', 'claude-api', 'ocr', 'off'] as const;
export const TASK_ENGINES = BUILTIN_TASK_ENGINES;
/** A task's engine: a built-in engine, an open configured provider slug, "ocr", or "off". */
export type TaskEngine = (typeof BUILTIN_TASK_ENGINES)[number] | (string & {});

/** Claude's models, by the names the CLI and API take. */
export const CLAUDE_MODELS = ['sonnet', 'opus', 'fable', 'haiku'] as const;

/**
 * The local model service's aliases (its README §2). A task names an alias, never a model file; the
 * service says which file answered (the provenance).
 */
export interface InferenceAlias {
  id: string;
  label: string;
  /** Reads images (page renders, screenshots). */
  vision: boolean;
  /** A bake-off alias: loading it swaps the GPU, so its first answer takes minutes and it holds the card for 10. */
  swapsGpu?: boolean;
  /** Short answers only (a verdict, a label). */
  short?: boolean;
}

export const INFERENCE_ALIASES: InferenceAlias[] = [
  { id: 'vision-extract', label: 'vision-extract (Qwen3.6-35B-A3B)', vision: true },
  { id: 'fast-chat', label: 'fast-chat (Qwen3.6-35B-A3B)', vision: false },
  { id: 'classify-small', label: 'classify-small (Qwen3.6-35B-A3B)', vision: false, short: true },
  { id: 'chat-q8', label: 'chat-q8: experiment (Q8_0 weights; swaps the GPU)', vision: true, swapsGpu: true },
  { id: 'chat-9b', label: 'chat-9b: experiment (Qwen3.5-9B; swaps the GPU)', vision: true, swapsGpu: true },
];

export const isInferenceAlias = (model: string | undefined): boolean => INFERENCE_ALIASES.some((a) => a.id === model);

/** Every piece of model work (task-table.ts says what each needs and may use). */
export const TASK_KINDS = ['read-document', 'check-reading', 'read-receipt', 'label-imports', 'interpret-note', 'suggest-categories', 'suggest-earmarks', 'ask', 'company-ask', 'monthly-review', 'insights-after-import', 'research'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
