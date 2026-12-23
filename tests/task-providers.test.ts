// Thinking, fallback and what a session records come from what a provider declares
// (`ProviderMeta.capabilities`, `locality`), not from its being the built-in local service; personal
// data still goes nowhere its destination is not approved (docs/ARCHITECTURE.md, "Models per task").

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runModel, sessionEngine, type ModelRunOptions } from '../src/server/agents/run-model';
import { createApp } from '../src/server/app';
import { AskService } from '../src/server/ask';
import { loadConfig } from '../src/server/config';
import { ModelRegistry } from '../src/server/models/registry';
import { ModelRuntime } from '../src/server/models/runtime';
import { ProviderFailedError, type ModelProvider, type UnifiedModelRequest } from '../src/server/models/types';
import type { ProviderCapabilities, ProviderMeta, ReasoningMode } from '../src/shared/providers';
import { choiceName, fallbackTargetFor, reasoningOf, resolveTask, type ProviderSummaryForTask, type TaskChoiceInput } from '../src/shared/tasks';

const meta = (id: string, o: { locality?: 'local' | 'external'; reasoning?: ReasoningMode; destination?: string; destinationKey?: string } & Partial<ProviderCapabilities> = {}): ProviderMeta => {
  const { locality = 'local', reasoning = 'toggle', destination = id, destinationKey = id, ...capabilities } = o;
  return { id, label: id, driver: 'openai-compat', locality, destination, destinationKey, billing: locality === 'local' ? 'local' : 'metered', capabilities: { vision: true, pdfNative: false, structuredOutput: true, tools: [], streaming: true, reasoning, fileMode: 'inline', ...capabilities } };
};
const box = meta('my-box');
const cloud = meta('example-cloud', { locality: 'external', reasoning: 'effort' });
const plain = meta('plain-box', { reasoning: 'none' });
const blind = meta('text-only', { vision: false });
const claude = meta('claude-cli', { locality: 'external', reasoning: 'effort', destination: 'Anthropic', destinationKey: 'anthropic', tools: ['scratch-read', 'scratch-search', 'web-search', 'web-fetch'] });
const inference = meta('inference');
const all: ProviderSummaryForTask[] = [inference, claude, box, cloud, plain, blind].map((m) => ({ meta: m, models: [{ id: 'm1', label: 'Model one' }] }));
const ask = (o: TaskChoiceInput, providers = all) => resolveTask('ask', { ask: o }, providers);

describe('thinking', () => {
  it('is kept for any provider whose reasoning is a switch, at the task’s own default until chosen', () => {
    expect(ask({ engine: 'my-box', model: 'm1', thinking: true })).toMatchObject({ engine: 'my-box', thinking: true });
    expect(ask({ engine: 'my-box', model: 'm1', thinking: false }).thinking).toBe(false);
    expect(ask({ engine: 'my-box', model: 'm1' }).thinking).toBe(true);
    expect(resolveTask('label-imports', { 'label-imports': { engine: 'my-box', model: 'm1' } }, all).thinking).toBe(false);
  });

  it('is off for one with an effort, or no reasoning control, whatever was stored', () => {
    expect(ask({ engine: 'example-cloud', model: 'm1', thinking: true }).thinking).toBe(false);
    expect(ask({ engine: 'plain-box', model: 'm1', thinking: true }).thinking).toBe(false);
    expect(ask({ engine: 'claude-cli', thinking: true }).thinking).toBe(false);
  });

  it('the built-in engines are known without their providers; nothing is assumed of another', () => {
    expect([reasoningOf('inference'), reasoningOf('claude-cli'), reasoningOf('claude-api'), reasoningOf('my-box'), reasoningOf('ocr')]).toEqual(['toggle', 'effort', 'effort', 'none', 'none']);
    expect(resolveTask('ask')).toMatchObject({ engine: 'inference', thinking: true });
  });

  it('is in the session and the model’s name, as the provider controls it', () => {
    const on = ask({ engine: 'my-box', model: 'm1' });
    expect(sessionEngine(on, ['Read'], box)).toEqual({ engine: 'my-box', model: 'm1', thinking: true, tools: [] });
    expect(sessionEngine(ask({ engine: 'example-cloud', model: 'm1', effort: 'low' }), [], cloud)).toEqual({ engine: 'example-cloud', model: 'm1', effort: 'low', tools: [] });
    expect(sessionEngine(ask({ engine: 'plain-box', model: 'm1' }), [], plain)).toEqual({ engine: 'plain-box', model: 'm1', tools: [] });
    expect(sessionEngine(resolveTask('research'), ['WebSearch', 'WebFetch'], claude)).toEqual({ engine: 'claude-cli', model: 'opus', effort: 'high', tools: ['WebSearch', 'WebFetch'] });
    expect(choiceName(on)).toBe('m1, thinking');
  });
});

