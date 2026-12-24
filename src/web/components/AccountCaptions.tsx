// What is said beside an account's figure when it is not the whole story: how much of a joint account is
// yours, and that a value is carried forward from the last holdings, not one the platform stated.

import type { AccountSummary } from '../../shared/api';
import { formatDate } from '../../shared/dates';
import { isJoint, shareOf } from '../../shared/ownership';
import { Money } from './ui';

type Shared = Parameters<typeof shareOf>[0];

/** 50, 33.33: your share of an account as a percentage. */
export const sharePercent = (account: Shared): number => Math.round(shareOf(account) * 10_000) / 100;

/** "Your share (50%)" on an account held jointly; nothing on one that is all yours, or a company's. */
export function ShareCaption({ account, value }: { account: Shared; /** Your share in pounds, said after it when given. */ value?: number | null }) {
  if (!isJoint(account)) return null;
  return (
    <span className="tabular-nums">
      Your share ({sharePercent(account)}%)
      {value !== undefined && value !== null && (
        <>
          : <Money value={value} />
        </>
      )}
    </span>
  );
}

/** "Estimated from 30 Nov 2026 holdings", else "estimated", else nothing. */
export function estimatedWords(a: Pick<AccountSummary, 'estimated' | 'estimatedFrom'>): string | undefined {
  return a.estimatedFrom ? `Estimated from ${formatDate(a.estimatedFrom)} holdings` : a.estimated ? 'Estimated' : undefined;
}
