// One agent job's model call, routed through ModelRuntime (src/server/models/runtime.ts) on the
// provider Settings → Models gives its task (src/shared/tasks.ts). When the primary provider fails
// in a fallback-eligible way and the task allows a fallback, the fallback provider runs as a
// session of its own.

import os from 'node:os';
import path from 'node:path';
import type { AbstractTool } from '../../shared/providers';
import type { InferenceProvenance, Settings } from '../../shared/schema';
import type { SessionRecord } from '../../shared/sessions';
import { claudeChoice, resolveFallbackTarget, resolveTask, TASKS, type ProviderSummaryForTask, type TaskChoice, type TaskKind } from '../../shared/tasks';
import type { InferenceConfig } from '../inference';
import { ModelRegistry } from '../models/registry';
import { isFallbackEligibleError, ModelRuntime } from '../models/runtime';
import type { SessionLog, TranscriptSink } from '../sessions';
import { type AgentRunResult, type AgentTool } from './claude';

/** Map legacy AgentTool names from JOB_DEFS to provider-agnostic AbstractTool capabilities. */
export function abstractToolsOf(tools: AgentTool[]): AbstractTool[] {
  const out = new Set<AbstractTool>();
  for (const t of tools) {
    if (t === 'Read') out.add('scratch-read');
    else if (t === 'Grep' || t === 'Glob') out.add('scratch-search');
    else if (t === 'WebSearch') out.add('web-search');
    else if (t === 'WebFetch') out.add('web-fetch');
  }
  return [...out];
}

export interface ModelRunOptions {
  task: TaskKind;
  choice: TaskChoice;
  /** Optional explicit ModelRuntime (tests may omit and pass bin/inference directly). */
  models?: ModelRuntime | undefined;
  /** Settings slice for destination consent and fallback target lookup. */
  settings?: Pick<Settings, 'models'> | undefined;
  /** Optional live settings getter so rechecks observe mid-run consent revocations. */
  getSettings?: (() => Pick<Settings, 'models'>) | undefined;
  /** Legacy test option: explicit claude binary path when ModelRuntime is not provided. */
  bin?: string | null;
  inference?: InferenceConfig | undefined;
  cwd: string;
  prompt: string;
  systemPrompt: string;
  schema: Record<string, unknown>;
  tools: AgentTool[];
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** Starts the session each call is recorded in (one per engine tried; fallback names the one it stands in for). */
  session?: ((s: Pick<SessionRecord, 'engine' | 'model' | 'effort' | 'thinking' | 'tools' | 'fallbackOf' | 'fallbackReason'>) => ReturnType<SessionLog['start']>) | undefined;
  /** Tests only. */
  fetch?: typeof fetch;
}

export interface ModelRunResult extends AgentRunResult {
  engine: string;
  agentVersion?: string;
  inference?: InferenceProvenance;
  /** Set when a fallback provider did the work because the primary could not. */
  fellBack?: string;
}

function runtimeFor(opts: Pick<ModelRunOptions, 'models' | 'inference' | 'cwd'>): ModelRuntime {
  if (opts.models) return opts.models;
  // Never place agyProfileDir inside opts.cwd (a job's scratchDir) so keepInputs never captures auth.
  return new ModelRuntime(ModelRegistry.fromConfig({ workDir: opts.cwd, agyProfileDir: path.join(os.tmpdir(), 'ch-fallback-agy'), inference: opts.inference } as never));
}

