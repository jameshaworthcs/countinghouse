// One agent job's model call, routed through ModelRuntime (src/server/models/runtime.ts) on the
// provider Settings → Models gives its task (src/shared/tasks.ts). When the primary provider fails
// in a fallback-eligible way and the task allows a fallback, the fallback provider runs as a
// session of its own.

import os from 'node:os';
import path from 'node:path';
import type { AbstractTool, ProviderMeta } from '../../shared/providers';
import type { InferenceProvenance, Settings } from '../../shared/schema';
import type { SessionRecord } from '../../shared/sessions';
import { canUseHostTools, fallbackTargetFor, hasTaskTools, reasoningOf, resolveTask, TASKS, type ProviderSummaryForTask, type TaskChoice, type TaskKind } from '../../shared/tasks';
import type { InferenceConfig } from '../inference';
import { isDestinationApproved, ModelRegistry } from '../models/registry';
import { isFallbackEligibleError, ModelRuntime } from '../models/runtime';
import { toolLoopInstructions, type HostTool } from '../models/tool-loop';
import { emitModelResult } from '../models/transcript';
import { NoLongerChosenError } from '../models/types';
import type { SessionLog, TranscriptSink } from '../sessions';
import { type AgentRunResult, type AgentTool } from './claude';
import { jobHostTools } from './host-tools';
import type { JobReads } from './kinds';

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
  /** The files in `cwd` it reads: with the provider's own file tools, or else the app's (host-tools.ts). */
  reads?: JobReads | undefined;
  /** What is wrong with an output, or null: in the app's tool loop the model is told, and answers again. */
  checkOutput?: ((output: unknown) => string | null) | undefined;
  /** Throws when the run may no longer go on (`primaryStands`, `fallbackStands`): asked before anything is sent. */
  stillAllowed?: (() => void) | undefined;
  /** Each call's cost as it comes: a run that fails half way has still cost something. */
  onCost?: ((usd: number) => void) | undefined;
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

/** Of the tools a job asks for, the ones its provider can supply (none for the local service, which has none). */
function toolsOn(meta: ProviderMeta | undefined, engine: string, tools: AbstractTool[]): AbstractTool[] {
  if (meta) return tools.filter((t) => meta.capabilities.tools.includes(t));
  return engine === 'inference' ? [] : tools;
}

/** The app's own tools for a run, when it has files to read and its provider no tools of its own to read them with; else null. */
function appToolsFor(opts: Pick<ModelRunOptions, 'task' | 'reads' | 'cwd'>, meta: ProviderMeta | undefined): HostTool[] | null {
  if (!opts.reads || !meta || hasTaskTools(meta, opts.task) || !canUseHostTools(meta)) return null;
  return jobHostTools(opts.cwd, opts.reads.files);
}

/**
 * A run on a provider without file tools: the app's own over the job's files, step by step. Each step
 * is authorised with the settings there are then (`ModelRuntime.runWithTools`).
 */
async function callWithAppTools(opts: Omit<ModelRunOptions, 'choice' | 'session'> & { reads: JobReads }, c: TaskChoice, tools: HostTool[], models: ModelRuntime, meta: ProviderMeta, transcript: TranscriptSink | undefined, prompt: string): Promise<ModelRunResult> {
  const def = TASKS[opts.task];
  const { reads } = opts;
  const res = await models.runWithTools(
    {
      providerId: c.engine,
      model: c.model,
      task: opts.task,
      systemPrompt: `${opts.systemPrompt}\n\n${toolLoopInstructions(tools, reads.maxSteps)}`,
      prompt: `${reads.how.host}\n${prompt}`,
      scratchDir: opts.cwd,
      schema: { name: 'output', schema: opts.schema },
      thinking: c.thinking,
      effort: c.effort,
      maxTokens: def.maxTokens,
      priority: def.priority,
      runMinutes: def.runMinutes,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      transcript,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    },
    {
      tools,
      settings: () => opts.getSettings?.() ?? opts.settings ?? { models: { tasks: {} } },
      stillAllowed: opts.stillAllowed,
      firstStep: 'call',
      maxSteps: reads.maxSteps,
      maxResultChars: reads.maxResultChars,
      maxTotalChars: reads.maxTotalChars,
      checkAnswer: (step) => (step.output === null || step.output === undefined ? 'output is empty' : (opts.checkOutput?.(step.output) ?? null)),
      onResult: (r) => r.costUsd !== undefined && opts.onCost?.(r.costUsd),
      // The local service is waited for, however long its steps take; anywhere else the run has the job's time.
      ...(meta.locality === 'local' ? {} : { totalMs: opts.timeoutMs }),
    },
  );
  // Each step ended with its own figures: the session keeps what they come to.
  if (res.turns > 1) emitModelResult(transcript, { subtype: 'success', model: res.model, ...(res.agentVersion ? { agentVersion: res.agentVersion } : {}), ...(res.usage ? { usage: res.usage } : {}), ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}), durationMs: res.durationMs, turns: res.turns, text: `${res.steps.length} tool calls, then its answer.` });
  return {
    output: res.answer.output,
    model: res.model,
    ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
    durationMs: res.durationMs,
    turns: res.turns,
    engine: res.engine,
    ...(res.agentVersion ? { agentVersion: res.agentVersion } : {}),
    ...(res.inference ? { inference: res.inference } : {}),
  };
}

