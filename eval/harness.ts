// What the harnesses for Ask, the month in review and suggestions share: the demo data they run on,
// the model being tried, and how a run is reported and kept (docs/AGENTS.md, "Evaluations").

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EVAL_SETS, shortOf, type EvalPass } from '../src/shared/eval-gates';
import { today } from '../src/shared/dates';
import type { TaskChoiceInput, TaskKind } from '../src/shared/tasks';
import { loadConfig, loadDotEnv, PROJECT_ROOT } from '../src/server/config';
import { ModelRegistry } from '../src/server/models/registry';
import { ModelRuntime } from '../src/server/models/runtime';
import type { ModelProvider } from '../src/server/models/types';
import type { Demo } from './demo';

export interface EvalReport {
  task: TaskKind;
  set: string;
  engine: string;
  model: string;
  promptVersion: string;
  on: string;
  scores: Record<string, number>;
  /** What fell short of the marks (src/shared/eval-gates.ts): none is a pass. */
  short: ReturnType<typeof shortOf>;
  passed: boolean;
  cases: { id: string; ok: boolean; notes: string[] }[];
  costUsd?: number;
  seconds: number;
}

export function report(r: Omit<EvalReport, 'set' | 'on' | 'short' | 'passed'>): EvalReport {
  const short = shortOf(r.task, r.scores);
  return { ...r, set: EVAL_SETS[r.task]!.id, on: today(), short, passed: short.length === 0 };
}

/** The mean of some yes-or-no marks; 1 when there are none, so a part of a set not asked fails nothing. */
export const share = (marks: boolean[]): number => (marks.length ? marks.filter(Boolean).length / marks.length : 1);

/**
 * Give a task to one model on the demo data. The demo is invented, so its owner "approves" wherever the
 * model is and allows it for the task: that is the throwaway copy's settings, never the real ones.
 */
export async function useModel(demo: Demo, task: TaskKind, provider: ModelProvider, choice: Omit<TaskChoiceInput, 'engine'>): Promise<void> {
  if (provider.resolveLocality) await provider.resolveLocality();
  const { settings } = demo.store;
  await demo.store.setSettings({ ...settings, agents: { ...settings.agents, enabled: true, earmarkSuggest: true }, models: { allowedDestinations: [provider.meta.destinationKey], tasks: { [task]: { ...choice, engine: provider.meta.id, allowExternal: true } } } });
}

/** A runtime with the one provider: a scripted one, or a real one of this machine's configuration. */
export const only = (provider: ModelProvider): ModelRuntime => new ModelRuntime(new ModelRegistry([provider]));

/** The same provider, adding up what it says it cost. */
export function metered(provider: ModelProvider): { provider: ModelProvider; cost: () => number } {
  let cost = 0;
  const same = Object.create(provider) as ModelProvider;
  same.run = async (req) => {
    const r = await provider.run(req);
    cost += r.costUsd ?? 0;
    return r;
  };
  return { provider: same, cost: () => cost };
}

// ─── The command line ────────────────────────────────────────────────────────────────────────────

export interface EvalArgs {
  /** A configured provider ("inference", "claude-cli", one of FINANCE_PROVIDERS_FILE). None: the script, which costs nothing. */
  engine?: string | undefined;
  model?: string | undefined;
  thinking?: boolean;
  effort?: TaskChoiceInput['effort'];
  only?: string[] | undefined;
  flags: Set<string>;
}

export function evalArgs(argv = process.argv.slice(2)): EvalArgs {
  const value = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const effort = value('effort') as TaskChoiceInput['effort'];
  return {
    engine: value('engine'),
    model: value('model'),
    ...(argv.includes('--thinking') ? { thinking: true } : {}),
    ...(effort ? { effort } : {}),
    only: value('only')?.split(','),
    flags: new Set(argv.filter((a) => a.startsWith('--')).map((a) => a.slice(2))),
  };
}

/** The provider being tried, from this machine's configuration: running it is what `--engine` asks for. */
export async function configured(args: EvalArgs): Promise<{ provider: ModelProvider; choice: Omit<TaskChoiceInput, 'engine'>; close: () => Promise<void> }> {
  loadDotEnv();
  const all = ModelRuntime.fromConfig(loadConfig());
  const provider = all.registry.get(args.engine!);
  const names = all.registry.list().map((p) => p.meta.id);
  if (!provider) throw new Error(`No provider "${args.engine}": ${names.join(', ')}.`);
  if (!args.model) throw new Error('Name its model too: --model <model>.');
  const st = await provider.status();
  if (!st.available) throw new Error(`${provider.meta.label} is not available: ${st.detail}`);
  return { provider, choice: { model: args.model, ...(args.thinking !== undefined ? { thinking: args.thinking } : {}), ...(args.effort ? { effort: args.effort } : {}) }, close: () => all.close() };
}

const percent = (v: number) => `${(v * 100).toFixed(1)}%`;

/** Say how it went, and keep a real model's run beside the extraction runs (demo data only, so nothing private). */
export async function finish(r: EvalReport, opts: { keep: boolean }): Promise<number> {
  for (const c of r.cases.filter((x) => !x.ok)) console.log(`  ✗ ${c.id}: ${c.notes.join('; ')}`);
  console.log(`\n${r.set} on ${r.engine} / ${r.model} (${r.promptVersion}): ${r.cases.filter((c) => c.ok).length} of ${r.cases.length} right, ${Math.round(r.seconds)} s${r.costUsd ? `, $${r.costUsd.toFixed(2)}` : ''}`);
  for (const [k, needs] of Object.entries(EVAL_SETS[r.task]!.marks)) console.log(`  ${(r.scores[k] ?? 0) + 1e-9 >= needs ? 'pass' : 'FAIL'}  ${k}: ${percent(r.scores[k] ?? 0)} (at least ${percent(needs)})`);
  if (!opts.keep) return r.passed ? 0 : 2;
  const name = `${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}_${r.set}_${r.engine}-${r.model.replace(/[^A-Za-z0-9.-]+/g, '-')}.json`;
  const dir = path.join(PROJECT_ROOT, 'eval', 'results');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), `${JSON.stringify(r, null, 1)}\n`);
  console.log(`\nKept in eval/results/${name}.`);
  if (r.passed) {
    const pass: EvalPass = { task: r.task, set: r.set, engine: r.engine, model: r.model, promptVersion: r.promptVersion, on: r.on, score: Object.entries(r.scores).map(([k, v]) => `${k} ${percent(v)}`).join(', '), source: `eval/results/${name}` };
    console.log(`It passed. Until this is added to EVAL_PASSES (src/shared/eval-gates.ts), it is still labelled "not tested":\n${JSON.stringify(pass)}`);
  }
  return r.passed ? 0 : 2;
}

/** Run a harness from the command line, its exit code its result. */
export function main(run: () => Promise<number>): void {
  run().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error((err as Error).message);
      process.exit(1);
    },
  );
}

export const isMain = (url: string): boolean => process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(url).pathname);
