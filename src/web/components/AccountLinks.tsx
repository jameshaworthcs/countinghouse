// What must let go of an account before it can be deleted, and is changed nowhere else: an agreement
// whose payments move through it (over or not), and a job whose pension goes into it.

import type { AgreementView } from '../../shared/api';
import type { Agreement, Employment } from '../../shared/schema';
import { api, useApi, useApiMutation } from '../lib/api';
import { formatDate } from '../lib/format';
import { Button, Card, useToast } from './ui';

type Unlink = { path: string; body: Record<string, null> };

/** Each agreement and job that names the account, with a button that takes the link away. Nothing when none does. */
export function AccountLinksList({ accountId, agreements, employments, busy, onUnlink }: { accountId: string; agreements: Agreement[]; employments: Employment[]; busy: boolean; onUnlink: (u: Unlink) => void }) {
  const links = [
    ...agreements.filter((a) => a.accountId === accountId).map((a) => ({ name: a.name, what: `an agreement whose payments move through it, from ${formatDate(a.from)}${a.until ? ` to ${formatDate(a.until)}` : ''}`, path: `/agreements/${a.id}`, body: { accountId: null } })),
    ...employments.filter((e) => e.pensionAccountId === accountId).map((e) => ({ name: e.employer, what: 'a job whose pension contributions go into it', path: `/employments/${e.id}`, body: { pensionAccountId: null } })),
  ];
  if (!links.length) return null;
  return (
    <Card className="mt-5" title="Linked to this account" description="It cannot be deleted while these name it. Taking a link away changes nothing else about them.">
      <ul className="flex flex-col gap-2 text-[13px] text-ink-2">
        {links.map((l) => (
          <li key={l.path} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="min-w-0">
              <span className="font-medium text-ink">{l.name}</span>, {l.what}
            </span>
            <Button size="sm" disabled={busy} aria-label={`Take the link to ${l.name} away`} onClick={() => onUnlink({ path: l.path, body: l.body })}>
              Take the link away
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function AccountLinks({ accountId }: { accountId: string }) {
  const toast = useToast();
  const agreements = useApi<AgreementView[]>(['agreements'], '/agreements');
  const employments = useApi<Employment[]>(['employments'], '/employments');
  const unlink = useApiMutation((u: Unlink) => api(u.path, { method: 'PUT', body: u.body }), {
    onSuccess: () => toast({ tone: 'good', text: 'Link taken away' }),
    onError: (e) => toast({ tone: 'bad', text: e.message }),
  });
  return <AccountLinksList accountId={accountId} agreements={(agreements.data ?? []).map((v) => v.agreement)} employments={employments.data ?? []} busy={unlink.isPending} onUnlink={(u) => unlink.mutate(u)} />;
}
