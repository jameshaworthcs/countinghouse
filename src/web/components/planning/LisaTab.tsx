// Planning, "Lifetime ISA" (docs/FORMULAS.md §23): what one is worth on a first home under or over the
// price cap, taken out for something else, or kept to 60, beside the same money in an ordinary ISA.

import { useMemo, type ReactNode } from 'react';
import { LISA_YEARS_AHEAD, lisaOutcomes, MAX_AMOUNT, type LisaContext, type LisaInputs, type LisaOutcomeId, type PlanningSeed } from '../../../shared/planning';
import type { AssumptionInUse } from '../../../shared/api';
import { addDays, addYears, isISODate } from '../../../shared/dates';
import { taxYearOf, taxYearParams } from '../../../shared/uk';
import { cn, compact, formatDate, money } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { ChartFrame, SERIES } from '../charts/common';
import { Callout, Card, EmptyState, Field, Input, Money, Stat, TableScroll, tableClasses } from '../ui';
import { AmountField, Disclaimer, FieldGroup, Rate, RateField, StartedFrom, Threshold, Workbench } from './fields';
import { PlanChart } from './PlanChart';

/** A day worked out from your birthday, or one you plan to buy on: hidden in privacy mode. */
const PrivateDay = ({ date }: { date: string }) => <span className="sensitive whitespace-nowrap tabular-nums">{formatDate(date, { year: true })}</span>;

