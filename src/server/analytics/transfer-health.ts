// Transfers whose legs do not add up to nothing. The two legs of a transfer are one amount, out of one
// account and into another, so a group that nets to anything else links payments that are not the
// same money (or lost a leg), and hides real money in or out. Read only: it finds them, and changes
// nothing.

import { fromMinor, toMinor } from '../../shared/money';
import type { Transaction } from '../../shared/schema';
import type { Store } from '../store';

export interface UnbalancedTransferGroup {
  transferGroup: string;
  /** What its rows add up to in each currency they are in that does not come to nothing. */
  net: { currency: string; amount: number }[];
  /** Its rows, the earliest first. */
  rows: Pick<Transaction, 'id' | 'accountId' | 'date' | 'amount' | 'currency' | 'description'>[];
}

/** Every transfer group whose rows do not net to £0.00, to the penny, the latest first. */
export function findUnbalancedTransferGroups(store: Pick<Store, 'allTransactions'>): UnbalancedTransferGroup[] {
  const groups = new Map<string, Transaction[]>();
  for (const t of store.allTransactions()) {
    if (!t.transferGroup) continue;
    const rows = groups.get(t.transferGroup);
    if (rows) rows.push(t);
    else groups.set(t.transferGroup, [t]);
  }
  const out: UnbalancedTransferGroup[] = [];
  for (const [transferGroup, rows] of groups) {
    const sums = new Map<string, number>();
    for (const t of rows) sums.set(t.currency, (sums.get(t.currency) ?? 0) + toMinor(t.amount));
    const net = [...sums].filter(([, minor]) => minor !== 0).map(([currency, minor]) => ({ currency, amount: fromMinor(minor) }));
    if (!net.length) continue;
    rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    out.push({ transferGroup, net, rows: rows.map(({ id, accountId, date, amount, currency, description }) => ({ id, accountId, date, amount, currency, description })) });
  }
  const latest = (g: UnbalancedTransferGroup) => g.rows.at(-1)!.date;
  return out.sort((a, b) => latest(b).localeCompare(latest(a)) || a.transferGroup.localeCompare(b.transferGroup));
}
