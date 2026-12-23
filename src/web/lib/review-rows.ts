// The rows of an import on its review page: which come first, what the ticked ones come to, and
// which import to open once this one is committed. Pure.

import type { PendingImport } from '../../shared/api';
import { fromMinor, toMinor } from '../../shared/money';
import type { Draft, DraftSection, DraftTransaction } from '../../shared/schema';

export interface RowGroups {
  /** Not recorded yet: what the import is for. */
  fresh: DraftTransaction[];
  /** Perhaps recorded already: yours to judge. */
  possible: DraftTransaction[];
  /** Recorded already; some may know more about the payment than the record does. */
  recorded: DraftTransaction[];
}

/** New rows first, then the ones to judge, then those already imported; each as the document orders them. */
export function groupRows(rows: readonly DraftTransaction[]): RowGroups {
  return {
    fresh: rows.filter((t) => t.status === 'new'),
    possible: rows.filter((t) => t.status === 'possible_duplicate'),
    recorded: rows.filter((t) => t.status === 'duplicate'),
  };
}

/**
 * The rows on screen, top to bottom: what a Shift-click's range and j/k run over, so neither ever
 * reaches a row that is folded away.
 */
export const rowsOnScreen = (g: RowGroups, showRecorded: boolean): DraftTransaction[] => [...g.fresh, ...g.possible, ...(showRecorded ? g.recorded : [])];

/** "12 already imported, 3 adding details": what the folded rows are, before they are opened. */
export function recordedLine(recorded: readonly DraftTransaction[]): string {
  const adding = recorded.filter((t) => t.adds?.include && !t.include).length;
  const again = recorded.filter((t) => t.include).length;
  return [`${recorded.length} already imported`, adding ? `${adding} adding details` : '', again ? `${again} ticked to record again` : ''].filter(Boolean).join(', ');
}

export interface TickedTotal {
  currency: string;
  count: number;
  in: number;
  /** As a positive amount. */
  out: number;
}

/** What the ticked rows come to, by currency: those of a section left out are not counted. */
export function tickedTotals(draft: Pick<Draft, 'sections'>): TickedTotal[] {
  const by = new Map<string, { count: number; in: number; out: number }>();
  for (const s of draft.sections) {
    if (s.target.mode === 'skip') continue;
    for (const t of s.transactions) {
      if (!t.include) continue;
      const m = by.get(s.currency) ?? by.set(s.currency, { count: 0, in: 0, out: 0 }).get(s.currency)!;
      m.count++;
      if (t.amount > 0) m.in += toMinor(t.amount);
      else m.out -= toMinor(t.amount);
    }
  }
  return [...by].map(([currency, m]) => ({ currency, count: m.count, in: fromMinor(m.in), out: fromMinor(m.out) }));
}

/** One category for every ticked row of a section: yours, as if set on each. */
export const categoriseTicked = (s: DraftSection, category: string | undefined): DraftSection => ({
  ...s,
  transactions: s.transactions.map((t) => (t.include ? { ...t, category, categorisedBy: 'user' as const, ruleId: undefined } : t)),
});

/** The words a rule made from a row would look for: its payee where the bank gives one, else its description without the numbers that change. */
export function suggestedMatch(t: Pick<DraftTransaction, 'payee' | 'description'>): string {
  const text = t.description.trim();
  if (t.payee && text.toLowerCase().includes(t.payee.toLowerCase())) return t.payee;
  const words = text
    .replace(/\b(?=\w*\d)[\w/-]{3,}\b/g, ' ')
    .replace(/[^\p{L}\p{N}&'’.\s-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .join(' ');
  // A rule looks for its words as they are in the description: only a run of it that is there.
  return words && text.toLowerCase().includes(words.toLowerCase()) ? words : (text.split(/\s+/)[0] ?? text);
}

/** The rows of a section a new rule catches take its category too, except those you have set. */
export function applyRule(s: DraftSection, rule: { id: string; value: string; category: string }): DraftSection {
  const words = rule.value.toLowerCase();
  return {
    ...s,
    transactions: s.transactions.map((t) => (t.categorisedBy !== 'user' && t.description.toLowerCase().includes(words) ? { ...t, category: rule.category, categorisedBy: 'rule' as const, ruleId: rule.id } : t)),
  };
}

/** Waiting for you, not for a reader: to review, or to map. */
const waits = (p: Pick<PendingImport, 'status'>) => p.status === 'review' || p.status === 'needs_mapping';

type Waiting = Pick<PendingImport, 'id' | 'status'> & { nothingNew?: unknown };

/**
 * The import to open after this one: the next of those waiting for you, round from the first, and
 * one that adds nothing only when no other is left. `now` is the list as it is once this one is
 * committed (it is no longer in it, so only `order`, from before, says what came after it).
 */
export function nextWaiting<T extends Waiting>(order: readonly T[], id: string, now: readonly T[] = order): T | undefined {
  const at = order.findIndex((p) => p.id === id);
  const still = new Map(now.map((p) => [p.id, p]));
  const round = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))].flatMap((p) => still.get(p.id) ?? []);
  // Uploaded meanwhile: after the ones that were waiting already.
  const known = new Set(order.map((p) => p.id));
  const all = [...round, ...now.filter((p) => !known.has(p.id))].filter((p) => p.id !== id && waits(p));
  return all.find((p) => !p.nothingNew) ?? all[0];
}

/** What to look for on a page to find a row there: its amount as statements print one, then its words. */
export const lookFor = (t: Pick<DraftTransaction, 'amount' | 'description'>): string[] => [Math.abs(t.amount).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), t.description.trim().slice(0, 60)].filter(Boolean);
