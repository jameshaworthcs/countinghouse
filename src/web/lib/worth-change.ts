// What the Overview's "Why your total changed" says of each amount (docs/FORMULAS.md §9). The server
// gives a reason as a code with its days and accounts; the words are here, and never hold an amount.

import type { WorthChangeItem, WorthChangePart, WorthChangeResponse } from '../../shared/api';
import { addDays, formatDate } from '../../shared/dates';
import { plural } from './format';

/** Lines always shown: what usually moves a total, and that nothing is unexplained. Others only with something in them. */
const ALWAYS: ReadonlySet<WorthChangePart['id']> = new Set(['saved', 'market', 'unexplained']);

/** The parts worth a line: those with an amount, accounts left out of the total, and the usual ones at nothing. */
export const shownParts = (parts: readonly WorthChangePart[]): WorthChangePart[] => parts.filter((p) => p.amount !== 0 || ALWAYS.has(p.id) || (p.id === 'coverage' && p.items.length > 0));

/** Why one amount is there, in a few words; none when its part says it. */
export function itemReason(i: WorthChangeItem): string | undefined {
  const day = (d: string | undefined) => (d ? formatDate(d) : '');
  const other = i.other?.name ?? 'another account';
  switch (i.reason) {
    case 'valued':
      return i.from && i.to ? `Valued ${day(i.from)} and ${day(i.to)}` : undefined;
    case 'live':
      return 'Live reading today';
    case 'prices':
      return 'Estimated from its holdings’ published prices';
    case 'between-valuations':
      return `Estimated between valuations on ${day(i.from)} and ${day(i.to)}`;
    case 'before-valuation':
      return `Estimated back from its valuation on ${day(i.to)}`;
    case 'not-valued':
      return `No newer valuation than ${day(i.from)}`;
    case 'other-side-later':
      return `Its other side, in ${other}, is after this period`;
    case 'other-side-earlier':
      return `Its other side, in ${other}, was before this period`;
    case 'other-side-not-counted':
      return `${other} isn’t in your total`;
    case 'other-side-not-in-value':
      return `Newer than ${other}’s latest valuation`;
    case 'other-side-missing':
      return i.other?.accountId ? `No matching payment in ${other}` : `${other}: no other side in your accounts`;
    case 'rates-differ':
      return `Exchanged with ${other}, at another rate`;
    case 'shares-differ':
      return `Moved with ${other}: the other owner’s share`;
    case 'amounts-differ':
      return `Its two sides, here and in ${other}, differ`;
    case 'data-starts':
      return `First data ${day(i.to)}${i.other ? `, carrying on from ${other}` : ''}`;
    case 'opened':
      return `Opened, with first data ${day(i.to)}${i.other ? `, carrying on from ${other}` : ''}`;
    case 'closed':
      return `Closed ${day(i.to)} ${i.amount > 0 ? 'still owing this' : 'still holding this'}${i.other ? `, carried on by ${other}` : ''}`;
    case 'no-data':
      return `No data until ${day(i.to)}, so not in either total`;
    case 'no-rate':
      return `No exchange rate for ${i.noRate}, so not in either total`;
    case 'stated-interest':
      return `Stated on its documents, ${day(i.from)} to ${day(i.to)}`;
    case 'balance-step':
      return i.from === i.to ? 'Its live reading differs from its payments' : `Balances on ${day(i.from)} and ${day(i.to)} don’t match the payments between`;
    case 'possible-copy':
      return `Balance on ${day(i.to)} is out by one of these: possibly the same payment twice`;
    case 'rounding':
      return 'Pennies, from rounding';
    case 'other':
      return 'Not placed with any account';
    default:
      return undefined;
  }
}

/** The Transactions page on the payments behind an amount: those it lists, or the account's over its days. */
export function paymentsLink(i: WorthChangeItem, r: Pick<WorthChangeResponse, 'since' | 'to'>, part: WorthChangePart['id']): string | undefined {
  if (!i.accountId) return undefined;
  if (part === 'saved') return `/transactions?accounts=${i.accountId}&from=${addDays(r.since, 1)}&to=${r.to}&transfers=exclude`;
  if (part === 'unexplained' && i.from && i.to && i.from !== i.to) return `/transactions?accounts=${i.accountId}&from=${addDays(i.from, 1)}&to=${i.to}`;
  return undefined;
}

/** What is not explained and may be missing data: pennies left by rounding a joint account's share are not. */
const toCheck = (p: WorthChangePart): WorthChangeItem[] => (p.id === 'unexplained' ? p.items.filter((i) => i.reason !== 'rounding') : []);

/** Whether a part has something for you to look at, and so a warning. */
export const needsCheck = (p: WorthChangePart): boolean => toCheck(p).length > 0;

/** A part's line under its name, when there is more to say than the name does. */
export function partNote(p: WorthChangePart): string | undefined {
  const accounts = (items: readonly WorthChangeItem[]) => plural(new Set(items.map((i) => i.accountId)).size, 'account');
  switch (p.id) {
    case 'fromOutside':
      return 'Employer payments, tax relief and bonuses';
    case 'transfers':
      return plural(p.items.reduce((s, i) => s + (i.count ?? 0), 0), 'payment');
    case 'market':
      return p.estimated ? 'Partly estimated' : undefined;
    case 'coverage':
      return accounts(p.items);
    case 'unexplained':
      if (needsCheck(p)) return `${accounts(toCheck(p))} to check`;
      return p.items.length ? 'Pennies, from rounding' : undefined;
    default:
      return undefined;
  }
}
