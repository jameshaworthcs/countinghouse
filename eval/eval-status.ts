// Which of the providers set up here have passed the evaluation of each task (src/shared/eval-gates.ts):
// a list to read before picking one in Settings → Models. It calls no model.
//
//   npm run eval:status

import { EVAL_PASSES, EVAL_SETS, readiness } from '../src/shared/eval-gates';
import { ASK_PROMPT_VERSION } from '../src/shared/ask';
import { modelFits, providerFitsTask, resolveTask, TASK_KINDS, TASKS, type TaskKind } from '../src/shared/tasks';
import { JOB_DEFS } from '../src/server/agents/kinds';
import { EARMARK_SUGGEST_PROMPT_VERSION } from '../src/server/earmark-suggest';
import { loadConfig, loadDotEnv } from '../src/server/config';
import { PROMPT_VERSION_EVERYTHING } from '../src/server/ingest/prompt';
import { ModelRuntime } from '../src/server/models/runtime';
import type { ModelDescriptor, ProviderMeta } from '../src/shared/providers';
import { SUGGEST_PROMPT_VERSION } from '../src/server/suggest';
import { isMain, main } from './harness';

/** The prompt each task runs on now (a reading's: the reader that reads everything). */
export const PROMPTS: Partial<Record<TaskKind, string>> = {
  'read-document': PROMPT_VERSION_EVERYTHING,
  'check-reading': PROMPT_VERSION_EVERYTHING,
  ask: ASK_PROMPT_VERSION,
  'monthly-review': JOB_DEFS['monthly-review'].promptVersion,
  'suggest-categories': SUGGEST_PROMPT_VERSION,
  'suggest-earmarks': EARMARK_SUGGEST_PROMPT_VERSION,
};

export interface StatusRow {
  task: TaskKind;
  engine: string;
  model: string;
  /** The task's own default. */
  isDefault: boolean;
  label: string;
}

/** Every provider and model that could do each task with an evaluation, and whether it has passed. */
export function evalStatus(providers: { meta: ProviderMeta; models: ModelDescriptor[] }[]): StatusRow[] {
  return TASK_KINDS.filter((t) => EVAL_SETS[t]).flatMap((task) => {
    const def = resolveTask(task);
    return providers
      // Listed as if allowed for the task: this is about what a model has shown, not where data may go.
      .filter((p) => providerFitsTask(p.meta, task, { allowExternal: true }))
      .flatMap((p) => p.models.filter((m) => modelFits(task, p.meta.id, m.id, p.models)).map((m) => ({ task, engine: p.meta.id, model: m.id, isDefault: p.meta.id === def.engine && m.id === def.model, label: readiness(task, { engine: p.meta.id, model: m.id }, PROMPTS[task]).label })));
  });
}

async function cli(): Promise<number> {
  loadDotEnv();
  const models = ModelRuntime.fromConfig(loadConfig());
  try {
    const rows = evalStatus((await models.registry.summaries()).map((s) => ({ meta: s.meta, models: s.models ?? [] })));
    for (const task of TASK_KINDS.filter((t) => EVAL_SETS[t])) {
      console.log(`\n${TASKS[task].label} (${EVAL_SETS[task]!.id}: ${EVAL_SETS[task]!.command})`);
      for (const r of rows.filter((x) => x.task === task)) console.log(`  ${r.isDefault ? '*' : ' '} ${`${r.engine} / ${r.model}`.padEnd(44)} ${r.label}`);
    }
    console.log(`\n* the default. ${EVAL_PASSES.length} passes are recorded (src/shared/eval-gates.ts).`);
    return 0;
  } finally {
    await models.close();
  }
}

if (isMain(import.meta.url)) main(cli);
