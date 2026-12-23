// Model provider registry: manages configured providers, cached status/model discovery,
// per-destination owner consent, capability matching, safe same-destination swaps, and Ask presets.

import path from 'node:path';
import { ASK_PROMPT_VERSION, type AskModel, type AskModelOptionView } from '../../shared/ask';
import { NOT_TESTED, readiness } from '../../shared/eval-gates';
import type { ModelDescriptor, ProviderMeta, ProviderStatusView } from '../../shared/providers';
import type { Settings } from '../../shared/schema';
import { modelFits, providerFitsTask, resolveTask, TASKS, type ProviderSummaryForTask, type TaskKind } from '../../shared/tasks';
import type { Config } from '../config';
import { isInsideCanonical, loadProvidersFile } from './config';
import { AcpProvider } from './drivers/acp';
import { AnthropicApiProvider } from './drivers/anthropic';
import { ClaudeCliProvider } from './drivers/claude-cli';
import { LocalInferenceProvider } from './drivers/inference';
import type { ModelProvider, ProviderStatus } from './types';

export interface AskPreset extends AskModel {
  label: string;
  locality: 'local' | 'external';
  destination: string;
  available: boolean;
  why?: string;
  /** Whether it has passed Ask's evaluation, in words (src/shared/eval-gates.ts). */
  readiness: string;
}

/** Built-in destination labels that map to canonical built-in destinationKeys (for readability & v12 compat). */
const BUILTIN_DEST_ALIASES: Record<string, string[]> = {
  anthropic: ['anthropic'],
  'google-antigravity': ['google-antigravity', 'google (antigravity)'],
};

/**
 * Has the owner approved sending personal financial data to this provider's destination?
 * Local providers are always approved. External providers require explicit presence in
 * `settings.models.allowedDestinations`, matched by canonical `destinationKey` (e.g.
 * `origin:api.openai.com`, `anthropic`, `google-antigravity`) — plus human labels ONLY for the
 * two built-in external destinations so declarative labels can never inherit another endpoint's
 * approval.
 * For backwards compatibility with unmigrated in-memory/test settings where `allowedDestinations`
 * is undefined, `'anthropic'` remains allowed; every other external destination is fail-closed.
 */
export function isDestinationApproved(meta: Pick<ProviderMeta, 'locality' | 'destination' | 'destinationKey'>, settings: Pick<Settings, 'models'>): boolean {
  if (meta.locality === 'local') return true;
  const allowed = settings.models.allowedDestinations;
  if (allowed === undefined) return meta.destinationKey === 'anthropic';
  const norm = (s: string) => s.trim().toLowerCase();
  const key = norm(meta.destinationKey);
  const accepted = new Set([key, ...(BUILTIN_DEST_ALIASES[key] ?? [])]);
  return allowed.some((d) => accepted.has(norm(d)));
}

/** Verified built-in vendor pair allowed to substitute for one another when one transport is unavailable. */
const VERIFIED_SWAP_PAIRS = new Map<string, string[]>([
  ['claude-cli', ['claude-api']],
  ['claude-api', ['claude-cli']],
]);

const STATUS_TTL_MS = 60_000;

export class ModelRegistry {
  private readonly providers = new Map<string, ModelProvider>();
  private readonly statusCache = new Map<string, { at: number; status: ProviderStatus; models: ModelDescriptor[] }>();
  private readonly statusInFlight = new Map<string, Promise<ProviderStatus>>();

  constructor(providers: ModelProvider[] = []) {
    for (const p of providers) this.register(p);
  }

