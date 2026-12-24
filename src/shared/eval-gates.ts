// Which models have passed a task's evaluation (docs/AGENTS.md, "Evaluations"). A provider that can do
// a task by what it declares has not shown that it does it well, so one with no pass here is labelled
// "not tested" wherever it is offered. A pass is recorded by hand, in the change that reviews the run:
// nothing here is written by a model or by a run itself.

import { ASK_PROMPT_VERSION } from './ask';
import type { ISODate } from './dates';
import type { TaskEngine, TaskKind } from './tasks';

/** An evaluation: the set it asks, how to run it, and the least each score must be to pass (0 to 1). */
export interface EvalSet {
  /** Moved on when its questions or its marking change, so an older pass is not taken for one now. */
  id: string;
  command: string;
  marks: Record<string, number>;
}

export const EVAL_SETS: Partial<Record<TaskKind, EvalSet>> = {
  'read-document': { id: 'extraction', command: 'npm run eval', marks: { fields: 0.99 } },
  'check-reading': { id: 'extraction', command: 'npm run eval', marks: { fields: 0.99 } },
  // tools: it looked in the right place. figures: every figure asked for, right. honest: nothing made up. refusals: it said it could not. steps: no more calls than it needs.
  ask: { id: 'ask-demo-2', command: 'npm run eval:ask', marks: { tools: 0.9, figures: 0.95, honest: 1, refusals: 1, steps: 0.8 } },
  // gates: src/server/agents/review-gates.ts. facts: what was planted and must be found. traps: what must not be said. figures: every one traced.
  'monthly-review': { id: 'review-demo-1', command: 'npm run eval:review', marks: { gates: 1, facts: 1, traps: 1, figures: 1 } },
  // precision: right among those suggested. recall: right among those there is an answer to. abstains: none where the words say nothing.
  'suggest-categories': { id: 'categories-demo-1', command: 'npm run eval:suggest', marks: { precision: 0.95, recall: 0.8, abstains: 0.9 } },
  'suggest-earmarks': { id: 'earmarks-demo-1', command: 'npm run eval:suggest', marks: { precision: 0.95, recall: 0.7, abstains: 0.9 } },
};

export interface EvalPass {
  task: TaskKind;
  /** The evaluation it passed (`EvalSet.id`). */
  set: string;
  engine: TaskEngine;
  model: string;
  /** The prompt it passed on. */
  promptVersion: string;
  on: ISODate;
  /** What it scored, in a few words. */
  score: string;
  /** Where the run is kept. */
  source: string;
}

/** Every pass there is. The sets of 2026-12-23 (Ask, the month in review, suggestions) have been run on no real model yet. */
export const EVAL_PASSES: readonly EvalPass[] = [
  { task: 'read-document', set: 'extraction', engine: 'claude-cli', model: 'sonnet', promptVersion: 'extract-9', on: '2026-09-29', score: '100% of fields on 36 documents, checked by Opus', source: 'eval/results/2026-09-29-20-16_extract-9_after-nsi-fixes.json' },
  { task: 'check-reading', set: 'extraction', engine: 'claude-cli', model: 'opus', promptVersion: 'extract-9', on: '2026-09-29', score: '100% of fields on 36 documents, read by Sonnet', source: 'eval/results/2026-09-29-20-16_extract-9_after-nsi-fixes.json' },
  { task: 'read-document', set: 'extraction', engine: 'inference', model: 'vision-extract', promptVersion: 'extract-15', on: '2026-10-05', score: '99.3% of fields on 40 documents', source: 'eval/results/2026-10-05-04-19_extract-15_local-v10-local1.json' },
  { task: 'check-reading', set: 'extraction', engine: 'inference', model: 'vision-extract', promptVersion: 'extract-15', on: '2026-10-05', score: '99.3% of fields on 40 documents', source: 'eval/results/2026-10-05-04-19_extract-15_local-v10-local1.json' },
];

/**
 * The prompt each task with an evaluation runs on now, for the page: a pass on another prompt says less.
 * The prompts are the server's (src/server/agents/kinds.ts, suggest.ts, earmark-suggest.ts, ingest/prompt.ts)
 * and each version is changed there; tests/eval-harnesses.test.ts fails until it is changed here with it.
 */
const PROMPTS: Partial<Record<TaskKind, string | { usual: string; everything: string }>> = {
  'read-document': { usual: 'extract-13', everything: 'extract-18' },
  'check-reading': { usual: 'extract-13', everything: 'extract-18' },
  ask: ASK_PROMPT_VERSION,
  'monthly-review': 'monthly-review-9',
  'suggest-categories': 'suggest-categories-1',
  'suggest-earmarks': 'suggest-earmarks-1',
};

/** The prompt a task runs on now; undefined for one with no evaluation. `readEverything`: the reader's own setting (`settings.extraction`), which changes its prompt. */
export function promptNow(task: TaskKind, readEverything: boolean): string | undefined {
  const p = PROMPTS[task];
  return typeof p === 'object' ? (readEverything ? p.everything : p.usual) : p;
}

export const NOT_TESTED = 'not tested';

export interface Readiness {
  /** passed: on this prompt (or no prompt was asked about). older: on an earlier prompt. not-tested: never, on the task's evaluation as it is now. */
  state: 'passed' | 'older' | 'not-tested';
  /** For the page: "passed its evaluation, 5 Oct 2026", "passed on an earlier prompt (extract-15)", "not tested". */
  label: string;
  pass?: EvalPass;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayName = (d: ISODate) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

/** Has this provider's model passed the task's evaluation? `promptVersion`: the prompt it would run on now, when it is known. */
export function readiness(task: TaskKind, choice: { engine: TaskEngine; model: string }, promptVersion?: string, passes: readonly EvalPass[] = EVAL_PASSES): Readiness {
  const set = EVAL_SETS[task]?.id;
  const mine = passes.filter((p) => p.task === task && p.set === set && p.engine === choice.engine && p.model === choice.model).sort((a, b) => b.on.localeCompare(a.on));
  const now = promptVersion === undefined ? mine[0] : mine.find((p) => p.promptVersion === promptVersion);
  if (now) return { state: 'passed', label: `passed its evaluation, ${dayName(now.on)}`, pass: now };
  if (mine[0]) return { state: 'older', label: `passed on an earlier prompt (${mine[0].promptVersion})`, pass: mine[0] };
  return { state: 'not-tested', label: NOT_TESTED };
}

/** What fell short of the task's marks: none when it passes. A score not given is short. */
export function shortOf(task: TaskKind, scores: Record<string, number>): { mark: string; needs: number; got: number }[] {
  return Object.entries(EVAL_SETS[task]?.marks ?? {}).flatMap(([mark, needs]) => {
    const got = scores[mark] ?? 0;
    return got + 1e-9 >= needs ? [] : [{ mark, needs, got }];
  });
}
