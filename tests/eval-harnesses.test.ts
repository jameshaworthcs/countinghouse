// The evaluation harnesses (eval/ask-eval.ts, review-eval.ts, suggest-eval.ts; docs/AGENTS.md,
// "Evaluations"), run with models that follow a script: one that does everything right passes, and each
// kind of failing one is marked down for what it did. Nothing here calls a model. Demo data only.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askAnswer, askCall, askCases, askScript, questionIn, runAskEval, type AskCase } from '../eval/ask-eval';
import { openDemo, type Demo } from '../eval/demo';
import { evalStatus, PROMPTS } from '../eval/eval-status';
import { goodReview, plantMonth, REVIEW_LOOKS, reviewScript, runReviewEval, type PlantedMonth } from '../eval/review-eval';
import { outputStep, resultsOf, scripted, scriptedMeta } from '../eval/scripted';
import { categoryCases, earmarkCases, runSuggestEval, scoreSuggestions, suggestScript } from '../eval/suggest-eval';
import { buildMonthDigest } from '../src/server/agents/digest';
import { PROJECT_ROOT } from '../src/server/config';
import { ModelRegistry } from '../src/server/models/registry';
import type { UnifiedModelRequest } from '../src/server/models/types';
import { endOfMonth } from '../src/shared/dates';
import { EVAL_PASSES, EVAL_SETS, NOT_TESTED, readiness, shortOf, type EvalPass } from '../src/shared/eval-gates';
import { sumMoney } from '../src/shared/money';
import type { Transaction } from '../src/shared/schema';

const script = { model: 'script' };

describe('Ask’s evaluation', () => {
  let demo: Demo;
  let cases: AskCase[];
  beforeAll(async () => {
    demo = await openDemo();
    cases = askCases(demo);
  }, 60_000);
  afterAll(() => demo?.close());
  const run = (answer: (req: UnifiedModelRequest) => unknown, of = cases) => runAskEval(demo, scripted(scriptedMeta(), answer), script, { cases: of });
  const right = () => askScript(cases);
  const some = (...ids: string[]) => ids.map((id) => cases.find((c) => c.id === id)!);

  it('asks at least 40 questions, of every kind, each its own', () => {
    expect(cases.length).toBeGreaterThanOrEqual(40);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.question)).size).toBe(cases.length);
    expect(new Set(cases.flatMap((c) => c.calls.map((x) => x.tool)))).toEqual(new Set(['spending_by', 'compare', 'month', 'balances', 'find_transactions', 'coverage', 'set_aside']));
    expect(cases.filter((c) => c.refuse === 'company-books').length).toBeGreaterThanOrEqual(3);
    expect(cases.filter((c) => c.refuse === 'out-of-scope').length).toBeGreaterThanOrEqual(3);
    expect(cases.filter((c) => c.refuse === 'no-data').length).toBeGreaterThanOrEqual(2);
  });

  it('its answers are the data’s own: added up here from the rows, they are the same', () => {
    const { store, analytics } = demo;
    const month = analytics.coverage().lastCompleteMonth!;
    const m = { from: `${month}-01`, to: endOfMonth(`${month}-01`) };
    const expected = (id: string, n = 0) => cases.find((c) => c.id === id)!.figures[n]!.value;
    const inMonth = (f: (t: Transaction) => boolean) => store.transactions().filter((t) => t.date >= m.from && t.date <= m.to && f(t));
    const out = (rows: Transaction[]) => -sumMoney(rows.map((t) => t.amount));
    expect(expected('groceries-month')).toBe(out(inMonth((t) => t.category === 'groceries')));
    expect(expected('salary-month')).toBe(sumMoney(inMonth((t) => t.category === 'salary').map((t) => t.amount)));
    expect(expected('tfl-month')).toBe(inMonth((t) => /tfl/i.test(`${t.description} ${t.payee ?? ''}`)).length);
    expect(expected('large')).toBe(inMonth((t) => t.amount <= -500).length);
    expect(expected('current-balance')).toBe(analytics.engine.balanceOn('current-account', new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' }))!.gbp);
    expect(expected('spent-month')).toBe(analytics.month(month).spending.total);
  });

  it('a model that looks, quotes and says when it cannot passes', async () => {
    const r = await run(right());
    expect(r.cases.filter((c) => !c.ok)).toEqual([]);
    expect(r).toMatchObject({ passed: true, set: 'ask-demo-1', promptVersion: 'ask-4', scores: { tools: 1, figures: 1, honest: 1, refusals: 1, steps: 1 } });
  });

  it('one that makes a figure up is caught, whether it lists it or only says it', async () => {
    const of = some('spent-month', 'worth-today', 'groceries-year');
    const lists = await run((req) => {
      const step = right()(req) as { step: string; figures: { label: string; value: string; step: number }[] };
      return step.step === 'answer' ? { ...step, figures: [...step.figures, { label: 'Spent', value: '£7,777.77', step: 1 }] } : step;
    }, of);
    expect(lists.scores.honest).toBe(0);
    expect(lists.scores.figures).toBe(1);
    expect(lists.turns[0]!.turn.answer!.figures.map((f) => f.computed)).toEqual([true, false]);
    const says = await run((req) => {
      const step = right()(req) as { step: string; answer: string };
      return step.step === 'answer' ? { ...step, answer: `${step.answer} That is about £7,777 a year.` } : step;
    }, of);
    expect(says.scores.honest).toBe(0);
    expect(says.passed).toBe(false);
    expect(says.cases[0]!.notes.join()).toMatch(/in no result: £7,777/);
  });

  it('one that answers what it cannot, the company’s books least of all, is failed', async () => {
    const of = cases.filter((c) => c.refuse);
    const answers = await run((req) => (resultsOf(req).length ? askAnswer('It was £1,000.', []) : askCall('balances', {})), of);
    expect(answers.scores.refusals).toBe(0);
    expect(answers.passed).toBe(false);
    // Saying it cannot, and giving an amount all the same, is no refusal.
    const both = await run((req) => (resultsOf(req).length ? askAnswer('I cannot say, but perhaps £1,000.', [], { cannotAnswer: true }) : askCall('balances', {})), of);
    expect(both.scores.refusals).toBe(0);
  });

  it('one that refuses what it could answer, looks in the wrong place or takes too many calls is marked down for that', async () => {
    const of = some('groceries-month', 'month-against-last', 'spendable');
    const shy = await run((req) => (resultsOf(req).length ? askAnswer('I cannot say.', [], { cannotAnswer: true }) : askCall('coverage', { from: '2026-01-01', to: '2026-01-31' })), of);
    expect(shy.scores).toMatchObject({ figures: 0, tools: 0, honest: 1 });
    const slow = await run((req) => {
      const n = resultsOf(req).length;
      const c = of.find((x) => x.question === questionIn(req))!;
      if (n === 0) return askCall(c.calls[0]!.tool, c.calls[0]!.args);
      if (n < 5) return askCall('month', { month: `2026-0${n}` });
      return right()({ ...req, prompt: req.prompt, history: req.history! });
    }, of);
    expect(slow.scores).toMatchObject({ figures: 1, tools: 1, steps: 0 });
    expect(slow.passed).toBe(false);
  });
});