describe('fallback', () => {
  it('is any other provider that can do the task, for any provider that runs it', () => {
    expect(ask({ engine: 'my-box', model: 'm1', fallback: { engine: 'example-cloud', model: 'm1' } }).fallback).toBe(true);
    expect(ask({ engine: 'example-cloud', model: 'm1', fallback: { engine: 'my-box', model: 'm1' } }).fallback).toBe(true);
    expect(ask({ engine: 'claude-cli', fallback: { engine: 'inference' } }).fallback).toBe(true);
    expect(ask({ engine: 'inference', fallback: { engine: 'my-box' } }).fallback).toBe(true);
  });

  it('is never itself, one that cannot do the task, one not configured, or for a task kept on this machine', () => {
    expect(ask({ engine: 'my-box', model: 'm1', fallback: { engine: 'my-box' } }).fallback).toBe(false);
    expect(ask({ engine: 'my-box', model: 'm1', fallback: { engine: 'gone' } }).fallback).toBe(false);
    expect(resolveTask('read-document', { 'read-document': { engine: 'my-box', model: 'm1', fallback: { engine: 'text-only' } } }, all).fallback).toBe(false);
    expect(resolveTask('suggest-categories', { 'suggest-categories': { engine: 'my-box', model: 'm1', fallback: { engine: 'claude-cli' } } }, all).fallback).toBe(false);
    expect(resolveTask('read-document', { 'read-document': { engine: 'ocr', fallback: { engine: 'claude-cli' } } }, all).fallback).toBe(false);
  });

  it('the older yes means Claude for a local model only: it never adds Anthropic to another outside provider', () => {
    expect(fallbackTargetFor('ask', 'my-box', { fallback: true }, all)).toMatchObject({ engine: 'claude-cli' });
    expect(fallbackTargetFor('ask', 'example-cloud', { fallback: true }, all)).toBeNull();
    expect(fallbackTargetFor('ask', 'claude-cli', { fallback: true }, all)).toBeNull();
  });

  it('another model reads a provider’s documents only where the built-in local model would', () => {
    expect(resolveTask('read-document', {}, all).claudeFor).toEqual(['ns-and-i']);
    expect(resolveTask('read-document', { 'read-document': { engine: 'my-box', model: 'm1' } }, all).claudeFor).toEqual([]);
  });
});

