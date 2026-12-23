// The model behind suggestions (src/server/suggest.ts, earmark-suggest.ts): one short question about
// each payment, asked in turn of the provider Settings → Models gives the task. Both tasks stay on the
// owner's own machines unless they allow an outside provider for that very task
// (`TaskChoiceInput.allowExternal`) and approve its destination: both are asked again before every
// question is sent, and without them the run says so and sends nothing.

import type { Provenance } from '../../shared/schema';
import type { SessionRecord } from '../../shared/sessions';
import { needsExternalOptIn, reasoningOf, resolveFallbackTarget, resolveTask, TASKS, type TaskChoice } from '../../shared/tasks';
import { currentActor } from '../audit';
import { isFallbackEligibleError, type ModelRuntime } from '../models/runtime';
import { DestinationNotApprovedError, ExternalNotAllowedError, NoLongerChosenError } from '../models/types';
import type { SessionLog, TranscriptSink } from '../sessions';
import { StoreError, type Store } from '../store';
import { fallbackChoiceOf, fallbackStands } from './run-model';

export interface SuggestQuestion {
  system: string;
  prompt: string;
  schema: { name: string; schema: Record<string, unknown> };
}

export interface SuggestRun<T, R> {
  task: 'suggest-categories' | 'suggest-earmarks';
  /** The run's id: its sessions' transcripts sit under it, and its proposal names it. */
  runId: string;
  promptVersion: string;
  title: string;
  reason: string;
  items: T[];
  question: (item: T) => SuggestQuestion;
  /** An answer, and who gave it, as the owner reads it ("Local model (this machine) / fast-chat"). */
  take: (item: T, output: unknown, by: string) => void;
  /** What becomes of the answers: a proposal. `by`: everyone who answered. `stopped`: why it ended early. */
  finish: (r: { asked: number; by: string[]; provenance: Provenance; stopped?: string }, transcript: TranscriptSink | undefined) => Promise<R>;
}

export interface SuggestOptions {
  sessions?: SessionLog | undefined;
  fetch?: typeof fetch;
  signal?: AbortSignal | undefined;
}

/** Who suggested, as a proposal says it: the provider and the model asked of it. */
export const suggestedBy = (label: string, model: string): string => `${label} / ${model}`;

/** Said when the provider that would have stood in may not: which it was, and what allows it. */
function whyNoStandIn(store: Store, models: ModelRuntime, run: Pick<SuggestRun<unknown, unknown>, 'task'>): string {
  const input = store.settings.models.tasks[run.task];
  const target = resolveFallbackTarget(run.task, input);
  const meta = target ? models.registry.get(target.engine)?.meta : undefined;
  return meta && needsExternalOptIn(meta, run.task, input) ? ` ${new ExternalNotAllowedError(TASKS[run.task].label, meta).message}` : '';
}

export async function runSuggestions<T, R>(store: Store, models: ModelRuntime, run: SuggestRun<T, R>, opts: SuggestOptions = {}): Promise<R> {
  const { task } = run;
  const blocked = models.whyNot(task, store.settings);
  if (blocked) throw new StoreError(blocked.message, blocked.status);
  const def = TASKS[task];
  const summaries = await models.registry.summaries();
  const choice = resolveTask(task, store.settings.models.tasks, summaries);
  const by = new Set<string>();
  let provenance: Provenance = { setBy: 'agent', engine: choice.engine, promptVersion: run.promptVersion, jobId: run.runId };
  let next = 0;
  let asked = 0;
  let standIn: { choice: TaskChoice; reason: string } | undefined;

  /** The provider that may take over now, or null: chosen, allowed for this task and approved, as things stand. */
  const mayTakeOver = async (): Promise<TaskChoice | null> => {
    const fb = fallbackChoiceOf(task, choice, store.settings, summaries);
    if (!fb) return null;
    try {
      models.assertAuthorized(fb.engine, task, store.settings);
    } catch {
      return null;
    }
    return (await models.registry.statusOf(fb.engine)).available ? fb : null;
  };

  const attempt = async (c: TaskChoice, fallback?: Pick<SessionRecord, 'fallbackOf' | 'fallbackReason'>): Promise<{ id?: string; done?: R }> => {
    const meta = models.registry.get(c.engine)?.meta;
    const name = suggestedBy(meta?.label ?? c.engine, c.model);
    const stands = fallback ? fallbackStands(task, choice, c, () => store.settings, summaries) : undefined;
    const reasoning = reasoningOf(c.engine, meta);
    const session = await opts.sessions?.start({
      kind: 'job',
      title: run.title,
      jobKind: task,
      jobId: run.runId,
      engine: c.engine,
      model: c.model,
      ...(reasoning === 'toggle' ? { thinking: c.thinking } : reasoning === 'effort' ? { effort: c.effort } : {}),
      promptVersion: run.promptVersion,
      tools: [],
      privacy: 'personal',
      startedBy: { actor: currentActor(), reason: run.reason },
      ...fallback,
    });
    const work = async (transcript: TranscriptSink | undefined): Promise<R> => {
      let stopped: string | undefined;
      while (next < run.items.length) {
        const item = run.items[next]!;
        const q = run.question(item);
        try {
          const res = await models.run(
            {
              providerId: c.engine,
              model: c.model,
              task,
              privacy: 'personal',
              systemPrompt: q.system,
              prompt: q.prompt,
              describe: { model: c.model, systemPrompt: q.system, prompt: q.prompt, schema: q.schema.schema },
              schema: q.schema,
              tools: [],
              thinking: c.thinking,
              effort: c.effort,
              maxTokens: def.maxTokens,
              priority: def.priority,
              runMinutes: def.runMinutes,
              waitUpToMs: 10 * 60_000,
              signal: opts.signal,
              transcript,
              ...(opts.fetch ? { fetch: opts.fetch } : {}),
            },
            () => {
              stands?.();
              return store.settings;
            },
          );
          next++;
          asked++;
          by.add(name);
          provenance = { setBy: 'agent', engine: c.engine, promptVersion: run.promptVersion, jobId: run.runId, model: res.model, ...(res.inference ? { inference: res.inference } : {}) };
          run.take(item, res.output, name);
        } catch (err) {
          const message = (err as Error).message;
          if (isFallbackEligibleError(err, opts.signal)) {
            // Another provider goes on from here, as a session of its own.
            const fb = fallback ? null : await mayTakeOver();
            if (fb) {
              standIn = { choice: fb, reason: message };
              throw err;
            }
            stopped = `${message}${fallback ? '' : whyNoStandIn(store, models, run)}`;
            break;
          }
          // Consent, or the opt-in, taken back meanwhile: nothing more is sent, and what it found is kept.
          if (asked > 0 && (err instanceof DestinationNotApprovedError || err instanceof ExternalNotAllowedError || err instanceof NoLongerChosenError)) {
            stopped = message;
            break;
          }
          throw err;
        }
      }
      return run.finish({ asked, by: [...by], provenance, ...(stopped ? { stopped } : {}) }, transcript);
    };
    try {
      return { ...(session ? { id: session.id } : {}), done: await (session ? session.run(work, opts.signal) : work(undefined)) };
    } catch (err) {
      if (!fallback && standIn) return session ? { id: session.id } : {};
      throw err;
    }
  };

  const first = await attempt(choice);
  if (first.done !== undefined || !standIn) return first.done as R;
  const second = await attempt(standIn.choice, { ...(first.id ? { fallbackOf: first.id } : {}), fallbackReason: standIn.reason });
  return second.done as R;
}