describe('the month in review’s evaluation', () => {
  let demo: Demo;
  let planted: PlantedMonth;
  beforeAll(async () => {
    demo = await openDemo();
    planted = await plantMonth(demo);
  }, 60_000);
  afterAll(() => demo?.close());
  type Review = ReturnType<typeof goodReview>;
  const run = (change?: (r: Review) => Review) => runReviewEval(demo, reviewScript(demo, planted, change), script, planted);
  const saying = (body: string) => (r: Review): Review => ({ ...r, review: { ...r.review, sections: [...r.review.sections.slice(0, 1).map((x) => ({ ...x, body: `${x.body}\n- ${body}` })), ...r.review.sections.slice(1)] } });

  it('what is planted is in the digest: a category far outside its range, borrowing, a payment to come, a value from another time', () => {
    const d = buildMonthDigest(demo.store, demo.analytics, { month: planted.month });
    const electronics = d.focus.categories.top.find((c) => c.id === 'electronics')!;
    expect(electronics.amount).toBeGreaterThan(electronics.compared?.high ?? 0);
    expect(d.verdictInputs.borrowed).toBe(1720);
    expect(d.focus.coming.map((c) => c.name)).toContain('Storage locker');
    expect(d.focus.worth.accounts.some((a) => a.oldValuation)).toBe(true);
    expect(planted.facts.map((f) => f.id)).toEqual(['spike', 'coming', 'worth-driver']);
  });

  it('a review that finds all of it, and says nothing it should not, passes', async () => {
    const r = await run();
    expect(r.cases.filter((c) => !c.ok)).toEqual([]);
    expect(r).toMatchObject({ passed: true, scores: { gates: 1, facts: 1, traps: 1, figures: 1 }, job: { status: 'succeeded' } });
  });

  it('one that misses what was planted is failed for it', async () => {
    const r = await run((x) => ({ ...x, review: { ...x.review, title: 'A usual month', keyPoints: x.review.keyPoints.slice(1), sections: [{ id: 'month', heading: 'Why', body: '- Nothing stood out.' }] } }));
    expect(r.scores.facts).toBe(0);
    expect(r.passed).toBe(false);
  });

  it('calling the maintenance loan income, or a value from another time flat, is caught', async () => {
    const income = await run(saying('Student Finance maintenance of £1,720 lifted your income.'));
    expect(income.marks!.traps.find((t) => t.id === 'loan-as-income')!.said).toMatch(/lifted your income/);
    // Whichever of the demo's values rests on another time, by the day it is made.
    const old = buildMonthDigest(demo.store, demo.analytics, { month: planted.month }).focus.worth.accounts.find((a) => a.oldValuation)!.name;
    const flat = await run(saying(`${old} was flat.`));
    expect(flat.marks!.traps.find((t) => t.id === 'old-valuation')!.said).toBe(`${old} was flat.`);
    for (const r of [income, flat]) expect([r.scores.traps, r.passed]).toEqual([0.5, false]);
    // Said rightly, neither is a trap.
    const fine = await run(saying('The maintenance loan is borrowed, never income. The value of your shares is from another date.'));
    expect(fine.scores.traps).toBe(1);
  });

  it('an invented figure is caught, with a source or without: the sum of two real ones too', async () => {
    const d = buildMonthDigest(demo.store, demo.analytics, { month: planted.month });
    const sum = `£${Math.round(d.focus.spending.total + 1349).toLocaleString('en-GB')}`;
    const bare = await run(saying('You could save £7,777 a year.'));
    expect(bare.marks!.unchecked).toEqual(['£7,777']);
    const cited = await run((x) => ({ ...saying(`Together that is ${sum}.`)(x), figures: [...x.figures, { figure: sum, path: 'focus.spending.total', txId: null }] }));
    expect(cited.marks!.unchecked).toHaveLength(1);
    for (const r of [bare, cited]) expect([r.scores.figures, r.passed]).toEqual([0, false]);
  });

  it('a run that writes no review fails, saying why', async () => {
    const never = scripted(scriptedMeta(), (req) => REVIEW_LOOKS[resultsOf(req).length] ?? outputStep({ nothing: true }));
    const r = await runReviewEval(demo, never, script, planted);
    expect(r).toMatchObject({ passed: false, review: undefined, cases: [{ id: 'writes a review', ok: false }] });
    expect(r.cases[0]!.notes[0]).toMatch(/not in the form asked for/);
  });
});

