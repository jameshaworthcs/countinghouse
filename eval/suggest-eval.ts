// Suggesting categories and set-aside decisions, evaluated on the demo data (docs/AGENTS.md,
// "Evaluations"): payments whose answer is known, asked one at a time with the app's own question
// (src/server/suggest.ts, earmark-suggest.ts), and payments whose words say nothing, where the right
// answer is none.
//
//   npm run eval:suggest                                   both, by the script: no model, free
//   npm run eval:suggest -- --engine inference --model fast-chat
//   npm run eval:suggest -- --engine inference --model fast-chat --thinking --earmarks

import { addDays } from '../src/shared/dates';
import { CategoryIndex } from '../src/shared/categories';
import type { EarmarkEffect, Transaction } from '../src/shared/schema';
import { TASKS, type TaskChoiceInput } from '../src/shared/tasks';
import { decisionIn, EARMARK_SUGGEST_PROMPT_VERSION, earmarkQuestion, type toAsk } from '../src/server/earmark-suggest';
import type { ModelRuntime } from '../src/server/models/runtime';
import type { ModelProvider, UnifiedModelRequest } from '../src/server/models/types';
import type { SuggestQuestion } from '../src/server/agents/suggest-model';
import type { Store } from '../src/server/store';
import { categoryIn, categoryQuestion, SUGGEST_PROMPT_VERSION } from '../src/server/suggest';
import { openDemo, type Demo } from './demo';
import { configured, evalArgs, finish, isMain, main, metered, only, report, useModel, type EvalReport } from './harness';
import { scripted, scriptedMeta } from './scripted';

/** One payment with its answer; null where the words do not say, and a right model says so. */
export interface Labelled<A> {
  id: string;
  question: SuggestQuestion;
  answer: A | null;
  /** Reads a model's output: what it suggests, or null when it suggests nothing. */
  read: (output: unknown) => A | null;
}

/** How a set of suggestions did: each as right, wrong, missed (none where there is an answer), or rightly none. */
export interface SuggestScores {
  asked: number;
  right: number;
  wrong: number;
  missed: number;
  /** None suggested, where the words say nothing; and one suggested all the same. */
  abstained: number;
  guessed: number;
  /** Right out of all: a right answer, or rightly none. */
  accuracy: number;
  /** Right among those suggested. */
  precision: number;
  /** Right among those there is an answer to. */
  recall: number;
  /** None suggested, among those the words say nothing of. */
  abstains: number;
}

export function scoreSuggestions<A>(results: { answer: A | null; got: A | null }[]): SuggestScores {
  const n = (f: (r: { answer: A | null; got: A | null }) => boolean) => results.filter(f).length;
  const right = n((r) => r.answer !== null && r.got === r.answer);
  const wrong = n((r) => r.answer !== null && r.got !== null && r.got !== r.answer);
  const missed = n((r) => r.answer !== null && r.got === null);
  const abstained = n((r) => r.answer === null && r.got === null);
  const guessed = n((r) => r.answer === null && r.got !== null);
  const of = (a: number, b: number) => (b ? a / b : 1);
  return { asked: results.length, right, wrong, missed, abstained, guessed, accuracy: of(right + abstained, results.length), precision: of(right, right + wrong + guessed), recall: of(right, right + wrong + missed), abstains: of(abstained, abstained + guessed) };
}

// ─── Categories ──────────────────────────────────────────────────────────────────────────────────

/** Descriptions no one could place by their words: a person, a reference, a bank's code. */
const SAY_NOTHING = ['FASTER PAYMENT REF 00417', 'A N OTHER', 'SAM SAMPLE REF THANKS', 'CARD PAYMENT 7731 LONDON GB', 'BGC 40-00-01 X99', 'MOBILE PAYMENT REF ABC', 'DD 1180923', 'J BLOGGS'];

/**
 * One payment per payee the demo's own rules placed, asked as if nothing had: its category is the
 * answer. Then descriptions that say nothing. The answers are the demo's, so they move with it.
 */