/** One call on one provider, inside a session the caller runs (or none): with the app's own tools, step by step, when it reads files the provider cannot. */
export async function callModel(opts: Omit<ModelRunOptions, 'choice' | 'session'>, c: TaskChoice, transcript: TranscriptSink | undefined, prompt: string = opts.prompt): Promise<ModelRunResult> {
  const def = TASKS[opts.task];
  const models = runtimeFor(opts);
  const meta = models.registry.get(c.engine)?.meta;
  const appTools = appToolsFor(opts, meta);
  if (appTools) return callWithAppTools({ ...opts, reads: opts.reads! }, c, appTools, models, meta!, transcript, prompt);
  if (opts.reads) prompt = `${opts.reads.how.native}\n${prompt}`;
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
      tools: toolsOn(meta, c.engine, abstractToolsOf(opts.tools)),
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
    () => {
      opts.stillAllowed?.();
      return opts.getSettings?.() ?? opts.settings ?? { models: { tasks: {} } };
    },
  );
  if (res.costUsd !== undefined) opts.onCost?.(res.costUsd);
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

/**
 * What a session records about the engine a call runs on: whether it thought, or how hard, as its
 * provider's reasoning is controlled (neither when it has none), and the tools it could use: its own,
 * or the app's (`reads`: what a run of this task reads).
 */
export function sessionEngine(c: TaskChoice, tools: AgentTool[], meta?: ProviderMeta, run?: Pick<ModelRunOptions, 'task' | 'reads' | 'cwd'>): Pick<SessionRecord, 'engine' | 'model' | 'effort' | 'thinking' | 'tools'> {
  const reasoning = reasoningOf(c.engine, meta);
  const can = toolsOn(meta, c.engine, abstractToolsOf(tools));
  const app = run ? appToolsFor(run, meta) : null;
  return { engine: c.engine, model: c.model, ...(reasoning === 'toggle' ? { thinking: c.thinking } : reasoning === 'none' ? {} : { effort: c.effort }), tools: app ? app.map((t) => t.name) : tools.filter((t) => abstractToolsOf([t]).every((a) => can.includes(a))) };
}

/**
 * The model that stands in for a task's own, as Settings → Models has it now, or null. `c` is what the
 * work started with; the owner may have changed or cleared the fallback since, and then nothing stands in:
 * work never goes to a provider that is not chosen at the moment it would be sent.
 */
