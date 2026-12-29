// Your share of a joint account (docs/FORMULAS.md §2, "Joint accounts"). `Account.ownershipShare` is
// how much of it is yours: 0.5 for half. The account's own balances and rows are always the whole
// account's, as its documents give them; a figure about you counts your share of them. A company's
// account is none of yours, so a share on one counts for nothing here (the store refuses it).

import type { Account } from './schema';

type Shared = Pick<Account, 'ownershipShare' | 'companyId'>;

/** How much of an account is yours: 1 unless it says otherwise. */
export const shareOf = (account: Partial<Shared> | undefined): number => (account && !account.companyId ? (account.ownershipShare ?? 1) : 1);

/** Whether an account is held jointly: some of it is not yours. */
export const isJoint = (account: Partial<Shared> | undefined): boolean => shareOf(account) !== 1;

/** Your share of integer pence on an account, to the nearest penny, half away from zero (so money out is the mirror of money in). A share of nothing is 0, never −0. */
export function applyShareMinor(minor: number, account: Partial<Shared> | undefined): number {
  const share = shareOf(account);
  if (share === 1) return minor === 0 ? 0 : minor;
  const v = Math.round(Math.abs(minor) * share + 1e-7);
  return minor < 0 && v !== 0 ? -v : v;
}

/** "50% share of joint account": beside a figure that counts your share alone; undefined for an account that is all yours. */
export function shareText(account: Partial<Shared> | undefined): string | undefined {
  return isJoint(account) ? `${Math.round(shareOf(account) * 10_000) / 100}% share of joint account` : undefined;
}

/** A label with your share said after it, when the account is joint. */
export const withShareText = (label: string, account: Partial<Shared> | undefined): string => {
  const said = shareText(account);
  return said ? `${label} (${said})` : label;
};
