// Model providers and engine identifiers shared by the server and the web app.
//
// Counting House separates deterministic parsers (CSV, OFX, QIF, known layouts, offline OCR) from
// model providers (the local model service, Claude CLI/API, Antigravity via ACP, or any configured
// OpenAI-compatible / Anthropic / ACP provider). Persisted data stores open provider slug IDs so
// adding or removing a provider never requires changing data schemas or losing history.

import { z } from 'zod';
import type { Effort } from './tasks';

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
export const ProviderIdSchema = z.string().regex(PROVIDER_ID_RE, 'Provider id must be a lowercase slug (a-z, 0-9, -)');
export type ProviderId = z.infer<typeof ProviderIdSchema>;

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

/** Built-in protocol drivers supported by Counting House. */
export type DriverKind = 'openai-compat' | 'anthropic' | 'acp' | 'claude-cli';

/** Abstract tool capabilities declared by tasks and mapped per driver. */
export type AbstractTool = 'scratch-read' | 'scratch-search' | 'web-search' | 'web-fetch';

/** How a provider is billed, used for background job budgets and session totals. */
export type BillingMode = 'local' | 'subscription' | 'metered';

/** How a provider or model exposes reasoning controls. */
export type ReasoningMode = 'none' | 'toggle' | 'effort' | 'baked-in-id';

export interface ProviderCapabilities {
  vision: boolean;
  /** True when the provider accepts raw PDFs directly; false means the runtime renders PDF pages to PNG. */
  pdfNative: boolean;
  structuredOutput: boolean;
  /** Abstract tools this provider can safely supply itself. */
  tools: AbstractTool[];
  /**
   * The app may run its own tools for this provider, step by step (src/server/models/tool-loop.ts): it
   * answers in a schema, which is all that takes. It says nothing of tools of the provider's own
   * (`tools`), which stay off in such a run. Not declared: no.
   */
  hostTools?: boolean;
  streaming: boolean;
  reasoning: ReasoningMode;
  /** Whether files are delivered inline (base64/data URI) or staged in a scratch directory. */
  fileMode: 'inline' | 'scratch-dir';
  /** False when this provider lacks a verified isolation boundary for personal financial data (public tasks only). */
  personalEligible?: boolean;
}

export interface ModelDescriptor {
  id: string;
  label: string;
  vision?: boolean;
  pdfNative?: boolean;
  structuredOutput?: 'native' | 'json-object' | 'prompt-repair';
  reasoning?: ReasoningMode;
  efforts?: Effort[];
  maxOutputTokens?: number;
  /** Local GPU service experiment alias that swaps the resident model on the card. */
  swapsGpu?: boolean;
  /** Short answers only (a verdict, a label). */
  short?: boolean;
  /** Optional list pricing in USD per million tokens [input, output] for metered cost estimates. */
  pricingUsdPerMTok?: [number, number];
}

export interface ProviderMeta {
  id: ProviderId;
  label: string;
  driver: DriverKind;
  /** Derived from the actual endpoint/transport (loopback or tailnet vs external internet). */
  locality: 'local' | 'external';
  /** Human-readable destination shown in privacy badges and consent prompts (e.g. "Anthropic", "Google (Antigravity)"). */
  destination: string;
  /** Canonical key grouping providers that send to the same vendor/endpoint (for safe same-destination swaps and consent checks). */
  destinationKey: string;
  billing: BillingMode;
  capabilities: ProviderCapabilities;
}

export interface ProviderStatusView extends ProviderMeta {
  available: boolean;
  detail: string;
  /** True when the owner has approved this provider's destination for personal financial data (always true for local providers). */
  personalApproved: boolean;
  /** Discovered or configured models for this provider. */
  models: ModelDescriptor[];
  /** Local model service health (aliases and GPU lease state), when applicable. */
  health?: {
    status: string;
    aliases: Record<string, { state: string; queued?: number; in_flight?: number }>;
    gpu?: { resident?: string; lease?: { state: string; until?: string } };
  };
}
