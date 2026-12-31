import { LiveAt } from '../components/LiveFeed';
import { useState } from 'react';
import { Link } from 'react-router';
import type { InvestmentsResponse } from '../../shared/api';
import { formatDate, today } from '../../shared/dates';
import { AllocationBar } from '../components/charts/bars';
import { ChartFrame, SERIES } from '../components/charts/common';
import { TimeChart } from '../components/charts/TimeChart';
import { estimatedWords, ShareCaption } from '../components/AccountCaptions';
import { isJoint } from '../../shared/ownership';
import { describeIncrease } from '../../shared/pension-increases';
import { formatAssumptionValue } from '../../shared/assumptions';
import { AssumptionsLink, InsightsPanel, SourceTag } from '../components/Intel';
import { Callout, Card, EmptyState, KeyValue, LoadState, Money, PageHeader, Select, SortHeader, StaleNote, Stat, tableClasses, TableScroll } from '../components/ui';
import { useApi } from '../lib/api';
import { cn, money, pct, plural } from '../lib/format';
import { Sorted } from '../lib/sort';
import { PrivateText, PublicFigure, usePrivateTitle } from '../components/Private';

const ASSET_LABELS: Record<string, string> = {
  equity: 'Shares',
  bond: 'Bonds',
  mixed: 'Mixed funds',
  property: 'Property',
  cash: 'Cash',
  commodity: 'Commodities',
  crypto: 'Crypto',
  other: 'Other',
  unclassified: 'Unclassified',
  unknown: 'Holdings not known',
};
const ASSET_ORDER = ['equity', 'mixed', 'bond', 'property', 'commodity', 'crypto', 'cash', 'other', 'unclassified', 'unknown'];

