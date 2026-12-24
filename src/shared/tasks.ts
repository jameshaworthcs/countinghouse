// Which model does each piece of model work (docs/ARCHITECTURE.md, "Models per task"; decided
// 2026-10-04 in docs/DECISIONS.md). One table says, for every task, what it needs, whose data it
// sees, which engines may run it, its default engine and model, the priority it asks the local
// model service for, and how long a local run may take. Settings → Models overrides it per task
// (`settings.models.tasks`); `resolveTask` merges the two and keeps only what the task allows.
//
// Engines: `inference` is the local model service on this machine (never leaves it), `claude-cli`
// and `claude-api` send what the task sees to Anthropic, `ocr` is tesseract (documents only), and
// `off` turns a check off.

import { z } from 'zod';
import { isModelEngine, ProviderIdSchema, type AbstractTool, type ModelDescriptor, type ProviderId, type ProviderMeta, type ReasoningMode } from './providers';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const BUILTIN_TASK_ENGINES = ['inference', 'claude-cli', 'claude-api', 'ocr', 'off'] as const;
export const TASK_ENGINES = BUILTIN_TASK_ENGINES;
/** A task's engine: a built-in engine, an open configured provider slug, "ocr", or "off". */
export type TaskEngine = (typeof BUILTIN_TASK_ENGINES)[number] | (string & {});

export const TaskEngineSchema = z.union([z.enum(['ocr', 'off']), ProviderIdSchema]);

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

export type Priority = 'batch' | 'normal' | 'interactive';
export type TaskNeed = 'vision' | 'web' | 'tools' | 'reasoning' | 'long-context' | 'structured';

