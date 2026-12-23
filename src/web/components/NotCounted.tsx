// What the totals beside it leave out: rows in a currency with no exchange rate in Settings
// (shared/not-counted.ts). Nothing at all when nothing is left out.

import { Link } from 'react-router';
import { notCountedAmounts, type WithNotCounted } from '../../shared/not-counted';
import { Callout } from './ui';
import { PrivateText } from './Private';

export function NotCounted({ of, className }: { of: object | undefined; className?: string }) {
  const list = (of as WithNotCounted | undefined)?.notCounted;
  if (!list?.length) return null;
  const currencies = list.map((n) => n.currency).join(' and ');
  return (
    <Callout tone="warn" title={`Not counted: money in ${currencies}`} className={className}>
      <PrivateText>{list.map(notCountedAmounts).join('; ')}</PrivateText>. There is no exchange rate for {currencies}, so none of it is in these totals. <Link className="text-accent hover:underline" to="/settings#extraction">Add one in Settings</Link>.
    </Callout>
  );
}