export function LisaTab({ inputs, ctx, seed, assumptions, has, onChange }: { inputs: LisaInputs; ctx: LisaContext; seed: PlanningSeed; assumptions: AssumptionInUse[]; has: boolean; onChange: (next: LisaInputs) => void }) {
  const set = <K extends keyof LisaInputs>(key: K) => (v: LisaInputs[K]) => onChange({ ...inputs, [key]: v });
  // What is said only of some prices or ages would say which yours is.
  const { privacy } = usePrefs();
  const r = useMemo(() => lisaOutcomes(inputs, ctx), [inputs, ctx]);
  const p = taxYearParams(taxYearOf(ctx.on));
  const of = (id: LisaOutcomeId) => r.outcomes.find((o) => o.id === id)!;
  const applies = of(r.applies);
  const sixty = of('sixty');
  const empty = inputs.balance <= 0 && inputs.paying <= 0;
  const growth = inputs.balance - inputs.paidIn - inputs.bonus;
  const labels: Record<LisaOutcomeId, { label: string; note: ReactNode }> = {
    'home-in-cap': { label: 'First home at or under the cap', note: 'no charge' },
    'home-over-cap-before': { label: 'First home over the cap, old charge', note: `until ${formatDate(addDays(r.lowerChargeFrom, -1), { year: true })}` },
    'home-over-cap-after': { label: 'First home over the cap, new charge', note: `from ${formatDate(r.lowerChargeFrom, { year: true })}` },
    other: { label: 'Anything else before 60', note: 'not a first home' },
    sixty: { label: 'Kept until 60', note: <PrivateDay date={r.sixtyOn} /> },
  };
  const whole = (v: number) => money(v, { decimals: 0 });
  const against = (v: number) => <Money value={Math.round(v)} decimals={0} sign className={Math.round(v) > 0 ? 'text-good-ink' : Math.round(v) < 0 ? 'text-bad-ink' : 'text-ink-3'} />;
  const years = r.points.map((x) => (Date.parse(x.date) - Date.parse(ctx.on)) / (365.25 * 86_400_000));

  return (
    <>
      <Disclaimer>The charge is on all of what you take out, growth included. The home has other conditions too: your first, bought with a mortgage, with the account open for a year.</Disclaimer>
      <Workbench
        headline={
          empty ? undefined : (
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat label="For this home, you would get" value={<Money value={applies.net} decimals={0} />} sub={privacy ? 'after any charge' : applies.charge > 0 ? <span>of <Money value={applies.value} decimals={0} /></span> : 'all of it'} />
              <Stat label="The charge" value={<Money value={applies.charge} decimals={0} />} sub={<span><Rate value={applies.chargeRate} mine /> of the withdrawal</span>} />
              <Stat label="Against an ISA without a bonus" value={<Money value={Math.round(applies.againstIsa)} decimals={0} sign />} sub="the same payments and growth" />
              <Stat label="Kept until 60" value={<Money value={r.sixtyToday} decimals={0} />} sub={privacy ? 'today’s money, nothing more paid in' : r.yearsToSixty > 0 ? <span>today’s money, nothing more paid in, <span className="sensitive">{Math.round(r.yearsToSixty)}</span> years away</span> : 'you are 60: no charge'} />
            </div>
          )
        }
        inputs={
          <>
            <FieldGroup title="The home">
              <AmountField label="Price on the day you buy" value={inputs.price} onValue={set('price')} max={MAX_AMOUNT} step={5_000} slider hint={<>The cap is <Threshold value={r.cap} /></>} />
              <Field label="The day you buy">
                <Input type="date" className="sensitive" value={inputs.buyOn} min={ctx.on} max={addYears(ctx.on, LISA_YEARS_AHEAD)} onChange={(e) => isISODate(e.target.value) && set('buyOn')(e.target.value)} />
              </Field>
            </FieldGroup>
            <FieldGroup title="Your Lifetime ISA">
              <AmountField label="Worth today" value={inputs.balance} onValue={set('balance')} max={MAX_AMOUNT} />
              <AmountField label="You paid in" value={inputs.paidIn} onValue={set('paidIn')} max={MAX_AMOUNT} />
              <AmountField label="Bonuses received" value={inputs.bonus} onValue={set('bonus')} max={MAX_AMOUNT} hint={<>So growth so far is <Money value={growth} decimals={0} /></>} />
              <AmountField label="Paying in a year from now" value={inputs.paying} onValue={set('paying')} max={p.lisaAllowance} step={100} slider hint={<>Up to <Threshold value={p.lisaAllowance} /> a year, until you are 50</>} />
              <AmountField label="Your age" value={inputs.age} onValue={set('age')} min={18} max={95} step={1} unit="age" whole />
            </FieldGroup>
            <FieldGroup title="Assumptions a year" folded>
              <RateField label="Return" value={inputs.expectedReturn} onValue={set('expectedReturn')} min={-0.2} max={0.3} hint="Average, before charges and inflation; the ISA beside it has the same" />
              <RateField label="Volatility" value={inputs.volatility} onValue={set('volatility')} max={1} />
              <RateField label="Charges" value={inputs.fee} onValue={set('fee')} max={0.1} />
              <RateField label="Inflation" value={inputs.inflation} onValue={set('inflation')} min={-0.05} max={0.2} />
              <RateField label="House price growth" value={inputs.priceGrowth} onValue={set('priceGrowth')} min={-0.2} max={0.3} />
            </FieldGroup>
          </>
        }
      >
        {empty ? (
          <Card>
            <EmptyState compact title={has ? 'Enter what it is worth' : 'No Lifetime ISA in your data'}>
              Enter what one is worth, or what you would pay in a year, to see what each way out of it leaves you. You can open one from 18 until you turn 40.
            </EmptyState>
          </Card>
        ) : (
          <>
            {!privacy && r.applies !== 'home-in-cap' && applies.charge > 0 && (
              <Callout tone="warn" title="This home is over the cap">
                {applies.ownTaken < 1 ? (
                  <>The <Rate value={applies.chargeRate} /> charge takes back the bonus and the growth on it. You keep all of your own money and its growth: the same as an ISA would have given you.</>
                ) : (
                  <>The <Rate value={applies.chargeRate} /> charge takes the bonus and the growth on it, and <Money value={applies.ownTaken} decimals={0} /> of your own money: <Rate value={applies.ownTakenShare} decimals={2} /> of it.</>
                )}
              </Callout>
            )}

            <Card title="Every way out of it" description={<>On <PrivateDay date={applies.on} />, but for the last. “Against an ISA” sets it beside your own payments in an ISA with the same growth.</>} padded={false}>
              <TableScroll label="Every way out of it">
                <table className={tableClasses.table} aria-label="What each way out of a Lifetime ISA leaves">
                  <thead>
                    <tr>
                      <th scope="col" className={tableClasses.th}>Used for</th>
                      {['Worth', 'Charge', 'Taken', 'Of your own money', 'You get', 'Against an ISA'].map((h) => (
                        <th key={h} scope="col" className={cn(tableClasses.th, 'text-right')}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {r.outcomes.map((o) => (
                      <tr key={o.id} className={!privacy && o.id === r.applies ? 'bg-accent-soft' : ''}>
                        <th scope="row" className={cn(tableClasses.td, 'min-w-[136px] px-2.5 text-left font-normal sm:min-w-[190px] sm:px-4')}>
                          <div className="font-medium text-ink">{labels[o.id].label}</div>
                          <div className="text-xs text-ink-3">{labels[o.id].note}{!privacy && o.id === r.applies ? ' · this home' : ''}</div>
                        </th>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}><Money value={o.value} decimals={0} /></td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}><Rate value={o.chargeRate} mine={o.id !== 'home-in-cap' && o.id !== 'sixty'} /></td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}><Money value={o.charge} decimals={0} /></td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}>{o.ownTaken < 1 ? <span className="sensitive text-ink-3">none</span> : <><Money value={o.ownTaken} decimals={0} /> <span className="sensitive text-xs text-ink-3">(<Rate value={o.ownTakenShare} decimals={2} mine />)</span></>}</td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 font-semibold sm:px-4')}><Money value={o.net} decimals={0} /></td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}>{against(o.againstIsa)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            </Card>

            <Card title="Where the lines are">
              <ul className="max-w-[65ch] list-disc space-y-1.5 pl-4 text-[13px] text-ink-2">
                <li>
                  <strong className="font-semibold text-ink">The cap.</strong> Going a pound over <Threshold value={r.cap} /> would cost <Money value={r.capCost} decimals={0} />, so it costs you what a home at the cap would if it were priced at <Money value={r.breakEvenPrice} decimals={0} />. Just over the line, a seller who comes down to the cap saves you the charge too.
                </li>
                <li>
                  <strong className="font-semibold text-ink">By the day you buy.</strong> With prices rising <Rate value={inputs.priceGrowth} /> a year, a home that is <Money value={r.todayPriceAtCap} decimals={0} /> today would be at the cap.
                </li>
                <li>
                  <strong className="font-semibold text-ink">To 60.</strong> Left alone it would be worth <Money value={r.sixtyToday} decimals={0} /> in today’s money at 60. Taken out now, for something else, and put in an ISA until then: <Money value={r.outNowToday} decimals={0} />.
                </li>
              </ul>
            </Card>

            {privacy ? (
              <Callout tone="neutral" title="Your year-by-year chart is hidden">
                The bend at 50 and the line ending at 60 would show your age and date of birth. Turn privacy mode off to see it.
              </Callout>
            ) : (
              r.yearsToSixty > 0.5 && (
                <ChartFrame
                  title="What it would leave you, year by year"
                  subtitle="If you go on paying in as above. Future pounds, with a typical year’s return."
                  legend={[
                    { label: 'A home in the cap, or from 60', color: SERIES[0]!, kind: 'line' },
                    { label: 'Your payments in an ISA', color: SERIES[1]!, kind: 'dash' },
                    { label: 'Anything else', color: SERIES[2]!, kind: 'line' },
                  ]}
                  table={{
                    columns: ['Date', 'No charge', 'Home over the cap', 'Anything else', 'Your payments in an ISA'],
                    private: [0],
                    sortValues: r.points.map((x) => [x.date, x.value, x.overCap, x.other, x.isa]),
                    rows: r.points.map((x) => [formatDate(x.date, { year: true }), whole(x.value), whole(x.overCap), whole(x.other), whole(x.isa)]),
                  }}
                >
                  <PlanChart
                    x={years}
                    series={[
                      { id: 'full', label: 'No charge', color: SERIES[0]!, kind: 'line', values: r.points.map((x) => x.value) },
                      { id: 'isa', label: 'Your payments in an ISA', color: SERIES[1]!, kind: 'line', dashed: true, values: r.points.map((x) => x.isa) },
                      { id: 'other', label: 'Anything else', color: SERIES[2]!, kind: 'line', values: r.points.map((x) => (x.date >= r.sixtyOn ? null : x.other)) },
                    ]}
                    xFormat={(v) => formatDate(r.points[years.indexOf(v)]?.date ?? ctx.on, { year: true })}
                    xTick={(v) => `${Number(v.toFixed(1))}y`}
                    privateX
                    yFormat={whole}
                    yTick={(v) => compact(v)}
                    ariaLabel="What a Lifetime ISA would leave you each year to 60"
                  />
                </ChartFrame>
              )
            )}
            <p className="text-xs text-ink-3">
              From <span className="tabular-nums">{formatDate(r.lowerChargeFrom, { year: true })}</span> the charge on a first home over the cap is <Rate value={r.overCapAfter} />, not <Rate value={r.overCapBefore} />. <Rate value={p.lisaWithdrawalCharge} /> still applies to anything else before 60. At 60 it would be worth <Money value={sixty.net} decimals={0} /> in that day’s pounds.
            </p>
          </>
        )}
        <StartedFrom seed={seed} assumptions={assumptions} />
      </Workbench>
    </>
  );
}
