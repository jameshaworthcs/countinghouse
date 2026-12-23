// Transfers that are not two sides of one: their legs do not add up to nothing, or are not on one side.
// The two legs of a transfer are one amount, out of one account and into another, both yours or both
// one company's. A group that nets to anything else links payments that are not the same money (or
// lost a leg), and one across the line hides money between you and a company; either hides real money
// in or out. Read only: it finds them, and changes nothing.

import { sideOf } from '../../shared/accounts';
import { fromMinor, toMinor } from '../../shared/money';
import type { Transaction } from '../../shared/schema';
import type { Store } from '../store';

export interface UnbalancedTransferGroup {
  transferGroup: string;
  /** Whose rows these are: yours, one company's, or (a problem in itself) more than one side's. */
  side: 'personal' | 'company' | 'across';
  /** The company whose they are, when they are one company's. */
  companyId?: string;
  /** `unbalanced`: they do not come to nothing. `across-sides`: yours with a company's, or two companies'. */
  problems: ('unbalanced' | 'across-sides')[];
  /** What its rows add up to in each currency they are in that does not come to nothing. */
  net: { currency: string; amount: number }[];
  /** Its rows, the earliest first, each with its company when it is a company's. */
  rows: (Pick<Transaction, 'id' | 'accountId' | 'date' | 'amount' | 'currency' | 'description'> & { companyId?: string })[];
}

/** Every transfer group whose rows do not net to £0.00, to the penny, or are on two sides; the latest first. */
export function findUnbalancedTransferGroups(store: Pick<Store, 'allTransactions' | 'account'>): UnbalancedTransferGroup[] {
  const groups = new Map<string, Transaction[]>();
  for (const t of store.allTransactions()) {
    if (!t.transferGroup) continue;
    const rows = groups.get(t.transferGroup);
    if (rows) rows.push(t);
    else groups.set(t.transferGroup, [t]);
  }
  const out: UnbalancedTransferGroup[] = [];
  for (const [transferGroup, list] of groups) {
    const sums = new Map<string, number>();
    for (const t of list) sums.set(t.currency, (sums.get(t.currency) ?? 0) + toMinor(t.amount));
    const net = [...sums].filter(([, minor]) => minor !== 0).map(([currency, minor]) => ({ currency, amount: fromMinor(minor) }));
    const sides = new Set(list.map((t) => sideOf(store.account(t.accountId))));
    const problems = [...(net.length ? (['unbalanced'] as const) : []), ...(sides.size > 1 ? (['across-sides'] as const) : [])];
    if (!problems.length) continue;
    const [only] = sides;
    const rows = [...list]
      .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
      .map(({ id, accountId, date, amount, currency, description }) => {
        const companyId = sideOf(store.account(accountId));
        return { id, accountId, date, amount, currency, description, ...(companyId ? { companyId } : {}) };
      });
    out.push({ transferGroup, side: sides.size > 1 ? 'across' : only ? 'company' : 'personal', ...(sides.size === 1 && only ? { companyId: only } : {}), problems, net, rows });
  }
  const latest = (g: UnbalancedTransferGroup) => g.rows.at(-1)!.date;
  return out.sort((a, b) => latest(b).localeCompare(latest(a)) || a.transferGroup.localeCompare(b.transferGroup));
}
