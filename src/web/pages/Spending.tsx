import { ArrowDownRight, ArrowUpRight, Calculator, Repeat } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { CashflowResponse, CategoriseQueue, SpendingResponse } from '../../shared/api';
import { addMonths, endOfMonth, formatMonth, startOfMonth, today } from '../../shared/dates';
import { taxYearOf } from '../../shared/uk';
import { BarList, ColumnChart, Heatmap } from '../components/charts/bars';
import { ChartFrame } from '../components/charts/common';
import { AgreementsCard } from '../components/Agreements';
import { BudgetsCard } from '../components/Budgets';
import { InsightsPanel, SignalList } from '../components/Intel';
import { TransactionList } from '../components/TransactionList';
import { Badge, Callout, Card, EmptyState, failedToLoad, LoadState, Money, PageHeader, Segmented, Select, SortHeader, StaleNote, Stat, tableClasses, TableScroll } from '../components/ui';
import { NotCounted } from '../components/NotCounted';
import { qs, useApi } from '../lib/api';
import { cn, formatDate, money, pct } from '../lib/format';
import { usePrefs } from '../lib/prefs';
import { useHashPart } from '../lib/scroll';
import { Sorted } from '../lib/sort';
import { PublicFigure } from '../components/Private';

const CADENCE_ORDER = ['weekly', 'fortnightly', 'monthly', 'quarterly', 'annual'];

type Period = 'month' | 'last-month' | '3m' | '12m' | 'tax-year';

function periodRange(p: Period): [string, string] {
  const t = today();
  switch (p) {
    case 'month':
      return [startOfMonth(t), t];
    case 'last-month':
      return [startOfMonth(addMonths(t, -1)), endOfMonth(addMonths(t, -1))];
    case '12m':
      return [startOfMonth(addMonths(t, -11)), t];
    case 'tax-year':
      return [taxYearOf(t).start, t];
    default:
      // This month and the two before, so each month's bills fall inside the period.
      return [startOfMonth(addMonths(t, -2)), t];
  }
}

function ChangeNote({ change }: { change: number | null | undefined }) {
  if (change === null || change === undefined || !Number.isFinite(change) || Math.abs(change) < 0.05) return null;
  const up = change > 0;
  return (
    <span className={cn('inline-flex items-center text-xs tabular-nums', up ? 'text-bad-ink' : 'text-good-ink')}>
      {up ? <ArrowUpRight className="size-3" /> : <ArrowDownRight className="size-3" />}
      {pct(Math.abs(change), 0)}
    </span>
  );
}

/** Spending → To categorise, with how many payments wait there from the last 12 months. */
function ToCategoriseLink() {
  const from = addMonths(startOfMonth(today()), -12);
  const q = useApi<CategoriseQueue>(['categorise', 'queue', from], `/categorise/queue${qs({ from })}`);
  const waiting = q.data ? q.data.counts.people + q.data.counts.payees : undefined;
  return (
    <Link to="/spending/categorise" className="inline-flex h-9 items-center gap-2 rounded-lg border border-line bg-panel px-3 text-[13px] font-medium text-ink hover:bg-panel-2">
      To categorise
      {waiting !== undefined && waiting > 0 && <span className="rounded bg-warn-soft px-1.5 text-xs leading-5 text-warn-ink tabular-nums">{waiting}</span>}
    </Link>
  );
}