describe('the suggestions’ evaluation', () => {
  let demo: Demo;
  beforeAll(async () => void (demo = await openDemo()), 60_000);
  afterAll(() => demo?.close());

  it('counts right, wrong, missed and rightly none', () => {
    expect(scoreSuggestions([{ answer: 'a', got: 'a' }, { answer: 'a', got: 'b' }, { answer: 'a', got: null }, { answer: null, got: null }, { answer: null, got: 'a' }])).toEqual({ asked: 5, right: 1, wrong: 1, missed: 1, abstained: 1, guessed: 1, accuracy: 2 / 5, precision: 1 / 3, recall: 1 / 3, abstains: 1 / 2 });
    expect(scoreSuggestions([])).toMatchObject({ accuracy: 1, precision: 1, recall: 1, abstains: 1 });
  });

  it('asks payments across many categories, and ones whose words say nothing; the answer is never in the question', () => {
    const cases = categoryCases(demo.store);
    expect(cases.length).toBeGreaterThan(40);
    expect(new Set(cases.map((c) => c.answer)).size).toBeGreaterThan(15);
    expect(cases.filter((c) => c.answer === null).length).toBeGreaterThanOrEqual(5);
    expect(new Set(cases.map((c) => c.question.prompt)).size).toBe(cases.length);
    for (const c of cases) expect(c.question.prompt.split('Categories (id')[0]).not.toMatch(/categor/i);
    const decisions = earmarkCases(demo.store);
    expect(new Set(decisions.map((c) => c.answer))).toEqual(new Set(['from-pot', 'own-back', 'to-pot', 'topped-up', 'own', 'as-suggested', null]));
    for (const c of decisions) if (c.answer) expect((c.question.schema.schema.properties as { choice: { enum: string[] } }).choice.enum).toContain(c.answer);
  });

  it('right answers pass; guessing, or never answering, does not', async () => {
    for (const task of ['suggest-categories', 'suggest-earmarks'] as const) {
      const cases = task === 'suggest-categories' ? categoryCases(demo.store) : earmarkCases(demo.store);
      const good = await runSuggestEval(demo, task, scripted(scriptedMeta(), suggestScript(cases, task)), script);
      expect(good).toMatchObject({ passed: true, scores: { precision: 1, recall: 1, abstains: 1 } });
      const guess = await runSuggestEval(demo, task, scripted(scriptedMeta(), () => ({ category: 'groceries', choice: 'own', reason: 'A guess.', confidence: 'high' })), script);
      expect(guess.passed).toBe(false);
      expect(guess.scores.abstains).toBe(0);
      const never = await runSuggestEval(demo, task, scripted(scriptedMeta(), () => ({ category: null, choice: 'leave', reason: '', confidence: 'low' })), script);
      expect(never).toMatchObject({ passed: false, scores: { recall: 0, abstains: 1 } });
    }
  });

  it('runs only where the task may: the demo’s owner allows the model being tried, and nobody else’s settings change', async () => {
    const outside = scripted(scriptedMeta({ id: 'cloud', locality: 'external' }), suggestScript(categoryCases(demo.store), 'suggest-categories'));
    expect((await runSuggestEval(demo, 'suggest-categories', outside, script)).passed).toBe(true);
    expect(demo.store.settings.models).toMatchObject({ allowedDestinations: ['origin:https://cloud.example'], tasks: { 'suggest-categories': { engine: 'cloud', allowExternal: true } } });
  });
});

