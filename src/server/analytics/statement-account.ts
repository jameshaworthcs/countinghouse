// The account a provider's statement speaks for: read by the tax working (allowances.ts) and by what of
// a joint account's figures is yours (fx.ts).

import { findInstitution } from '../../shared/institutions';
import type { Account, Figure } from '../../shared/schema';

/**
 * The account a provider's statement figure speaks for: its own, else the one general investment
 * account at the provider that issued it (an annual tax pack names the provider, not always the
 * account). None when that is not one account.
 */
export function statementAccountOf(store: { accounts: readonly Pick<Account, 'id' | 'type' | 'institutionId'>[] }, f: Pick<Figure, 'accountId' | 'payer'>): string | undefined {
  if (f.accountId) return f.accountId;
  const inst = findInstitution(f.payer);
  const gias = inst ? store.accounts.filter((a) => a.type === 'gia' && a.institutionId === inst.id) : [];
  return gias.length === 1 ? gias[0]!.id : undefined;
}
