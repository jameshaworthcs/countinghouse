// The account a provider's statement speaks for: read by the tax working (allowances.ts) and by what of
// a joint account's figures is yours (fx.ts).

import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import { findInstitution } from '../../shared/institutions';
import type { Account, Figure, Institution } from '../../shared/schema';
import { payerKey } from './sources';

/** Your accounts, and the providers you added beside the built-in list. */
export interface ProviderSource {
  accounts: readonly Pick<Account, 'type' | 'institutionId'>[];
  institutions: readonly Pick<Institution, 'id' | 'name'>[];
}

/**
 * The provider a document's payer is: one of yours by its whole name (in any case, with or without "Ltd")
 * where you have an account, else the one in the built-in list whose name is in it. Yours gives way to the
 * one in the list when it has only ISAs and pensions, which no statement for tax is about, and your general
 * investment account is at the other.
 */
export function providerOf(store: ProviderSource, payer: string | undefined): string | undefined {
  const key = payerKey(payer);
  const yours = key ? store.institutions.find((i) => payerKey(i.name) === key && store.accounts.some((a) => a.institutionId === i.id)) : undefined;
  const listed = findInstitution(payer);
  if (yours && listed) {
    const holds = (id: string, is: (type: Account['type']) => boolean) => store.accounts.some((a) => a.institutionId === id && is(a.type));
    const taxed = holds(yours.id, (type) => !ACCOUNT_TYPE_META[type].isa && !ACCOUNT_TYPE_META[type].pension);
    if (!taxed && holds(listed.id, (type) => type === 'gia')) return listed.id;
  }
  return yours?.id ?? listed?.id;
}

/**
 * The account a provider's statement figure speaks for: its own, else the one general investment
 * account at the provider that issued it (an annual tax pack names the provider, not always the
 * account). None when that is not one account.
 */
export function statementAccountOf(store: Pick<ProviderSource, 'institutions'> & { accounts: readonly Pick<Account, 'id' | 'type' | 'institutionId'>[] }, f: Pick<Figure, 'accountId' | 'payer'>): string | undefined {
  if (f.accountId) return f.accountId;
  const provider = providerOf(store, f.payer);
  const gias = provider ? store.accounts.filter((a) => a.type === 'gia' && a.institutionId === provider) : [];
  return gias.length === 1 ? gias[0]!.id : undefined;
}
