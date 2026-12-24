// The schedules of payments on a document, to check before its import is committed. Loaded only for a
// document with one (components/LazyPart.tsx, from pages/Review.tsx).

import { Fragment } from 'react';
import type { Draft } from '../../../shared/schema';
import { useAppData } from '../../lib/data';
import { cn, formatDate, plural } from '../../lib/format';
import { PrivateText } from '../Private';
import { CategorySelect } from '../TransactionList';
import { Badge, Card, Checkbox, Money, TableScroll, tableClasses } from '../ui';

const PAYMENT_STATUS_WORDS: Record<string, string> = { paid: 'Paid', due: 'Due', scheduled: 'Expected', awaiting: 'Awaiting confirmation', cancelled: 'Cancelled' };

/**
 * The schedules on this document (docs/INGESTION.md, "Schedules"): each the agreement it records, new
 * or filling in one recorded already, with its payments as the document gives them and the recorded
 * payments they are. Its category is what its payments take: change it here before committing.
 */
export default function AgreementsEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
  const { accountName } = useAppData();
  if (!draft.agreements?.length) return null;
  const set = (key: string, patch: Partial<NonNullable<Draft['agreements']>[number]>) => onChange((d) => ({ ...d, agreements: (d.agreements ?? []).map((a) => (a.key === key ? { ...a, ...patch } : a)) }));
  return (
    <Card title="Schedules" description="Payments this document says are due, made or expected, kept as an agreement: its payments take its category as they come, and each is checked against what was paid." padded={false}>
      <div className="divide-y divide-line border-t border-line">
        {draft.agreements.map((d) => {
          const a = d.record;
          const toYou = a.direction === 'in';
          const who = toYou ? `${a.counterparty} pays you${a.accountId ? `, lent through ${accountName(a.accountId)}` : ''}` : a.paidBy ? `${a.paidBy} pays ${a.counterparty} for you${a.accountId ? `, from ${accountName(a.accountId)}` : ''}` : `You pay ${a.counterparty}`;
          const explained = new Map(d.explains.map((e) => [e.index, e]));
          return (
            <div key={d.key} className="px-5 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2.5">
                  <Checkbox checked={d.include} onChange={(v) => set(d.key, { include: v })} ariaLabel={`Record ${a.name}`} />
                  <span className="min-w-0">
                    <span className="block font-medium text-ink">{a.name}</span>
                    <span className="block text-[13px] text-ink-3">
                      {who}
                      {a.total !== undefined && (
                        <>
                          {' '}
                          · <Money value={a.total} /> in all
                        </>
                      )}
                    </span>
                    <span className="mt-0.5 block text-[13px] text-ink-3">
                      {d.target.mode === 'new' ? (
                        <Badge tone="accent">New agreement</Badge>
                      ) : d.adds && d.adds.payments + d.adds.statuses > 0 ? (
                        <Badge tone="neutral">
                          Fills in the one recorded: {[d.adds.payments ? plural(d.adds.payments, 'new payment') : '', d.adds.statuses ? plural(d.adds.statuses, 'newer status', 'newer statuses') : ''].filter(Boolean).join(', ')}
                        </Badge>
                      ) : (
                        <Badge tone="muted">Recorded already, as it is here</Badge>
                      )}
                    </span>
                  </span>
                </div>
                <div className="w-56 max-w-full">
                  <CategorySelect value={a.category} onChange={(v) => v && set(d.key, { record: { ...a, category: v } })} className="h-8 text-[13px]" ariaLabel={`Category of ${a.name}`} />
                </div>
              </div>
              <TableScroll label="Scheduled payments" className="mt-2">
                <table className={tableClasses.table}>
                  <thead>
                    <tr>
                      <th className={tableClasses.th}>Date</th>
                      <th className={tableClasses.th}>Payment</th>
                      <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Its document says</th>
                      <th className={cn(tableClasses.th, 'text-right')}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.payments.map((p, i) => {
                      const e = explained.get(i);
                      return (
                        <tr key={i}>
                          <td className={cn(tableClasses.td, 'whitespace-nowrap')}>{formatDate(p.due)}</td>
                          <td className={cn(tableClasses.td, 'text-[13px]')}>
                            {p.label ?? `Payment ${i + 1}`}
                            {/* On a phone what its document says goes under the payment, so the amount fits. */}
                            {p.status && <div className="text-xs text-ink-3 sm:hidden">{PAYMENT_STATUS_WORDS[p.status]}</div>}
                            {e && (
                              <div className="text-xs text-good-ink">
                                {toYou ? 'Received' : 'Paid'} {formatDate(e.date)} · {accountName(e.accountId)}
                              </div>
                            )}
                          </td>
                          <td className={cn(tableClasses.td, 'hidden text-[13px] text-ink-2 sm:table-cell')}>{p.status ? PAYMENT_STATUS_WORDS[p.status] : ''}</td>
                          <td className={cn(tableClasses.td, tableClasses.num)}>
                            <Money value={p.amount} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </TableScroll>
              {a.details.length > 0 && (
                <details className="mt-2 text-[13px]">
                  <summary className="cursor-pointer text-ink-3 hover:text-ink-2">What else it says</summary>
                  <dl className="mt-1.5 grid gap-x-3 gap-y-0.5 sm:grid-cols-[auto_minmax(0,1fr)]">
                    {a.details.map((x, i) => (
                      <Fragment key={i}>
                        <dt className="text-ink-3">{x.label}</dt>
                        <dd className="text-ink-2">
                          <PrivateText>{x.value}</PrivateText>
                        </dd>
                      </Fragment>
                    ))}
                  </dl>
                </details>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}
