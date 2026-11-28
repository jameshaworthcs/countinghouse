// Model provider registry: manages configured providers, cached status/model discovery,
// per-destination owner consent, capability matching, same-destination fallbacks, and Ask presets.

import path from 'node:path';
import type { AskModel, AskModelOptionView } from '../../shared/ask';
import type { ModelDescriptor, ProviderMeta, ProviderStatusView } from '../../shared/providers';
import type { Settings } from '../../shared/schema';
import { providerFitsTask, resolveTask, TASKS, type ProviderSummaryForTask, type TaskKind } from '../../shared/tasks';
import type { Config } from '../config';
import { loadProvidersFile } from './config';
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
}

/**
 * Has the owner approved sending personal financial data to this provider's destination?
 * Local providers are always approved. External providers require explicit presence in
 * `settings.models.allowedDestinations` (matched by destination label or destinationKey).
 * For backwards compatibility with unmigrated in-memory/test settings where `allowedDestinations`
 * is undefined, `'anthropic'` remains allowed; every other external destination is fail-closed.
 */
export function isDestinationApproved(meta: Pick<ProviderMeta, 'locality' | 'destination' | 'destinationKey'>, settings: Pick<Settings, 'models'>): boolean {
  if (meta.locality === 'local') return true;
  const allowed = settings.models.allowedDestinations;
  if (allowed === undefined) return meta.destinationKey === 'anthropic';
  const norm = (s: string) => s.trim().toLowerCase();
  const want = new Set([norm(meta.destination), norm(meta.destinationKey)]);
  return allowed.some((d) => want.has(norm(d)));
}

const STATUS_TTL_MS = 60_000;

export class ModelRegistry {
  private readonly providers = new Map<string, ModelProvider>();
  private statusCache = new Map<string, { at: number; status: ProviderStatus; models: ModelDescriptor[] }>();

  constructor(providers: ModelProvider[] = []) {
    for (const p of providers) this.register(p);
  }

  /** Build the default registry from runtime config plus any declarative FINANCE_PROVIDERS_FILE entries. */
  static fromConfig(config: Config): ModelRegistry {
    const providers: ModelProvider[] = [
      new LocalInferenceProvider(config.inference),
      new ClaudeCliProvider(config.workDir),
      new AnthropicApiProvider({ apiKey: config.anthropicApiKey }),
      AcpProvider.antigravity({ bin: config.agyBin, profileDir: config.agyProfileDir ?? path.join(config.workDir, 'agy-profile') }),
      ...loadProvidersFile(config.providersFile, { dataDir: config.dataDir }),
    ];
    return new ModelRegistry(providers);
  }

  register(provider: ModelProvider): void {
    this.providers.set(provider.meta.id, provider);
    this.statusCache.delete(provider.meta.id);
  }

  get(id: string): ModelProvider | undefined {
    return this.providers.get(id);
  }

  list(): ModelProvider[] {
    return [...this.providers.values()];
  }

  /** Lightweight summaries for pure `resolveTask(..., summaries)` calls. */
  async summaries(opts: { force?: boolean } = {}): Promise<ProviderSummaryForTask[]> {
    const out: ProviderSummaryForTask[] = [];
    for (const p of this.providers.values()) {
      const models = await this.modelsOf(p, opts);
      out.push({ meta: p.meta, models });
    }
    return out;
  }

  private async modelsOf(p: ModelProvider, opts: { force?: boolean } = {}): Promise<ModelDescriptor[]> {
    const cached = this.statusCache.get(p.meta.id);
    if (cached && !opts.force && Date.now() - cached.at < STATUS_TTL_MS) return cached.models;
    try {
      return await p.listModels(opts);
    } catch {
      return [];
    }
  }

  async statusOf(id: string, opts: { force?: boolean } = {}): Promise<ProviderStatus> {
    const p = this.providers.get(id);
    if (!p) return { available: false, detail: `Provider "${id}" is not configured.` };
    const cached = this.statusCache.get(id);
    if (cached && !opts.force && Date.now() - cached.at < STATUS_TTL_MS) return cached.status;
    const [status, models] = await Promise.all([p.status(opts), p.listModels(opts).catch(() => [] as ModelDescriptor[])]);
    this.statusCache.set(id, { at: Date.now(), status, models });
    return status;
  }

