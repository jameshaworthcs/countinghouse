// What a total in pounds leaves out: rows and figures in a currency Settings has no exchange rate for
// (docs/FORMULAS.md §2). A total that leaves something out always carries this beside it, so nothing
// missing is ever shown as nothing.

import { formatMoney } from './money';

/** What is left out in one currency: how many rows and figures, what they add up to in it, and where they are. */
export interface NotCounted {
  currency: string;
  count: number;
  /** In the currency itself: money in, and money out (negative). */
  in: number;
  out: number;
  /** The accounts and documents they are from, by name. */
  where: string[];
}

/** On a response whose totals leave something out; not there when nothing is. */
export interface WithNotCounted {
  notCounted?: NotCounted[];
}

/** A currency with no exchange rate that something of yours is in, so no figure in pounds has it. */
export interface MissingRate {
  currency: string;
  accounts: { id: string; name: string }[];
  /** Who the tax documents it leaves out are from. */
  documents: string[];
  /** Accounts in another currency, with dividends that had tax taken off in this one. */
  taxTakenOff?: { id: string; name: string }[];
}

/** On Data health, when a currency you use has no exchange rate. */
export interface WithMissingRates {
  missingRates?: MissingRate[];
}

/** "$9,000.00 in, on Example Dollars": the amounts left out in one currency, and where. */
export function notCountedAmounts(n: NotCounted): string {
  const money = (v: number) => formatMoney(Math.abs(v), { currency: n.currency });
  const parts = [...(n.in ? [`${money(n.in)} in`] : []), ...(n.out ? [`${money(n.out)} out`] : [])];
  return `${parts.join(' and ') || money(0)}${n.where.length ? `, ${n.where.slice(0, 3).join(', ')}${n.where.length > 3 ? ` and ${n.where.length - 3} more` : ''}` : ''}`;
}

/** One sentence for one currency. */
export const notCountedText = (n: NotCounted): string => `Not counted: ${notCountedAmounts(n)}. ${n.currency} has no exchange rate in Settings.`;
