// What settles each thing the Capital Gains working says is wrong (docs/FORMULAS.md §24): the words for it, and the
// record to add or the page to go to, with what the problem already says filled in. Pure, so tests read it.

import type { CgtProblemView, CgtResponse } from '../../../shared/api';
import type { CgtProblemCode } from '../../../shared/cgt';
import type { Account } from '../../../shared/schema';
import type { RecordDraft } from './kinds';

/** `records`: the list of your own records, further down the page. */
export type CgtAction = { label: string; add: RecordDraft } | { label: string; to: string } | { label: string; records: true };

export const PROBLEM_TITLES: Record<CgtProblemCode, string> = {
  'missing-cost': 'What some shares cost is not known',
  'unknown-cost': 'Shares that came with no price',
  'missing-rate': 'No exchange rate for the day',
  'rate-fallback': 'Exchange rate from another day',
  'rate-unverified': 'Exchange rate to confirm',
  'split-ratio': 'Split with no ratio',
  'split-not-recorded': 'Split not in your records',
  'corporate-action': 'Merger or other change to a holding',
  'unread-trade': 'Trades that do not say enough',
  identity: 'Not clear which share it is',
  'units-mismatch': 'More shares than your records explain',
  'missing-disposal': 'A sale may be missing',
  'possible-move': 'Moved between accounts, or sold and bought',
  'not-covered': 'Days with no records',
  'window-open': '30 days after a sale still open',
  'price-gap': 'Price and proceeds do not agree',
  'platform-differs': 'A platform gives another figure',
  'cost-with-no-holding': 'Fund income on a day you held none',
  'stated-cost': 'The cost you gave is over the records’',
  'unmatched-record': 'A record of yours of no share here',
};

type NamedAccount = Pick<Account, 'id' | 'name'>;

/** The account a sentence names after some words: the one with the longest name, when one's begins another's. */
function named(text: string, before: string, accounts: readonly NamedAccount[]): string | undefined {
  return [...accounts].sort((a, b) => b.name.length - a.name.length).find((a) => text.includes(`${before}${a.name}`))?.id;
}

const HEALTH = { label: 'Open Data health', to: '/settings#health' } as const;
const IMPORT = { label: 'Import statements', to: '/import' } as const;

/** The ways to settle a problem, the likeliest first. None for one that only time or a contract note settles. */
export function actionsFor(p: CgtProblemView, v: Pick<CgtResponse, 'disposals'>, accounts: readonly NamedAccount[]): CgtAction[] {
  const share = p.key ? { share: p.key } : {};
  const one = named(p.text, '', accounts);
  const inAccount = one ? { accountId: one } : {};
  const opening = (extra: Partial<RecordDraft> = {}): CgtAction => ({ label: 'Add opening holding', add: { kind: 'opening_pool', ...share, ...extra } });
  const move = (extra: Partial<RecordDraft> = {}): CgtAction => ({ label: 'Confirm transfer', add: { kind: 'account_transfer', ...share, ...extra } });
  const sale: CgtAction = { label: 'Add manual disposal', add: { kind: 'manual_disposal', ...share } };
  const holding: CgtAction = { label: 'Confirm holding', add: { kind: 'confirmed_holding', ...share, ...inAccount } };
  const split: CgtAction = { label: 'Record split', add: { kind: 'stock_split', ...share } };
  const records: CgtAction = { label: 'See your records', records: true };

  switch (p.code) {
    case 'missing-cost': {
      // How many are short is the sale's own; the day they were held from, and what they cost, are yours to say.
      const short = v.disposals.find((d) => d.key === p.key && d.missingCostUnits > 0 && d.problems.some((x) => x.code === p.code && x.text === p.text));
      return [opening(short ? { units: short.missingCostUnits } : {}), IMPORT];
    }
    case 'unknown-cost':
      return [opening()];
    case 'corporate-action':
      return [opening({ whole: true })];
    case 'missing-rate':
      return [{ label: 'Add exchange rate', to: '/settings#extraction' }];
    case 'split-ratio':
      return [split];
    case 'split-not-recorded':
      return [split, { label: 'Import history', to: '/import' }];
    case 'unread-trade':
      return [IMPORT];
    case 'platform-differs':
      return [{ label: 'See the platform’s figures', to: '/settings#tax-documents' }];
    case 'units-mismatch':
      return [move(one ? { toAccountId: one } : {}), opening(), holding];
    case 'missing-disposal':
      return [sale, move(one ? { fromAccountId: one } : {}), holding];
    case 'possible-move': {
      const units = /^(\d+(?:\.\d+)?) of /.exec(p.text)?.[1];
      const [from, to] = [named(p.text, ' left ', accounts), named(p.text, ' came to ', accounts)];
      return [move({ ...(units ? { units: Number(units) } : {}), ...(from ? { fromAccountId: from } : {}), ...(to ? { toAccountId: to } : {}) }), sale];
    }
    case 'not-covered':
      // Shares moved to an account that is not here are about one holding; days with no records are about an account.
      return p.key ? [sale, records] : [HEALTH, IMPORT];
    case 'window-open':
      return p.text.includes('Data health') ? [HEALTH] : [];
    case 'cost-with-no-holding':
    case 'stated-cost':
    case 'unmatched-record':
      return [records];
    case 'rate-fallback':
    case 'rate-unverified':
    case 'identity':
    case 'price-gap':
      return [];
  }
}
