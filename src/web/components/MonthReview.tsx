// The Overview's month in review: a month's figures as the app works them out by fixed rules
// (docs/FORMULAS.md §18): where the money went, adding up, and spending by category against the
// months before. Beside them Claude's review of that month, labelled as inference: its headline,
// the few points that mattered, its parts, what it rests on, the fixes it proposed, and how the
// review before's lines to watch turned out.

import { ArrowRight, Bot, Calculator, CalendarClock, Check, CircleHelp, ListChecks, ThumbsDown, ThumbsUp, TriangleAlert, Undo2, X } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { ActionsResponse, ActionView, CoverageResponse, MonthCategory, MonthLine, MonthSummary, MonthWhereItem } from '../../shared/api';
import { formatDate, formatMonth } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import type { Insight } from '../../shared/schema';
import { api, useApi, useApiMutation } from '../lib/api';
import { usePublicDemo } from '../lib/data';
import { cn, money, pct, plural } from '../lib/format';
import { MiniBars } from './charts/bars';
import { EvidenceChips, EvidenceLinks } from './Intel';
import { NotCounted } from './NotCounted';
import { PrivateText, usePrivateTitle } from './Private';
import { Badge, Button, Callout, Card, Dialog, EmptyState, failedToLoad, Input, LoadState, Money, Segmented, Select, StaleNote, StatusBadge, tableClasses, TableScroll, Textarea, useToast } from './ui';

interface MonthJob {
  id: string;
  kind: string;
  params: Record<string, unknown>;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  error?: string;
}

interface JobsView {
  jobs: MonthJob[];
  catchUpMonths?: string[];
}

/** How a line to watch turned out; "done" and "open" are older reviews' words. */
const FOLLOW_UP: Record<string, { label: string; icon: typeof Check }> = {
  happened: { label: 'Happened', icon: Check },
  done: { label: 'Happened', icon: Check },
  'not-happened': { label: 'Didn’t happen', icon: X },
  open: { label: 'Didn’t happen', icon: X },
  unclear: { label: 'Can’t tell', icon: CircleHelp },
};