export const TASK_KINDS = ['read-document', 'check-reading', 'read-receipt', 'label-imports', 'interpret-note', 'suggest-categories', 'suggest-earmarks', 'ask', 'company-ask', 'monthly-review', 'insights-after-import', 'research'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

/** Structured fallback target (format v12): which provider and model stand in when the primary cannot. */
export const FallbackTargetSchema = z.object({
  engine: ProviderIdSchema,
  model: z.string().min(1).max(120).optional(),
  effort: z.enum(EFFORTS).optional(),
  thinking: z.boolean().optional(),
});
export type FallbackTarget = z.infer<typeof FallbackTargetSchema>;

/** Structured per-institution override (format v12): route specific providers' documents to another model. */
export const InstitutionOverrideSchema = z.object({
  institutions: z.array(z.string().min(1).max(60)).min(1).max(40),
  engine: ProviderIdSchema,
  model: z.string().min(1).max(120).optional(),
  effort: z.enum(EFFORTS).optional(),
  thinking: z.boolean().optional(),
});
export type InstitutionOverride = z.infer<typeof InstitutionOverrideSchema>;

/** One task's model, as Settings → Models stores it (each field optional: the default fills it). */
export const TaskChoiceSchema = z.object({
  engine: TaskEngineSchema.optional(),
  /** An alias of the local service, a Claude model ("sonnet", "opus"), or any provider's model id. */
  model: z.string().min(1).max(120).optional(),
  /** Models whose reasoning is a switch (`capabilities.reasoning` "toggle"): think before answering (the local service: within its 16k-token budget). */
  thinking: z.boolean().optional(),
  /** External / reasoning-effort models. */
  effort: z.enum(EFFORTS).optional(),
  /**
   * When the primary engine cannot do the work (down, GPU lent out, or could not finish), stand in
   * with this fallback. Format v12 stores a structured `{ engine, model, effort }` target (or null);
   * legacy `boolean` is still accepted for backwards compatibility.
   */
  fallback: z.union([z.boolean(), FallbackTargetSchema, z.null()]).optional(),
  /**
   * Legacy (pre-v12) list of institution ids whose documents Claude reads instead of the local model.
   * Migrated to `overrides` in format v12; still accepted on read for backwards compatibility.
   */
  claudeFor: z.array(z.string().min(1).max(60)).max(40).optional(),
  /**
   * Format v12 institution overrides: route documents from listed institutions to another provider/model.
   * An explicit empty array `[]` disables the default override (e.g. NS&I).
   */
  overrides: z.array(InstitutionOverrideSchema).max(20).optional(),
  /**
   * For a task that stays on your own machines unless you say otherwise (`TaskDef.localByDefault`): an
   * outside provider may do it. Off when not set. It is asked beside the approval of the provider's
   * destination for personal data, never instead of it.
   */
  allowExternal: z.boolean().optional(),
});
export type TaskChoiceInput = z.infer<typeof TaskChoiceSchema>;

/** A task's model with every field decided. */
export interface TaskChoice {
  engine: TaskEngine;
  model: string;
  thinking: boolean;
  effort: Effort;
  fallback: boolean;
  claudeFor: string[];
}

export interface TaskDef {
  kind: TaskKind;
  label: string;
  description: string;
  needs: TaskNeed[];
  /** "personal": sees your data (never web tools). "public": public identifiers only. */
  privacy: 'personal' | 'public';
  /** Abstract tools required by this task (empty/omitted = no tools needed). */
  requiredTools?: AbstractTool[];
  /**
   * The app has tools of its own for this task, and runs them step by step for a provider that answers
   * in a schema (`capabilities.hostTools`; src/server/models/tool-loop.ts): `requiredTools` then need
   * not be the provider's. Only tasks that see your data have them, and none reaches the web.
   */
  hostTools?: boolean;
  /** True when this task is restricted to local (on-machine) providers only, whatever the settings say. */
  localOnly?: boolean;
  /** Only local providers may do it, until the owner allows an outside one for this very task (`TaskChoiceInput.allowExternal`). */
  localByDefault?: boolean;
  /** Built-in engines that can do it, the default first (open providers match via `providerFitsTask`). */
  engines: TaskEngine[];
  default: TaskChoice;
  /** The Claude model a fallback (or a "Read with Claude") uses. */
  claude: { model: string; effort: Effort };
  /** The local model's alias and thinking, when the task runs there, and the providers Claude reads instead. */
  local?: { model: string; thinking: boolean; claudeFor?: string[] };
  /** What the local model service is asked for (its README §5, "Priorities"). */
  priority: Priority;
  /** Minutes a local run may take once its turn comes (the queue wait is on top). */
  runMinutes: number;
  /** Output tokens allowed on the local model (thinking off; thinking uses the service's own cap). */
  maxTokens: number;
  /** The jobs (docs/AGENTS.md §7) this task covers. */
  jobs?: string[];
}

const local = (model: string, thinking = false, claudeFor: string[] = []): TaskChoice => ({ engine: 'inference', model, thinking, effort: 'high', fallback: false, claudeFor });
const claude = (model: string): TaskChoice => ({ engine: 'claude-cli', model, thinking: false, effort: 'high', fallback: false, claudeFor: [] });

/**
 * NS&I's screens (Premium Bonds transactions and prizes) are the ones the local model reads poorly:
 * 50% and 29% of fields on the evaluation set, prize rows missed (DECISIONS 2026-10-05). The owner's
 * choice: Claude reads them.
 */
const CLAUDE_FOR = ['ns-and-i'];

export const TASKS: Record<TaskKind, TaskDef> = {
  'read-document': {
    kind: 'read-document',
    label: 'Read documents',
    description: 'Every PDF, screenshot and spreadsheet uploaded (CSV, OFX and the layouts known here are always read on this machine), and a stored document read again.',
    needs: ['vision', 'structured'],
    privacy: 'personal',
    engines: ['inference', 'claude-cli', 'claude-api', 'ocr'],
    // Local since its evaluation passed (DECISIONS 2026-10-05: 99.3% of fields, every wrong figure
    // marked), except NS&I's documents.
    default: local('vision-extract', false, CLAUDE_FOR),
    claude: { model: 'sonnet', effort: 'high' },
    local: { model: 'vision-extract', thinking: false, claudeFor: CLAUDE_FOR },
    priority: 'batch',
    runMinutes: 60,
    maxTokens: 49_152,
  },
  'check-reading': {
    kind: 'check-reading',
    label: 'Check a reading',
    description: 'Reads a document again when its checks fail, or when nothing on it confirms the figures, and keeps the better reading.',
    needs: ['vision', 'structured', 'reasoning'],
    privacy: 'personal',
    engines: ['inference', 'claude-cli', 'claude-api', 'off'],
    default: local('vision-extract', true),
    claude: { model: 'opus', effort: 'high' },
    local: { model: 'vision-extract', thinking: true },
    priority: 'batch',
    runMinutes: 90,
    maxTokens: 49_152,
  },
  'read-receipt': {
    kind: 'read-receipt',
    label: 'Read receipts',
    description: 'The lines of a receipt you attach, to propose how to split the payment.',
    needs: ['vision', 'structured'],
    privacy: 'personal',
    engines: ['inference', 'claude-cli'],
    default: local('vision-extract'),
    claude: { model: 'sonnet', effort: 'high' },
    local: { model: 'vision-extract', thinking: false },
    priority: 'batch',
    runMinutes: 30,
    maxTokens: 8192,
  },
  'label-imports': {
    kind: 'label-imports',
    label: 'Name imports',
    description: 'A name for each committed import, from what was read from it (never amounts).',
    needs: ['structured'],
    privacy: 'personal',
    engines: ['inference', 'claude-cli'],
    default: local('fast-chat'),
    claude: { model: 'opus', effort: 'high' },
    local: { model: 'fast-chat', thinking: false },
    priority: 'batch',
    runMinutes: 15,
    maxTokens: 4096,
    jobs: ['label-imports'],
  },
  'interpret-note': {
    kind: 'interpret-note',
    label: 'Understand notes',
    description: 'What you tell the app in plain words, as records for you to confirm.',
    needs: ['structured'],
    privacy: 'personal',
    engines: ['inference', 'claude-cli'],
    default: local('fast-chat'),
    claude: { model: 'opus', effort: 'high' },
    local: { model: 'fast-chat', thinking: false },
    priority: 'normal',
    runMinutes: 15,
    maxTokens: 4096,
    jobs: ['interpret-note'],
  },
  'suggest-categories': {
    kind: 'suggest-categories',
    label: 'Suggest categories',
    description: 'A category for each payment your rules, the merchant list and the bank leave, one payment at a time, as proposals you review. On your own machines unless you allow an outside provider for it.',
    needs: ['structured'],
    privacy: 'personal',
    localByDefault: true,
    engines: ['inference'],
    default: local('fast-chat'),
    claude: { model: 'sonnet', effort: 'high' },
    local: { model: 'fast-chat', thinking: false },
    priority: 'batch',
    runMinutes: 5,
    maxTokens: 256,
    jobs: ['suggest-categories'],
  },
  'suggest-earmarks': {
    kind: 'suggest-earmarks',
    label: 'Suggest set-aside decisions',
    description: 'A decision for each of Set aside’s payments to check, from its question, your rules and your earlier decisions, as one proposal you review. Only when you ask, and only with its switch on; on your own machines unless you allow an outside provider for it.',
    needs: ['structured', 'reasoning'],
    privacy: 'personal',
    localByDefault: true,
    engines: ['inference'],
    default: local('fast-chat', true),
    claude: { model: 'sonnet', effort: 'high' },
    local: { model: 'fast-chat', thinking: true },
    priority: 'normal',
    runMinutes: 10,
    maxTokens: 2048,
    jobs: [],
  },
  ask: {
    kind: 'ask',
    label: 'Answer questions',
    description: 'A question you ask about your money, answered by looking things up with the app’s own tools, step by step (never from the model’s own sums).',
    needs: ['reasoning', 'structured'],
    privacy: 'personal',
    hostTools: true,
    engines: ['inference', 'claude-cli'],
    default: local('fast-chat', true),
    claude: { model: 'sonnet', effort: 'high' },
    local: { model: 'fast-chat', thinking: true },
    priority: 'interactive',
    runMinutes: 30,
    maxTokens: 8192,
  },
  'company-ask': {
    kind: 'company-ask',
    label: 'Answer questions about a company',
    description: 'A question about one company whose books are kept here, answered from its own books with tools of its own, step by step. It sees nothing of yours and no other company; Ask, about your money, sees nothing of a company’s.',
    needs: ['reasoning', 'structured'],
    // The company's records are as private as yours: never the web, and an outside provider only where you approved it.
    privacy: 'personal',
    hostTools: true,
    engines: ['inference', 'claude-cli'],
    default: local('fast-chat', true),
    claude: { model: 'sonnet', effort: 'high' },
    local: { model: 'fast-chat', thinking: true },
    priority: 'interactive',
    runMinutes: 30,
    maxTokens: 8192,
  },
  'monthly-review': {
    kind: 'monthly-review',
    label: 'Month in review',
    description: 'Reads the month’s figures and looks up its payments, step by step. Claude writes it unless you pick another model.',
    needs: ['tools', 'reasoning', 'long-context', 'structured'],
    privacy: 'personal',
    requiredTools: ['scratch-read', 'scratch-search'],
    hostTools: true,
    // Claude, whose tools and prompt it was written with, until another passes its evaluation (eval-gates.ts).
    engines: ['claude-cli', 'claude-api', 'inference'],
    default: claude('opus'),
    claude: { model: 'opus', effort: 'high' },
    local: { model: 'fast-chat', thinking: true },
    priority: 'batch',
    runMinutes: 30,
    maxTokens: 16_384,
    jobs: ['monthly-review'],
  },
  'insights-after-import': {
    kind: 'insights-after-import',
    label: 'Insights after imports',
    description: 'Reads the digest of your figures, step by step. Claude writes them unless you pick another model.',
    needs: ['tools', 'reasoning', 'long-context', 'structured'],
    privacy: 'personal',
    requiredTools: ['scratch-read'],
    hostTools: true,
    engines: ['claude-cli', 'claude-api', 'inference'],
    default: claude('opus'),
    claude: { model: 'opus', effort: 'high' },
    local: { model: 'fast-chat', thinking: true },
    priority: 'batch',
    runMinutes: 30,
    maxTokens: 16_384,
    jobs: ['insights-after-import'],
  },
  research: {
    kind: 'research',
    label: 'Research',
    description: 'Funds, providers and the modelling assumptions, from the web, with public identifiers only. The local model has no web access.',
    needs: ['web', 'tools', 'structured'],
    privacy: 'public',
    requiredTools: ['web-search', 'web-fetch'],
    engines: ['claude-cli'],
    default: claude('opus'),
    claude: { model: 'opus', effort: 'high' },
    priority: 'batch',
    runMinutes: 30,
    maxTokens: 16_384,
    jobs: ['research-instrument', 'research-provider', 'refresh-assumptions'],
  },
};

/** The task an agent job kind runs as. */
export function taskOfJob(jobKind: string): TaskKind | undefined {
  return TASK_KINDS.find((k) => TASKS[k].jobs?.includes(jobKind));
}

/** Can the app run its own tools for this provider? It must say so, and answer in a schema. */
export const canUseHostTools = (meta: Pick<ProviderMeta, 'capabilities'>): boolean => meta.capabilities.hostTools === true && meta.capabilities.structuredOutput;

/** Can this provider do the task with tools of its own: every one the task requires, and none when it requires none? */
export function hasTaskTools(meta: Pick<ProviderMeta, 'capabilities'>, task: TaskKind): boolean {
  const needs = TASKS[task].requiredTools ?? [];
  return needs.length > 0 && needs.every((t) => meta.capabilities.tools.includes(t));
}

/**
 * Is this a provider outside the owner's machines, for a task that stays on them until they allow one
 * (`localByDefault`), which they have not? `choice` is the task's in Settings → Models.
 */
export function needsExternalOptIn(meta: Pick<ProviderMeta, 'locality'>, task: TaskKind, choice?: Pick<TaskChoiceInput, 'allowExternal'>): boolean {
  return TASKS[task].localByDefault === true && meta.locality !== 'local' && choice?.allowExternal !== true;
}

/**
 * Can this provider's declared capabilities satisfy a task's requirements? `choice`, the task's in
 * Settings → Models, says whether an outside provider may do one that is local by default: without it,
 * none may.
 */
export function providerFitsTask(meta: ProviderMeta, task: TaskKind, choice?: Pick<TaskChoiceInput, 'allowExternal'>): boolean {
  const def = TASKS[task];
  if (def.privacy === 'personal' && meta.capabilities.personalEligible === false) return false;
  if (def.localOnly && meta.locality !== 'local') return false;
  if (needsExternalOptIn(meta, task, choice)) return false;
  if (def.needs.includes('vision') && !meta.capabilities.vision) return false;
  if (def.needs.includes('structured') && !meta.capabilities.structuredOutput) return false;
  // Its tools: the provider's own, or the app's.
  if (def.requiredTools?.length || def.hostTools) return hasTaskTools(meta, task) || (def.hostTools === true && canUseHostTools(meta));
  return true;
}

/** Can this model run on this engine for this task? */
export function modelFits(task: TaskKind, engine: TaskEngine, model: string, providerModels?: ModelDescriptor[]): boolean {
  const def = TASKS[task];
  if (engine === 'inference') {
    const alias = INFERENCE_ALIASES.find((a) => a.id === model);
    if (!alias) return false;
    return !def.needs.includes('vision') || alias.vision;
  }
  if (engine === 'claude-cli' || engine === 'claude-api') return !isInferenceAlias(model);
  if (engine === 'ocr' || engine === 'off') return true;
  if (isInferenceAlias(model)) return false;
  if (providerModels?.length) {
    const found = providerModels.find((m) => m.id === model);
    if (found && def.needs.includes('vision') && found.vision === false) return false;
  }
  return true;
}

/** Resolve a task's structured fallback target from either v12 object or legacy boolean input. */
export function resolveFallbackTarget(task: TaskKind, input?: TaskChoiceInput): FallbackTarget | null {
  const def = TASKS[task];
  if (def.localOnly) return null;
  const raw = input?.fallback;
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  // Legacy boolean `true`: stands in with the task's default Claude model when Claude is allowed.
  if (!def.engines.some((e) => e === 'claude-cli' || e === 'claude-api')) return null;
  return { engine: 'claude-cli', model: def.claude.model, effort: def.claude.effort };
}

/** Resolve a task's structured institution overrides from v12 `overrides` or legacy `claudeFor`. */
export function resolveInstitutionOverrides(task: TaskKind, input?: TaskChoiceInput): InstitutionOverride[] {
  const def = TASKS[task];
  if (input?.overrides !== undefined) return input.overrides;
  const ids = input?.claudeFor ?? def.local?.claudeFor ?? [];
  if (!ids.length) return [];
  return [{ institutions: ids, engine: 'claude-cli', model: def.claude.model, effort: def.claude.effort }];
}

export interface ProviderSummaryForTask {
  meta: ProviderMeta;
  models?: ModelDescriptor[];
}

/**
 * How an engine's reasoning is controlled: what its provider declares, else (its provider not given)
 * what the built-in engines are known to have. Nothing is assumed of an engine that is neither.
 */
export function reasoningOf(engine: TaskEngine, meta?: Pick<ProviderMeta, 'capabilities'>): ReasoningMode {
  if (meta) return meta.capabilities.reasoning;
  if (engine === 'inference') return 'toggle';
  return engine === 'claude-cli' || engine === 'claude-api' ? 'effort' : 'none';
}

/** Whether an engine runs on the owner's own machines: what its provider declares, else only the built-in local service. */
const isLocalEngine = (engine: TaskEngine, meta?: Pick<ProviderMeta, 'locality'>): boolean => (meta ? meta.locality === 'local' : engine === 'inference');

/**
 * The provider that stands in when a task's own cannot, or null. It is one the owner named, other than
 * the task's own, that can do the task (`providerFitsTask`, when the providers are given). The older
 * yes/no choice meant "Claude, when the local model cannot", so it counts for a local engine only: it
 * never sends to Claude what another outside provider was picked for. Whether personal data may go
 * there is asked again when it runs (`isDestinationApproved`), and refused unless it is approved.
 */
export function fallbackTargetFor(task: TaskKind, engine: TaskEngine, input?: TaskChoiceInput, providers?: ProviderSummaryForTask[]): FallbackTarget | null {
  const def = TASKS[task];
  if (def.localOnly || !isModelEngine(engine)) return null;
  const own = providers?.find((p) => p.meta.id === engine)?.meta;
  if (typeof input?.fallback !== 'object' && !isLocalEngine(engine, own)) return null;
  const target = resolveFallbackTarget(task, input);
  if (!target || target.engine === engine) return null;
  // Where it runs is not known without the providers: a task local by default takes only the built-in local service on trust.
  if (!providers) return def.localByDefault && input?.allowExternal !== true && target.engine !== 'inference' ? null : target;
  const meta = providers.find((p) => p.meta.id === target.engine)?.meta;
  return (meta ? providerFitsTask(meta, task, input) : def.engines.includes(target.engine)) ? target : null;
}

/** The task's model: Settings → Models over the table's default, kept to what the task allows. */
export function resolveTask(task: TaskKind, overrides?: Partial<Record<TaskKind, TaskChoiceInput>>, providers?: ProviderSummaryForTask[]): TaskChoice {
  const def = TASKS[task];
  const o = overrides?.[task] ?? {};
  const registered = o.engine ? providers?.find((p) => p.meta.id === o.engine) : undefined;
  const engineAllowed = Boolean(
    o.engine &&
      (def.engines.includes(o.engine) || (registered ? providerFitsTask(registered.meta, task, o) : false)),
  );
  const engine = engineAllowed ? o.engine! : def.default.engine;
  const activeProvider = providers?.find((p) => p.meta.id === engine);
  const sameEngine = engine === def.default.engine;
  // A model chosen for another engine does not carry over: the engine's own default does.
  const firstFittingModel = activeProvider?.models?.find((m) => !def.needs.includes('vision') || m.vision !== false)?.id;
  const fallbackModel =
    engine === 'inference'
      ? sameEngine
        ? def.default.model
        : (def.local?.model ?? INFERENCE_ALIASES.find((a) => modelFits(task, 'inference', a.id))!.id)
      : engine === 'claude-cli' || engine === 'claude-api'
        ? sameEngine
          ? def.default.model
          : def.claude.model
        : engine === 'ocr' || engine === 'off'
          ? engine
          : (firstFittingModel ?? '');
  const model = o.model && modelFits(task, engine, o.model, activeProvider?.models) ? o.model : fallbackModel;
  const fallbackTarget = fallbackTargetFor(task, engine, o, providers);
  // Which providers' documents another model reads is a choice about the built-in local model's readings.
  const canOverride = engine === 'inference' && !def.localOnly && !def.localByDefault && (def.engines.some((e) => e === 'claude-cli' || e === 'claude-api') || Boolean(providers?.some((p) => p.meta.id !== 'inference' && providerFitsTask(p.meta, task))));
  const instOverrides = canOverride ? resolveInstitutionOverrides(task, o) : [];
  const reasoning = reasoningOf(engine, activeProvider?.meta);
  return {
    engine,
    model,
    thinking: reasoning === 'toggle' ? (o.thinking ?? (sameEngine ? def.default.thinking : (def.local?.thinking ?? false))) : false,
    effort: o.effort ?? (sameEngine && engine !== 'inference' ? def.default.effort : def.claude.effort),
    fallback: Boolean(fallbackTarget),
    claudeFor: instOverrides.flatMap((x) => x.institutions),
  };
}

/** The Claude choice a fallback, or a "Read with Claude", uses for a task. */
export function claudeChoice(task: TaskKind, engine: ProviderId = 'claude-cli'): TaskChoice {
  const def = TASKS[task];
  return { engine, model: def.claude.model, thinking: false, effort: def.claude.effort, fallback: false, claudeFor: [] };
}

/** A model choice as words: "vision-extract, thinking" or "opus". */
export function choiceName(c: Pick<TaskChoice, 'engine' | 'model' | 'thinking'>): string {
  if (c.engine === 'ocr' || c.engine === 'off') return c.engine;
  return `${c.model}${c.thinking ? ', thinking' : ''}`;
}
