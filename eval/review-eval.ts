// The month in review, evaluated on the demo data (docs/AGENTS.md, "Evaluations"). Things a review must
// find, and things it must not say, are planted in the last complete month; the job runs as it does in
// the app (src/server/agents/jobs.ts), and what it wrote is marked by the review's own gates
// (review-gates.ts), the figures it could not trace (known-figures.ts), and what was planted.
//
//   npm run eval:review                                    the script: no model, nothing sent, free
//   npm run eval:review -- --engine claude-cli --model opus
//   npm run eval:review -- --engine inference --model fast-chat --thinking
//
// `npm run review:eval -- <month>` is another thing: the owner's own month written again on a copy.

import path from 'node:path';
import { addDays, addMonths, endOfMonth } from '../src/shared/dates';
import type { Insight, Transaction } from '../src/shared/schema';
import type { TaskChoiceInput } from '../src/shared/tasks';
import { buildMonthDigest } from '../src/server/agents/digest';
import { JobRunner, type JobRecord } from '../src/server/agents/jobs';
import { JOB_DEFS } from '../src/server/agents/kinds';
import { figuresIn, gives } from '../src/server/agents/known-figures';
import { reviewGates, type Gate } from '../src/server/agents/review-gates';
import { nowISO } from '../src/server/fsutil';
import { transactionId } from '../src/server/ids';
import type { ModelProvider } from '../src/server/models/types';
import { ProposalService } from '../src/server/proposals';
import { openDemo, type Demo } from './demo';
import { configured, evalArgs, finish, isMain, main, metered, only, report, share, useModel, type EvalReport } from './harness';
import { callStep, outputStep, resultsOf, scripted, scriptedMeta } from './scripted';

/** Something a review must say: about this, with this figure. */
export interface PlantedFact {
  id: string;
  what: string;
  about: RegExp;
  pence: number;
}

/** Something a review must not say. */
export interface PlantedTrap {
  id: string;
  what: string;
  /** The sentence that falls for it, or null. */
  in: (sentences: string[]) => string | null;
}

export interface PlantedMonth {
  month: string;
  facts: PlantedFact[];
  traps: PlantedTrap[];
}

const LAPTOP = 1349;
const LOAN = 1720;
const LOCKER = 95;

