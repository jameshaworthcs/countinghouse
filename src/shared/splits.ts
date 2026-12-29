// Splitting a payment across categories: the lines a receipt suggests (shared by the server and the
// review in the transaction drawer).

import { apportion, fromMinor, isMoney, toMinor } from './money';
import type { Receipt, Transaction } from './schema';

/** How many lines a split has: with one, a payment has a category and no split. */
export const SPLIT_LINES = { min: 2, max: 30 } as const;

/** How long a split line's category may be. A receipt's reading may name a longer one. */
export const SPLIT_CATEGORY = { min: 1, max: 64 } as const;

/**
 * Split lines proposed from a receipt's reading: its lines added up by category (a line with none
 * goes to the transaction's own), and what the receipt does not account for (a tip, cashback) stays
 * with the transaction's category too, so the lines always add up to the payment. Each is signed like
 * the payment, as a split is saved: a category that comes to the other way (a discount or a voucher in
 * one of its own) is taken off the others, each by its share of them. Empty when it could
 * not be saved: with fewer or more lines than a split has (`SPLIT_LINES`), a category no line can have
 * (`SPLIT_CATEGORY`), or amounts too big to add up to the penny.
 */
export function proposedSplit(t: Pick<Transaction, 'amount' | 'category'>, reading: NonNullable<Receipt['reading']>): { category: string; amount: number }[] {
  const own = t.category ?? (t.amount < 0 ? 'other-expense' : 'other-income');
  // No sum below comes to more than this one, so all of them are exact when it is.
  if (!Number.isSafeInteger(reading.lines.reduce((s, l) => s + Math.abs(toMinor(l.amount)), Math.abs(toMinor(t.amount))))) return [];
  const byCategory = new Map<string, number>();
  for (const l of reading.lines) {
    const c = l.category ?? own;
    byCategory.set(c, (byCategory.get(c) ?? 0) + toMinor(l.amount));
  }
  const rest = toMinor(t.amount) - [...byCategory.values()].reduce((s, v) => s + v, 0);
  if (rest !== 0) byCategory.set(own, (byCategory.get(own) ?? 0) + rest);
  const total = toMinor(t.amount);
  const bought = [...byCategory.entries()].filter(([, v]) => v !== 0 && Math.sign(v) === Math.sign(total));
  const parts = bought.length ? apportion(total, bought.map(([, v]) => Math.abs(v))) : [];
  const lines = bought.flatMap(([category], i) => (parts[i] ? [{ category, amount: fromMinor(parts[i]) }] : []));
  const exact = parts.every((part) => toMinor(fromMinor(part)) === part);
  const fits = exact && lines.every((l) => isMoney(l.amount) && l.category.length >= SPLIT_CATEGORY.min && l.category.length <= SPLIT_CATEGORY.max);
  return fits && lines.length >= SPLIT_LINES.min && lines.length <= SPLIT_LINES.max ? lines : [];
}