export default function Spending() {
  const { resolvedTheme } = usePrefs();
  const [period, setPeriod] = useState<Period>('3m');
  const [from, to] = periodRange(period);
  const [level, setLevel] = useState<'groups' | 'categories'>('groups');
  const navigate = useNavigate();
  const q = useApi<SpendingResponse>(['spending', from, to], `/spending${qs({ from, to })}`);
  const cfFrom = startOfMonth(addMonths(today(), -11));
  const cf = useApi<CashflowResponse>(['cashflow', cfFrom, today()], `/cashflow${qs({ from: cfFrom, to: today() })}`);
  const s = q.data;
  const drill = (category: string, f = from, t = to) => void navigate(`/transactions?categories=${category}&period=custom&from=${f}&to=${t}`);
  const rows = s ? (level === 'groups' ? s.groups : s.categories) : [];
  const recurring = s?.recurring.filter((r) => r.active) ?? [];
  useHashPart(Boolean(s));
  // Compare spending rates over covered days, and only when both periods are at least half covered.
  const rateChange =
    s && s.coverage.previousSpent > 0 && s.coverage.days >= s.coverage.totalDays / 2 && s.coverage.previousDays >= s.coverage.totalDays / 2
      ? s.coverage.spent / s.coverage.days / (s.coverage.previousSpent / s.coverage.previousDays) - 1
      : null;

  return (
    <div>
      <PageHeader
        title="Spending"
        subtitle={`${formatDate(from)} – ${formatDate(to)}`}
        actions={
          <>
          <ToCategoriseLink />
          <Select value={period} onChange={(e) => setPeriod(e.target.value as Period)} className="w-44" aria-label="Period">
            <option value="month">This month</option>
            <option value="last-month">Last month</option>
            <option value="3m">Last 3 months</option>
            <option value="12m">Last 12 months</option>
            <option value="tax-year">This tax year</option>
          </Select>
          </>
        }
      />
      <StaleNote query={[q, cf]} className="mb-3" />
      {!s ? (
        <LoadState query={failedToLoad(q) ? [q, cf] : q} what="your spending" />
      ) : s.total === 0 && s.previousTotal === 0 ? (
        <div className="flex flex-col gap-5">
          <NotCounted of={s} />
          <Card>
            <EmptyState title="No spending yet">Import current-account and credit-card statements to see where your money goes.</EmptyState>
          </Card>
        </div>
      ) : (
        <div className={cn('flex flex-col gap-5', q.isFetching ? 'opacity-70' : '')}>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Spent"
              value={<Money value={s.total} decimals={0} />}
              delta={
                rateChange !== null && Math.abs(rateChange) >= 0.005 ? (
                  <span className={cn('inline-flex items-center gap-0.5 tabular-nums', rateChange > 0 ? 'text-bad-ink' : 'text-good-ink')}>
                    {rateChange > 0 ? <ArrowUpRight className="size-3.5" /> : <ArrowDownRight className="size-3.5" />}
                    {pct(Math.abs(rateChange), 0)}
                  </span>
                ) : undefined
              }
              sub={rateChange !== null ? `per day vs ${formatDate(s.previousFrom, { year: s.previousFrom.slice(0, 4) !== to.slice(0, 4) })} – ${formatDate(s.previousTo, { year: s.previousTo.slice(0, 4) !== to.slice(0, 4) })}` : 'too little data in the previous period to compare'}
            />
            <Stat label="Per day" value={<Money value={s.dailyAverage} />} sub={s.coverage.days < s.coverage.totalDays ? `over the ${s.coverage.days} days with data` : 'average'} />
            <Stat label="Biggest category" value={s.groups[0]?.name ?? '—'} sub={s.groups[0] ? <span><Money value={s.groups[0].amount} decimals={0} /> · {pct(s.groups[0].share, 0)}</span> : undefined} />
            <Stat label="Regular payments" value={recurring.length ? <Money value={recurring.reduce((x, r) => x + r.monthlyCost, 0)} decimals={0} /> : 'None yet'} sub={recurring.length ? `a month across ${recurring.length}` : undefined} />
          </div>

          <NotCounted of={s} />

          <BudgetsCard />

          {s.coverage.days < s.coverage.totalDays && (
            <Callout tone="neutral" title={`Data covers ${s.coverage.days} of the ${s.coverage.totalDays} days in this period`}>
              Totals include only what has been imported; averages use the covered days.
              {s.coverage.limiting.length > 0 && ` Missing most: ${s.coverage.limiting.map((l) => `${l.name} (${l.missingDays} days)`).join(', ')}.`}
            </Callout>
          )}

          <div className="grid gap-5 lg:grid-cols-2">
            <Card
              title={
                <span className="inline-flex items-center gap-2">
                  <Calculator className="size-4 text-ink-3" aria-hidden /> Signals
                </span>
              }
              description="Computed from your data by fixed rules; each shows its rule."
            >
              <SignalList signals={s.signals} empty={<div className="text-[13px] text-ink-3">Nothing stands out by the rules for this period.</div>} />
            </Card>
            <InsightsPanel page="spending" title="Agent notes on your habits" empty={<div className="text-[13px] text-ink-3">No notes yet. They are written after each import and in the monthly review.</div>} />
          </div>

          {!cf.data && (
            <Card title="Income and spending by month">
              <LoadState query={cf} what="your income and spending by month" />
            </Card>
          )}
          {cf.data && (() => {
            const hasMonthData = (m: CashflowResponse['months'][number]) => m.income > 0 || m.spending > 0 || m.covered > 0;
            const activeMonths = cf.data.months.filter(hasMonthData);
            const firstActive = cf.data.months.findIndex(hasMonthData);
            const cfMonths = firstActive > 0 ? cf.data.months.slice(firstActive) : cf.data.months;
            const hasTrend = activeMonths.length >= 2;
            const onlyMonth = activeMonths.length === 1 ? activeMonths[0]! : null;
            return (
              <ChartFrame
                title="Income and spending by month"
                subtitle={`${cfMonths.length < 12 && hasTrend ? `Last ${cfMonths.length} months with data` : 'Last 12 months'}. Transfers between your accounts and investments are excluded; refunds reduce spending. What was left over is shown for months every account has data for.`}
                legend={
                  hasTrend
                    ? [
                        { label: 'Income', color: 'var(--s1)', kind: 'bar' },
                        { label: 'Spending', color: 'var(--s2)', kind: 'bar' },
                        { label: 'Left over', color: 'var(--ink-2)', kind: 'dot' },
                      ]
                    : undefined
                }
                table={{
                  columns: ['Month', 'Income', 'Spending', 'Left over', 'Savings rate', 'Data'],
                  sortValues: cfMonths.map((m) => [m.month, m.income, m.spending, m.covered >= 0.9 ? m.net : null, m.covered >= 0.9 ? m.savingsRate : null, m.covered]),
                  rows: cfMonths.map((m) => [formatMonth(m.month), money(m.income), money(m.spending), m.covered >= 0.9 ? money(m.net) : '—', m.covered >= 0.9 ? pct(m.savingsRate, 0) : '—', m.covered >= 0.9 ? 'complete' : m.covered > 0 ? `${Math.round(m.covered * 100)}% of days` : 'none']),
                }}
              >
                {hasTrend ? (
                  <ColumnChart
                    labels={cfMonths.map((m) => formatMonth(m.month, { short: true }).split(' ')[0]!)}
                    series={[
                      { id: 'income', label: 'Income', color: 'var(--s1)', values: cfMonths.map((m) => m.income) },
                      { id: 'spending', label: 'Spending', color: 'var(--s2)', values: cfMonths.map((m) => m.spending) },
                    ]}
                    mode="diverging"
                    marker={{ label: 'Left over', color: 'var(--ink-2)', values: cfMonths.map((m) => (m.covered >= 0.9 ? m.net : null)) }}
                    height={260}
                    ariaLabel="Monthly income and spending"
                    onSelect={(i) => {
                      const m = cfMonths[i]!;
                      void navigate(`/transactions?period=custom&from=${m.month}-01&to=${endOfMonth(`${m.month}-01`)}&transfers=exclude`);
                    }}
                  />
                ) : (
                  <div className="py-10 text-center text-sm text-ink-3">
                    {onlyMonth ? (
                      <>
                        One month of data so far ({formatMonth(onlyMonth.month)}: <Money value={onlyMonth.income} decimals={0} /> in, <Money value={onlyMonth.spending} decimals={0} /> spent). Import another month of statements to draw the trend.
                      </>
                    ) : (
                      'Not enough history yet. Older statements will draw the monthly trend.'
                    )}
                  </div>
                )}
              </ChartFrame>
            );
          })()}

          <div className="grid gap-5 lg:grid-cols-2">
            <Card
              title="Where it went"
              description={s.coverage.previousDays ? `Compared with ${formatDate(s.previousFrom)} – ${formatDate(s.previousTo)}, the same stretch of the previous period` : `No data for ${formatDate(s.previousFrom)} – ${formatDate(s.previousTo)} to compare with`}
              actions={<Segmented size="sm" value={level} onChange={setLevel} options={[{ value: 'groups', label: 'Groups' }, { value: 'categories', label: 'Categories' }]} />}
            >
              <BarList
                rows={rows.slice(0, 14).map((c) => ({
                  id: c.id,
                  label: c.name,
                  value: c.amount,
                  note: c.amount === 0 && c.previous ? <span className="text-[12px] text-ink-3">was <Money value={c.previous} decimals={0} /></span> : <ChangeNote change={c.change} />,
                  sub: c.groupName ? c.groupName : undefined,
                }))}
                // A category with nothing this period opens its transactions from the earlier one.
                onSelect={(id) => (rows.find((r) => r.id === id)?.amount === 0 ? drill(id, s.previousFrom, s.previousTo) : drill(id))}
              />
            </Card>
            <Card title="Top merchants" padded={false}>
              <Sorted rows={s.merchants.slice(0, 12)} columns={{ payee: { value: (m) => m.payee }, visits: { value: (m) => m.count }, average: { value: (m) => m.average }, total: { value: (m) => m.amount } }}>
                {({ rows, sortProps }) => (
                  <table className={tableClasses.table}>
                    <thead>
                      <tr>
                        <SortHeader label="Merchant" sort={sortProps('payee')} />
                        <SortHeader label="Visits" sort={sortProps('visits')} numeric />
                        <SortHeader label="Average" sort={sortProps('average')} numeric className="hidden sm:table-cell" />
                        <SortHeader label="Total" sort={sortProps('total')} numeric />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((m) => (
                        <tr key={m.payee} className="hover:bg-panel-2">
                          <td className={tableClasses.td}>
                            <div className="font-medium">{m.payee}</div>
                            <div className="text-[12px] text-ink-3">{m.categoryName}</div>
                          </td>
                          <td className={cn(tableClasses.td, tableClasses.num)}>{m.count}</td>
                          <td className={cn(tableClasses.td, tableClasses.num, 'hidden sm:table-cell')}>
                            <Money value={m.average} />
                          </td>
                          <td className={cn(tableClasses.td, tableClasses.num, 'font-medium')}>
                            <Money value={m.amount} decimals={0} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Sorted>
            </Card>
          </div>

          {s.heatmap.rows.length > 0 && s.heatmap.months.filter((_, i) => s.heatmap.rows.some((r) => (r.values[i] ?? 0) > 0)).length > 1 && (
            <ChartFrame
              title="Categories by month"
              subtitle={`${resolvedTheme === 'dark' ? 'Lighter' : 'Darker'} means more, by rank, so one large bill does not flatten the rest. Click a cell to see the transactions.`}
              table={{ columns: ['Category', ...s.heatmap.months.map((m) => formatMonth(m, { short: true })), 'Total'], rows: s.heatmap.rows.map((r) => [r.name, ...r.values.map((v) => money(v, { decimals: 0 })), money(r.total, { decimals: 0 })]) }}
            >
              <Heatmap
                columns={s.heatmap.months.map((m) => formatMonth(m, { short: true }))}
                rows={s.heatmap.rows}
                onSelect={(id, col) => {
                  const m = s.heatmap.months[col]!;
                  drill(id, `${m}-01`, endOfMonth(`${m}-01`));
                }}
              />
            </ChartFrame>
          )}

          <div className="grid gap-5 lg:grid-cols-2">
            <ChartFrame title="Day of the week" subtitle="Average spent on each day" table={{ columns: ['Day', 'Average', 'Total', 'Purchases'], rows: s.weekday.map((d) => [d.label, money(d.average), money(d.total), d.count]) }}>
              <ColumnChart labels={s.weekday.map((d) => d.label.slice(0, 3))} series={[{ id: 'avg', label: 'Average per day', color: 'var(--s1)', values: s.weekday.map((d) => d.average) }]} height={200} ariaLabel="Average spending by weekday" />
            </ChartFrame>
            {s.hours ? (
              <ChartFrame title="Time of day" subtitle="Total spent by hour (where the bank records a time)" table={{ columns: ['Hour', 'Total', 'Purchases'], rows: s.hours.map((h) => [`${String(h.hour).padStart(2, '0')}:00`, money(h.total), h.count]) }}>
                <ColumnChart labels={s.hours.map((h) => String(h.hour).padStart(2, '0'))} series={[{ id: 'hour', label: 'Spent', color: 'var(--s1)', values: s.hours.map((h) => h.total) }]} height={200} ariaLabel="Spending by hour" />
              </ChartFrame>
            ) : (
              <Card title="Small purchases">
                <div className="text-[22px] font-semibold tracking-tight text-ink tabular-nums">{s.small.count.toLocaleString()}</div>
                <div className="text-[13px] text-ink-3">
                  purchases of <PublicFigure>{money(s.small.threshold, { decimals: 0 })}</PublicFigure> or less, adding up to <Money value={s.small.total} />
                </div>
              </Card>
            )}
          </div>

          <Card id="regular-payments" className="scroll-mt-16 lg:scroll-mt-5" title={<span className="inline-flex items-center gap-2"><Repeat className="size-4 text-ink-3" /> Regular payments and subscriptions</span>} description="Detected from repeating payments to the same payee" padded={false}>
            {s.recurring.length ? (
              <TableScroll label="Regular payments">
                <Sorted rows={s.recurring.slice(0, 40)} columns={{ payee: { value: (r) => r.payee }, cadence: { value: (r) => CADENCE_ORDER.indexOf(r.cadence), first: 'asc' }, amount: { value: (r) => r.typicalAmount }, monthly: { value: (r) => r.monthlyCost }, next: { value: (r) => (r.active ? r.nextDate : null) } }}>
                  {({ rows, sortProps }) => (
                    <table className={tableClasses.table}>
                      <thead>
                        <tr>
                          <SortHeader label="Payee" sort={sortProps('payee')} />
                          <SortHeader label="How often" sort={sortProps('cadence')} className="hidden sm:table-cell" />
                          <SortHeader label="Amount" sort={sortProps('amount')} numeric className="hidden sm:table-cell" />
                          <SortHeader label="Per month" sort={sortProps('monthly')} numeric className="max-sm:pr-5" />
                          <SortHeader label="Next" sort={sortProps('next')} className="hidden sm:table-cell" />
                          <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>
                            <span className="sr-only">Price change</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => (
                          <tr key={r.key}>
                            <td className={cn(tableClasses.td, !r.active && 'text-ink-3')}>
                              <div className="font-medium">{r.payee}</div>
                              <div className="text-xs text-ink-3">{r.categoryName}</div>
                              {/* On a phone the rest goes under its name, so the amount is never cut off. */}
                              <div className="text-xs text-ink-3 sm:hidden">
                                <Money value={r.typicalAmount} /> {r.cadence} · {r.active ? `next ${formatDate(r.nextDate, { year: false })}` : 'stopped?'}
                              </div>
                              {r.priceChange && r.priceChange.to > r.priceChange.from && (
                                <div className="text-xs text-warn-ink sm:hidden">
                                  <ArrowUpRight className="mr-0.5 inline size-3 align-[-1px]" aria-hidden />
                                  Went up: was <Money value={r.priceChange.from} />
                                </div>
                              )}
                            </td>
                            <td className={cn(tableClasses.td, 'hidden capitalize sm:table-cell', !r.active && 'text-ink-3')}>{r.cadence}</td>
                            <td className={cn(tableClasses.td, tableClasses.num, 'hidden sm:table-cell', !r.active && 'text-ink-3')}>
                              <Money value={r.typicalAmount} />
                            </td>
                            <td className={cn(tableClasses.td, tableClasses.num, 'max-sm:pr-5', r.active ? 'font-medium' : 'text-ink-3')}>
                              <Money value={r.monthlyCost} />
                            </td>
                            <td className={cn(tableClasses.td, 'hidden tabular-nums whitespace-nowrap sm:table-cell')}>{r.active ? formatDate(r.nextDate) : <span className="text-ink-3">stopped?</span>}</td>
                            <td className={cn(tableClasses.td, 'hidden sm:table-cell')}>
                              {r.priceChange && r.priceChange.to > r.priceChange.from && (
                                <Badge tone="warn" icon={<ArrowUpRight className="size-3" />}>
                                  was <Money value={r.priceChange.from} />
                                </Badge>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </Sorted>
              </TableScroll>
            ) : (
              <EmptyState compact className="border-t border-line px-5 py-4" title="Nothing regular found yet">Needs at least three payments to the same payee.</EmptyState>
            )}
          </Card>

          <AgreementsCard />

          <Card title="Largest purchases" padded={false}>
            <TransactionList items={s.largest} />
          </Card>
        </div>
      )}
    </div>
  );
}