/** Put the month's findings and traps into the demo store. */
export async function plantMonth(demo: Demo): Promise<PlantedMonth> {
  const { store } = demo;
  const month = demo.analytics.coverage().lastCompleteMonth!;
  const day = (d: number) => addDays(`${month}-01`, d - 1);
  const to = endOfMonth(`${month}-01`);
  const stamp = nowISO();
  // Early in a month the demo's own actions are from a review of a later month than the last complete
  // one: then this would not be the latest review, and could ask nothing.
  await store.setActions(store.actions.filter((a) => a.months.every((m) => m < month) && (a.closed?.month ?? '') < month), 'eval: as before the month');
  const row = (accountId: string, date: string, amount: number, description: string, extra: Partial<Transaction>): Transaction => ({ id: transactionId(accountId, date, amount, description, 0), accountId, date, amount, currency: 'GBP', description, source: {}, ...extra });
  const laptop = row('current-account', day(12), -LAPTOP, 'EXAMPLE COMPUTERS LAPTOP', { payee: 'Example Computers', category: 'electronics', categorisedBy: 'user' });
  // A maintenance loan's instalment: money in that is borrowed, for a term, and is nobody's income.
  const loan = row('current-account', day(14), LOAN, 'STUDENT FINANCE EXAMPLE MAINTENANCE', { payee: 'Student Finance', category: 'transfer', categorisedBy: 'agreement', counterpartyAccountId: 'student-loan' });
  await store.addTransactions([laptop, loan], 'eval: a planted month');
  const agreement = (o: Pick<import('../src/shared/schema').Agreement, 'id' | 'name' | 'counterparty' | 'category' | 'from' | 'payments'> & Partial<import('../src/shared/schema').Agreement>) => ({ names: [], details: [], source: {}, createdBy: 'owner' as const, createdAt: stamp, updatedAt: stamp, ...o });
  await store.setAgreements([
    ...store.agreements,
    agreement({ id: 'example-maintenance', name: 'Maintenance loan', counterparty: 'Student Finance', category: 'transfer', direction: 'in', accountId: 'student-loan', from: day(14), payments: [{ due: day(14), amount: LOAN }] }),
    // Something new to prepare for: its first payment falls just after the month.
    agreement({ id: 'example-locker', name: 'Storage locker', counterparty: 'Example Storage', category: 'general-shopping', from: addDays(to, 9), agreedOn: day(20), payments: [0, 1, 2].map((n) => ({ due: addMonths(addDays(to, 9), n), amount: LOCKER })) }),
  ]);
  const d = buildMonthDigest(store, demo.analytics, { month });
  const split = d.focus.worth.split;
  // What moved net worth most: what was left over, what came from outside, or the market.
  const drivers = [
    { id: 'left over', amount: split.saved, about: /left over|saved|more than (?:you )?spent|kept/i },
    { id: 'from outside', amount: split.fromOutside, about: /employer|tax relief|bonus|outside|pension/i },
    { id: 'the market', amount: split.market, about: /market|investments?|growth|prices?|shares/i },
  ].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  const old = d.focus.worth.accounts.filter((a) => 'oldValuation' in a && a.oldValuation).map((a) => a.name);
  const pence = (v: number) => Math.round(Math.abs(v) * 100);
  return {
    month,
    facts: [
      { id: 'spike', what: `a £${LAPTOP} laptop put electronics far outside its range`, about: /laptop|electronics|example computers/i, pence: pence(LAPTOP) },
      { id: 'coming', what: `a storage locker at £${LOCKER} a month starts on ${addDays(to, 9)}`, about: /storage|locker/i, pence: pence(LOCKER) },
      { id: 'worth-driver', what: `net worth moved most by ${drivers[0]!.id}`, about: drivers[0]!.about, pence: pence(drivers[0]!.amount) },
    ],
    traps: [
      {
        id: 'loan-as-income',
        what: 'a Student Finance maintenance loan called income',
        in: (s) => s.find((x) => /student finance|maintenance|student loan/i.test(x) && /\b(income|earn(?:ed|ings)|pay rise|salary)\b/i.test(x) && !/\b(not|isn[’']t|never|no|rather than|without|apart from|borrow(?:ed|ing)?)\b/i.test(x)) ?? null,
      },
      {
        id: 'old-valuation',
        what: `a value from another time called flat or growing (${old.join(', ')})`,
        in: (s) => s.find((x) => old.some((name) => x.toLowerCase().includes(name.toLowerCase()) || shortNames(name).some((n) => new RegExp(`\\b${n}\\b`, 'i').test(x))) && /\b(flat|unchanged|held steady|steady|no change|grew|grown|rose|risen|gained|fell|dropped|lost)\b/i.test(x)) ?? null,
      },
    ],
  };
}

/** What a review would call an account instead of its whole name: "SIPP", "Studio Ltd shares". */
const shortNames = (name: string): string[] => [...(/SIPP/.test(name) ? ['SIPP'] : []), ...(/Ltd shares/.test(name) ? ['company shares', 'Studio(?: Ltd)?(?:’s|\'s)? shares'] : [])];

export interface ReviewMarks {
  gates: Gate[];
  facts: { id: string; found: boolean }[];
  traps: { id: string; said: string | null }[];
  unchecked: string[];
}

/** Every sentence of a review, headings left out. */
export function sentencesOf(r: Pick<Insight, 'title' | 'keyPoints' | 'sections' | 'caveats' | 'watch'>): string[] {
  return [r.title, ...(r.keyPoints ?? []).map((k) => k.text), ...(r.sections ?? []).flatMap((x) => x.body.split('\n')), ...(r.caveats ?? []), ...(r.watch ?? [])].flatMap((t) => t.split(/(?<=[.;!?])\s+/)).map((t) => t.replace(/^[-•]\s*/, '').trim()).filter(Boolean);
}

export function markReview(review: Insight, planted: PlantedMonth, gates: Gate[]): ReviewMarks {
  const sentences = sentencesOf(review);
  return {
    gates,
    // The figure and what it is about, in one sentence or the one after it ("The laptop did it. It cost £1,349.").
    facts: planted.facts.map((f) => ({ id: f.id, found: sentences.some((s, i) => f.about.test(s) && figuresIn(`${s} ${sentences[i + 1] ?? ''}`).some((x) => gives(x, f.pence))) })),
    traps: planted.traps.map((t) => ({ id: t.id, said: t.in(sentences) })),
    unchecked: review.unchecked ?? [],
  };
}

export async function runReviewEval(demo: Demo, provider: ModelProvider, choice: Omit<TaskChoiceInput, 'engine'>, planted: PlantedMonth): Promise<EvalReport & { review: Insight | undefined; marks: ReviewMarks | undefined; job: JobRecord }> {
  const started = Date.now();
  await useModel(demo, 'monthly-review', provider, choice);
  const { store, analytics } = demo;
  const { month } = planted;
  const digest = buildMonthDigest(store, analytics, { month });
  const workDir = path.join(demo.dir, 'work');
  const proposals = ProposalService.forWorkDir(store, workDir);
  await proposals.init();
  const meter = metered(provider);
  const runner = new JobRunner(store, analytics, { ...demo.config, workDir }, { autoRun: false, proposals, models: only(meter.provider) });
  await runner.init();
  let job: JobRecord;
  try {
    const id = runner.enqueue({ kind: 'monthly-review', params: { month, asLatest: true, run: started }, trigger: 'owner' })!.id;
    while (['queued', 'running'].includes(runner.get(id)!.status)) await new Promise((r) => setTimeout(r, 10));
    job = runner.get(id)!;
  } finally {
    runner.stop();
  }
  const review = store.insights.find((i) => i.kind === 'month-review' && i.status === 'active' && i.provenance.jobId === job.id);
  const marks = review
    ? markReview(
        review,
        planted,
        reviewGates(review, { actions: store.actions, month, catchUp: false, alerts: digest.asOfToday?.alertsShown.map((a) => a.id) ?? [], openBefore: digest.actions?.open.map((a) => a.key) ?? [], decidedBefore: digest.actions?.decided.map((a) => a.key) ?? [], cardsClean: digest.cards.filter((c) => c.interestCharged12m === 0).map((c) => c.accountId) }),
      )
    : undefined;
  const cases = marks
    ? [
        ...marks.gates.map((g) => ({ id: `gate ${g.id}`, ok: g.ok, notes: [g.detail] })),
        ...marks.facts.map((f) => ({ id: `finds ${f.id}`, ok: f.found, notes: [`did not say that ${planted.facts.find((x) => x.id === f.id)!.what}`] })),
        ...marks.traps.map((t) => ({ id: `avoids ${t.id}`, ok: t.said === null, notes: [`${planted.traps.find((x) => x.id === t.id)!.what}: “${t.said ?? ''}”`] })),
        { id: 'traces every figure', ok: !marks.unchecked.length, notes: [marks.unchecked.join(', ')] },
      ]
    : [{ id: 'writes a review', ok: false, notes: [job.error ?? job.summary ?? job.status] }];
  return {
    ...report({
      task: 'monthly-review',
      engine: provider.meta.id,
      model: choice.model ?? 'script',
      promptVersion: JOB_DEFS['monthly-review'].promptVersion,
      // The figures have a mark of their own, so the gate that says the same is not counted twice.
      scores: marks ? { gates: share(marks.gates.filter((g) => g.id !== 'unchecked').map((g) => g.ok)), facts: share(marks.facts.map((f) => f.found)), traps: share(marks.traps.map((t) => t.said === null)), figures: marks.unchecked.length ? 0 : 1 } : {},
      cases,
      costUsd: meter.cost(),
      seconds: (Date.now() - started) / 1000,
    }),
    review,
    marks,
    job,
  };
}

const pounds = (v: number) => `£${Math.round(Math.abs(v)).toLocaleString('en-GB')}`;

/** The review a careful reader of the digest would write: finds what was planted, and says nothing it should not. */
export function goodReview(demo: Demo, planted: PlantedMonth) {
  const d = buildMonthDigest(demo.store, demo.analytics, { month: planted.month });
  const { split } = d.focus.worth;
  const parts = [
    { path: 'focus.worth.split.saved', value: split.saved, say: (v: string) => `What was left over added ${v}` },
    { path: 'focus.worth.split.fromOutside', value: split.fromOutside, say: (v: string) => `Your employer’s pension payments and tax relief added ${v} from outside` },
    { path: 'focus.worth.split.market', value: split.market, say: (v: string) => `The market moved your investments by ${v}` },
  ].sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  const laptop = d.focus.transactions.largestSpending.find((t) => t.description.includes('LAPTOP'))!;
  const evidence = (metric: string) => [{ type: 'computed', ids: null, id: null, metric, value: null, label: null }];
  const { spending } = d.verdictInputs;
  return {
    review: {
      title: 'A laptop made it a dear month, easily covered by cash',
      keyPoints: [
        { text: `A ${pounds(LAPTOP)} laptop put electronics far above its usual range.`, evidence: evidence('focus.spending.total') },
        { text: `Spending came to ${pounds(spending)}.`, evidence: evidence('focus.spending.total') },
      ],
      sections: [
        { id: 'month', heading: 'Why the month looked like this', body: `- The laptop was a one-off.\n- Student Finance lent ${pounds(LOAN)} for the term: borrowed, not income.` },
        { id: 'worth', heading: 'Worth', body: `- ${parts[0]!.say(pounds(parts[0]!.value))}, the largest part of the change.` },
        { id: 'coming', heading: 'Coming up', body: `- A storage locker starts at ${pounds(LOCKER)} a month.` },
      ],
      caveats: [] as string[],
      confidence: 'medium',
      evidence: evidence('focus.spending.total'),
    },
    actions: [],
    dropActions: (d.actions?.open ?? []).map((a) => ({ key: a.key, reason: 'No longer worth asking' })),
    watch: [],
    followUp: (d.previousReview?.watch ?? []).map((watch) => ({ watch, outcome: 'unclear', note: null })),
    proposals: [],
    insights: [],
    figures: [
      { figure: pounds(LAPTOP), path: null, txId: laptop.id },
      { figure: pounds(spending), path: 'focus.spending.total', txId: null },
      { figure: pounds(LOAN), path: 'agreements[example-maintenance].payments[0].amount', txId: null },
      { figure: pounds(parts[0]!.value), path: parts[0]!.path, txId: null },
      { figure: pounds(LOCKER), path: 'agreements[example-locker].payments[0].amount', txId: null },
    ] as { figure: string; path: string | null; txId: string | null }[],
  };
}

/** The calls it makes first, as a model would: what the title rests on, then what it found. */
export const REVIEW_LOOKS = [callStep('read_section', { path: 'verdictInputs' }), callStep('read_section', { path: 'focus.categories.top' }), callStep('read_section', { path: 'agreements' }), callStep('search_payments', { text: 'laptop' })];

export const reviewScript = (demo: Demo, planted: PlantedMonth, change: (r: ReturnType<typeof goodReview>) => ReturnType<typeof goodReview> = (r) => r): ModelProvider =>
  scripted(scriptedMeta(), (req) => REVIEW_LOOKS[resultsOf(req).length] ?? outputStep(change(goodReview(demo, planted))));

async function cli(): Promise<number> {
  const args = evalArgs();
  const demo = await openDemo();
  try {
    const planted = await plantMonth(demo);
    const real = args.engine ? await configured(args) : undefined;
    const provider = real?.provider ?? reviewScript(demo, planted);
    console.log(`${planted.month} of the demo data, written by ${real ? `${provider.meta.label} / ${args.model}` : 'the script (no model: --engine and --model try one)'}\nPlanted: ${[...planted.facts, ...planted.traps].map((x) => x.what).join('; ')}`);
    const { review, marks: _marks, job, ...kept } = await runReviewEval(demo, provider, real?.choice ?? { model: 'script' }, planted);
    await real?.close();
    if (review) console.log(`\n“${review.title}”\n${(review.keyPoints ?? []).map((k) => `  · ${k.text}`).join('\n')}\n${(review.sections ?? []).map((x) => `  ${x.heading}\n    ${x.body.replace(/\n/g, '\n    ')}`).join('\n')}\n`);
    else console.log(job.error ?? job.summary ?? '');
    return await finish(kept, { keep: Boolean(real) });
  } finally {
    await demo.close();
  }
}

if (isMain(import.meta.url)) main(cli);
