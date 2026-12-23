// Unified ModelRuntime: single execution gateway for all 5 model call sites.
// Enforces destination consent for personal tasks, checks capability compatibility, composes
// caller/session/shutdown abort signals, and tears down active runs cleanly on shutdown.

import type { Settings } from '../../shared/schema';
import { canUseHostTools, needsExternalOptIn, providerFitsTask, resolveTask, TASKS, type TaskKind } from '../../shared/tasks';
import type { Config } from '../config';
import { InferenceFailed, InferenceUnavailable } from '../inference';
import { stopSignal } from '../sessions';
import { isDestinationApproved, ModelRegistry } from './registry';
import { checkHostTools, runToolLoop, type ToolLoopOptions, type ToolLoopResult } from './tool-loop';
import { DestinationNotApprovedError, ExternalNotAllowedError, ProviderFailedError, ProviderUnavailableError, type UnifiedModelRequest, type UnifiedModelResult } from './types';

type ModelSettings = Pick<Settings, 'models'>;

/** Is this error a retryable/fallback-eligible provider failure (not a user cancel or consent error)? */
export function isFallbackEligibleError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (err instanceof DestinationNotApprovedError || err instanceof ExternalNotAllowedError) return false;
  return err instanceof InferenceUnavailable || err instanceof InferenceFailed || err instanceof ProviderUnavailableError || err instanceof ProviderFailedError;
}

export class ModelRuntime {
  readonly registry: ModelRegistry;
  private readonly shutdown = new AbortController();

  constructor(registry: ModelRegistry) {
    this.registry = registry;
  }

  static fromConfig(config: Config): ModelRuntime {
    return new ModelRuntime(ModelRegistry.fromConfig(config));
  }

  /** Resolve DNS locality for all registered hostname-based providers at startup. */
  async init(): Promise<void> {
    await this.registry.init();
  }

  /** Check whether `providerId` is registered, fits `task`, and is approved for `privacy` data. */
  assertAuthorized(providerId: string, task: TaskKind, settings: ModelSettings): void {
    const provider = this.registry.get(providerId);
    if (!provider) throw new ProviderUnavailableError(`Model provider "${providerId}" is not configured on this server.`);
    const def = TASKS[task];
    // The task's own opt-in first, then what the provider can do, then its destination: all must hold.
    const choice = settings.models.tasks[task];
    if (needsExternalOptIn(provider.meta, task, choice)) throw new ExternalNotAllowedError(def.label, provider.meta);
    if (!providerFitsTask(provider.meta, task, choice)) {
      throw new ProviderFailedError(`Provider "${provider.meta.label}" does not meet the requirements for ${def.label.toLowerCase()}.`);
    }
    if (def.privacy === 'personal' && !isDestinationApproved(provider.meta, settings)) {
      throw new DestinationNotApprovedError(provider.meta.destination, provider.meta.label);
    }
  }

  /**
   * Execute one model call through the registered provider, enforcing policy and composing signals.
   * `settings` may be a function: it is asked at the last moment before the call, so consent taken back
   * meanwhile counts.
   */
  async run(req: UnifiedModelRequest, settings: ModelSettings | (() => ModelSettings)): Promise<UnifiedModelResult> {
    const target = this.registry.get(req.providerId);
    if (target?.resolveLocality) await target.resolveLocality();
    this.assertAuthorized(req.providerId, req.task, typeof settings === 'function' ? settings() : settings);
    const provider = target!;
    // Derive driver privacy strictly from the task definition so a caller flag can never disagree with authorization.
    const privacy = TASKS[req.task].privacy;
    const signals = [this.shutdown.signal, stopSignal(req.signal, req.transcript)].filter((s): s is AbortSignal => Boolean(s));
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    if (signal?.aborted) throw new Error('Cancelled');
    return provider.run({ ...req, privacy, signal });
  }

  /**
   * Run a task with the app's own tools, step by step (tool-loop.ts), on any provider that answers in a
   * schema (`capabilities.hostTools`). Only for a task that says it uses them (`TaskDef.hostTools`): such
   * a task sees the owner's data, so every step is checked against the consent there is when it is sent.
   */
  async runWithTools(
    req: Omit<UnifiedModelRequest, 'tools' | 'privacy'>,
    opts: ToolLoopOptions & {
      /** The settings now: asked before every step. */
      settings: () => ModelSettings;
      /** Throws when the run may no longer go on (the task given to another provider since, a fallback cleared): asked before every step too. */
      stillAllowed?: (() => void) | undefined;
    },
  ): Promise<ToolLoopResult> {
    const def = TASKS[req.task];
    if (!def.hostTools || def.privacy !== 'personal') throw new ProviderFailedError(`${def.label} does not run with the app's own tools.`);
    checkHostTools(opts.tools, req.task);
    const provider = this.registry.get(req.providerId);
    if (provider && !canUseHostTools(provider.meta)) throw new ProviderFailedError(`Provider "${provider.meta.label}" cannot run the app's own tools: it does not answer in a schema.`);
    return runToolLoop(
      { ...req, privacy: def.privacy },
      opts,
      (step) =>
        this.run(step, () => {
          opts.stillAllowed?.();
          return opts.settings();
        }),
      this.shutdown.signal,
    );
  }

  /**
   * Why a task cannot start with the provider Settings → Models gives it, or null when it can: said
   * before anything runs. An outside provider picked for a task that is local by default, and not
   * allowed for it, is named rather than quietly replaced by the local one.
   */
  whyNot(task: TaskKind, settings: ModelSettings): { message: string; status: 403 | 503 } | null {
    const picked = settings.models.tasks[task]?.engine;
    const pickedMeta = picked ? this.registry.get(picked)?.meta : undefined;
    const id = pickedMeta && needsExternalOptIn(pickedMeta, task, settings.models.tasks[task]) ? pickedMeta.id : resolveTask(task, settings.models.tasks, this.registry.cachedSummaries()).engine;
    const provider = this.registry.get(id);
    if (!provider?.configured()) {
      return { status: 503, message: `${TASKS[task].label}: ${id === 'inference' ? 'it runs on the local model service, which is not set up here (INFERENCE_BASE_URL and INFERENCE_API_KEY in .env)' : `${provider?.meta.label ?? id} is not set up here`}.` };
    }
    try {
      this.assertAuthorized(id, task, settings);
      return null;
    } catch (err) {
      return { status: 403, message: (err as Error).message };
    }
  }

  async close(): Promise<void> {
    if (!this.shutdown.signal.aborted) this.shutdown.abort(new Error('Server shutting down'));
    await this.registry.close();
  }
}
