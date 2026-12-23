// A document about a joint account (docs/FORMULAS.md §2, "Joint accounts"): whether it gives all of the
// account's interest or dividends, or your share of them already. Most give all of it, and your share is
// taken; one that gives your part would then be shared twice, unsaid. So it is held against its own words
// and the account's payments, and what neither settles is said, for you to check.

import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor, isJoint, shareOf } from '../../shared/ownership';
import { findInstitution } from '../../shared/institutions';
import type { Account, Figure } from '../../shared/schema';
import type { Store } from '../store';
import { statesYourShare } from './fx';
import { payerKey } from './sources';

/** How far a document may be from what it is held against, in pence: its own rounding. */
export const DOCUMENT_TOLERANCE = 5;
const near = (a: number, b: number) => Math.abs(a - b) <= DOCUMENT_TOLERANCE;

export interface JointReading {
  /** It gives your share already: not to be shared again. */
  yours: boolean;
  /** What is not settled about it, in words. */
  doubt?: string;
}

/**
 * What the documents about one joint account, taken together, give. `whole`: what the account's payments
 * they are for come to, all of it, in the documents' own currency (more than one way, when tax was taken
 * off some); none when there are none to hold them against.
 */
export function readJoint(account: Account, documents: readonly Figure[], whole: readonly number[], what: string): JointReading {
  if (!isJoint(account) || !documents.length) return { yours: false };
  if (documents.every(statesYourShare)) return { yours: true };
  const stated = documents.reduce((x, f) => x + toMinor(f.amount), 0);
  const off = (list: readonly number[]) => Math.min(Infinity, ...list.map((w) => Math.abs(w - stated)));
  const shared = whole.map((w) => applyShareMinor(w, account));
  const [asWhole, asShare] = [off(whole), off(shared)];
  // The nearer of the two: of a few pence, all and half are both close.
  if (Math.min(asWhole, asShare) <= DOCUMENT_TOLERANCE) return { yours: asShare < asWhole };
  const money = (minor: number) => formatMoney(fromMinor(minor), { currency: documents[0]!.currency });
  const share = `${Math.round(shareOf(account) * 10_000) / 100}%`;
  const gives = `${what} on ${account.name}: ${documents.length === 1 ? 'its document gives' : 'its documents give'} ${money(stated)}`;
  const check = 'Check it, and enter the year’s figure yourself if that is wrong.';
  if (!whole.length) return { yours: false, doubt: `${gives}, and ${documents.length === 1 ? 'does' : 'do'} not say if that is all of a joint account’s or your ${share} of it. It is taken as all of it, so ${share} of it is counted. ${check}` };
  const paid = Math.min(...whole);
  if (stated < paid) return { yours: true, doubt: `${gives}, less than the ${money(paid)} its payments come to, so not all of a joint account’s. It is taken as your ${share} already, and counted as it is. ${check}` };
  return { yours: false, doubt: `${gives}, which is neither what its payments come to (${money(paid)}) nor your ${share} of that. It is taken as all of a joint account’s, so ${share} of it is counted. ${check}` };
}

/** Whose a document that names no account is, when its provider has a joint account of yours. */
export interface JointOwner {
  account?: string;
  /** It may be for payments counted already, so it is not counted: why. */
  unsure?: string;
  /** Counted as it is, and what to check. */
  doubt?: string;
}

/**
 * The account a document that names none is for, among `accounts` (those that earn what it gives) at the
 * provider it is from; undefined when none there is joint, where nothing changes for it. The only one there
 * is it; of several, the one whose payments come to it, whole or your share. Failing that it may be for
 * payments that are counted, so it is not added to them.
 */
export function jointOwnerOf(store: Pick<Store, 'institutions'>, f: Figure, accounts: readonly Account[], paidOn: (a: Account) => readonly number[]): JointOwner | undefined {
  if (f.accountId || !f.payer) return undefined;
  const key = payerKey(f.payer);
  const at = findInstitution(f.payer)?.id ?? (key ? store.institutions.find((i) => payerKey(i.name) === key)?.id : undefined);
  const there = at ? accounts.filter((a) => a.institutionId === at) : [];
  const joint = there.filter(isJoint);
  if (!joint.length) return undefined;
  if (there.length === 1) return { account: joint[0]!.id };
  const stated = toMinor(f.amount);
  const its = there.filter((a) => a.currency === f.currency && paidOn(a).some((w) => near(w, stated) || near(applyShareMinor(w, a), stated)));
  if (its.length === 1) return { account: its[0]!.id };
  const names = joint.map((a) => a.name).join(' and ');
  if (there.some((a) => paidOn(a).length)) return { unsure: `it names no account, and your accounts with ${f.payer} (${names} held jointly) have payments that count already` };
  return { doubt: `${f.label} from ${f.payer} (${formatMoney(f.amount, { currency: f.currency })}) names no account. It is counted as it is; if it is for ${names}, held jointly, only your share of it is yours.` };
}