/** What final-salary pensions pay a year once all are paid, and each one's age and rules, as its account has them. */
export function SchemePensions({ r }: { r: Pick<InvestmentsResponse['retirement'], 'dbIncome' | 'dbPensions'> }) {
  const rises = (rule: InvestmentsResponse['retirement']['dbPensions'][number]['revaluation']) => (rule ? describeIncrease(rule) : 'Matches inflation (not set)');
  return (
    <>
      <Money value={r.dbIncome} decimals={0} /> a year
      <ul className="mt-1 flex flex-col gap-1.5">
        {r.dbPensions.map((p) => (
          <li key={p.accountId} className="text-xs text-ink-2 tabular-nums">
            <div>
              {p.name}: <Money value={p.annual} decimals={0} /> from <span className="sensitive">{p.payableAge ?? 'your retirement age'}</span>
            </div>
            <div className="text-ink-3">
              Until paid: <span className="sensitive">{rises(p.revaluation)}</span>
            </div>
            <div className="text-ink-3">
              Once paid: <span className="sensitive">{rises(p.increases)}</span>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

/** HMRC's State Pension forecast in full, and your National Insurance record year by year. */
function StatePensionCard({ r }: { r: InvestmentsResponse['retirement'] }) {
  const h = r.statePension?.hmrc;
  if (!h && !r.niRecord.length) return null;
  const gaps = r.niRecord.filter((y) => y.status === 'not-full');
  return (
    <Card title="State Pension and National Insurance" description={h ? `HMRC’s forecast of ${formatDate(h.asOf)}, in today’s money` : 'Your National Insurance record, as HMRC’s pages showed it'}>
      {h && (
        <KeyValue
          items={[
            ['Forecast', <span><Money value={h.weekly} /> a week (<Money value={h.annual} decimals={0} /> a year){h.maximum ? ', the most you can get' : ''}</span>],
            ...(h.payableFrom ? ([['From', formatDate(h.payableFrom)]] as [string, React.ReactNode][]) : []),
            ...(h.qualifyingYears !== undefined
              ? ([
                  [
                    'Qualifying years',
                    `${h.qualifyingYears} so far${h.recordTo ? ` (to ${formatDate(h.recordTo)})` : ''}${h.assumesYears !== undefined ? `; the forecast assumes ${h.assumesYears} more` : ''}${h.yearsNeeded !== undefined ? `; ${h.yearsNeeded} are needed for any State Pension` : ''}`,
                  ],
                ] as [string, React.ReactNode][])
              : []),
          ]}
        />
      )}
      {r.niRecord.length > 0 && (
        <div className="mt-3">
          <div className="mb-1 text-[12px] font-medium text-ink-3">National Insurance record</div>
          <ul className="flex flex-col gap-0.5 text-[13px]">
            {r.niRecord.map((y) => (
              <li key={y.taxYear} className="flex flex-wrap justify-between gap-x-3">
                <span className="tabular text-ink-2">{y.taxYear}</span>
                <span className={cn('text-right', y.status === 'not-full' ? 'text-warn-ink' : y.status === 'full' ? 'text-ink-2' : 'text-ink-3')}>
                  {y.status === 'full' ? 'Full year' : y.status === 'not-full' ? 'Not full' : y.status === 'not-available' ? 'Not available yet' : (y.text ?? 'See HMRC')}
                  {y.voluntaryCost !== undefined && (
                    <>
                      {' '}
                      · <Money value={y.voluntaryCost} /> fills it{y.payBy ? `, by ${formatDate(y.payBy)}` : ''}
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
          {gaps.length > 0 && (
            <p className="mt-2 text-xs text-ink-3">
              {gaps.length} year{gaps.length === 1 ? ' is' : 's are'} not full.{' '}
              {h?.maximum ? 'HMRC’s forecast already says it is the most you can get, so filling them would not raise it unless you have fewer qualifying years than it assumes.' : 'Filling one raises your State Pension only if it brings you closer to the qualifying years the full amount needs: check with the Future Pension Centre before you pay.'}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

/** A column a phone has no room for: what it says goes under the account's name there (`OnPhone`). */
const WIDER = 'hidden sm:table-cell';

/** On a phone, an account's other figures under its name, so that the name keeps the width. */
function OnPhone({ a }: { a: InvestmentsResponse['accounts'][number] }) {
  return (
    <div className="mt-1 flex flex-col gap-0.5 text-xs text-ink-3 sm:hidden">
      {a.contributions !== null && (
        <div>
          Paid in <Money value={a.contributions} decimals={0} />
          {a.bonusAdded !== undefined && <> and <Money value={a.bonusAdded} decimals={0} /> bonus</>}
        </div>
      )}
      {a.growth !== null && (
        <div className={a.growth < 0 ? 'text-bad-ink' : undefined}>
          Growth <Money value={a.growth} decimals={0} /> ({pct(a.growthPct, 1, true)}){a.xirr !== null && `, ${pct(a.xirr, 1, true)} a year`}
        </div>
      )}
      <div>
        Charges {formatAssumptionValue('fee.fund', a.charges.rate)}, <Money value={a.charges.annual} decimals={0} /> a year; <Money value={a.charges.drag} decimals={0} /> over {a.charges.horizonYears} years
      </div>
      <div>{a.live ? <>Live, <LiveAt at={a.live.at} /></> : a.asOf ? `As of ${formatDate(a.asOf)}` : 'No data yet'}</div>
    </div>
  );
}

export default function Investments() {
  const hide = usePrivateTitle();
  const q = useApi<InvestmentsResponse>(['investments'], '/investments');
  const [selected, setSelected] = useState<string>('');
  const d = q.data;
  if (!d) return <LoadState query={q} what="your investments" page="Investments & pensions" />;
  if (!d.accounts.length) {
    return (
      <div>
        <PageHeader title="Investments & pensions" />
        <Card>
          <EmptyState title="No investment or pension accounts yet">Import a statement or app screenshot showing your balance and holdings.</EmptyState>
        </Card>
      </div>
    );
  }
  const current = d.accounts.find((a) => a.id === selected) ?? d.accounts.find((a) => a.history.length > 1) ?? d.accounts[0]!;
  const lisas = d.accounts.filter((a) => a.lisa);
  const funds = d.accounts.flatMap((a) => a.params.holdings.filter((h) => h.name !== 'Uninvested cash' && a.params.holdingsKnown).map((h) => ({ ...h, account: a.name, accountId: a.id, estimatedFrom: a.estimatedFrom })));
  const r = d.retirement;
  return (
    <div className="@container">
      <PageHeader title="Investments & pensions" />
      <StaleNote query={q} className="mb-3" />
      <div className="mb-5 grid grid-cols-1 gap-3 @min-[20rem]:grid-cols-2 @min-[56rem]:grid-cols-5">
        <Stat label="Invested value" value={<Money value={d.totals.value} decimals={0} />} />
        <Stat label="Paid in" value={<Money value={d.totals.contributions} decimals={0} />} sub={d.totals.bonusAdded ? <>and <Money value={d.totals.bonusAdded} decimals={0} /> Lifetime ISA bonus{d.totals.paidInUnknown ? `; not known yet for ${plural(d.totals.paidInUnknown, 'account')}` : ''}</> : d.totals.paidInUnknown ? `not known yet for ${plural(d.totals.paidInUnknown, 'account')}` : 'Reported or from contributions'} />
        <Stat label="Growth" value={<Money value={d.totals.growth} decimals={0} />} sub={d.totals.growthPct !== null ? `${pct(d.totals.growthPct, 1, true)}${d.totals.bonusAdded ? ' after the bonus' : ''}${d.totals.paidInUnknown ? ' on the accounts with paid in known' : ''}` : 'needs what you paid in'} />
        <Stat label="Pensions" value={<Money value={d.totals.pensions} decimals={0} />} sub={<>ISAs <Money value={d.totals.isas} decimals={0} /></>} />
        <Stat label="Charges this year" value={<Money value={d.totals.annualCharges} decimals={0} />} sub={d.totals.value ? `${pct(d.totals.annualCharges / d.totals.value, 2)} of the value` : undefined} className="@min-[20rem]:col-span-2 @min-[56rem]:col-span-1" />
      </div>

      <Card title="Accounts" padded={false} className="mb-5">
        <TableScroll label="Accounts">
          <Sorted rows={d.accounts} columns={{ account: { value: (a) => a.name }, value: { value: (a) => a.value }, paidIn: { value: (a) => a.contributions }, growth: { value: (a) => a.growth }, xirr: { value: (a) => a.xirr }, charges: { value: (a) => a.charges.rate }, drag: { value: (a) => a.charges.drag }, asOf: { value: (a) => a.asOf, first: 'desc' } }}>
            {({ rows, sortProps }) => (
              <table className={tableClasses.table}>
                <thead>
                  <tr>
                    <SortHeader label="Account" sort={sortProps('account')} />
                    <SortHeader label="Value" sort={sortProps('value')} numeric />
                    <SortHeader label="Paid in" sort={sortProps('paidIn')} numeric className={WIDER} />
                    <SortHeader label="Growth" sort={sortProps('growth')} numeric className={WIDER} />
                    <SortHeader label="Annual return" sort={sortProps('xirr')} numeric className={WIDER} title="Money-weighted annual return" />
                    <SortHeader label="Charges" sort={sortProps('charges')} numeric className={WIDER} title="Fund charges plus the platform fee, this year" />
                    <SortHeader label="Cost of charges" sort={sortProps('drag')} numeric className={WIDER} title="What the charges cost by retirement (or over 10 years), in today's money" />
                    <SortHeader label="As of" sort={sortProps('asOf')} className={WIDER} />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((a) => (
                    <tr key={a.id} className="hover:bg-panel-2">
                      <td className={cn(tableClasses.td, 'align-top sm:min-w-44 sm:align-middle')}>
                        <Link to={`/accounts/${a.id}`} className="font-medium hover:underline">
                          {a.name}
                        </Link>
                        <div className="text-xs text-ink-3">
                          {a.typeLabel}
                          {isJoint(a) && (
                            <>
                              {' · '}
                              <ShareCaption account={a} />
                            </>
                          )}
                        </div>
                        {a.estimatedFrom && <div className="text-xs text-ink-3">{estimatedWords(a)}</div>}
                        <OnPhone a={a} />
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num, 'align-top font-medium sm:align-middle')}>
                        <Money value={a.value} decimals={0} />
                        {a.estimated && <div className="text-xs font-normal text-ink-3">estimated</div>}
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num, WIDER)}>
                        <Money value={a.contributions} decimals={0} />
                        {a.bonusAdded !== undefined && (
                          <div className="text-xs text-ink-3">
                            and <Money value={a.bonusAdded} decimals={0} /> bonus
                          </div>
                        )}
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num, WIDER, a.growth !== null && a.growth < 0 ? 'text-bad-ink' : '')}>
                        {a.growth !== null ? (
                          <>
                            <Money value={a.growth} decimals={0} />
                            <span className="ml-1 text-ink-3 tabular-nums">{pct(a.growthPct, 1, true)}</span>
                            {a.estimated && <div className="text-xs text-ink-3">from an estimate</div>}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num, WIDER, 'tabular-nums')}>
                        {a.xirr !== null ? pct(a.xirr, 1, true) : '—'}
                        {a.xirrTo && a.xirrTo < today() && <div className="text-xs whitespace-nowrap text-ink-3">to {formatDate(a.xirrTo)}</div>}
                      </td>
                      <td className={cn(tableClasses.td, WIDER, 'text-right')} title={hide(`Fund: ${a.params.fundFee.basis}\nPlatform: ${a.params.platformFee.basis}`)}>
                        <div className="tabular-nums">{formatAssumptionValue('fee.fund', a.charges.rate)}</div>
                        <div className="inline-flex items-center gap-1 text-xs text-ink-3">
                          <Money value={a.charges.annual} decimals={0} /> a year <SourceTag value={a.params.fundFee.source === 'fallback' ? a.params.platformFee : a.params.fundFee} />
                        </div>
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num, WIDER)}>
                        <Money value={a.charges.drag} decimals={0} />
                        <div className="text-xs text-ink-3">over {a.charges.horizonYears} years</div>
                      </td>
                      <td className={cn(tableClasses.td, WIDER, 'text-ink-3 tabular-nums whitespace-nowrap')}>{a.live ? <>live, <LiveAt at={a.live.at} /></> : a.asOf ? formatDate(a.asOf) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Sorted>
        </TableScroll>
      </Card>

      <div className="mb-5 grid gap-5 lg:grid-cols-[1.4fr_1fr]">
        <ChartFrame
          title="Value and money paid in"
          subtitle={current.name}
          actions={
            <Select value={current.id} onChange={(e) => setSelected(e.target.value)} className="h-8 w-56 text-[13px]" aria-label="Account">
              {d.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          }
          legend={
            current.history.length > 1
              ? [
                  { label: 'Value', color: SERIES[0]!, kind: 'line' },
                  { label: 'Paid in', color: SERIES[1]!, kind: 'line' },
                ]
              : undefined
          }
          table={{
            columns: ['Date', 'Value', 'Paid in'],
            rows: current.history.map((h) => [formatDate(h.date), money(h.value), h.contributions !== null ? money(h.contributions) : null]).reverse(),
            sortValues: current.history.map((h) => [h.date, h.value, h.contributions]).reverse(),
          }}
        >
          {current.history.length > 1 ? (
            <TimeChart
              dates={current.history.map((h) => h.date)}
              series={[
                { id: 'value', label: 'Value', color: SERIES[0]!, values: current.history.map((h) => h.value), kind: 'line', markers: true },
                { id: 'paid', label: 'Paid in', color: SERIES[1]!, values: current.history.map((h) => h.contributions), kind: 'line' },
              ]}
              height={250}
              ariaLabel={`${current.name} value and contributions`}
            />
          ) : (
            <div className="py-10 text-center text-[13px] text-ink-3">{current.history.length ? 'One valuation so far. Upload a screenshot each month to build the history.' : 'No valuations yet. Upload a statement or screenshot to start the history.'}</div>
          )}
        </ChartFrame>
        <Card title="What you own" description="Latest holdings by account. Accounts without a holdings list appear separately.">
          {d.allocation.length ? (
            <>
              <AllocationBar
                parts={[...d.allocation]
                  .sort((a, b) => ASSET_ORDER.indexOf(a.assetClass) - ASSET_ORDER.indexOf(b.assetClass))
                  .map((a) => ({ id: a.assetClass, label: ASSET_LABELS[a.assetClass] ?? a.assetClass, value: a.value, color: a.assetClass === 'unclassified' || a.assetClass === 'unknown' ? 'var(--deemph)' : SERIES[ASSET_ORDER.indexOf(a.assetClass) % 7]! }))}
              />
              <table className={cn(tableClasses.table, 'mt-4')}>
                <tbody>
                  {d.allocation.map((a) => (
                    <tr key={a.assetClass}>
                      <td className={tableClasses.td}>{ASSET_LABELS[a.assetClass] ?? a.assetClass}</td>
                      <td className={cn(tableClasses.td, tableClasses.num)}>
                        <Money value={a.value} decimals={0} />
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num, 'text-ink-3')}>{pct(a.share, 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <div className="text-[13px] text-ink-3">Holdings appear when a screenshot or statement lists your funds.</div>
          )}
        </Card>
      </div>

      {funds.length > 0 && (
        <Card title="Your funds" description="Each holding’s charge and make-up, and where each figure came from" padded={false} className="mb-5">
          <TableScroll label="Your funds">
            <Sorted rows={funds} columns={{ name: { value: (h) => h.name }, account: { value: (h) => h.account }, value: { value: (h) => h.value }, fee: { value: (h) => h.fundFee.value } }}>
              {({ rows, sortProps }) => (
                <table className={tableClasses.table}>
                  <thead>
                    <tr>
                      <SortHeader label="Holding" sort={sortProps('name')} />
                      <SortHeader label="Account" sort={sortProps('account')} className={WIDER} />
                      <SortHeader label="Value" sort={sortProps('value')} numeric />
                      <SortHeader label="Fund charge" sort={sortProps('fee')} numeric className={WIDER} />
                      <th className={cn(tableClasses.th, WIDER)}>Make-up</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((h) => (
                      <tr key={`${h.accountId}-${h.name}`}>
                        <td className={tableClasses.td}>
                          <div className="font-medium text-ink">{h.name}</div>
                          {!h.instrumentId && <div className="text-xs text-ink-3">Not researched yet</div>}
                          {h.estimatedFrom && <div className="text-xs text-ink-3">{estimatedWords({ estimated: true, estimatedFrom: h.estimatedFrom })}</div>}
                          <div className="mt-1 text-xs text-ink-3 sm:hidden">
                            {h.account} · charge {formatAssumptionValue('fee.fund', h.fundFee.value)}
                          </div>
                          <div className="text-xs text-ink-3 sm:hidden">{h.exposureBasis}</div>
                        </td>
                        <td className={cn(tableClasses.td, WIDER, 'text-ink-2')}>{h.account}</td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'align-top sm:align-middle')}>
                          <Money value={h.value} decimals={0} />
                        </td>
                        <td className={cn(tableClasses.td, WIDER, 'text-right')} title={hide(h.fundFee.basis)}>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="tabular-nums">{formatAssumptionValue('fee.fund', h.fundFee.value)}</span> <SourceTag value={h.fundFee} />
                          </span>
                        </td>
                        <td className={cn(tableClasses.td, WIDER, 'text-xs text-ink-3')}>{h.exposureBasis}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Sorted>
          </TableScroll>
        </Card>
      )}

      <InsightsPanel page="investments" title="Agent notes on your investments" className="mb-5" />

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Retirement outlook" description={`At age ${r.age}${r.date ? ` (${formatDate(r.date)})` : ''}, in today’s money`}>
          <div className="grid grid-cols-2 gap-3">
            <Stat surface="subtle" label="Pension pots today" value={<Money value={r.potToday} decimals={0} />} />
            <Stat
              surface="subtle"
              label="Going in each month"
              value={r.contributionsKnown ? <Money value={r.monthlyPersonal + r.monthlyExternal} decimals={0} /> : '—'}
              sub={
                r.contributionsKnown ? (
                  <span>
                    <Money value={r.monthlyPersonal} decimals={0} /> from your bank · <Money value={r.monthlyExternal} decimals={0} /> from pay, employer and relief
                  </span>
                ) : (
                  'not known yet; needs a month of data for every account'
                )
              }
            />
            <Stat
              surface="subtle"
              label={r.contributionsKnown ? 'Pots at retirement' : 'Pots at retirement, with nothing more paid in'}
              value={r.pot ? <Money value={r.pot.p50} decimals={0} /> : '—'}
              sub={r.pot ? <span className="sensitive tabular-nums">range {money(r.pot.p10, { decimals: 0 })} – {money(r.pot.p90, { decimals: 0 })}</span> : 'add your date of birth'}
            />
            <Stat
              surface="subtle"
              label="Income they sustain"
              value={r.income ? <Money value={r.income.p50} decimals={0} /> : '—'}
              sub={
                <span className="inline-flex flex-wrap items-center gap-1 tabular-nums">
                  a year at {formatAssumptionValue('withdrawal.rate', r.withdrawalRate.value)} <SourceTag value={r.withdrawalRate} />
                </span>
              }
            />
          </div>
          <KeyValue
            className="mt-4"
            items={[
              [
                'State Pension',
                r.statePension ? (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <Money value={r.statePension.annual} decimals={0} /> a year{r.statePension.startsOn ? ` from ${formatDate(r.statePension.startsOn)}` : ''}
                    <SourceTag value={{ source: r.statePension.source === 'forecast' ? 'statement' : 'fallback', basis: r.statePension.basis }} />
                  </span>
                ) : (
                  'Add your date of birth in Settings'
                ),
              ],
              ...(r.dbIncome ? ([['Defined-benefit pensions', <SchemePensions r={r} />]] as [string, React.ReactNode][]) : []),
              ['Tax-free cash', <PublicFigure>{`Usually ${Math.round(r.taxFreeCash.share * 100)}% of each pot${r.taxFreeCash.lumpSumAllowance ? `, up to £${r.taxFreeCash.lumpSumAllowance.toLocaleString('en-GB')} in all` : ''}`}</PublicFigure>],
            ]}
          />
          <ul className="mt-3 list-disc pl-5 text-xs text-ink-3">
            {r.notes.map((n) => (
              <li key={n}>
                <PrivateText rules>{n}</PrivateText>
              </li>
            ))}
            <li>
              Change the assumptions on <AssumptionsLink />.
            </li>
          </ul>
        </Card>
        <StatePensionCard r={r} />
        {lisas.length > 0 ? (
          <Card title="Lifetime ISA">
            {lisas.map((a) => (
              <KeyValue
                key={a.id}
                className="mb-3"
                items={[
                  ['Account', a.name],
                  ['Value', <Money value={a.value} />],
                  ['Bonus received', <Money value={a.lisa!.bonusToDate} />],
                  a.lisa!.penaltyFreeFrom && a.lisa!.penaltyFreeFrom <= today()
                    ? ['If withdrawn now', <span><Money value={a.lisa!.penaltyAdjustedValue} /> <span className="text-ink-3">no charge from age 60</span></span>]
                    : ['If withdrawn early', <span><Money value={a.lisa!.penaltyAdjustedValue} /> <span className="text-ink-3">after the 25% charge</span></span>],
                  ['Penalty-free from', <PublicFigure>{a.lisa!.penaltyFreeFrom ? `${formatDate(a.lisa!.penaltyFreeFrom)} (age 60), or for a first home up to £450,000` : 'Age 60, or for a first home up to £450,000'}</PublicFigure>],
                ]}
              />
            ))}
            <Callout tone="neutral">A First Time Buyer ISA is to replace the LISA for new savers from April 2029. Existing LISAs carry on under today’s rules.</Callout>
          </Card>
        ) : (
          <Card title="Pension access">
            <KeyValue items={d.accounts.filter((a) => a.pension).map((a) => [a.name, a.pension!.accessDate ? formatDate(a.pension!.accessDate) : 'Add your date of birth in Settings'])} />
            <p className="mt-3 text-xs text-ink-3">The normal minimum pension age rises from 55 to 57 on 6 April 2028.</p>
          </Card>
        )}
      </div>
    </div>
  );
}
