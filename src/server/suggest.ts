// Suggesting categories for the payments your rules leave (src/shared/tasks.ts, `suggest-categories`;
// DECISIONS 2026-10-04). The categoriser (src/shared/categorise.ts) decides first: your rules,
// transfers between your accounts, the merchant list, the bank's category. What it leaves without a
// category goes to a model, one payment description at a time (the local one matched 20 of 22
// merchants in the service's tests, but only 9 of 18 transfers between your own accounts, which is
// why the rules go first), and what it suggests becomes one proposal you review: nothing is
// categorised until you apply it. It runs on the local model, and the payments never leave this
// machine, unless you allow an outside provider for this task (agents/suggest-model.ts).

import { movesDirectorLoan } from '../shared/company';
import type { Transaction } from '../shared/schema';
import { balanceModeOf } from '../shared/accounts';
import { CategoryIndex } from '../shared/categories';
import { descriptionKey } from '../shared/merchants';
import { runSuggestions, type SuggestOptions, type SuggestQuestion } from './agents/suggest-model';
import { paidInto, personParties } from './analytics/queue';
import type { Config } from './config';
import { ModelRuntime } from './models/runtime';
import { ProposalProblems, type ProposalService } from './proposals';
import { StoreError, type Store } from './store';

export const SUGGEST_PROMPT_VERSION = 'suggest-categories-1';
/** Descriptions asked about in one run (each takes a few seconds), newest first. */
export const MAX_SUGGEST = 60;

/** Payments the categoriser left without a category, that you have not categorised, grouped by what they say. */
export function leftUncategorised(store: Store, limit = MAX_SUGGEST): { key: string; rows: Transaction[] }[] {
  const groups = new Map<string, Transaction[]>();
  // Payments with people, and cash and cheques paid in, are yours to decide (To categorise →
  // People and cash), and a valued account's moves are not payments: none goes to the model.
  const people = personParties(store);
  const cash = paidInto(store);
  const market = new Set(store.accounts.filter((a) => balanceModeOf(a) === 'market').map((a) => a.id));
  const rows = store
    .transactions()
    .filter((t) => !t.category && t.categorisedBy !== 'user' && !t.transferGroup && !movesDirectorLoan(t, store) && !t.splits?.length && !people.has(t.id) && !cash.has(t.id) && !market.has(t.accountId))
    .sort((a, b) => b.date.localeCompare(a.date));
  for (const t of rows) {
    // Money in and money out under one description are different things (a refund, a purchase).
    const key = `${t.amount < 0 ? 'out' : 'in'}|${t.accountId}|${descriptionKey(t.payee ?? t.description)}`;
    const g = groups.get(key);
    if (g) g.push(t);
    else if (groups.size < limit) groups.set(key, [t]);
  }
  return [...groups.entries()].map(([key, rows]) => ({ key, rows }));
}

const SYSTEM = `You categorise one payment from a UK bank account for a private personal-finance app.
- Choose the category it belongs in from the list, by what the description says: the shop, service or payee.
- Use null when the description does not say what it is (a person's name, a reference, a bank code), or when you are unsure. A wrong category is worse than none.
- A payment between the owner's own accounts is a transfer only when the description says so; otherwise null.
- Answer with the category id only, and how sure you are.`;

/** The question about one payment (`count`: how many say the same), and the categories it may be given. */
export function categoryQuestion(store: Store): { ids: string[]; nameOf: (id: string) => string; ask: (t: Transaction, count: number) => SuggestQuestion } {
  const index = new CategoryIndex(store.categories);
  const categories = store.categories
    .filter((c) => c.parent && !c.hidden && (c.kind === 'expense' || c.kind === 'income' || c.kind === 'transfer'))
    .map((c) => ({ id: c.id, name: c.name, group: index.get(c.parent)?.name, kind: c.kind }));
  const ids = categories.map((c) => c.id);
  const schema = { type: 'object', additionalProperties: false, required: ['category', 'confidence'], properties: { category: { type: ['string', 'null'], enum: [...ids, null] }, confidence: { type: 'string', enum: ['high', 'medium', 'low'] } } };
  return {
    ids,
    nameOf: (id) => categories.find((c) => c.id === id)?.name ?? id,
    ask: (t, count) => {
      const dir = t.amount < 0 ? 'money out' : 'money in';
      const fit = categories.filter((c) => (t.amount < 0 ? c.kind !== 'income' : c.kind !== 'expense'));
      return {
        system: SYSTEM,
        schema: { name: 'category', schema },
        prompt: [
          `Payment: "${t.description}"${t.payee && t.payee !== t.description ? ` (payee as cleaned: "${t.payee}")` : ''}`,
          `It is ${dir}, £${Math.abs(t.amount).toFixed(2)}, on ${t.date}, from a ${store.account(t.accountId)?.type ?? 'bank'} account${count > 1 ? `; ${count} payments say the same` : ''}.`,
          '',
          'Categories (id: group › name):',
          ...fit.map((c) => `- ${c.id}: ${c.group ? `${c.group} › ` : ''}${c.name}`),
        ].join('\n'),
      };
    },
  };
}