export function fallbackChoiceOf(task: TaskKind, c: TaskChoice, settings?: Pick<Settings, 'models'>, summaries?: ProviderSummaryForTask[]): TaskChoice | null {
  if (!c.fallback) return null;
  const input = settings?.models.tasks[task];
  const target = fallbackTargetFor(task, c.engine, input, summaries?.length ? summaries : undefined);
  if (!target) return null;
  if (summaries?.length) {
    const resolved = resolveTask(
      task,
      {
        [task]: {
          engine: target.engine,
          ...(target.model ? { model: target.model } : {}),
          ...(target.effort ? { effort: target.effort } : {}),
          ...(target.thinking !== undefined ? { thinking: target.thinking } : {}),
          ...(input?.allowExternal !== undefined ? { allowExternal: input.allowExternal } : {}),
        },
      },
      summaries,
    );
    // Only the one chosen: a task's own default is never a stand-in for it.
    if (resolved.engine !== target.engine) return null;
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

type LiveSettings = () => Pick<Settings, 'models'> | undefined;
const labelOf = (engine: string, summaries?: ProviderSummaryForTask[]) => summaries?.find((x) => x.meta.id === engine)?.meta.label ?? engine;

/**
 * A check for the run of a task's own provider, asked before each thing it sends: an outside one goes on
 * only while Settings → Models still gives it the task, so switching the task back to this machine stops
 * it at its next step. A local one goes on: nothing it is given leaves. Another model of the same
 * provider stops nothing either: it would send the same things to the same place.
 */
export function primaryStands(task: TaskKind, c: TaskChoice, settings: LiveSettings, summaries?: ProviderSummaryForTask[]): () => void {
  return () => {
    const meta = summaries?.find((x) => x.meta.id === c.engine)?.meta;
    if (meta ? meta.locality === 'local' : c.engine === 'inference') return;
    if (resolveTask(task, settings()?.models.tasks, summaries).engine !== c.engine) throw new NoLongerChosenError(labelOf(c.engine, summaries));
  };
}

/**
 * A check for a stand-in's run, asked before each thing it sends: it goes on only while it is still the
 * one chosen (`fallbackChoiceOf`), so clearing the fallback in Settings stops it at its next step.
 */
export function fallbackStands(task: TaskKind, primary: TaskChoice, fb: TaskChoice, settings: LiveSettings, summaries?: ProviderSummaryForTask[]): () => void {
  return () => {
    // With the providers' models as they were when it was chosen: only what the owner changed counts.
    const now = fallbackChoiceOf(task, primary, settings(), summaries);
    if (now?.engine !== fb.engine || now.model !== fb.model) throw new NoLongerChosenError(labelOf(fb.engine, summaries));
  };
}

/** Did the primary provider fail in a way a fallback provider may stand in for? */
export function mayFallBack(c: TaskChoice, err: unknown, fallbackAvailable: string | boolean | null, signal?: AbortSignal): boolean {
  return c.fallback && Boolean(fallbackAvailable) && isFallbackEligibleError(err, signal);
}

async function once(opts: ModelRunOptions, c: TaskChoice, started: { id?: string }, fallback?: Pick<SessionRecord, 'fallbackOf' | 'fallbackReason'>): Promise<ModelRunResult> {
  const s = await opts.session?.({ ...sessionEngine(c, opts.tools, opts.models?.registry.get(c.engine)?.meta, opts), ...fallback });
  started.id = s?.id;
  const run = (transcript: TranscriptSink | undefined) => callModel(opts, c, transcript);
  return s ? s.run(run, opts.signal) : run(undefined);
}

export async function runModel(opts: ModelRunOptions): Promise<ModelRunResult> {
  const first: { id?: string } = {};
  try {
    const stands = opts.getSettings ? primaryStands(opts.task, opts.choice, opts.getSettings, opts.models?.registry.cachedSummaries()) : undefined;
    return await once({ ...opts, ...(stands ? { stillAllowed: stands } : {}) }, opts.choice, first);
  } catch (err) {
    const settings = opts.getSettings?.() ?? opts.settings;
    const summaries = opts.models?.registry.cachedSummaries();
    const fb = fallbackChoiceOf(opts.task, opts.choice, settings, summaries);
    const provider = fb ? runtimeFor(opts).registry.get(fb.engine) : undefined;
    // Your data goes to the stand-in only where you approved its destination, as it stands now.
    const approved = Boolean(provider && (TASKS[opts.task].privacy === 'public' || isDestinationApproved(provider.meta, settings ?? { models: { tasks: {} } })));
    const available = approved && (opts.bin === undefined || Boolean(opts.bin));
    if (!fb || !mayFallBack(opts.choice, err, available, opts.signal)) throw err;
    const reason = (err as Error).message;
    const stillAllowed = opts.getSettings ? fallbackStands(opts.task, opts.choice, fb, opts.getSettings, summaries) : undefined;
    const r = await once({ ...opts, ...(stillAllowed ? { stillAllowed } : {}) }, fb, {}, { ...(first.id ? { fallbackOf: first.id } : {}), fallbackReason: reason });
    return { ...r, fellBack: reason };
  }
}
