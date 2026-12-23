import { useState } from 'react';
import { Link } from 'react-router';
import type { CoverageGapView, CoverageResponse, DataHealthResponse } from '../../shared/api';
import { confirmableTo, settledStretches, settledThrough } from '../../shared/coverage';
import { addDays, diffDays, formatDate, formatSpan, today } from '../../shared/dates';
import type { BalanceEvidence } from '../../shared/schema';
import { api, useApiMutation } from '../lib/api';
import { cn, formatMonth, money, plural } from '../lib/format';
import { PrivateText } from './Private';
import { Button, Card, Dialog, Field, Input, StatusBadge, useToast, TableScroll } from './ui';

/** Sequential shade for the share of a month's days that have data. */
const shade = (f: number) => (f <= 0 ? 'var(--panel-2)' : f < 0.5 ? 'var(--seq-2)' : f < 0.9 ? 'var(--seq-4)' : 'var(--seq-6)');

/**
 * Which months each account has transaction data for. With `only`, one account's row, without the
 * account column and the marks for months complete across every account.
 */
export function CoverageGrid({ cov, only }: { cov: CoverageResponse; only?: string }) {
  const rows = only ? cov.accounts.filter((a) => a.accountId === only) : cov.accounts;
  if (!rows.length) return null;
  const starred = rows.some((a) => a.source === 'transactions');
  const years: { year: string; span: number }[] = [];
  for (const m of cov.months) {
    const y = m.slice(0, 4);
    if (years.at(-1)?.year === y) years.at(-1)!.span++;
    else years.push({ year: y, span: 1 });
  }
  return (
    // Positioned, so the cells' screen-reader labels (absolutely placed) scroll with the grid
    // instead of widening the page on a phone.
    <TableScroll label="Data coverage by month">
      <table className="border-separate border-spacing-[2px] text-[12px]">
        <thead>
          <tr>
            {!only && <th />}
            {years.map((y) => (
              <th key={y.year} colSpan={y.span} className="border-b border-line pb-0.5 text-left text-xs font-medium text-ink-3 tabular-nums">
                {y.year}
              </th>
            ))}
          </tr>
          <tr>
            {!only && <th className="pr-3 text-left align-bottom font-medium text-ink-3">Account</th>}
            {cov.months.map((m) => (
              <th key={m} className="min-w-8 text-center align-top font-medium text-ink-3">
                {formatMonth(m, { short: true }).split(' ')[0]}
                {!only && (
                  <div className="text-good-ink" aria-label={cov.completeMonths.includes(m) ? 'complete' : undefined}>
                    {cov.completeMonths.includes(m) ? '✓' : '\u00a0'}
                  </div>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.accountId}>
              {!only && (
                <td className="pr-3 whitespace-nowrap">
                  <Link to={`/accounts/${a.accountId}`} className="text-ink hover:underline">
                    {a.name}
                  </Link>
                  {a.source === 'transactions' && (
                    <span className="ml-1 text-ink-3" title="No import records: covered from first to last transaction">
                      *
                    </span>
                  )}
                </td>
              )}
              {a.source === 'none' ? (
                // Tracked by balances or valuations alone: nothing is missing, so no empty months.
                <td colSpan={a.months.length} className="h-6 px-2 text-[11.5px] text-ink-3">
                  no transactions: tracked by its balances
                </td>
              ) : (
                a.months.map((m) => (
                  <td key={m.month} className="h-6 min-w-8 rounded-[3px]" style={{ background: shade(m.fraction) }} title={`${a.name}, ${formatMonth(m.month)}: ${Math.round(m.fraction * 100)}% of days covered`}>
                    <span className="sr-only">
                      {formatMonth(m.month)}: {Math.round(m.fraction * 100)}%
                    </span>
                  </td>
                ))
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-[11.5px] text-ink-3">
        {(
          [
            ['none', 0],
            ['under half', 0.3],
            ['most days', 0.7],
            ['complete', 1],
          ] as const
        ).map(([label, f]) => (
          <span key={label} className="inline-flex items-center gap-1">
            <span className="inline-block size-3 rounded-[3px]" style={{ background: shade(f) }} /> {label}
          </span>
        ))}
        {starred && <span>{only ? 'Covered from its first to its last transaction: there are no statements with dates to go by' : '* covered from its first to its last transaction (no import records)'}</span>}
      </div>
    </TableScroll>
  );
}

/** What the balances say about a stretch, in words (docs/FORMULAS.md §3, "Balance evidence"). */
function EvidenceText({ e, to }: { e: BalanceEvidence; to: string }) {
  if (e.status === 'adds-up') {
    const start = e.fromOpening ? `the £0 it opened with (${formatDate(e.from!)})` : formatDate(e.from!);
    return (
      <span>
        Balances add up from {start} to {formatDate(e.to!)}
        {e.through && e.through < to ? `, so up to ${formatDate(e.through)}` : ''}
      </span>
    );
  }
  if (e.status === 'unexplained')
    return (
      <span className="text-warn-ink">
        <span className="sensitive">{money(e.difference ?? 0)}</span> unexplained between the balances on {formatDate(e.from!)} and {formatDate(e.to!)}
      </span>
    );
  return <span>{e.from ? `No balance after ${formatDate(e.from)} to check it against` : 'No balance before it to check it against'}</span>;
}

/** What is known about a stretch: the account's lack of data, its opening date, or its balances. */
function StretchText({ g }: { g: CoverageGapView }) {
  if (g.noData) return <span>No data at all for this account: import its statements, or confirm nothing is missing if it was not used.</span>;
  if (g.openingUnknown) return <span>Before its data starts, and it has no opening date: set the date on its page if it opened later, or import statements from {formatDate(g.from)}.</span>;
  if (g.beforeData)
    return (
      <span>
        Open before its data starts on {formatDate(addDays(g.to, 1))}, so the estate leaves it out until then. If nothing went in or out before that, confirm it, and it counts from its opening date.
      </span>
    );
  if (g.valuations) return <span>It is valued, so its balances cannot show what was paid in or out: import a statement or export for these days, or confirm nothing was.</span>;
  return <EvidenceText e={g.evidence} to={g.evidence.through ?? g.to} />;
}

/**
 * The stretches no document covers, with what their balances say, and the ones you confirmed
 * nothing is missing from. A confirmed stretch counts as covered. Those before the coverage grid's
 * months (`gridFrom`) are the days the oldest open tax year's figures rest on, listed apart.
 */
export function CoverageGaps({
  gaps,
  confirmations,
  gridFrom,
  openTaxYear,
}: {
  gaps: CoverageGapView[];
  confirmations: NonNullable<DataHealthResponse['confirmations']>;
  gridFrom?: string | undefined;
  openTaxYear?: DataHealthResponse['openTaxYear'];
}) {
  const now = today();
  const toast = useToast();
  // The stretch being confirmed on its own, with the note you give for it.
  const [asking, setAsking] = useState<{ g: CoverageGapView; to: string } | null>(null);
  const [note, setNote] = useState('');
  const confirm = useApiMutation((stretches: { accountId: string; from: string; to: string; note?: string }[]) => api<{ added: unknown[] }>('/coverage/confirmations', { method: 'POST', body: { stretches } }), {
    onSuccess: (r) => {
      toast({ tone: 'good', text: r.added.length === 1 ? 'Confirmed: it counts as covered' : `Confirmed ${r.added.length} stretches: they count as covered` });
      setAsking(null);
    },
    onError: (e) => toast({ tone: 'bad', text: e.message }),
  });
  const confirmAsked = () => {
    if (!asking) return;
    const why = note.trim();
    confirm.mutate([{ accountId: asking.g.accountId, from: asking.g.from, to: asking.to, ...(why ? { note: why } : {}) }]);
  };
  const withdraw = useApiMutation((id: string) => api(`/coverage/confirmations/${id}`, { method: 'DELETE' }), { onSuccess: () => toast({ tone: 'good', text: 'Withdrawn' }) });
  // Days up to today with nothing after the last balance yet: newer documents will cover them.
  const waiting = gaps.filter((g) => g.to >= now && g.evidence.status === 'no-balance' && !g.noData && !g.openingUnknown);
  const listed = gaps.filter((g) => !waiting.includes(g));
  const recent = listed.filter((g) => !gridFrom || g.to >= gridFrom);
  const earlier = listed.filter((g) => !recent.includes(g));
  // "Confirm all" keeps to settled days; later ones wait for their statements (the monthly update).
  const settled = settledThrough(now);
  const addingUp = settledStretches(listed, now);
  const row = (g: CoverageGapView) => {
    const to = confirmableTo(g, now);
    const late = to !== null && to > settled ? (g.from > settled ? 'all' : g.evidence.status === 'adds-up' ? 'part' : null) : null;
    return (
      <li key={`${g.accountId}-${g.from}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
        <div className="min-w-0">
          <Link to={`/accounts/${g.accountId}`} className="font-medium text-accent hover:underline">
            {g.name}
          </Link>{' '}
          <span className="text-ink-2">
            {formatSpan(g.from, g.to)} ({plural(g.days, 'day')}
            {g.rows ? `, ${plural(g.rows, 'row')} recorded` : ''})
          </span>
          {to && to < g.to && (
            <span className="font-medium text-ink">
              {' '}
              · {g.evidence.status === 'adds-up' ? 'balances confirm' : 'confirms'} to {formatDate(to)}
            </span>
          )}
          <div className="text-ink-3">
            <StretchText g={g} />
          </div>
          {late && (
            <div className="text-ink-3 italic">
              {late === 'all'
                ? 'Recent: its statements are still due, through the monthly update. Confirm it yourself only if you know none is coming.'
                : `Confirming all takes it to ${formatDate(settled)}; the days after are recent, and their statements are still due.`}
            </div>
          )}
        </div>
        {to && (
          <Button
            size="sm"
            onClick={() => {
              setNote('');
              setAsking({ g, to });
            }}
          >
            Confirm nothing missing…
          </Button>
        )}
      </li>
    );
  };
  return (
    <>
      {gaps.length > 0 && (
        <Card
          title="Days no document covers"
          description={`Days an account was open that no statement, export or screenshot covers. Where the balances either side add up with the rows recorded, nothing is missing on balance: confirm it, and those days count as covered. Balances show only the net, so a payment and its refund inside would cancel out. Where no balances show it, say why as you confirm: the tax pages list those days with your reason. Confirming all takes days up to ${formatDate(settled)}, the end of the month before last; later days are recent, and their statements are still due through the monthly update.`}
          actions={
            addingUp.length > 0 && (
              <Button size="sm" variant="primary" loading={confirm.isPending} onClick={() => confirm.mutate(addingUp)}>
                Confirm the {addingUp.length} that add up, to {formatDate(settled)}
              </Button>
            )
          }
        >
          {recent.length > 0 && <ul className="flex flex-col divide-y divide-line text-[13px]">{recent.map(row)}</ul>}
          {earlier.length > 0 && (
            <details className={cn('text-[13px]', recent.length > 0 && 'mt-2 border-t border-line pt-2')} open={!recent.length}>
              <summary className="cursor-pointer font-medium text-ink-2 hover:text-ink">
                Earlier, back to {formatDate(earlier.reduce((m, g) => (g.from < m ? g.from : m), earlier[0]!.from))}: {plural(earlier.length, 'stretch', 'stretches')}
              </summary>
              <p className="mt-1 text-ink-3">
                Before the coverage grid’s months.
                {openTaxYear && ` They still matter: a ${openTaxYear.label} return can be sent or corrected until ${formatDate(openTaxYear.correctBy)}, and its interest, ISA and pension figures rest on these days.`}
              </p>
              <ul className="flex flex-col divide-y divide-line">{earlier.map(row)}</ul>
            </details>
          )}
          {waiting.length > 0 && (
            <p className={cn('text-[13px] text-ink-3', listed.length > 0 && 'mt-2 border-t border-line pt-2')}>
              Waiting for newer documents:{' '}
              {waiting.map((g, i) => (
                <span key={g.accountId}>
                  {i > 0 && ', '}
                  <Link to={`/accounts/${g.accountId}`} className="text-accent hover:underline">
                    {g.name}
                  </Link>{' '}
                  since {formatDate(g.from)}
                </span>
              ))}
              .
            </p>
          )}
        </Card>
      )}
      {confirmations.length > 0 && (
        <Card title="Confirmed: nothing missing" description="Stretches you confirmed nothing is missing from. They count as covered, like a statement’s period. One whose balances stop adding up is marked.">
          <ul className="flex flex-col divide-y divide-line text-[13px]">
            {confirmations.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
                <div className="min-w-0">
                  <Link to={`/accounts/${c.accountId}`} className="font-medium text-accent hover:underline">
                    {c.name}
                  </Link>{' '}
                  <span className="text-ink-2">{formatSpan(c.from, c.to)}</span> <span className="text-ink-3">· confirmed {formatDate(c.confirmedAt.slice(0, 10))}</span>
                  <div className="text-ink-3">
                    {c.now.status === 'unexplained' ? (
                      <StatusBadge status="warn">
                        Balances no longer add up: <span className="sensitive">{money(c.now.difference ?? 0)}</span> unexplained
                      </StatusBadge>
                    ) : (
                      <EvidenceText e={c.now} to={c.to} />
                    )}
                  </div>
                  {c.note && <div className="text-ink-2">“<PrivateText>{c.note}</PrivateText>”</div>}
                </div>
                <Button size="sm" variant="ghost" loading={withdraw.isPending} onClick={() => withdraw.mutate(c.id)}>
                  Withdraw
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {asking && (
        <Dialog
          open
          onOpenChange={(o) => !o && setAsking(null)}
          title="Confirm nothing is missing"
          description={`${asking.g.name}, ${formatSpan(asking.g.from, asking.to)} (${plural(diffDays(asking.g.from, asking.to) + 1, 'day')})`}
          footer={
            <>
              <Button variant="ghost" onClick={() => setAsking(null)}>
                Cancel
              </Button>
              <Button variant="primary" loading={confirm.isPending} onClick={confirmAsked}>
                Confirm
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3 text-[13px]">
            <p className="text-ink-2">
              <StretchText g={asking.g} />
            </p>
            <p className="text-ink-3">
              {asking.g.evidence.status === 'adds-up'
                ? 'Its balances show nothing is missing: these days then count as covered, like a statement’s period.'
                : 'No balances show it, so it rests on your word: these days then count as covered, and where a tax figure rests on them, the Tax year and Self Assessment pages list them as counted as nil, with your reason.'}
            </p>
            <Field label="Why nothing is missing" hint="Optional. Shown with the confirmation, and on the tax pages beside the days it settles.">
              <Input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') confirmAsked();
                }}
                maxLength={500}
                placeholder={asking.g.noData ? 'e.g. No statements: it paid next to no interest' : 'e.g. Not used in those weeks'}
                autoFocus
              />
            </Field>
          </div>
        </Dialog>
      )}
    </>
  );
}