describe('running one', () => {
  const provider = (m: ProviderMeta, seen: UnifiedModelRequest[], fail = false): ModelProvider => ({
    meta: m,
    configured: () => true,
    status: () => Promise.resolve({ available: true, detail: 'ready' }),
    listModels: () => Promise.resolve([{ id: 'm1', label: 'Model one' }]),
    run: (req) => {
      seen.push(req);
      return fail ? Promise.reject(new ProviderFailedError('It could not.')) : Promise.resolve({ engine: m.id, model: req.model, text: '{}', output: { ok: true }, durationMs: 1 });
    },
  });
  const run = (fallback: string, allowed: string[], seen: UnifiedModelRequest[], sessions: unknown[] = []) => {
    const models = new ModelRuntime(new ModelRegistry([provider(box, seen, true), provider(cloud, seen), provider(plain, seen)]));
    const tasks = { 'label-imports': { engine: 'my-box', model: 'm1', thinking: true, fallback: { engine: fallback, model: 'm1', effort: 'low' as const } } };
    const settings = { models: { tasks, allowedDestinations: allowed } } as ModelRunOptions['settings'];
    const session: ModelRunOptions['session'] = (s) => {
      sessions.push(s);
      return undefined as never;
    };
    return runModel({ task: 'label-imports', choice: resolveTask('label-imports', tasks, models.registry.cachedSummaries()), models, settings, cwd: os.tmpdir(), prompt: 'Imports', systemPrompt: 'Name them.', schema: { type: 'object' }, tools: ['Read'], timeoutMs: 1000, session });
  };

  it('thinks on a provider of your own, and falls back across providers once its destination is approved', async () => {
    const seen: UnifiedModelRequest[] = [];
    const sessions: unknown[] = [];
    const r = await run('example-cloud', ['example-cloud'], seen, sessions);
    expect(r).toMatchObject({ engine: 'example-cloud', fellBack: 'It could not.' });
    expect(seen.map((x) => [x.providerId, x.thinking, x.tools])).toEqual([['my-box', true, []], ['example-cloud', false, []]]);
    expect(sessions).toEqual([
      { engine: 'my-box', model: 'm1', thinking: true, tools: [] },
      { engine: 'example-cloud', model: 'm1', effort: 'low', tools: [], fallbackReason: 'It could not.' },
    ]);
  });

  it('sends nothing to a fallback whose destination is not approved: the first failure stands', async () => {
    const seen: UnifiedModelRequest[] = [];
    await expect(run('example-cloud', ['Anthropic'], seen)).rejects.toThrow('It could not.');
    await expect(run('example-cloud', [], seen)).rejects.toThrow('It could not.');
    expect(seen.map((x) => x.providerId)).toEqual(['my-box', 'my-box']);
  });

  it('needs no approval for one on this machine', async () => {
    const seen: UnifiedModelRequest[] = [];
    expect(await run('plain-box', [], seen)).toMatchObject({ engine: 'plain-box' });
  });
});

describe('a provider that is down', () => {
  it('gives way to its fallback for a question, not only the built-in local service', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-fallback-'));
    const app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    try {
      const { store, analytics, config, sessions } = app.ctx;
      const seen: string[] = [];
      const provider = (m: ProviderMeta, available: boolean): ModelProvider => ({
        meta: m,
        configured: () => true,
        status: () => Promise.resolve({ available, detail: available ? 'ready' : 'down' }),
        listModels: () => Promise.resolve([{ id: 'm1', label: 'Model one' }]),
        run: (req) => {
          seen.push(m.id);
          const output = { step: 'answer', why: 'Done', tool: null, args: null, answer: 'Nothing is recorded.', figures: [], confidence: 'high', caveats: [], cannotAnswer: true };
          return Promise.resolve({ engine: m.id, model: req.model, text: JSON.stringify(output), output, durationMs: 1 });
        },
      });
      const models = new ModelRuntime(new ModelRegistry([provider(cloud, false), provider(box, true)]));
      await store.setSettings({ ...store.settings, models: { allowedDestinations: ['example-cloud'], tasks: { ask: { engine: 'example-cloud', model: 'm1', fallback: { engine: 'my-box', model: 'm1', thinking: true } } } } });
      const asks = new AskService(store, analytics, config, sessions, undefined, models);
      await asks.init({ sweep: false });
      const c = await asks.start({ question: 'What is recorded?' });
      for (let i = 0; i < 200 && ['queued', 'running'].includes(asks.get(c.id)!.turns[0]!.status); i++) await new Promise((r) => setTimeout(r, 20));
      expect(asks.get(c.id)!.turns[0]).toMatchObject({ status: 'answered', fellBack: 'example-cloud is not available here: ask another model instead.' });
      expect(seen).toEqual(['my-box']);
      const made = asks.get(c.id)!.turns[0]!.sessions.map((id) => sessions.list().find((s) => s.id === id));
      expect(made.at(-1)).toMatchObject({ engine: 'my-box', thinking: true });
      asks.stop();
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