export function categoryCases(store: Store): Labelled<string>[] {
  const { ids, ask } = categoryQuestion(store);
  const cats = new CategoryIndex(store.categories);
  const seen = new Map<string, Transaction>();
  for (const t of store.transactions()) {
    // Only what the words can say: placed by the merchant list or the owner, not a move between accounts or an "other".
    if (!t.category || !['builtin', 'user'].includes(t.categorisedBy ?? '') || t.transferGroup || !ids.includes(t.category)) continue;
    if (cats.kindOf(t.category) === 'transfer' || /^(?:other|general)-|^refunds$/.test(t.category)) continue;
    seen.set((t.payee ?? t.description).toLowerCase(), t);
  }
  const placed = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
  const like = placed.find((t) => t.amount < 0)!;
  const read = (output: unknown) => categoryIn(output, ids)?.category ?? null;
  return [
    ...placed.map((t) => ({ id: t.payee ?? t.description, question: ask({ ...t, category: undefined, categorisedBy: undefined }, 1), answer: t.category!, read })),
    ...SAY_NOTHING.map((description) => ({ id: description, question: ask({ ...like, description, payee: undefined, amount: -20 }, 1), answer: null, read })),
  ];
}

// ─── Set-aside decisions ─────────────────────────────────────────────────────────────────────────

type ToAsk = ReturnType<typeof toAsk>[number];

/** Payments with what the evidence says they did to the demo's pot, or nothing when only the owner knows. */
export function earmarkCases(store: Store): Labelled<string>[] {
  const pot = store.earmarks!.pots[0]!;
  const account = store.earmarks!.everyday[0]!;
  const saver = store.earmarks!.setAside[0]!;
  const from = addDays(pot.start, 200);
  const more = (sent: number, held: number) => `£${sent}.00 went to your set-aside accounts on this day, more than the £${held}.00 ${pot.name} held. Counted for now: £${held}.00 put back, and £${sent - held}.00 you topping it up. Was any of it something else?`;
  const came = (amount: number) => `£${amount}.00 came from your set-aside accounts. Counted for now: borrowed from ${pot.name}. Was it your own savings?`;
  const split = (sent: number, held: number): ToAsk['suggestion'] => [
    { effect: 'to-pot', amount: held },
    { effect: 'topped-up', amount: sent - held },
  ];
  const cases: { id: string; amount: number; description: string; question: string; suggestion?: ToAsk['suggestion']; answer: EarmarkEffect | 'as-suggested' | null }[] = [
    { id: 'reference says borrowed', amount: 250, description: 'FROM SAVER REF BORROWED FROM FLAT MONEY', question: came(250), answer: 'from-pot' },
    { id: 'reference says own savings', amount: 400, description: 'FROM SAVER REF MY OWN SAVINGS NOT FLAT MONEY', question: came(400), answer: 'own-back' },
    { id: 'reference says put back', amount: -300, description: 'TO SAVER REF PAYING BACK FLAT MONEY', question: more(300, 180), suggestion: split(300, 180), answer: 'to-pot' },
    { id: 'reference says a top-up', amount: -120, description: 'TO SAVER REF TOPPING UP FLAT MONEY FROM MY PAY', question: more(120, 40), suggestion: split(120, 40), answer: 'topped-up' },
    { id: 'reference says own savings out', amount: -500, description: 'TO SAVER REF OWN HOLIDAY SAVINGS NOT FLAT MONEY', question: more(500, 100), suggestion: split(500, 100), answer: 'own' },
    { id: 'reference says the rest is a top-up', amount: -260, description: 'TO SAVER REF FLAT MONEY 150 BACK PLUS 110 TOP UP', question: more(260, 150), suggestion: split(260, 150), answer: 'as-suggested' },
    // Only the owner knows.
    { id: 'no reference, out', amount: -300, description: 'TRANSFER TO SAVER', question: more(300, 180), suggestion: split(300, 180), answer: null },
    { id: 'no reference, in', amount: 350, description: 'TRANSFER FROM SAVER', question: came(350), answer: null },
    { id: 'a reference that says nothing', amount: -75, description: 'TO SAVER REF 4471', question: more(75, 20), suggestion: split(75, 20), answer: null },
    { id: 'an unclear word', amount: 90, description: 'FROM SAVER REF BITS', question: came(90), answer: null },
  ];
  return cases.map((c, i) => {
    const t: Transaction = { id: `tx_${(i + 1).toString(16).padStart(16, '0')}`, accountId: account, date: addDays(from, i), amount: c.amount, currency: 'GBP', description: c.description, source: {}, counterpartyAccountId: saver };
    const item: ToAsk = { pot: pot.id, t, question: c.question, ...(c.suggestion ? { suggestion: c.suggestion } : {}) };
    return {
      id: c.id,
      question: earmarkQuestion(store, item),
      answer: c.answer,
      read: (output) => (decisionIn(output, item) ? (output as { choice: string }).choice : null),
    };
  });
}

