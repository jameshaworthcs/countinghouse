// Set aside, in words (docs/FORMULAS.md §21).

import type { EarmarkRule } from '../../shared/schema';
import { money } from './format';

export { EFFECT_WORDS } from '../../shared/earmarks';

/** Why a payment counts as it does. */
export const BY_WORDS = { decision: 'your decision', rule: 'rule', default: 'transfer with a set-aside account', suggested: 'suggested: to check' } as const;

/** A set-aside rule's conditions, in words. */
export function earmarkRuleWords(r: EarmarkRule, accountName: (id: string) => string, categoryName: (id: string) => string): string {
  const parts: string[] = [];
  if (r.text) parts.push(`${r.text.field === 'payee' ? 'the payee' : 'the description'} ${r.text.op === 'contains' ? 'contains' : r.text.op === 'equals' ? 'is' : r.text.op === 'startsWith' ? 'starts with' : r.text.op === 'endsWith' ? 'ends with' : 'matches'} “${r.text.value}”`);
  if (r.category) parts.push(`in ${categoryName(r.category)}`);
  if (r.counterpartyAccountId) parts.push(`money to or from ${accountName(r.counterpartyAccountId)}`);
  if (r.direction) parts.push(r.direction === 'in' ? 'money in' : 'money out');
  if (r.amountMin !== undefined || r.amountMax !== undefined) parts.push(r.amountMin !== undefined && r.amountMax !== undefined ? `${money(r.amountMin)}–${money(r.amountMax)}` : r.amountMin !== undefined ? `at least ${money(r.amountMin)}` : `at most ${money(r.amountMax)}`);
  if (r.accountIds) parts.push(`in ${r.accountIds.map(accountName).join(' or ')}`);
  if (r.portion) parts.push('percent' in r.portion ? `${r.portion.percent}% of it` : `up to ${money(r.portion.upTo)} of it`);
  if (r.limitTo) parts.push('only up to the money its sources brought in');
  return parts.join(', ');
}
