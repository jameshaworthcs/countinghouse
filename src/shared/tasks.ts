// The choices of a model for each task, as they are checked and stored (settings.models.tasks). The
// table of tasks and what decides between the choices is task-table.ts, and the engines and models are
// in enums.ts: neither has Zod in it, so the web app imports those and never this.

import { z } from 'zod';
import { EFFORTS } from './enums';
import { ProviderIdSchema } from './providers';

export * from './task-table';
export {
  BUILTIN_TASK_ENGINES,
  CLAUDE_MODELS,
  EFFORTS,
  INFERENCE_ALIASES,
  isInferenceAlias,
  TASK_ENGINES,
  TASK_KINDS,
  type Effort,
  type InferenceAlias,
  type TaskEngine,
  type TaskKind,
} from './enums';

export const TaskEngineSchema = z.union([z.enum(['ocr', 'off']), ProviderIdSchema]);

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