  /** Build the default registry from runtime config plus any declarative FINANCE_PROVIDERS_FILE entries. */
  static fromConfig(config: Config): ModelRegistry {
    const agyProfileDir = config.agyProfileDir ?? path.join(config.workDir, 'agy-profile');
    if (config.dataDir && isInsideCanonical(agyProfileDir, config.dataDir)) {
      throw new Error(`FINANCE_AGY_PROFILE_DIR (${agyProfileDir}) must live outside FINANCE_DATA_DIR.`);
    }
    const providers: ModelProvider[] = [
      new LocalInferenceProvider(config.inference),
      new ClaudeCliProvider(config.workDir),
      new AnthropicApiProvider({ apiKey: config.anthropicApiKey }),
      AcpProvider.antigravity({ bin: config.agyBin, profileDir: agyProfileDir }),
      ...loadProvidersFile(config.providersFile, { dataDir: config.dataDir }),
    ];
    return new ModelRegistry(providers);
  }

  register(provider: ModelProvider): void {
    this.providers.set(provider.meta.id, provider);
    this.statusCache.delete(provider.meta.id);
    this.statusInFlight.delete(provider.meta.id);
  }

  /** Resolve DNS locality for all hostname-based providers (called at server startup). */
  async init(): Promise<void> {
    await Promise.all(this.list().map((p) => (p.resolveLocality ? p.resolveLocality().catch(() => undefined) : Promise.resolve())));
  }

  get(id: string): ModelProvider | undefined {
    return this.providers.get(id);
  }

  list(): ModelProvider[] {
    return [...this.providers.values()];
  }

  /** Synchronous cached summaries (zero network/subprocess probes) for hot routing & scheduling paths. */
  cachedSummaries(): ProviderSummaryForTask[] {
    return this.list().map((p) => ({
      meta: p.meta,
      models: this.statusCache.get(p.meta.id)?.models ?? [],
    }));
  }

  /** Provider summaries for `resolveTask(..., summaries)` using cached discovery (never blocks local work on unrelated probes). */
  async summaries(opts: { force?: boolean } = {}): Promise<ProviderSummaryForTask[]> {
    if (!opts.force) {
      return Promise.all(
        this.list().map(async (p) => {
          const cached = this.statusCache.get(p.meta.id);
          if (cached && Date.now() - cached.at < STATUS_TTL_MS) return { meta: p.meta, models: cached.models };
          // Only trigger fast in-process model listing when already cached or non-ACP; ACP populates on status().
          const models = p.meta.driver === 'acp' ? [] : await p.listModels().catch(() => [] as ModelDescriptor[]);
          return { meta: p.meta, models };
        }),
      );
    }
    return Promise.all(
      this.list().map(async (p) => {
        await this.statusOf(p.meta.id, { force: true });
        return { meta: p.meta, models: this.statusCache.get(p.meta.id)?.models ?? [] };
      }),
    );
  }

  async statusOf(id: string, opts: { force?: boolean } = {}): Promise<ProviderStatus> {
    const p = this.providers.get(id);
    if (!p) return { available: false, detail: `Provider "${id}" is not configured.` };
    const cached = this.statusCache.get(id);
    if (cached && !opts.force && Date.now() - cached.at < STATUS_TTL_MS) return cached.status;
    const inflight = this.statusInFlight.get(id);
    if (inflight && !opts.force) return inflight;

    const work = (async () => {
      // Run status first (for ACP/OpenAI this populates discovered models in one probe), then read listModels.
      const status = await p.status(opts);
      const models = await p.listModels().catch(() => [] as ModelDescriptor[]);
      this.statusCache.set(id, { at: Date.now(), status, models });
      return status;
    })().finally(() => {
      if (this.statusInFlight.get(id) === work) this.statusInFlight.delete(id);
    });
    this.statusInFlight.set(id, work);
    return work;
  }

  async listStatuses(settings: Pick<Settings, 'models'>, opts: { force?: boolean } = {}): Promise<ProviderStatusView[]> {
    return Promise.all(
      this.list().map(async (p) => {
        const status = await this.statusOf(p.meta.id, opts);
        const cached = this.statusCache.get(p.meta.id);
        const models = cached?.models ?? [];
        return {
          ...p.meta,
          available: status.available,
          detail: status.detail,
          personalApproved: isDestinationApproved(p.meta, settings),
          models,
          ...(status.health ? { health: status.health } : {}),
        };
      }),
    );
  }