/** One call on one provider, inside a session the caller runs (or none). */
export async function callModel(opts: Omit<ModelRunOptions, 'choice' | 'session'>, c: TaskChoice, transcript: TranscriptSink | undefined, prompt: string = opts.prompt): Promise<ModelRunResult> {
  const def = TASKS[opts.task];
  const models = runtimeFor(opts);
  const settings: Pick<Settings, 'models'> = opts.getSettings?.() ?? opts.settings ?? { models: { tasks: {} } };
  const res = await models.run(
    {
      providerId: c.engine,
      model: c.model,
      task: opts.task,
      privacy: def.privacy,
      systemPrompt: opts.systemPrompt,
      prompt,
      scratchDir: opts.cwd,
      schema: { name: 'output', schema: opts.schema },
      tools: c.engine === 'inference' ? [] : abstractToolsOf(opts.tools),
      thinking: c.thinking,
      effort: c.effort,
      maxTokens: def.maxTokens,
      priority: def.priority,
      runMinutes: def.runMinutes,
      ...(def.priority === 'interactive' ? { waitUpToMs: 10 * 60_000 } : {}),
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      transcript,
      describe: { model: c.model, systemPrompt: opts.systemPrompt, prompt, schema: opts.schema },
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    },
    settings,
  );
  return {
    output: res.output,
    model: res.model,
    ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
    durationMs: res.durationMs,
    ...(res.turns !== undefined ? { turns: res.turns } : {}),
    engine: res.engine,
    ...(res.agentVersion ? { agentVersion: res.agentVersion } : {}),
    ...(res.inference ? { inference: res.inference } : {}),
  };
}

/** What a session records about the engine a call runs on. */
export function sessionEngine(c: TaskChoice, tools: AgentTool[]): Pick<SessionRecord, 'engine' | 'model' | 'effort' | 'thinking' | 'tools'> {
  const local = c.engine === 'inference';
  return { engine: c.engine, model: c.model, ...(local ? { thinking: c.thinking } : { effort: c.effort }), tools: local ? [] : tools };
}

/** Resolve the TaskChoice for a task's configured fallback target, if any. */
export function fallbackChoiceOf(task: TaskKind, c: TaskChoice, settings?: Pick<Settings, 'models'>, summaries?: ProviderSummaryForTask[]): TaskChoice | null {
  if (!c.fallback) return null;
  const target = resolveFallbackTarget(task, settings?.models.tasks[task]);
  if (!target) return claudeChoice(task);
  if (summaries?.length) {
    const resolved = resolveTask(
      task,
      {
        [task]: {
          engine: target.engine,
          ...(target.model ? { model: target.model } : {}),
          ...(target.effort ? { effort: target.effort } : {}),
          ...(target.thinking !== undefined ? { thinking: target.thinking } : {}),
        },
      },
      summaries,
    );
    return { ...resolved, fallback: false, claudeFor: [] };
  }
  const def = TASKS[task];
  return {
    engine: target.engine,
    model: target.model ?? def.claude.model,
    thinking: target.thinking ?? false,
    effort: target.effort ?? def.claude.effort,
    fallback: false,
    claudeFor: [],
  };
}

/** Did the primary provider fail in a way a fallback provider may stand in for? */
export function mayFallBack(c: TaskChoice, err: unknown, fallbackAvailable: string | boolean | null, signal?: AbortSignal): boolean {
  return c.fallback && Boolean(fallbackAvailable) && isFallbackEligibleError(err, signal);
}

async function once(opts: ModelRunOptions, c: TaskChoice, started: { id?: string }, fallback?: Pick<SessionRecord, 'fallbackOf' | 'fallbackReason'>): Promise<ModelRunResult> {
  const s = await opts.session?.({ ...sessionEngine(c, opts.tools), ...fallback });
  started.id = s?.id;
  const run = (transcript: TranscriptSink | undefined) => callModel(opts, c, transcript);
  return s ? s.run(run, opts.signal) : run(undefined);
}

export async function runModel(opts: ModelRunOptions): Promise<ModelRunResult> {
  const first: { id?: string } = {};
  try {
    return await once(opts, opts.choice, first);
  } catch (err) {
    const fb = fallbackChoiceOf(opts.task, opts.choice, opts.settings);
    const available = opts.bin !== undefined ? Boolean(opts.bin) : Boolean(fb && runtimeFor(opts).registry.get(fb.engine));
    if (!fb || !mayFallBack(opts.choice, err, available, opts.signal)) throw err;
    const reason = (err as Error).message;
    const r = await once(opts, fb, {}, { ...(first.id ? { fallbackOf: first.id } : {}), fallbackReason: reason });
    return { ...r, fellBack: reason };
  }
}