  async listStatuses(settings: Pick<Settings, 'models'>, opts: { force?: boolean } = {}): Promise<ProviderStatusView[]> {
    return Promise.all(
      this.list().map(async (p) => {
        const status = await this.statusOf(p.meta.id, opts);
        const cached = this.statusCache.get(p.meta.id);
        const models = cached?.models ?? (await p.listModels(opts).catch(() => []));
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

  /** True when any local provider is configured and capable of running `task`. */
  hasLocalProviderFor(task: TaskKind): boolean {
    return this.list().some((p) => p.meta.locality === 'local' && p.configured() && providerFitsTask(p.meta, task));
  }

  /**
   * If `requestedId` is currently unavailable, find another available provider that shares the
   * **exact same destinationKey** (e.g. claude-cli <-> claude-api) and fits the task. Never swaps
   * silently across different destinations.
   */
  async resolveSameDestination(requestedId: string, task: TaskKind): Promise<ModelProvider | undefined> {
    const requested = this.get(requestedId);
    if (!requested) return undefined;
    const st = await this.statusOf(requestedId);
    if (st.available) return requested;
    for (const p of this.list()) {
      if (p.meta.id === requestedId) continue;
      if (p.meta.destinationKey !== requested.meta.destinationKey) continue;
      if (!providerFitsTask(p.meta, task)) continue;
      if ((await this.statusOf(p.meta.id)).available) return p;
    }
    return requested;
  }

  /**
   * Build the dynamic model preset list for Ask from all registered providers that fit `TASKS.ask`.
   * Preserves legacy preset IDs (`local-thinking`, `local-quick`, `claude-sonnet`, `claude-opus`)
   * and appends presets for any additional providers (e.g. `antigravity:gemini-4-neon`).
   */
  async askPresets(settings: Pick<Settings, 'models'>, opts: { force?: boolean } = {}): Promise<AskPreset[]> {
    const statuses = await this.listStatuses(settings, opts);
    const out: AskPreset[] = [];
    for (const s of statuses) {
      if (!providerFitsTask(s, 'ask')) continue;
      const approved = s.personalApproved;
      const blockedWhy = !approved ? `Allow sending personal data to ${s.destination} in Settings → Models.` : undefined;
      if (s.id === 'inference') {
        const localConfigured = this.get('inference')?.configured() ?? false;
        const why = localConfigured ? undefined : 'The local model service is not set up here.';
        out.push(
          { id: 'local-thinking', label: 'Local model, thinking (slower, better)', engine: 'inference', model: 'fast-chat', thinking: true, locality: 'local', destination: s.destination, available: localConfigured, ...(why ? { why } : {}) },
          { id: 'local-quick', label: 'Local model, no thinking (quicker)', engine: 'inference', model: 'fast-chat', thinking: false, locality: 'local', destination: s.destination, available: localConfigured, ...(why ? { why } : {}) },
        );
        continue;
      }
      if (s.id === 'claude-cli') {
        const available = s.available && approved;
        const why = !s.available ? 'The claude CLI is not installed or not logged in here.' : blockedWhy;
        out.push(
          { id: 'claude-sonnet', label: `Claude Sonnet (sends what it looks up to ${s.destination})`, engine: 'claude-cli', model: 'sonnet', effort: 'high', locality: 'external', destination: s.destination, available, ...(why ? { why } : {}) },
          { id: 'claude-opus', label: `Claude Opus (sends what it looks up to ${s.destination})`, engine: 'claude-cli', model: 'opus', effort: 'high', locality: 'external', destination: s.destination, available, ...(why ? { why } : {}) },
        );
        continue;
      }
      // Any other registered provider (claude-api when configured, antigravity, openai-compat, etc.):
      // skip claude-api if claude-cli is already available so Ask doesn't clutter the picker unless configured.
      if (s.id === 'claude-api' && !this.get('claude-api')?.configured()) continue;
      const available = s.available && approved;
      const why = !s.available ? s.detail : blockedWhy;
      const picks = s.models.slice(0, 6);
      for (const m of picks) {
        out.push({
          id: `${s.id}:${m.id}`,
          label: s.locality === 'local' ? `${s.label} — ${m.label}` : `${s.label} — ${m.label} (sends to ${s.destination})`,
          engine: s.id,
          model: m.id,
          ...(s.capabilities.reasoning === 'effort' ? { effort: 'high' } : {}),
          ...(s.capabilities.reasoning === 'toggle' ? { thinking: true } : {}),
          locality: s.locality,
          destination: s.destination,
          available,
          ...(why ? { why } : {}),
        });
      }
    }
    return out;
  }

  /** Resolve Settings → Models' Ask choice to an AskPreset id. */
  async defaultAskPresetId(settings: Pick<Settings, 'models'>): Promise<string> {
    const summaries = await this.summaries();
    const c = resolveTask('ask', settings.models.tasks, summaries);
    if (c.engine === 'inference') return c.thinking ? 'local-thinking' : 'local-quick';
    if (c.engine === 'claude-cli') return c.model === 'opus' ? 'claude-opus' : 'claude-sonnet';
    const presets = await this.askPresets(settings);
    const exact = presets.find((p) => p.engine === c.engine && p.model === c.model);
    if (exact) return exact.id;
    const byEngine = presets.find((p) => p.engine === c.engine);
    if (byEngine) return byEngine.id;
    return presets[0]?.id ?? 'local-thinking';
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
    }));
  }

  async close(): Promise<void> {
    await Promise.all(this.list().map((p) => (p.close ? p.close().catch(() => undefined) : Promise.resolve())));
  }
}

export { TASKS };
