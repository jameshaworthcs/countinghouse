// Core interfaces for Counting House's unified ModelRuntime and protocol drivers.

import type { AbstractTool, ModelDescriptor, ProviderMeta } from '../../shared/providers';
import type { InferenceProvenance } from '../../shared/schema';
import type { Effort, Priority, TaskKind } from '../../shared/tasks';
import type { InferenceHealth } from '../inference';
import type { runProcess } from '../ingest/claude-cli';
import type { TranscriptSink } from '../sessions';

/** A file or image passed to a model run. */
export interface ModelAttachment {
  kind: 'image' | 'pdf' | 'text';
  /** Path on disk (in scratchDir), when staged for file-based or local-render drivers. */
  path?: string;
  mediaType: string;
  /** Raw bytes, when already in memory. */
  data?: Buffer;
  name?: string;
  source?: { importId?: string; receiptId?: string; page?: number };
}

export interface UnifiedModelRequest {
  providerId: string;
  model: string;
  task: TaskKind;
  privacy: 'personal' | 'public';
  systemPrompt: string;
  prompt: string;
  /** Earlier conversation turns (e.g. Ask's steps). */
  history?: { role: 'user' | 'assistant'; content: string }[];
  attachments?: ModelAttachment[];
  /** Isolated 0700 scratch directory for this run (staged files / PDF->PNG renders). */
  scratchDir?: string;
  /** Structured output JSON Schema contract. */
  schema?: { name: string; schema: Record<string, unknown> };
  /** Abstract tools permitted for this run (empty array = zero tools). */
  tools?: AbstractTool[];
  /** Reasoning toggle (for providers with reasoning: 'toggle', e.g. local Qwen). */
  thinking?: boolean;
  /** Reasoning effort (for providers with reasoning: 'effort'). */
  effort?: Effort;
  maxTokens?: number;
  priority?: Priority;
  runMinutes?: number;
  waitUpToMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  transcript?: TranscriptSink | undefined;
  describe?: Record<string, unknown>;
  onWait?: ((wait: { reason: string; until?: string }) => void) | undefined;
  onDelta?: ((so: { reasoning: string; content: string }) => void) | undefined;
  /** Tests only: stand in for HTTP fetch or child process runner. */
  fetch?: typeof fetch;
  run?: typeof runProcess;
}

export interface UnifiedModelResult {
  engine: string;
  text: string;
  output?: unknown;
  reasoning?: string;
  model: string;
  agentVersion?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    thinkingTokens?: number;
  };
  costUsd?: number;
  durationMs: number;
  turns?: number;
  inference?: InferenceProvenance;
  provenanceFull?: Record<string, unknown>;
}

export interface ProviderStatus {
  available: boolean;
  detail: string;
  health?: InferenceHealth;
}

export interface ModelProvider {
  readonly meta: ProviderMeta;
  /** True when the provider is configured enough to accept queued work (e.g. local service configured even while briefly offline). */
  configured(): boolean;
  /** Resolve DNS locality for hostname-based endpoints so `meta.locality` reflects actual target IPs. */
  resolveLocality?(force?: boolean): Promise<void>;
  status(opts?: { force?: boolean }): Promise<ProviderStatus>;
  listModels(opts?: { force?: boolean }): Promise<ModelDescriptor[]>;
  run(req: UnifiedModelRequest): Promise<UnifiedModelResult>;
  close?(): Promise<void>;
}

/** Provider cannot currently accept work (down, not installed, not logged in, GPU leased). */
export class ProviderUnavailableError extends Error {}

/** Provider took the work and failed (refusal, max tokens, invalid schema output, crashed). */
export class ProviderFailedError extends Error {}

/** Owner has not approved sending personal financial data to this external destination. */
export class DestinationNotApprovedError extends Error {
  readonly destination: string;
  readonly status = 403;
  constructor(destination: string, providerLabel?: string) {
    super(`Sending personal data to ${providerLabel ? `${providerLabel} (${destination})` : destination} is not enabled. Allow it in Settings → Models first.`);
    this.destination = destination;
  }
}

/** The task stays on the owner's own machines until they allow an outside provider for it (`TaskDef.localByDefault`). Nothing stands in for it. */
export class ExternalNotAllowedError extends ProviderFailedError {
  readonly status = 403;
  constructor(taskLabel: string, provider: { label: string; destination: string }) {
    super(`${taskLabel}: this stays on your own machines unless you allow an outside provider for this task (allowExternal, for the task in Settings → Models). ${provider.label} sends what it reads to ${provider.destination}, so nothing was sent.`);
  }
}

/** The task was given to another provider in Settings while this one worked, or the stand-in cleared: it stops before its next step, and nothing stands in for it. */
export class NoLongerChosenError extends Error {
  constructor(providerLabel: string) {
    super(`${providerLabel} is no longer chosen for this task (Settings → Models): stopped, and nothing more was sent.`);
  }
}