  /**
   * When `requestedId` is unavailable, substitute ONLY within verified built-in vendor pairs
   * (`claude-cli` <-> `claude-api`) that share the exact same destinationKey and support the
   * requested model. Never swaps local providers (preserving `inference`'s queue wait) and never
   * swaps across declarative endpoints.
   */
  async resolveSameDestination(requestedId: string, task: TaskKind, model?: string): Promise<ModelProvider | undefined> {
    const requested = this.get(requestedId);
    if (!requested) return undefined;
    if (requested.meta.locality === 'local') return requested;
    const st = await this.statusOf(requestedId);
    if (st.available) return requested;
    const candidates = VERIFIED_SWAP_PAIRS.get(requestedId) ?? [];
    for (const candidateId of candidates) {
      const p = this.get(candidateId);
      if (!p) continue;
      if (p.meta.destinationKey !== requested.meta.destinationKey) continue;
      if (!providerFitsTask(p.meta, task)) continue;
      if (model) {
        const targetModels = await p.listModels().catch(() => [] as ModelDescriptor[]);
        if (!modelFits(task, p.meta.id, model, targetModels)) continue;
        if (targetModels.length && !targetModels.some((m) => m.id === model) && !(p.meta.destinationKey === 'anthropic' && /^claude-/i.test(model))) {
          continue;
        }
      }
      if ((await this.statusOf(p.meta.id)).available) return p;
    }
    return requested;
  }

