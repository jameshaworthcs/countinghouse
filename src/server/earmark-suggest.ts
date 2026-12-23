// Suggesting decisions for Set aside's payments to check (src/shared/tasks.ts, `suggest-earmarks`;
// docs/FORMULAS.md §21). Only when you ask, only with its switch on (Settings → Set aside), and on the
// local model, so that the payments never leave this machine, unless you allow an outside provider for
// this task (agents/suggest-model.ts). Each payment to check goes to the model with its question, the pot's rules in words and your earlier decisions with their reasons;
// what it is sure enough of becomes one proposal of `decide_earmark_flow` changes, which you review.
// Nothing is decided until you apply it; it never re-decides a payment you decided, nor asks again
// about one whose suggestion you dismissed.

import { EFFECT_WORDS } from '../shared/earmarks';
import { descriptionKey } from '../shared/merchants';
import { formatMoney } from '../shared/money';
import type { EarmarkEffect, Transaction } from '../shared/schema';
import { runSuggestions, type SuggestOptions, type SuggestQuestion } from './agents/suggest-model';
import type { Analytics } from './analytics';
import { EFFECTS_IN, EFFECTS_OUT } from './analytics/earmarks';
import type { Config } from './config';
import { ModelRuntime } from './models/runtime';
import { ProposalProblems, type ProposalService } from './proposals';
import { StoreError, type Store } from './store';

export const EARMARK_SUGGEST_PROMPT_VERSION = 'suggest-earmarks-1';
/** Payments asked about in one run. */
export const MAX_EARMARK_SUGGEST = 25;

const SYSTEM = `You help decide what one payment did to a pot of money set aside inside a UK person's everyday bank accounts, for a private personal-finance app.
- The app could not tell from the data, and says why. It also says what it counts for now (its suggestion).
- Choose "as-suggested" when the suggestion fits, one effect for the whole payment when the evidence says so (the payment's reference, a matching earlier decision of the owner's, the pot's rules), or "leave" when it is the owner's own intention that decides (savings of their own or money put back, for example) and nothing shows which. A wrong decision is worse than none.
- reason: one short sentence the owner will read, saying what you went on. British English.`;

export interface EarmarkSuggestResult {
  asked: number;
  suggested: number;
  proposalId?: string;
  stopped?: string;
}

let running = false;

/** The payments to check that are worth asking about: undecided, not proposed already, in the data. */
export function toAsk(store: Store, analytics: Analytics, proposals: ProposalService): { pot: string; t: Transaction; question: string; suggestion?: { effect: EarmarkEffect; amount: number }[] }[] {
  const r = analytics.earmarks().result;
  const setup = store.earmarks;
  if (!r || !setup) return [];
  const proposed = new Set(proposals.list().pending.flatMap((v) => v.proposal.changes.flatMap((c) => (c.kind === 'decide_earmark_flow' ? [c.transaction] : []))));
  const out: ReturnType<typeof toAsk> = [];
  for (const c of r.toCheck) {
    if (c.kind === 'stale-decision') continue;
    for (const id of c.transactionIds) {
      const t = store.transaction(id);
      if (!t || setup.decisions[id] || proposed.has(id)) continue;
      const suggestion = c.suggestion?.find((s) => s.transactionId === id)?.parts;
      out.push({ pot: c.pot, t, question: c.question, ...(suggestion ? { suggestion } : {}) });
      if (out.length >= MAX_EARMARK_SUGGEST) return out;
    }
  }
  return out;
}

function prompt(store: Store, item: ReturnType<typeof toAsk>[number]): string {
  const setup = store.earmarks!;
  const pot = setup.pots.find((p) => p.id === item.pot)!;
  const t = item.t;
  const key = descriptionKey(t.description);
  const decisions = Object.entries(setup.decisions).map(([id, d]) => ({ d, t: store.transaction(id) }));
  const similar = decisions.filter((x) => x.t && x.t.accountId === t.accountId && descriptionKey(x.t.description) === key).slice(-5);
  const recent = decisions.sort((a, b) => b.d.decidedAt.localeCompare(a.d.decidedAt)).slice(0, 8);
  const line = (x: (typeof decisions)[number]) => `- ${x.d.seen.date}, ${formatMoney(x.d.seen.amount)}${x.t ? ` "${x.t.description}"` : ''}: ${x.d.parts.map((p) => `${EFFECT_WORDS[p.effect].toLowerCase()} ${formatMoney(p.amount)}`).join(', ')}. Reason: ${x.d.reason}`;
  return [
    `Pot: ${pot.name}${pot.purpose ? ` (${pot.purpose})` : ''}, counted from ${pot.start}.`,
    `Its rules, in order: ${pot.rules.map((r) => `${r.name} (${EFFECT_WORDS[r.effect].toLowerCase()})`).join('; ') || 'none'}.`,
    '',
    `Payment: "${t.description}", ${formatMoney(t.amount)} on ${t.date}, ${t.amount < 0 ? 'money out' : 'money in'}, in ${store.account(t.accountId)?.name ?? t.accountId}.`,
    `Why the app asks: ${item.question}`,
    item.suggestion ? `Counted for now: ${item.suggestion.map((p) => `${EFFECT_WORDS[p.effect].toLowerCase()} ${formatMoney(p.amount)}`).join(', ')}.` : '',
    '',
    similar.length ? `The owner's decisions for payments like it:\n${similar.map(line).join('\n')}` : 'The owner has decided no payment like it.',
    recent.length ? `The owner's latest decisions:\n${recent.map(line).join('\n')}` : '',
    '',
    `Effects: ${(t.amount < 0 ? EFFECTS_OUT : EFFECTS_IN).map((e) => `${e} = ${EFFECT_WORDS[e].toLowerCase()}`).join('; ')}.`,
  ]
    .filter((s, i, all) => s !== '' || all[i - 1] !== '')
    .join('\n');
}

