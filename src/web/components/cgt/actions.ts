// What settles each thing the Capital Gains working says is wrong (docs/FORMULAS.md §24): the words for it, and the
// record to add or the page to go to, with what the problem already says filled in. Pure, so tests read it.

import type { CgtProblemView, CgtResponse } from '../../../shared/api';
import type { CgtProblemCode } from '../../../shared/cgt';
import { addDays } from '../../../shared/dates';
import type { Account } from '../../../shared/schema';
import type { Draft, RecordDraft } from './kinds';

/** `records`: the list of your own records, further down the page. */
export type CgtAction = { label: string; add: Draft } | { label: string; to: string } | { label: string; records: true };

export const PROBLEM_TITLES: Record<CgtProblemCode, string> = {
  'missing-cost': 'What some shares cost is not known',
  'unknown-cost': 'Shares that came with no price',
  'missing-rate': 'No exchange rate for the day',
  'rate-fallback': 'Exchange rate from another day',
  'rate-unverified': 'Exchange rate to confirm',
  'split-ratio': 'Split with no ratio',
  'split-not-recorded': 'Split not in your records',
  'corporate-action': 'Takeover, demerger or other change to a holding',
  'unread-trade': 'Trades that do not say enough',
  identity: 'Not clear which share it is',
  'units-mismatch': 'More shares than your records explain',
  'missing-disposal': 'A sale may be missing',
  'possible-move': 'Moved between accounts, or sold and bought',
  'not-covered': 'Days with no records',
  'window-open': '30 days after a sale still open',
  'price-gap': 'Price and proceeds do not agree',
  'platform-differs': 'A platform gives another figure',
  'cost-with-no-holding': 'Fund income or capital on a day you held none',
  'stated-cost': 'The cost you gave is over the records’',
  'unmatched-record': 'A record of yours of no share here',
  'value-needed': 'What the shares were worth is needed',
  'over-cost': 'More paid back than the units cost',
};

type NamedAccount = Pick<Account, 'id' | 'name'>;

/** The account a sentence names after some words: the one with the longest name, when one's begins another's. */
function named(text: string, before: string, accounts: readonly NamedAccount[]): string | undefined {
  return [...accounts].sort((a, b) => b.name.length - a.name.length).find((a) => text.includes(`${before}${a.name}`))?.id;
}

const HEALTH = { label: 'Open Data health', to: '/settings#health' } as const;
const IMPORT = { label: 'Import statements', to: '/import' } as const;

type Working = Pick<CgtResponse, 'disposals' | 'pools'>;

/** The trade a problem is on, among your transactions: the sale, else the purchase, to hold against its contract note. */
function tradeOf(p: CgtProblemView, v: Working): CgtAction[] {
  const on = (x: { key: string; problems: CgtProblemView[] }) => x.key === p.key && x.problems.some((y) => y.code === p.code && y.text === p.text);
  const sale = v.disposals.filter(on).flatMap((d) => d.sales).find((t) => t.accountId);
  const t = sale ?? v.pools.filter(on).flatMap((x) => x.changes).flatMap((c) => c.trades ?? []).find((x) => x.accountId);
  return t ? [{ label: sale ? 'See the sale' : 'See the purchase', to: `/transactions?accounts=${t.accountId}&period=custom&from=${t.date}&to=${t.date}` }] : [];
}

