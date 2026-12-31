// The Overview's "Why your total changed" (docs/FORMULAS.md §9): the change over a period as lines that
// add up to it to the penny, each opening on its accounts and their largest payments. Computed, never
// inferred; what nothing on record explains has its own line, at nothing too.

import { ChevronRight, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { WorthChangeItem, WorthChangePart, WorthChangeResponse } from '../../shared/api';
import { today } from '../../shared/dates';
import { qs, useApi } from '../lib/api';
import { cn, formatDate, plural } from '../lib/format';
import { itemReason, needsCheck, partNote, paymentsLink, shownParts } from '../lib/worth-change';
import { Card, ErrorNote, Loading, Money, Segmented, StaleNote } from './ui';

type Period = '30d' | 'month' | 'tax-year' | '1y';
const PERIODS: { value: Period; label: string }[] = [
  { value: '30d', label: '30 days' },
  { value: 'month', label: 'Month' },
  { value: 'tax-year', label: 'Tax year' },
  { value: '1y', label: '1 year' },
];

/** The change over a period: the page waits for the first, so that nothing under it moves. */
export const useWorthChange = (period: Period = '30d') => useApi<WorthChangeResponse>(['worth-change', period], `/estate/change${qs({ period })}`);

function Payments({ item, link }: { item: WorthChangeItem; link: string | undefined }) {
  const rows = item.rows ?? [];
  const more = (item.count ?? 0) - rows.length;
  return (
    <details>
      <summary className="w-fit cursor-pointer py-1 text-xs text-ink-3 hover:text-ink">{more > 0 ? `Largest of ${item.count} payments` : plural(rows.length, 'payment')}</summary>
      <ul className="flex flex-col">
        {rows.map((r) => (
          <li key={r.id} className="flex items-baseline gap-3 py-0.5 text-xs text-ink-2">
            <span className="w-20 shrink-0 text-ink-3 tabular-nums">{formatDate(r.date)}</span>
            {/* A director's loan's rows are worked out from others: they have no page. */}
            {r.id.startsWith('tx_') ? (
              <Link to={`/transactions?ids=${r.id}`} className="min-w-0 flex-1 truncate hover:text-accent hover:underline">
                {r.payee}
              </Link>
            ) : (
              <span className="min-w-0 flex-1 truncate">{r.payee}</span>
            )}
            <Money value={r.amount} sign />
          </li>
        ))}
      </ul>
      {more > 0 && link && (
        <Link to={link} className="inline-block py-1 text-xs text-accent hover:underline">
          All of them
        </Link>
      )}
    </details>
  );
}

function Item({ item, part, change }: { item: WorthChangeItem; part: WorthChangePart; change: WorthChangeResponse }) {
  const why = itemReason(item);
  const link = paymentsLink(item, change, part.id);
  return (
    <li className="py-2">
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        {item.accountId ? (
          <Link to={`/accounts/${item.accountId}`} className="min-w-0 [overflow-wrap:anywhere] text-ink-2 hover:text-accent hover:underline">
            {item.name}
          </Link>
        ) : (
          <span className="text-ink-2">{item.name}</span>
        )}
        <Money value={item.amount} sign={item.amount !== 0} className="text-ink-2" />
      </div>
      {why && <p className="mt-0.5 max-w-[65ch] text-xs [overflow-wrap:anywhere] text-ink-3">{why}</p>}
      {item.rows?.length ? (
        <Payments item={item} link={link} />
      ) : (
        link && (
          <Link to={link} className="inline-block py-1 text-xs text-accent hover:underline">
            Payments between them
          </Link>
        )
      )}
    </li>
  );
}

function Line({ part, change, open, onToggle }: { part: WorthChangePart; change: WorthChangeResponse; open: boolean; onToggle: () => void }) {
  const check = needsCheck(part);
  const id = `worth-change-${part.id}`;
  const name = (
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-1.5 text-sm text-ink">
        {part.label}
        {check && <TriangleAlert className="size-3.5 shrink-0 text-warn-ink" aria-hidden />}
      </span>
      {part.id === 'saved' ? (
        <span className="block text-xs text-ink-3">
          <Money value={change.income} decimals={0} /> in, <Money value={change.spending} decimals={0} /> spent
        </span>
      ) : (
        partNote(part) && <span className={cn('block text-xs', check ? 'text-warn-ink' : 'text-ink-3')}>{partNote(part)}</span>
      )}
    </span>
  );
  const amount = <Money value={part.amount} sign={part.amount !== 0} className="text-sm font-medium text-ink" />;
  if (!part.items.length)
    return (
      <li className="flex items-center gap-2 py-2.5 pr-5 pl-11">
        {name}
        {amount}
      </li>
    );
  return (
    <li>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={onToggle} className="flex w-full items-center gap-2 px-5 py-2.5 text-left transition-colors hover:bg-panel-2">
        <ChevronRight className={cn('size-4 shrink-0 text-ink-3 transition-transform motion-reduce:transition-none', open && 'rotate-90')} aria-hidden />
        {name}
        {amount}
      </button>
      {open && (
        <ul id={id} className="divide-y divide-line border-t border-line bg-panel-2 py-1 pr-5 pl-11">
          {part.items.map((i, n) => (
            <Item key={`${i.accountId}-${i.reason}-${n}`} item={i} part={part} change={change} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function WorthChangeCard() {
  const [period, setPeriod] = useState<Period>('30d');
  const [open, setOpen] = useState<WorthChangePart['id'] | null>(null);
  const q = useWorthChange(period);
  const r = q.data;
  return (
    <Card id="why-changed" title="Why your total changed" actions={<Segmented size="sm" label="Period" value={period} onChange={setPeriod} options={PERIODS} />} padded={false}>
      {q.error && !r ? (
        <div className="border-t border-line p-5">
          <ErrorNote error={q.error} />
        </div>
      ) : !r ? (
        <div className="px-5">
          <Loading />
        </div>
      ) : (
        <div className={cn('border-t border-line transition-opacity', q.isPlaceholderData && 'opacity-60')}>
          <StaleNote query={q} className="border-b border-line py-1.5 pr-5 pl-11" />
          <ul className="divide-y divide-line">
            {shownParts(r.parts).map((p) => (
              <Line key={p.id} part={p} change={r} open={open === p.id} onToggle={() => setOpen(open === p.id ? null : p.id)} />
            ))}
          </ul>
          <div className="flex items-center gap-2 border-t border-line-strong py-3 pr-5 pl-11">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-ink">Change</div>
              <div className="text-xs text-ink-3">
                <Money value={r.start} /> at the end of {formatDate(r.since)}, <Money value={r.end} /> {r.to === today() ? 'now' : `on ${formatDate(r.to)}`}
              </div>
            </div>
            <Money value={r.change} sign={r.change !== 0} className="text-sm font-semibold text-ink" />
          </div>
        </div>
      )}
    </Card>
  );
}