/** The question about one payment to check, and the effects its answer may give. */
export function earmarkQuestion(store: Store, item: ReturnType<typeof toAsk>[number]): SuggestQuestion {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['choice', 'reason', 'confidence'],
    properties: { choice: { type: 'string', enum: [...(item.suggestion ? ['as-suggested'] : []), ...effectsFor(item), 'leave'] }, reason: { type: 'string' }, confidence: { type: 'string', enum: ['high', 'medium', 'low'] } },
  };
  return { system: SYSTEM, prompt: prompt(store, item), schema: { name: 'decision', schema } };
}
const effectsFor = (item: ReturnType<typeof toAsk>[number]): readonly EarmarkEffect[] => (item.t.amount < 0 ? EFFECTS_OUT : EFFECTS_IN);

/** What an answer decides for the payment, when the model is sure enough and does not leave it; else none. */
export function decisionIn(output: unknown, item: ReturnType<typeof toAsk>[number]): { parts: { effect: EarmarkEffect; amount: number }[]; reason: string; confidence: string } | null {
  const out = output as { choice: string; reason: string; confidence: string };
  if (out.confidence === 'low' || out.choice === 'leave') return null;
  const effect = effectsFor(item).find((e) => e === out.choice);
  const parts = out.choice === 'as-suggested' ? item.suggestion : effect ? [{ effect, amount: Math.abs(item.t.amount) }] : undefined;
  return parts?.length ? { parts, reason: out.reason.trim().slice(0, 400), confidence: out.confidence } : null;
}

/**
 * Ask the model about each payment to check, and propose what it suggests with medium or high
 * confidence, as one proposal naming who suggested it. One run at a time.
 */
export async function suggestEarmarks(store: Store, analytics: Analytics, config: Config, proposals: ProposalService, opts: SuggestOptions & { models?: ModelRuntime | undefined } = {}): Promise<EarmarkSuggestResult> {
  if (running) throw new StoreError('Decisions are being suggested already.', 409);
  if (!store.settings.agents.earmarkSuggest) throw new StoreError('Suggesting set-aside decisions is off: turn it on in Settings → Set aside.', 409);
  if (!store.earmarks) throw new StoreError('Nothing is set aside.', 404);
  const models = opts.models ?? ModelRuntime.fromConfig(config);
  const blocked = models.whyNot('suggest-earmarks', store.settings);
  if (blocked) throw new StoreError(blocked.message, blocked.status);
  running = true;
  try {
    // A payment whose suggestion you dismissed is not asked about again.
    const dismissed = new Set<string>();
    for (const d of store.proposals.filter((x) => x.status === 'dismissed').slice(0, 100)) {
      const p = await store.readProposal(d.id);
      for (const c of p?.changes ?? []) if (c.kind === 'decide_earmark_flow') dismissed.add(c.transaction);
    }
    const items = toAsk(store, analytics, proposals).filter((i) => !dismissed.has(i.t.id));
    if (!items.length) return { asked: 0, suggested: 0 };
    const changes: { key: string; kind: 'decide_earmark_flow'; why: string; pot: string; transaction: string; parts: { effect: EarmarkEffect; amount: number }[]; was: null }[] = [];
    return await runSuggestions<(typeof items)[number], EarmarkSuggestResult>(
      store,
      models,
      {
        task: 'suggest-earmarks',
        runId: `ems_${Date.now().toString(36)}`,
        promptVersion: EARMARK_SUGGEST_PROMPT_VERSION,
        title: `Suggest set-aside decisions for ${items.length} payment${items.length === 1 ? '' : 's'}`,
        reason: 'Suggest decisions for Set aside’s payments to check',
        items,
        question: (item) => earmarkQuestion(store, item),
        take: (item, output, by) => {
          const d = decisionIn(output, item);
          if (d) changes.push({ key: `c${changes.length + 1}`, kind: 'decide_earmark_flow', why: `${d.reason} (Suggested by ${by}, with ${d.confidence} confidence.)`, pot: item.pot, transaction: item.t.id, parts: d.parts, was: null });
        },
        finish: async ({ asked, by, provenance, stopped }, transcript) => {
          const early = stopped ? { stopped } : {};
          if (!changes.length) return { asked, suggested: 0, ...early };
          const input = (list: typeof changes) => ({
            title: `Set-aside decisions for ${list.length} payment${list.length === 1 ? '' : 's'} to check`,
            summary: `Suggested by ${by.join(' and ')}, from Set aside's payments to check (${asked} asked about), the pot's rules and your earlier decisions: a decision for those it was sure enough of. It is a reading of the evidence, not a fact: check each before you apply it.`,
            changes: list,
          });
          let kept = changes;
          let proposal: { proposal: { id: string } };
          try {
            proposal = await proposals.create(input(kept), provenance);
          } catch (err) {
            // A payment decided meanwhile no longer fits: leave it out and propose the rest.
            if (!(err instanceof ProposalProblems) || !err.problems.length) throw err;
            const bad = new Set(err.problems.map((p) => p.key));
            kept = changes.filter((c) => !bad.has(c.key));
            if (!kept.length) return { asked, suggested: 0, ...early };
            proposal = await proposals.create(input(kept), provenance);
          }
          transcript?.write({ type: 'finance.proposed', proposalId: proposal.proposal.id, changes: kept.length });
          return { asked, suggested: kept.length, proposalId: proposal.proposal.id, ...early };
        },
      },
      opts,
    );
  } finally {
    running = false;
  }
}