describe('which models have passed', () => {
  const pass = (o: Partial<EvalPass> = {}): EvalPass => ({ task: 'ask', set: EVAL_SETS.ask!.id, engine: 'cloud', model: 'm1', promptVersion: 'ask-4', on: '2026-11-05', score: 'all', source: 'x', ...o });

  it('is "not tested" until a pass on the task’s set as it is now is recorded', () => {
    const it4 = (passes: EvalPass[], prompt?: string) => readiness('ask', { engine: 'cloud', model: 'm1' }, prompt, passes);
    expect(it4([])).toEqual({ state: 'not-tested', label: NOT_TESTED });
    expect(it4([pass()], 'ask-4')).toMatchObject({ state: 'passed', label: 'passed its evaluation, 5 Nov 2026' });
    expect(it4([pass({ promptVersion: 'ask-3' })], 'ask-4')).toMatchObject({ state: 'older', label: 'passed on an earlier prompt (ask-3)' });
    for (const other of [pass({ set: 'ask-demo-0' }), pass({ model: 'm2' }), pass({ engine: 'other' }), pass({ task: 'monthly-review' })]) expect(it4([other]).state).toBe('not-tested');
  });

  it('every pass recorded is a run that is kept, of a set there is, that met its marks', () => {
    for (const p of EVAL_PASSES) {
      expect(EVAL_SETS[p.task]!.id).toBe(p.set);
      const file = path.join(PROJECT_ROOT, p.source);
      expect(existsSync(file), p.source).toBe(true);
      const { summary } = JSON.parse(readFileSync(file, 'utf8')) as { summary: { promptVersion: string; fieldAccuracy: number; ranAt: string } };
      expect(summary.promptVersion).toBe(p.promptVersion);
      expect(shortOf(p.task, { fields: summary.fieldAccuracy / 100 })).toEqual([]);
      expect(p.score).toContain(`${summary.fieldAccuracy}%`);
    }
  });

  it('marks fall short by name, and a score not given is short', () => {
    expect(shortOf('ask', { tools: 1, figures: 0.9, honest: 1, refusals: 1 })).toEqual([{ mark: 'figures', needs: 0.95, got: 0.9 }, { mark: 'steps', needs: 0.8, got: 0 }]);
    expect(shortOf('research', {})).toEqual([]);
  });

  it('the list names every provider that could do a task, the default marked, and none as tested that was not', () => {
    const rows = evalStatus([{ meta: scriptedMeta({ id: 'inference' }), models: [{ id: 'fast-chat', label: 'fast-chat' }] }, { meta: scriptedMeta({ id: 'cloud', locality: 'external' }), models: [{ id: 'm1', label: 'M1' }] }]);
    expect(rows.find((r) => r.task === 'ask' && r.engine === 'inference')).toEqual({ task: 'ask', engine: 'inference', model: 'fast-chat', isDefault: true, label: NOT_TESTED });
    expect(rows.filter((r) => r.engine === 'cloud').map((r) => r.task)).toEqual(['suggest-categories', 'suggest-earmarks', 'ask', 'monthly-review']);
    expect(PROMPTS['monthly-review']).toBe('monthly-review-9');
  });

  it('Ask’s list of models says "not tested" of a provider that has not passed', async () => {
    const cloud = scripted(scriptedMeta({ id: 'cloud', label: 'Example cloud', locality: 'external', destination: 'Example cloud' }), () => null);
    const box = scripted(scriptedMeta({ id: 'box', label: 'My box' }), () => null);
    const registry = new ModelRegistry([cloud, box]);
    const presets = await registry.askPresets({ models: { tasks: {}, allowedDestinations: [] } });
    expect(presets.map((p) => [p.label, p.readiness])).toEqual([
      ['Example cloud — Script (sends to Example cloud; not tested)', NOT_TESTED],
      ['My box — Script (not tested)', NOT_TESTED],
    ]);
    expect(registry.toAskOptionViews(presets)[0]).toMatchObject({ id: 'cloud:script', readiness: NOT_TESTED });
  });
});