  /**
   * Build the dynamic model preset list for Ask from all registered providers that fit `TASKS.ask`.
   * Preserves legacy preset IDs (`local-thinking`, `local-quick`, `claude-sonnet`, `claude-opus`),
   * appends presets for any additional providers, and always includes the saved `ask` task model
   * with its configured effort/thinking so Settings -> Models is never silently overridden.
   */
  async askPresets(settings: Pick<Settings, 'models'>, opts: { force?: boolean } = {}): Promise<AskPreset[]> {
    const statuses = await this.listStatuses(settings, opts);
    const savedAsk = settings.models.tasks.ask;
    const out: AskPreset[] = [];
    const add = (...presets: Omit<AskPreset, 'readiness'>[]) => out.push(...presets.map((p) => ({ ...p, readiness: readiness('ask', p, ASK_PROMPT_VERSION).label })));
    for (const s of statuses) {
      if (!providerFitsTask(s, 'ask')) continue;
      const approved = s.personalApproved;
      const blockedWhy = !approved ? `Allow sending personal data to ${s.destination} in Settings → Models.` : undefined;
      if (s.id === 'inference') {
        const localConfigured = this.get('inference')?.configured() ?? false;
        const available = localConfigured && approved;
        const why = !localConfigured ? 'The local model service is not set up here.' : blockedWhy;
        const destSuffix = s.locality === 'local' ? '' : ` (sends to ${s.destination})`;
        add(
          { id: 'local-thinking', label: `Local model, thinking (slower, better)${destSuffix}`, engine: 'inference', model: 'fast-chat', thinking: true, locality: s.locality, destination: s.destination, available, ...(why ? { why } : {}) },
          { id: 'local-quick', label: `Local model, no thinking (quicker)${destSuffix}`, engine: 'inference', model: 'fast-chat', thinking: false, locality: s.locality, destination: s.destination, available, ...(why ? { why } : {}) },
        );
        if (savedAsk?.engine === 'inference' && savedAsk.model && savedAsk.model !== 'fast-chat' && modelFits('ask', 'inference', savedAsk.model)) {
          const desc = s.models.find((m) => m.id === savedAsk.model);
          add({
            id: `inference:${savedAsk.model}`,
            label: `${s.label} — ${desc?.label ?? savedAsk.model}${destSuffix}`,
            engine: 'inference',
            model: savedAsk.model,
            thinking: savedAsk.thinking ?? true,
            locality: s.locality,
            destination: s.destination,
            available,
            ...(why ? { why } : {}),
          });
        }
        continue;
      }
      if (s.id === 'claude-cli') {
        const available = s.available && approved;
        const why = !s.available ? 'The claude CLI is not installed or not logged in here.' : blockedWhy;
        const effort = savedAsk?.engine === 'claude-cli' && savedAsk.effort ? savedAsk.effort : 'high';
        add(
          { id: 'claude-sonnet', label: `Claude Sonnet (sends what it looks up to ${s.destination})`, engine: 'claude-cli', model: 'sonnet', effort, locality: 'external', destination: s.destination, available, ...(why ? { why } : {}) },
          { id: 'claude-opus', label: `Claude Opus (sends what it looks up to ${s.destination})`, engine: 'claude-cli', model: 'opus', effort, locality: 'external', destination: s.destination, available, ...(why ? { why } : {}) },
        );
        continue;
      }
      if (s.id === 'claude-api' && !this.get('claude-api')?.configured()) continue;
      const available = s.available && approved;
      const why = !s.available ? s.detail : blockedWhy;
      const picks = [...s.models.slice(0, 6)];
      // Always include the explicitly saved Ask model for this provider even if beyond the first 6.
      if (savedAsk?.engine === s.id && savedAsk.model && !picks.some((m) => m.id === savedAsk.model)) {
        const found = s.models.find((m) => m.id === savedAsk.model);
        picks.push(found ?? { id: savedAsk.model, label: savedAsk.model });
      }
      const savedEffort = savedAsk?.engine === s.id && savedAsk.effort ? savedAsk.effort : 'high';
      const savedThinking = savedAsk?.engine === s.id && savedAsk.thinking !== undefined ? savedAsk.thinking : true;
      for (const m of picks) {
        // A provider you set up yourself says so when its model has not passed the evaluation.
        const untested = readiness('ask', { engine: s.id, model: m.id }, ASK_PROMPT_VERSION).state === 'not-tested' ? NOT_TESTED : '';
        const notes = [s.locality === 'local' ? '' : `sends to ${s.destination}`, untested].filter(Boolean).join('; ');
        add({
          id: `${s.id}:${m.id}`,
          label: `${s.label} — ${m.label}${notes ? ` (${notes})` : ''}`,
          engine: s.id,
          model: m.id,
          ...(s.capabilities.reasoning === 'effort' ? { effort: savedEffort } : {}),
          ...(s.capabilities.reasoning === 'toggle' ? { thinking: savedThinking } : {}),
          locality: s.locality,
          destination: s.destination,
          available,
          ...(why ? { why } : {}),
        });
      }
    }
    return out;
  }

  /** Resolve Settings → Models' Ask choice to its exact AskPreset id without silently changing destinations. */
  async defaultAskPresetId(settings: Pick<Settings, 'models'>): Promise<string> {
    const summaries = await this.summaries();
    const c = resolveTask('ask', settings.models.tasks, summaries);
    if (c.engine === 'inference') {
      if (c.model && c.model !== 'fast-chat') return `inference:${c.model}`;
      return c.thinking ? 'local-thinking' : 'local-quick';
    }
    if (c.engine === 'claude-cli') return c.model === 'opus' ? 'claude-opus' : 'claude-sonnet';
    if (c.model) return `${c.engine}:${c.model}`;
    const presets = await this.askPresets(settings);
    const byEngine = presets.find((p) => p.engine === c.engine);
    return byEngine?.id ?? `${c.engine}:default`;
  }

  toAskOptionViews(presets: AskPreset[]): AskModelOptionView[] {
    return presets.map((p) => ({
      id: p.id,
      label: p.label,
      engine: p.engine,
      locality: p.locality,
      destination: p.destination,
      available: p.available,
      ...(p.why ? { why: p.why } : {}),
      readiness: p.readiness,
    }));
  }

  async close(): Promise<void> {
    await Promise.all(this.list().map((p) => (p.close ? p.close().catch(() => undefined) : Promise.resolve())));
  }
}

export { TASKS };