/** The category an answer gives, when it is one of the list and the model is sure enough of it; else none. */
export function categoryIn(output: unknown, ids: readonly string[]): { category: string; confidence: string } | null {
  const out = output as { category?: string | null; confidence?: string } | null;
  return out?.category && out.confidence !== 'low' && ids.includes(out.category) ? { category: out.category, confidence: out.confidence ?? 'medium' } : null;
}

export interface SuggestResult {
  asked: number;
  suggested: number;
  proposalId?: string;
  /** The run stopped early: the model could not take it, or may no longer. */
  stopped?: string;
}

let running = false;

/**
 * Ask the model about each description the categoriser left, and propose what it suggests with medium
 * or high confidence, naming who suggested it. One run at a time.
 */
export async function suggestCategories(store: Store, config: Config, proposals: ProposalService, opts: SuggestOptions & { models?: ModelRuntime | undefined } = {}): Promise<SuggestResult> {
  if (running) throw new StoreError('Categories are being suggested already.', 409);
  const models = opts.models ?? ModelRuntime.fromConfig(config);
  const blocked = models.whyNot('suggest-categories', store.settings);
  if (blocked) throw new StoreError(blocked.message, blocked.status);
  running = true;
  try {
    const groups = leftUncategorised(store);
    if (!groups.length) return { asked: 0, suggested: 0 };
    const { ids, nameOf, ask } = categoryQuestion(store);
    const changes: { key: string; kind: 'set_category'; why: string; transaction: string; category: string }[] = [];
    return await runSuggestions<(typeof groups)[number], SuggestResult>(
      store,
      models,
      {
        task: 'suggest-categories',
        runId: `sug_${Date.now().toString(36)}`,
        promptVersion: SUGGEST_PROMPT_VERSION,
        title: `Suggest categories for ${groups.length} payment description${groups.length === 1 ? '' : 's'}`,
        reason: 'Suggest categories for the payments the rules leave',
        items: groups,
        question: (g) => ask(g.rows[0]!, g.rows.length),
        take: (g, output, by) => {
          const out = categoryIn(output, ids);
          if (!out) return;
          for (const row of g.rows.slice(0, 50)) {
            if (changes.length >= 400) break;
            changes.push({ key: `c${changes.length + 1}`, kind: 'set_category', why: `Suggested by ${by}: it read “${row.description}” as ${nameOf(out.category)}, with ${out.confidence} confidence. Nothing your rules, the merchant list or the bank said placed it.`, transaction: row.id, category: out.category });
          }
        },
        finish: async ({ asked, by, provenance, stopped }, transcript) => {
          const early = stopped ? { stopped } : {};
          if (!changes.length) return { asked, suggested: 0, ...early };
          const input = (list: typeof changes) => ({
            title: `Categories for ${list.length} payment${list.length === 1 ? '' : 's'} the rules leave`,
            summary: `Suggested by ${by.join(' and ')}, from the descriptions of payments that nothing else placed: a category for each it was sure enough of (${asked} descriptions asked about). Check each against the description before you apply it: it is a guess from the words, not a fact.`,
            changes: list,
          });
          let kept = changes;
          let proposal: { proposal: { id: string } };
          try {
            proposal = await proposals.create(input(kept), provenance);
          } catch (err) {
            // Payments categorised meanwhile no longer fit: leave them out and propose the rest.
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