/** The ways to settle a problem, the likeliest first. None for one that only time settles. */
export function actionsFor(p: CgtProblemView, v: Working, accounts: readonly NamedAccount[]): CgtAction[] {
  const share = (p.about?.share ?? p.key) ? { share: p.about?.share ?? p.key! } : {};
  const one = named(p.text, '', accounts);
  const inAccount = one ? { accountId: one } : {};
  const { currency } = p.about ?? {};
  const units = p.about?.units === undefined ? {} : { units: p.about.units };
  const date = p.about?.date === undefined ? {} : { date: p.about.date };
  // A holding is counted from the start of its day, so all of one after something is from the day after it.
  const wholeAfter = { whole: true, ...(p.about?.date ? { date: addDays(p.about.date, 1) } : {}) };
  const opening = (extra: Partial<RecordDraft> = {}): CgtAction => ({ label: 'Add opening holding', add: { kind: 'opening_pool', ...share, ...extra } });
  const move = (extra: Partial<RecordDraft> = {}): CgtAction => ({ label: 'Confirm transfer', add: { kind: 'account_transfer', ...share, ...extra } });
  // The day of a missing sale is not known, only a day it was before: that is yours to give, since the tax year goes by it.
  const sale: CgtAction = { label: 'Add manual disposal', add: { kind: 'manual_disposal', ...share, ...units } };
  // How many it held is the question, so it is not filled in.
  const holding: CgtAction = { label: 'Confirm holding', add: { kind: 'confirmed_holding', ...share, ...inAccount, ...date } };
  const split: CgtAction = { label: 'Record split', add: { kind: 'stock_split', ...share, ...date } };
  const rate: CgtAction = { label: 'Add exchange rate', add: { kind: 'exchange_rate', ...(currency ? { currency } : {}), ...date } };
  const takeover: CgtAction = { label: 'Record takeover', add: { kind: 'share_exchange', ...share, ...date } };
  const demerger: CgtAction = { label: 'Record demerger', add: { kind: 'demerger', ...share, ...date } };
  const records: CgtAction = { label: 'See your records', records: true };

  switch (p.code) {
    case 'missing-cost': {
      // How many are short is the sale's own; the day they were held from, and what they cost, are yours to say.
      const short = v.disposals.find((d) => d.key === p.key && d.missingCostUnits > 0 && d.problems.some((x) => x.code === p.code && x.text === p.text));
      return [opening(short ? { units: short.missingCostUnits } : units), IMPORT];
    }
    case 'unknown-cost':
      return [opening(wholeAfter)];
    case 'corporate-action':
      // Only shares given besides are to add: all you held would take the place of the takeover's own.
      if (p.text.includes('not the platforms’ beside them') || p.text.includes('so they are counted as more')) return [opening(date), records];
      // One you gave already is worked out: only the whole holding after it says more. Money with no rate of its day needs that first.
      return [...(currency ? [rate] : []), ...(p.effect === 'check' ? [] : [takeover, demerger]), opening(wholeAfter), ...(p.effect === 'check' ? [records] : [])];
    case 'missing-rate':
    case 'rate-fallback':
      return [rate];
    case 'rate-unverified':
      // What the shares were worth settles it too, when no published rate agrees with the platform's.
      return [rate, opening(wholeAfter)];
    case 'identity':
      return [...tradeOf(p, v), { label: 'Import a statement with its ISIN', to: '/import' }];
    case 'price-gap':
      // Only its contract note says which figure is right: no price or cost of yours changes what the sale brought.
      return [...tradeOf(p, v), { label: 'Import a statement that shows the charge', to: '/import' }];
    case 'split-ratio':
      return [split];
    case 'split-not-recorded':
      return [split, { label: 'Import history', to: '/import' }];
    case 'unread-trade':
      // Crypto, or what is not in your records: no statement would have its gain worked out here.
      return p.text.includes('They share the exempt amount') ? [] : [IMPORT];
    case 'platform-differs':
      return [{ label: 'See the platform’s figures', to: '/settings#tax-documents' }];
    case 'units-mismatch':
      return [move({ ...units, ...(one ? { toAccountId: one } : {}) }), opening(units), holding];
    case 'missing-disposal':
      return [sale, move({ ...units, ...(one ? { fromAccountId: one } : {}) }), holding];
    case 'possible-move': {
      const [from, to] = [named(p.text, ' left ', accounts), named(p.text, ' came to ', accounts)];
      return [move({ ...units, ...(from ? { fromAccountId: from } : {}), ...(to ? { toAccountId: to } : {}) }), sale];
    }
    case 'not-covered':
      // Shares moved to an account that is not here are about one holding; days with no records are about an account.
      return p.key ? [sale, records] : [HEALTH, IMPORT];
    case 'window-open':
      return p.text.includes('Data health') ? [HEALTH] : [];
    case 'cost-with-no-holding':
    case 'stated-cost':
    case 'unmatched-record':
    case 'value-needed':
    case 'over-cost':
      return [records];
  }
}