export function MonthReviewCard() {
  const publicDemo = usePublicDemo();
  const coverage = useApi<CoverageResponse>(['coverage'], '/coverage');
  const [params, setParams] = useSearchParams();
  const months = [...(coverage.data?.completeMonths ?? [])].reverse();
  const picked = params.get('month') ?? undefined;
  const month = picked && months.includes(picked) ? picked : months[0];
  const latest = months[0];
  const summary = useApi<MonthSummary>(['month', month ?? ''], month ? `/month/${month}` : null);
  const reviews = useApi<Insight[]>(['insights', 'month-review'], '/insights?kind=month-review&all=1');
  const jobs = useApi<JobsView>(['jobs'], publicDemo ? null : '/jobs', { refetchInterval: 15_000 });
  const review = latestReview(reviews.data ?? [], month);
  const pending = (jobs.data?.jobs ?? []).filter((j) => j.kind === 'monthly-review' && (j.status === 'queued' || j.status === 'running'));
  const thisPending = pending.find((j) => j.params.month === month);
  /** Known to have no review, nor one on its way. */
  const bare = Boolean(reviews.data) && !review && !thisPending;
  const pick = (m: string) =>
    setParams(
      (p) => {
        p.set('month', m);
        return p;
      },
      { replace: true, preventScrollReset: true },
    );

  if (failedToLoad(coverage)) return <Card title="Month in review"><LoadState query={[coverage, reviews]} what="the months your data covers" /></Card>;
  if (!coverage.data) return null;
  return (
    <Card
      id="month-review"
      title={
        <span className="inline-flex items-center gap-2">
          <CalendarClock className="size-4 text-ink-3" aria-hidden /> Month in review
        </span>
      }
      description="The month’s figures by the app’s fixed rules, and Claude’s review of them."
      actions={
        months.length > 0 && (
          <div className="flex items-center gap-2">
            <Link to="/reviews" className="text-[13px] text-accent hover:underline">
              All reviews
            </Link>
            <Select value={month} onChange={(e) => pick(e.target.value)} aria-label="Month" className="w-40">
              {months.map((m) => (
                <option key={m} value={m}>
                  {formatMonth(m)}
                </option>
              ))}
            </Select>
          </div>
        )
      }
      padded={false}
    >
      <StaleNote query={[coverage, summary, reviews]} className="px-5 pb-2" />
      {!month ? (
        <EmptyState compact className="border-t border-line px-5 py-4" title="No complete month yet">A month shows here once every account has data for nearly all of its days.</EmptyState>
      ) : (
        // On a phone the review comes first: its verdict and actions, then the figures. With none written there is
        // little to say of it, so it is a line above the figures, which take the width.
        <div className={cn('grid border-t border-line', !bare && 'lg:grid-cols-[1fr_1fr]')}>
          <div className={cn('order-2 min-w-0 px-5 py-4', !bare && 'lg:order-1 lg:border-r lg:border-line')}>{summary.data ? <Figures s={summary.data} wide={bare} /> : <LoadState query={summary} what="the month’s figures" />}</div>
          <div className={cn('order-1 min-w-0 border-b border-line px-5', bare ? 'py-3' : 'py-4 lg:order-2 lg:border-b-0')}>
            {failedToLoad(reviews) ? (
              <LoadState query={reviews} what="the review of this month" />
            ) : (
              <Review month={month} review={review} pending={thisPending} latest={month === latest} catchUp={jobs.data?.catchUpMonths ?? []} queued={pending.length} />
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

/** The standing review of a month: the active one, else the newest. */
export function latestReview(reviews: Insight[], month: string | undefined): Insight | undefined {
  return reviews.filter((i) => i.subject.month === month && i.status !== 'superseded').sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.createdAt.localeCompare(a.createdAt))[0];
}

/** Typical for a line: the median and range of the complete months before, as words. */
function typical(l: Pick<MonthLine, 'compared'>): string {
  const c = l.compared;
  if (!c) return 'no earlier month to compare';
  return `${money(c.median, { decimals: 0 })} typical (${money(c.low, { decimals: 0 })}–${money(c.high, { decimals: 0 })}, ${plural(c.months, 'month')})`;
}

/** Where a figure sits against its range, in words: the table says the figures. */
function against(c: MonthCategory): string | undefined {
  if (!c.compared) return undefined;
  if (c.amount > c.compared.high) return 'above its range';
  if (c.amount < c.compared.low) return 'below its range';
  return undefined;
}

/**
 * "Kept in current accounts and savings" is one line; what stayed in current accounts and what moved to
 * savings are two different things. Parts carry their account's type: current accounts are cash kept,
 * everything else in the line (savings, premium bonds) is savings. Undefined when no part has a type.
 */
function cashSplit(parts: MonthWhereItem['parts']): { current: number; savings: number } | undefined {
  if (!parts.some((p) => p.type)) return undefined;
  let current = 0;
  let savings = 0;
  for (const p of parts) {
    if (p.type === 'current') current += toMinor(p.amount);
    else savings += toMinor(p.amount);
  }
  return { current: fromMinor(current), savings: fromMinor(savings) };
}

/** One row of "Where it went": its label, the first four parts (then "and N more"), and its amount. */
function WhereRow({ label, amount, parts }: { label: string; amount: number; parts: MonthWhereItem['parts'] }) {
  return (
    <tr>
      <td className={tableClasses.td}>
        {label}
        {parts.length > 0 && (
          <div className="text-xs text-ink-3">
            {parts.slice(0, 4).map((p, n) => (
              <Fragment key={p.id}>
                {n > 0 && ' · '}
                {p.name} <Money value={p.amount} decimals={0} sign={parts.length > 1} />
              </Fragment>
            ))}
            {parts.length > 4 && ` · and ${parts.length - 4} more`}
          </div>
        )}
      </td>
      <td className={cn(tableClasses.td, tableClasses.num, 'align-top')}>
        <Money value={amount} decimals={0} />
      </td>
    </tr>
  );
}

/** `wide`: with the card to themselves, where the two tables stand side by side. */
function Figures({ s, wide = false }: { s: MonthSummary; wide?: boolean }) {
  const hide = usePrivateTitle();
  const { lines: inLines } = s.moneyIn;
  const old = s.worth.accounts.filter((a) => a.oldValuation);
  const priced = s.worth.accounts.filter((a) => a.basis?.prices);
  const noRate = s.worth.missingRates?.join(' and ');
  const [by, setBy] = useState<'groups' | 'top'>('groups');
  // A line shows when it has something this month or in the months it is compared with.
  const shown = (l: MonthLine) => l.amount !== 0 || (l.compared !== undefined && (l.compared.low !== 0 || l.compared.high !== 0));
  const rows: [string, MonthLine[]][] = [
    ['Money in', inLines.filter(shown)],
    ['Spending', s.spending.lines.filter(shown)],
  ];
  const cats = s.categories[by];
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2 text-xs text-ink-3">
        <Calculator className="size-3.5" aria-hidden /> Computed from your data{!s.complete && <Badge tone="warn">Some days have no data</Badge>}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Figure label="Money in" value={s.moneyIn.total} sub={s.moneyIn.borrowed ? `${money(s.moneyIn.borrowed, { decimals: 0 })} of it borrowed` : undefined} />
        <Figure label="Spent" value={s.spending.total} sub={s.spending.compared ? `typical ${money(s.spending.compared.median, { decimals: 0 })}` : undefined} />
        <Figure label="Left over" value={s.net.amount} sub="income less spending" />
        <Figure label="Worth" value={s.worth.change} sign sub={`${money(s.worth.end, { decimals: 0 })} at the end${noRate ? `, without ${noRate}` : ''}${s.worth.estimated ? ', partly estimated' : ''}`} />
      </div>
      {noRate && (
        <Callout tone="warn" title={`No exchange rate for ${noRate}`}>
          Worth leaves out balances in {noRate}, so its change over the month isn’t known. <Link className="text-accent hover:underline" to="/settings#extraction">Add a rate in Settings</Link>.
        </Callout>
      )}
      <NotCounted of={s} />

      <div className={cn('grid min-w-0 items-start gap-x-8 gap-y-5', wide && 'lg:grid-cols-2')}>
      <section className="min-w-0">
        <h3 className="mb-1 text-[13px] font-semibold text-ink">Where it went</h3>
        <table className={tableClasses.table}>
          <tbody>
            {s.whereItWent.items.map((i) => {
              const split = i.id === 'cash' ? cashSplit(i.parts) : undefined;
              if (!split) return <WhereRow key={i.id} label={i.label} amount={i.amount} parts={i.parts} />;
              const current = i.parts.filter((p) => p.type === 'current');
              const savings = i.parts.filter((p) => p.type !== 'current');
              // A row only for accounts that moved: £0 between two savings accounts is still said.
              return (
                <Fragment key={i.id}>
                  {current.length > 0 && <WhereRow label={split.current < 0 ? 'Taken from cash' : 'Kept as cash'} amount={split.current} parts={current} />}
                  {savings.length > 0 && <WhereRow label={split.savings < 0 ? 'Taken from savings' : 'Added to savings'} amount={split.savings} parts={savings} />}
                </Fragment>
              );
            })}
            <tr>
              <td className={cn(tableClasses.td, 'font-medium')}>{s.moneyIn.borrowed ? 'Left over, and borrowed' : 'Left over'}</td>
              <td className={cn(tableClasses.td, tableClasses.num, 'font-medium')}>
                <Money value={s.whereItWent.total} decimals={0} />
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="min-w-0">
        <div className="mb-1 flex items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-ink">Spending by category</h3>
          <Segmented
            size="sm"
            label="Show"
            value={by}
            onChange={setBy}
            options={[
              { value: 'groups', label: 'Groups' },
              { value: 'top', label: 'Largest' },
            ]}
          />
        </div>
        <TableScroll label="Spending by category">
          <table className={tableClasses.table}>
            <thead>
              <tr>
                <th className={tableClasses.th}>{by === 'groups' ? 'Group' : 'Category'}</th>
                <th className={cn(tableClasses.th, 'text-right')}>{formatMonth(s.month, { short: true })}</th>
                <th className={cn(tableClasses.th, 'text-right')}>Typical</th>
                <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>
                  <span className="sr-only">The 12 months up to it</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {cats.map((c) => (
                <tr key={c.id}>
                  <td className={tableClasses.td}>
                    {c.name}
                    {(against(c) || c.group) && <div className="text-xs text-ink-3">{[c.group?.name, against(c)].filter(Boolean).join(' · ')}</div>}
                  </td>
                  <td className={cn(tableClasses.td, tableClasses.num)}>
                    <Money value={c.amount} decimals={0} />
                  </td>
                  <td className={cn(tableClasses.td, tableClasses.num, 'text-ink-3')} title={hide(c.compared ? `${money(c.compared.low, { decimals: 0 })}–${money(c.compared.high, { decimals: 0 })} over ${plural(c.compared.months, 'month')}` : undefined)}>
                    {c.compared ? <Money value={c.compared.median} decimals={0} /> : '–'}
                  </td>
                  <td className={cn(tableClasses.td, 'hidden sm:table-cell')}>
                    <MiniBars values={c.history.map((h) => ({ value: h.amount, faint: !h.complete }))} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
        <p className="mt-1 text-xs text-ink-3">
          Typical is the median of the complete months among the 12 before<span className="hidden sm:inline">; the bars are those 12 months, this one last</span>.
        </p>
      </section>
      </div>

      <details className="group">
        <summary className="cursor-pointer text-[13px] font-semibold text-ink">Money in and spending by kind</summary>
        <TableScroll label="Money in and spending by kind" className="mt-1">
          <table className={tableClasses.table}>
            <thead>
              <tr>
                <th className={tableClasses.th}>Line</th>
                <th className={cn(tableClasses.th, 'text-right')}>{formatMonth(s.month, { short: true })}</th>
                <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Against the months before</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([title, lines]) => [
                <tr key={title}>
                  <td colSpan={3} className="px-3 pt-3 pb-1 text-xs font-semibold text-ink-3">
                    {title}
                  </td>
                </tr>,
                ...lines.map((l) => (
                  <tr key={`${title}-${l.id}`}>
                    <td className={tableClasses.td}>
                      {l.label}
                      <div className="text-xs text-ink-3 sm:hidden">
                        <PrivateText>{typical(l)}</PrivateText>
                      </div>
                    </td>
                    <td className={cn(tableClasses.td, tableClasses.num)}>
                      <Money value={l.amount} decimals={0} />
                    </td>
                    <td className={cn(tableClasses.td, 'hidden text-xs text-ink-3 sm:table-cell')}>
                      <PrivateText>{typical(l)}</PrivateText>
                    </td>
                  </tr>
                )),
              ])}
            </tbody>
          </table>
        </TableScroll>
      </details>

      <ul className="flex flex-col gap-1.5 text-[13px] text-ink-2">
        {s.borrowed.length > 0 && (
          <li>
            Borrowed: <PrivateText>{s.borrowed.map((b) => `${money(Math.abs(b.amount))} ${b.payee} (${formatDate(b.date, { year: false })})`).join(', ')}</PrivateText>.
          </li>
        )}
        {s.spending.scheduled.length > 0 && <li>Scheduled: <PrivateText>{s.spending.scheduled.map((p) => `${p.payee} ${money(-p.amount, { decimals: 0 })}`).join(', ')}</PrivateText>.</li>}
        {s.spending.oneOffs.length > 0 && <li>One-offs: <PrivateText>{s.spending.oneOffs.map((p) => `${p.payee} ${money(-p.amount, { decimals: 0 })}`).join(', ')}</PrivateText>.</li>}
        {priced.length > 0 && <li>Valued from their holdings at published prices on the day, an estimate: {priced.map((a) => a.name).join(', ')}.</li>}
        {old.length > 0 && <li className="text-warn-ink">Valued at another time, so their change isn’t the month’s: {old.map((a) => `${a.name}${a.basis ? ` (${formatDate(a.basis.date)})` : ''}`).join(', ')}.</li>}
        {(s.quality.uncategorisedSpendingShare ?? 0) > 0.05 && <li>Uncategorised: {pct(s.quality.uncategorisedSpendingShare ?? 0, 0)} of spending.</li>}
        {(s.quality.guessedSpendingShare ?? 0) > 0.05 && (
          <li>
            Guessed from the bank’s category or the reader, not checked: {pct(s.quality.guessedSpendingShare ?? 0, 0)} of spending (
            <Link to="/spending/categorise#guesses" className="text-accent hover:underline">
              Guesses to check
            </Link>
            ).
          </li>
        )}
        {(s.quality.peopleToConfirm.count > 0 || s.quality.cashToConfirm.count > 0) && (
          <li>
            <PrivateText>{[s.quality.peopleToConfirm.count > 0 && `${plural(s.quality.peopleToConfirm.count, 'payment')} with people`, s.quality.cashToConfirm.count > 0 && `${money(s.quality.cashToConfirm.amount, { decimals: 0 })} of cash paid in`].filter(Boolean).join(' and ')}</PrivateText> to confirm (
            <Link to="/spending/categorise" className="text-accent hover:underline">
              To categorise
            </Link>
            ).
          </li>
        )}
        {s.coming.length > 0 && <li>Coming in the 60 days after: <PrivateText>{s.coming.map((c) => `${formatDate(c.date, { year: false })} ${c.direction === 'in' ? '+' : '−'}${money(c.amount, { decimals: 0 })} ${c.name}`).join(', ')}</PrivateText>.</li>}
      </ul>
    </div>
  );
}

function Figure({ label, value, sub, sign }: { label: string; value: number | null; sub?: string | undefined; sign?: boolean }) {
  return (
    <div>
      <div className="text-xs text-ink-3">{label}</div>
      <Money value={value} decimals={0} sign={sign} className="text-base font-semibold text-ink" />
      {sub && (
        <div className="text-xs text-ink-3">
          <PrivateText>{sub}</PrivateText>
        </div>
      )}
    </div>
  );
}

/** A month's review as written: headline, key points, parts, limits, fixes proposed, lines to watch, and your feedback. */
export function ReviewView({ review, compact = false, actions }: { review: Insight; compact?: boolean; actions?: ReactNode }) {
  // A short review (the current prompt's) shows all its parts; a long one, its first.
  const short = (review.sections ?? []).reduce((n, x) => n + x.body.length, 0) <= 1600;
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[15px] leading-snug font-semibold text-ink">
        <PrivateText>{review.title}</PrivateText>
      </div>
      {actions}
      {review.keyPoints && review.keyPoints.length > 0 ? (
        <ol className="flex flex-col gap-2">
          {review.keyPoints.map((k, i) => (
            <li key={i} className="flex gap-2 text-[13px] text-ink-2">
              <span className="tabular mt-px w-4 shrink-0 text-ink-3">{i + 1}.</span>
              <span>
                <PrivateText>{k.text}</PrivateText>
                {k.evidence && k.evidence.length > 0 && !compact && (
                  <span className="ml-1.5 text-xs">
                    <EvidenceChips evidence={k.evidence} />
                  </span>
                )}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        !review.sections && <p className={cn('text-[13px] whitespace-pre-line text-ink-2', compact && 'line-clamp-4')}>
            <PrivateText>{review.body}</PrivateText>
          </p>
      )}
      {review.unchecked && review.unchecked.length > 0 && (
        <p className="flex items-start gap-1.5 text-xs text-warn-ink">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>
            {plural(review.unchecked.length, 'figure')} in this review {review.unchecked.length === 1 ? 'isn’t' : 'aren’t'} in your data as the app has it: <span className="sensitive">{review.unchecked.join(', ')}</span>. Check {review.unchecked.length === 1 ? 'it' : 'them'} before relying on {review.unchecked.length === 1 ? 'it' : 'them'}.
          </span>
        </p>
      )}
      {review.proposals && review.proposals.length > 0 && (
        <p className="flex items-center gap-1.5 text-[13px] text-ink-2">
          <ListChecks className="size-3.5 text-ink-3" aria-hidden />
          It proposed {review.proposals.length === 1 ? 'a fix' : `${review.proposals.length} fixes`} to your data:
          {review.proposals.map((id, i) => (
            <Link key={id} to={`/proposals/${id}`} className="text-accent hover:underline">
              {review.proposals!.length === 1 ? 'review it' : `fix ${i + 1}`}
            </Link>
          ))}
        </p>
      )}
      {!compact && review.sections && review.sections.length > 0 && (
        <div className="flex flex-col divide-y divide-line border-y border-line">
          {review.sections.map((x, i) => (
            <details key={x.id} open={short || i === 0} className="group py-2">
              <summary className="cursor-pointer text-[13px] font-semibold text-ink">
                <PrivateText>{x.heading}</PrivateText>
              </summary>
              <p className="mt-1 max-w-[65ch] text-[13px] whitespace-pre-line text-ink-2">
                <PrivateText>{x.body}</PrivateText>
              </p>
            </details>
          ))}
        </div>
      )}
      {!compact && review.caveats && review.caveats.length > 0 && (
        <div>
          <div className="mb-0.5 text-xs font-medium text-ink">What this rests on</div>
          <ul className="list-disc pl-5 text-xs text-ink-3">
            {review.caveats.map((c) => (
              <li key={c}>
                <PrivateText>{c}</PrivateText>
              </li>
            ))}
          </ul>
        </div>
      )}
      {review.followUp && review.followUp.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-medium text-ink">What the month before said to watch</div>
          <ul className="flex flex-col gap-1 text-[13px] text-ink-2">
            {review.followUp.map((f) => {
              const o = FOLLOW_UP[f.outcome] ?? { label: f.outcome, icon: CircleHelp };
              const Icon = o.icon;
              return (
                <li key={f.watch} className="flex items-baseline gap-2">
                  <Badge tone={f.outcome === 'unclear' ? 'muted' : 'neutral'} icon={<Icon className="size-3" aria-hidden />}>
                    {o.label}
                  </Badge>
                  <span>
                    <PrivateText>{f.watch}</PrivateText>
                    {f.note && !compact && (
                      <span className="text-ink-3">
                        {' '}
                        · <PrivateText>{f.note}</PrivateText>
                      </span>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!compact && review.watch && review.watch.length > 0 && (
        <div>
          <div className="mb-1 text-xs font-medium text-ink">To watch next month</div>
          <ul className="list-disc pl-5 text-[13px] text-ink-2">
            {review.watch.map((w) => (
              <li key={w}>
                <PrivateText>{w}</PrivateText>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Feedback review={review} compact={compact} />
    </div>
  );
}

/** Your reaction to a review, with a note: later reviews read both. */
function Feedback({ review, compact }: { review: Insight; compact: boolean }) {
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState(review.feedback?.note ?? '');
  const feedback = useApiMutation((v: { useful: boolean; note?: string }) => api(`/insights/${review.id}/feedback`, { method: 'POST', body: v }), { onSuccess: () => setNoting(false) });
  const useful = review.feedback?.useful;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-3">
        {review.confidence === 'low' ? <Badge tone="warn">low confidence</Badge> : <span>{review.confidence} confidence</span>}
        {review.status === 'dismissed' && <Badge tone="muted">Dismissed</Badge>}
        {!compact && (
          <span>
            Evidence: <EvidenceLinks insight={review} />
          </span>
        )}
        <span className="tabular-nums" title={`${review.provenance.model ?? ''} · prompt ${review.provenance.promptVersion ?? ''}`}>Written {formatDate(review.createdAt.slice(0, 10))}</span>
        <button type="button" className={cn('rounded p-1 hover:bg-panel-2', useful === true ? 'text-good-ink' : 'text-ink-3')} aria-label="Useful" title="Useful: later reviews read this" onClick={() => feedback.mutate({ useful: true, ...(note.trim() ? { note: note.trim() } : {}) })}>
          <ThumbsUp className="size-3.5" />
        </button>
        <button type="button" className={cn('rounded p-1 hover:bg-panel-2', useful === false ? 'text-bad-ink' : 'text-ink-3')} aria-label="Not useful" title="Not useful: later reviews read this" onClick={() => feedback.mutate({ useful: false, ...(note.trim() ? { note: note.trim() } : {}) })}>
          <ThumbsDown className="size-3.5" />
        </button>
        <button type="button" className="text-accent hover:underline" onClick={() => setNoting((v) => !v)}>
          {review.feedback?.note ? 'Your note' : 'Add a note'}
        </button>
      </div>
      {review.feedback?.note && !noting && <p className="text-[12px] text-ink-2">“<PrivateText>{review.feedback.note}</PrivateText>”</p>}
      {noting && (
        <div className="flex flex-col gap-1.5">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={2} placeholder="What was right, wrong or missing: the next review reads it." aria-label="Your note on this review" />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" loading={feedback.isPending} disabled={!note.trim()} onClick={() => feedback.mutate({ useful: useful ?? true, note: note.trim() })}>
              Save note
            </Button>
            <Button size="sm" onClick={() => setNoting(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function Review({ month, review, pending, latest, catchUp, queued }: { month: string; review: Insight | undefined; pending: MonthJob | undefined; latest: boolean; catchUp: string[]; queued: number }) {
  const toast = useToast();
  const publicDemo = usePublicDemo();
  const [confirm, setConfirm] = useState(false);
  const write = useApiMutation(() => api('/jobs', { method: 'POST', body: { kind: 'monthly-review', params: { month } } }), { onSuccess: () => toast({ tone: 'good', text: `Writing the review of ${formatMonth(month)}` }) });
  const earlier = useApiMutation(() => api<{ months: string[] }>('/jobs/month-reviews', { method: 'POST' }), {
    onSuccess: (r) => {
      setConfirm(false);
      toast({ tone: 'good', text: r.months.length ? `${plural(r.months.length, 'review')} queued, oldest first` : 'Every earlier month has a review' });
    },
  });
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 text-[12px] text-ink-3">
        <Bot className="size-3.5" aria-hidden /> Claude’s review: inferred, not calculated
      </div>
      {pending && <Badge tone="accent">{pending.status === 'running' ? 'Writing this review now' : 'This review is queued'}</Badge>}
      {review ? <ReviewView review={review} actions={<ReviewActions month={month} latest={latest} review={review} />} /> : <p className="text-[13px] text-ink-3">No review of {formatMonth(month)} yet.</p>}
      {!review && latest && <ReviewActions month={month} latest review={undefined} />}
      {!publicDemo && <div className={cn('flex flex-wrap gap-2', (review || pending) && 'border-t border-line pt-3', !review && !pending && !latest && !catchUp.length && !queued && 'hidden')}>
        {latest && (
          <Button size="sm" variant={review ? 'secondary' : 'primary'} disabled={Boolean(pending)} loading={write.isPending} onClick={() => write.mutate(undefined)}>
            {review ? 'Write this month’s review again' : 'Write this month’s review'}
          </Button>
        )}
        {catchUp.length > 0 && (
          <Button size="sm" onClick={() => setConfirm(true)}>
            Write reviews for earlier months ({catchUp.length})
          </Button>
        )}
        {queued > 0 && <span className="self-center text-[12px] text-ink-3">{plural(queued, 'review')} queued or running</span>}
      </div>}
      {(write.error || earlier.error) && <div role="alert" className="text-[12px] text-bad-ink">{(write.error ?? earlier.error)!.message}</div>}
      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Write reviews for earlier months?"
        description={`${formatMonth(catchUp[0] ?? month)} to ${formatMonth(catchUp[catchUp.length - 1] ?? month)}: ${plural(catchUp.length, 'month')} with no review by the current prompt.`}
        footer={
          <>
            <Button onClick={() => setConfirm(false)}>Cancel</Button>
            <Button variant="primary" loading={earlier.isPending} onClick={() => earlier.mutate(undefined)}>
              Write {plural(catchUp.length, 'review')}
            </Button>
          </>
        }
      >
        <p className="text-[13px] text-ink-2">
          Each is a Claude run on your plan (about $0.50 to $1 each). They run one after another, oldest first, so each reads the ones before; each is written as at its month’s end, with nothing from after it. A month with a review already gets a new one in its place. Write this month’s review after them.
        </p>
      </Dialog>
    </div>
  );
}

const ACTION_KIND: Record<ActionView['kind'], string> = { money: 'Money', tax: 'Tax', data: 'Data' };

/**
 * What the reviews asked of you (actions.json). Beside the latest month: everything still open, from
 * whichever review asked it, with Done and Not relevant, which are yours alone. Beside an earlier
 * month: what its review asked, and where each stands now.
 */
function ReviewActions({ month, latest, review }: { month: string; latest: boolean; review: Insight | undefined }) {
  const actions = useApi<ActionsResponse>(['actions'], '/actions');
  if (!actions.data) return <LoadState query={actions} what="what the reviews asked of you" compact />;
  const all = [...actions.data.open, ...actions.data.recent];
  if (!latest) {
    const asked = (review?.actionKeys ?? []).map((k) => all.find((a) => a.key === k)).filter((a): a is ActionView => Boolean(a));
    if (!asked.length) return null;
    return (
      <div className="flex flex-col gap-1">
        <div className="text-xs font-medium text-ink">It asked you to</div>
        <StaleNote query={actions} />
        <ul className="flex flex-col gap-1 text-[13px] text-ink-2">
          {asked.map((a) => (
            <li key={a.key} className="flex items-baseline gap-2">
              <ActionStateBadge a={a} />
              <span>
                <PrivateText>{a.what}</PrivateText>
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  const { open, recent } = actions.data;
  if (!open.length && !recent.length) return null;
  return (
    <section aria-label="What to do" className="flex flex-col gap-2 rounded-lg bg-panel-2 p-3">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] font-semibold text-ink">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <ListChecks className="size-3.5 text-ink-3" aria-hidden /> What to do
        </span>
        <span className="font-normal text-ink-3">· from Claude’s reviews, inferred</span>
      </div>
      <StaleNote query={actions} />
      {open.length ? (
        <ul className="flex flex-col divide-y divide-line">
          {open.map((a) => (
            <ActionRow key={a.key} a={a} month={month} />
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-ink-3">Nothing open.</p>
      )}
      {recent.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-ink-3">Decided or closed lately ({recent.length})</summary>
          <ul className="mt-1 flex flex-col gap-1">
            {recent.map((a) => (
              <RecentRow key={a.key} a={a} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function ActionStateBadge({ a }: { a: ActionView }) {
  switch (a.state) {
    case 'overdue':
      return <StatusBadge status="bad">{a.by ? `Was due ${formatDate(a.by, { year: false })}` : 'Overdue'}</StatusBadge>;
    case 'due-soon':
      return <StatusBadge status="warn">{`Due ${formatDate(a.by!, { year: false })}`}</StatusBadge>;
    case 'stale':
      return <Badge tone="muted">Still relevant?</Badge>;
    case 'done':
      return <Badge tone="neutral" icon={<Check className="size-3" aria-hidden />}>Done</Badge>;
    case 'not-relevant':
      return <Badge tone="muted">Not relevant</Badge>;
    case 'closed':
      return <Badge tone="muted">No longer applies</Badge>;
    case 'expired':
      return <Badge tone="muted">Lapsed</Badge>;
    default:
      return a.by ? <Badge tone="neutral">{`By ${formatDate(a.by, { year: false })}`}</Badge> : null;
  }
}

function ActionRow({ a, month }: { a: ActionView; month: string }) {
  const [why, setWhy] = useState<string | null>(null);
  const decide = useApiMutation((v: { status: 'done' | 'not-relevant'; note?: string }) => api(`/actions/${a.key}`, { method: 'PATCH', body: v }));
  return (
    <li className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-[13px] font-medium text-ink">
          <PrivateText>{a.what}</PrivateText>
        </span>
        <ActionStateBadge a={a} />
      </div>
      <p className="max-w-[65ch] text-[13px] text-ink-2">
        <PrivateText>{a.why}</PrivateText>
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        <span>
          {ACTION_KIND[a.kind]}
          {a.lastMonth < month && ` · from ${formatMonth(a.lastMonth)}’s review`}
        </span>
        {a.href && (
          <Link to={a.href} className="inline-flex items-center gap-0.5 text-accent hover:underline">
            Go there <ArrowRight className="size-3" aria-hidden />
          </Link>
        )}
        <span className="ml-auto flex gap-1.5">
          <Button size="sm" loading={decide.isPending && decide.variables?.status === 'done'} onClick={() => decide.mutate({ status: 'done' })}>
            Done
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setWhy((v) => (v === null ? '' : null))}>
            Not relevant
          </Button>
        </span>
      </div>
      {why !== null && (
        <div className="flex flex-wrap gap-1.5">
          <Input value={why} onChange={(e) => setWhy(e.target.value)} maxLength={300} placeholder="Why not? Optional: the next review reads it" aria-label={`Why “${a.what}” is not relevant`} className="min-w-0 flex-1" />
          <Button size="sm" variant="primary" loading={decide.isPending} onClick={() => decide.mutate({ status: 'not-relevant', ...(why.trim() ? { note: why.trim() } : {}) })}>
            Save
          </Button>
        </div>
      )}
      {decide.error && <p role="alert" className="text-[12px] text-bad-ink">{decide.error.message}</p>}
    </li>
  );
}

function RecentRow({ a }: { a: ActionView }) {
  const reopen = useApiMutation(() => api(`/actions/${a.key}`, { method: 'PATCH', body: { status: 'open' } }));
  return (
    <li className="flex items-baseline gap-2 text-ink-2">
      <ActionStateBadge a={a} />
      <span className="min-w-0 flex-1">
        <PrivateText>{a.what}</PrivateText>
        {a.decision?.note && (
          <span className="text-ink-3">
            {' '}
            · “<PrivateText>{a.decision.note}</PrivateText>”
          </span>
        )}
        {a.closed && (
          <span className="text-ink-3">
            {' '}
            · <PrivateText>{a.closed.reason}</PrivateText>
          </span>
        )}
      </span>
      <button type="button" className="inline-flex shrink-0 items-center gap-1 text-accent hover:underline" onClick={() => reopen.mutate(undefined)}>
        <Undo2 className="size-3" aria-hidden /> Reopen
      </button>
    </li>
  );
}