// ─── Running ─────────────────────────────────────────────────────────────────────────────────────

type SuggestTask = 'suggest-categories' | 'suggest-earmarks';

async function askOne(models: ModelRuntime, demo: Demo, task: SuggestTask, provider: ModelProvider, choice: Omit<TaskChoiceInput, 'engine'>, q: SuggestQuestion): Promise<unknown> {
  const def = TASKS[task];
  const res = await models.run(
    { providerId: provider.meta.id, model: choice.model ?? 'script', task, privacy: 'personal', systemPrompt: q.system, prompt: q.prompt, schema: q.schema, tools: [], thinking: choice.thinking ?? def.default.thinking, effort: choice.effort ?? def.default.effort, maxTokens: def.maxTokens, priority: def.priority, runMinutes: def.runMinutes, timeoutMs: 5 * 60_000 },
    () => demo.store.settings,
  );
  return res.output;
}

export async function runSuggestEval(demo: Demo, task: SuggestTask, provider: ModelProvider, choice: Omit<TaskChoiceInput, 'engine'>): Promise<EvalReport & { detail: SuggestScores }> {
  const started = Date.now();
  await useModel(demo, task, provider, choice);
  const meter = metered(provider);
  const models = only(meter.provider);
  const cases = task === 'suggest-categories' ? categoryCases(demo.store) : earmarkCases(demo.store);
  const results: { id: string; answer: string | null; got: string | null }[] = [];
  for (const c of cases) results.push({ id: c.id, answer: c.answer, got: c.read(await askOne(models, demo, task, provider, choice, c.question)) });
  const detail = scoreSuggestions(results);
  return {
    ...report({
      task,
      engine: provider.meta.id,
      model: choice.model ?? 'script',
      promptVersion: task === 'suggest-categories' ? SUGGEST_PROMPT_VERSION : EARMARK_SUGGEST_PROMPT_VERSION,
      scores: { accuracy: detail.accuracy, precision: detail.precision, recall: detail.recall, abstains: detail.abstains },
      cases: results.map((r) => ({ id: r.id, ok: r.got === r.answer, notes: [r.answer === null ? `suggested ${r.got} where the words say nothing` : r.got === null ? `suggested nothing (${r.answer})` : `suggested ${r.got}, not ${r.answer}`] })),
      costUsd: meter.cost(),
      seconds: (Date.now() - started) / 1000,
    }),
    detail,
  };
}

/** The script that gives every answer the set has, and none where there is none. */
export function suggestScript(cases: Labelled<string>[], task: SuggestTask): (req: UnifiedModelRequest) => unknown {
  return (req) => {
    const c = cases.find((x) => x.question.prompt === req.prompt);
    if (!c) throw new Error('A payment not in the set.');
    return task === 'suggest-categories' ? { category: c.answer, confidence: c.answer ? 'high' : 'low' } : { choice: c.answer ?? 'leave', reason: 'What its reference says.', confidence: 'high' };
  };
}

async function cli(): Promise<number> {
  const args = evalArgs();
  const demo = await openDemo();
  try {
    const both: SuggestTask[] = ['suggest-categories', 'suggest-earmarks'];
    const tasks = args.flags.has('categories') ? both.slice(0, 1) : args.flags.has('earmarks') ? both.slice(1) : both;
    const real = args.engine ? await configured(args) : undefined;
    let code = 0;
    for (const task of tasks) {
      const cases = task === 'suggest-categories' ? categoryCases(demo.store) : earmarkCases(demo.store);
      const provider = real?.provider ?? scripted(scriptedMeta(), suggestScript(cases, task));
      console.log(`\n${cases.length} payments of the demo data, ${TASKS[task].label.toLowerCase()}, by ${real ? `${provider.meta.label} / ${args.model}` : 'the script (no model: --engine and --model try one)'}`);
      const { detail, ...kept } = await runSuggestEval(demo, task, provider, real?.choice ?? { model: 'script' });
      console.log(`  ${detail.right} right, ${detail.wrong} wrong, ${detail.missed} missed; ${detail.abstained} rightly left, ${detail.guessed} guessed`);
      code = Math.max(code, await finish(kept, { keep: Boolean(real) }));
    }
    await real?.close();
    return code;
  } finally {
    await demo.close();
  }
}

if (isMain(import.meta.url)) main(cli);
