// Phase 2 tests: ModelRegistry, ModelRuntime, destination consent enforcement, same-destination
// swap, HTTP route authorization (including agent token reprocess), localOnly validation,
// attempt-level job budget gating, and ImportService extraction via a custom provider.

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { hashPassword } from '../src/server/auth';
import { loadConfig } from '../src/server/config';
import { isDestinationApproved, ModelRegistry } from '../src/server/models/registry';
import { isFallbackEligibleError, ModelRuntime } from '../src/server/models/runtime';
import { DestinationNotApprovedError, ProviderFailedError, ProviderUnavailableError, type ModelProvider, type UnifiedModelRequest, type UnifiedModelResult } from '../src/server/models/types';
import type { ProviderMeta } from '../src/shared/providers';

const CSRF = { 'x-finance-csrf': '1' };

function makeFakeProvider(
  overrides: Partial<ProviderMeta> & {
    available?: boolean;
    configured?: boolean;
    models?: { id: string; label: string; vision?: boolean }[];
    onRun?: (req: UnifiedModelRequest) => Promise<UnifiedModelResult>;
  },
): ModelProvider {
  const meta: ProviderMeta = {
    id: overrides.id ?? 'fake-ext',
    label: overrides.label ?? 'Fake External',
    driver: overrides.driver ?? 'acp',
    locality: overrides.locality ?? 'external',
    destination: overrides.destination ?? 'Google (Antigravity)',
    destinationKey: overrides.destinationKey ?? 'google-antigravity',
    billing: overrides.billing ?? 'subscription',
    capabilities: overrides.capabilities ?? {
      vision: true,
      pdfNative: false,
      structuredOutput: true,
      tools: [],
      hostTools: true,
      streaming: true,
      reasoning: 'effort',
      fileMode: 'inline',
    },
  };
  return {
    meta,
    configured: () => overrides.configured ?? true,
    status: () => Promise.resolve({ available: overrides.available ?? true, detail: overrides.available === false ? 'unavailable' : 'ready' }),
    listModels: () =>
      Promise.resolve(
        (overrides.models ?? [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', vision: true }]).map((m) => ({
          id: m.id,
          label: m.label,
          vision: m.vision ?? true,
          structuredOutput: 'prompt-repair' as const,
          reasoning: meta.capabilities.reasoning,
        })),
      ),
    run: async (req) => {
      if (overrides.onRun) return overrides.onRun(req);
      return {
        engine: meta.id,
        model: req.model,
        text: JSON.stringify({ ok: true }),
        output: { ok: true },
        durationMs: 5,
      };
    },
  };
}

describe('ModelRegistry & ModelRuntime policy enforcement', () => {
  it('enforces per-destination consent for personal tasks while allowing local and public tasks', async () => {
    const ext = makeFakeProvider({
      id: 'antigravity',
      label: 'Antigravity',
      destination: 'Google (Antigravity)',
      destinationKey: 'google-antigravity',
      capabilities: {
        vision: true,
        pdfNative: false,
        structuredOutput: true,
        tools: ['web-search', 'web-fetch'],
        streaming: true,
        reasoning: 'effort',
        fileMode: 'inline',
      },
    });
    const local = makeFakeProvider({
      id: 'local-vllm',
      label: 'Local vLLM',
      driver: 'openai-compat',
      locality: 'local',
      destination: 'this machine',
      destinationKey: 'local',
      billing: 'local',
    });
    const runtime = new ModelRuntime(new ModelRegistry([ext, local]));

    // Local provider is always approved even with empty allowedDestinations.
    expect(isDestinationApproved(local.meta, { models: { allowedDestinations: [], tasks: {} } })).toBe(true);
    expect(() => runtime.assertAuthorized('local-vllm', 'read-document', { models: { allowedDestinations: [], tasks: {} } })).not.toThrow();

    // External non-Anthropic provider is denied when allowedDestinations is omitted or only Anthropic.
    expect(isDestinationApproved(ext.meta, { models: { tasks: {} } })).toBe(false);
    expect(isDestinationApproved(ext.meta, { models: { allowedDestinations: ['Anthropic'], tasks: {} } })).toBe(false);
    await expect(
      runtime.run(
        { providerId: 'antigravity', model: 'gemini-4-neon', task: 'read-document', privacy: 'personal', systemPrompt: 's', prompt: 'p' },
        { models: { allowedDestinations: ['Anthropic'], tasks: {} } },
      ),
    ).rejects.toBeInstanceOf(DestinationNotApprovedError);

    // Public research task does not require personal destination consent (capabilities still checked).
    const pub = await runtime.run(
      { providerId: 'antigravity', model: 'gemini-4-neon', task: 'research', privacy: 'public', systemPrompt: 's', prompt: 'p' },
      { models: { allowedDestinations: [], tasks: {} } },
    );
    expect(pub.engine).toBe('antigravity');

    // Once owner allows Google (Antigravity), personal tasks succeed.
    const allowed = await runtime.run(
      { providerId: 'antigravity', model: 'gemini-4-neon', task: 'read-document', privacy: 'personal', systemPrompt: 's', prompt: 'p' },
      { models: { allowedDestinations: ['Google (Antigravity)'], tasks: {} } },
    );
    expect(allowed.engine).toBe('antigravity');

    // localOnly tasks always reject external providers even if destination is approved.
    expect(() =>
      runtime.assertAuthorized('antigravity', 'suggest-categories', { models: { allowedDestinations: ['Google (Antigravity)'], tasks: {} } }),
    ).toThrow(ProviderFailedError);

    // Unknown provider rejects with ProviderUnavailableError.
    expect(() => runtime.assertAuthorized('missing-provider', 'read-document', { models: { allowedDestinations: [], tasks: {} } })).toThrow(ProviderUnavailableError);

    // DestinationNotApprovedError is never fallback-eligible.
    expect(isFallbackEligibleError(new DestinationNotApprovedError('Google'))).toBe(false);
    expect(isFallbackEligibleError(new ProviderUnavailableError('down'))).toBe(true);
    expect(isFallbackEligibleError(new ProviderFailedError('failed'))).toBe(true);
  });

  it('swaps only within the verified built-in Anthropic pair and never swaps local or cross-destination providers', async () => {
    const cliDown = makeFakeProvider({ id: 'claude-cli', destination: 'Anthropic', destinationKey: 'anthropic', available: false });
    const apiUp = makeFakeProvider({
      id: 'claude-api',
      destination: 'Anthropic',
      destinationKey: 'anthropic',
      available: true,
      models: [
        { id: 'sonnet', label: 'Sonnet', vision: true },
        { id: 'opus', label: 'Opus', vision: true },
      ],
    });
    const agyDown = makeFakeProvider({ id: 'antigravity', destination: 'Google (Antigravity)', destinationKey: 'google-antigravity', available: false });
    const infDown = makeFakeProvider({ id: 'inference', locality: 'local', destination: 'this machine', destinationKey: 'local', available: false });
    const ollamaUp = makeFakeProvider({ id: 'ollama', locality: 'local', destination: 'this machine', destinationKey: 'local', available: true });
    const reg = new ModelRegistry([cliDown, apiUp, agyDown, infDown, ollamaUp]);

    // Same verified vendor pair with matching model: claude-cli -> claude-api
    expect((await reg.resolveSameDestination('claude-cli', 'read-document', 'sonnet'))?.meta.id).toBe('claude-api');
    // Same verified vendor pair with unsupported model: refuses swap
    expect((await reg.resolveSameDestination('claude-cli', 'read-document', 'unsupported-model'))?.meta.id).toBe('claude-cli');
    // Different destination: antigravity stays antigravity (never silently swaps to Anthropic)
    expect((await reg.resolveSameDestination('antigravity', 'read-document'))?.meta.id).toBe('antigravity');
    // Local provider never swaps to another local provider (preserves inference queue wait & model catalog)
    expect((await reg.resolveSameDestination('inference', 'read-document', 'vision-extract'))?.meta.id).toBe('inference');
  });

  it('aborts in-flight runs when runtime.close() is called', async () => {
    let seenAborted = false;
    const slow = makeFakeProvider({
      id: 'slow-local',
      locality: 'local',
      destination: 'this machine',
      destinationKey: 'local',
      onRun: (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => {
            seenAborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    const runtime = new ModelRuntime(new ModelRegistry([slow]));
    const p = runtime.run(
      { providerId: 'slow-local', model: 'm', task: 'read-document', privacy: 'personal', systemPrompt: 's', prompt: 'p' },
      { models: { allowedDestinations: [], tasks: {} } },
    );
    await runtime.close();
    await expect(p).rejects.toThrow('aborted');
    expect(seenAborted).toBe(true);
  });
});

describe('HTTP routes & JobRunner with ModelRuntime', () => {
  let dir: string;
  let closeApp: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'ch-phase2-'));
  });

  /** An upload goes on being read by itself: its last state must reach the disk before the directory goes. */
  async function importsSettled(): Promise<void> {
    const pending = path.join(dir, 'work', 'imports');
    const reading = async (f: string) => ['queued', 'processing'].includes((JSON.parse(await readFile(path.join(pending, f), 'utf8')) as { status?: string }).status ?? '');
    for (let i = 0; i < 400; i++) {
      const files = (await readdir(pending).catch(() => [])).filter((f) => f.endsWith('.json'));
      if (!(await Promise.all(files.map(reading))).includes(true)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  afterEach(async () => {
    await importsSettled();
    await closeApp?.();
    closeApp = undefined;
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('exposes providers on /api/system, presets on /api/ask, enforces localOnly on PUT /api/settings, and blocks unapproved reprocess even for agent tokens', async () => {
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    const instance = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
    const { app, ctx } = instance;
    closeApp = () => instance.close();
    const req = (p: string, init: RequestInit = {}) => app.request(`http://localhost${p}`, { ...init, headers: { host: 'localhost', ...(init.headers ?? {}) } });

    // Register a custom external provider (not in allowedDestinations).
    ctx.models.registry.register(
      makeFakeProvider({
        id: 'antigravity',
        label: 'Antigravity',
        destination: 'Google (Antigravity)',
        destinationKey: 'google-antigravity',
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', vision: true }],
      }),
    );

    // GET /api/system lists providers with personalApproved: false for antigravity.
    const sysRes = await req('/api/system');
    expect(sysRes.status).toBe(200);
    const sys = (await sysRes.json()) as { providers: { id: string; personalApproved: boolean; models: { id: string }[] }[] };
    const agySys = sys.providers.find((p) => p.id === 'antigravity');
    expect(agySys).toBeDefined();
    expect(agySys?.personalApproved).toBe(false);
    expect(agySys?.models.map((m) => m.id)).toContain('gemini-4-neon');

    // GET /api/ask includes dynamic preset marked unavailable until destination approved.
    const askRes = await req('/api/ask');
    expect(askRes.status).toBe(200);
    const askBody = (await askRes.json()) as { models: { id: string; available: boolean; why?: string; destination: string }[] };
    const agyPreset = askBody.models.find((m) => m.id === 'antigravity:gemini-4-neon');
    expect(agyPreset).toBeDefined();
    expect(agyPreset?.available).toBe(false);
    expect(agyPreset?.why).toContain('Google (Antigravity)');

    // PUT /api/settings rejects assigning an external provider to a localOnly task or unknown fallback/override providers.
    const badSettingsRes = await req('/api/settings', {
      method: 'PUT',
      headers: { ...CSRF, 'content-type': 'application/json' },
      body: JSON.stringify({
        models: {
          allowedDestinations: ['Anthropic', 'Google (Antigravity)'],
          tasks: { 'suggest-categories': { engine: 'antigravity', model: 'gemini-4-neon' } },
        },
      }),
    });
    expect(badSettingsRes.status).toBe(400);

    const badFallbackRes = await req('/api/settings', {
      method: 'PUT',
      headers: { ...CSRF, 'content-type': 'application/json' },
      body: JSON.stringify({
        models: {
          allowedDestinations: ['Anthropic'],
          tasks: { 'read-document': { engine: 'inference', fallback: { engine: 'nonexistent-provider' } } },
        },
      }),
    });
    expect(badFallbackRes.status).toBe(400);

    // Upload a tiny valid PNG so we have a pending import to test reprocess authorization.
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const created = await ctx.imports.create({ fileName: 'test.png', bytes: png1x1, origin: 'upload' });
    expect(created.record).toBeDefined();
    const importId = created.record!.id;

    // Mint an `imports`-scoped agent token and try to reprocess using the unapproved external provider.
    const { token } = await ctx.tokens.create({ name: 'test-importer', scopes: ['imports'], days: 7 });

    const deniedRes = await req(`/api/imports/${importId}/reprocess`, {
      method: 'POST',
      headers: { ...CSRF, 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ engine: 'antigravity', model: 'gemini-4-neon', interrupt: true }),
    });
    expect(deniedRes.status).toBe(403);
    const deniedBody = (await deniedRes.json()) as { error: string };
    expect(deniedBody.error).toContain('Google (Antigravity)');

    // Owner approves Google (Antigravity); now Ask preset becomes available.
    const okSettingsRes = await req('/api/settings', {
      method: 'PUT',
      headers: { ...CSRF, 'content-type': 'application/json' },
      body: JSON.stringify({
        models: {
          allowedDestinations: ['Anthropic', 'Google (Antigravity)'],
          tasks: ctx.store.settings.models.tasks,
        },
      }),
    });
    expect(okSettingsRes.status).toBe(200);

    const askRes2 = await req('/api/ask');
    const askBody2 = (await askRes2.json()) as { models: { id: string; available: boolean }[] };
    expect(askBody2.models.find((m) => m.id === 'antigravity:gemini-4-neon')?.available).toBe(true);
  });

  it('does not hold back free local background jobs when external daily budget is exhausted', async () => {
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    const instance = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
    const { ctx } = instance;
    closeApp = () => instance.close();

    // Set daily background budget to $0 (so budget().open === false), enable agents + labelImports.
    await ctx.store.setSettings({
      ...ctx.store.settings,
      agents: { ...ctx.store.settings.agents, enabled: true, labelImports: true, backgroundBudgetPerDayUsd: 0 },
    });
    const runner = ctx.runner!;
    expect(runner.budget().open).toBe(false);

    // Queue a billable background job (monthly-review on claude-cli) -> held back by budget.
    const billable = runner.enqueue({ kind: 'monthly-review', params: { month: '2026-09' }, trigger: 'schedule' });
    expect(billable).toBeDefined();
    expect(runner.nextJob()).toBeUndefined();

    // Queue a free local background job (label-imports on inference) -> NOT held back!
    const freeLocal = runner.enqueue({ kind: 'label-imports', params: { importIds: ['imp_test'] }, trigger: 'post-import' });
    expect(freeLocal).toBeDefined();
    expect(runner.nextJob()?.id).toBe(freeLocal!.id);
  });

  it('refuses unapproved destinations for an authenticated imports-scoped bearer token', async () => {
    const env = { FINANCE_USERNAME: 'owner', FINANCE_PASSWORD_HASH: await hashPassword('correct horse'), FINANCE_SESSION_SECRET: 's'.repeat(40) };
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', ...env });
    config.webDist = path.join(dir, 'no-web');
    const instance = await createApp(config, { version: 'test', env, inbox: false, pauseJobs: true });
    closeApp = () => instance.close();

    instance.ctx.models.registry.register(
      makeFakeProvider({
        id: 'antigravity',
        label: 'Antigravity',
        destination: 'Google (Antigravity)',
        destinationKey: 'google-antigravity',
      }),
    );

    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const created = await instance.ctx.imports.create({ fileName: 'stmt.png', bytes: png1x1, origin: 'upload' });
    const { token } = await instance.ctx.tokens.create({ name: 'importer-bot', scopes: ['imports'], days: 7 });

    const res = await instance.app.request(`http://localhost/api/imports/${created.record!.id}/reprocess`, {
      method: 'POST',
      headers: { host: 'localhost', ...CSRF, 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ engine: 'antigravity', model: 'gemini-4-neon', interrupt: true }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Google (Antigravity)');
  });
});
