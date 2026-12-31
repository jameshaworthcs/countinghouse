// Planning, "Drawdown" (docs/FORMULAS.md §23): whether what you hold pays for a retirement, year by year:
// what each year is drawn from, the tax on it, what is left, and how far other returns would move it.

import { Fragment, useDeferredValue, useMemo, useState } from 'react';
import {
  compareOrders,
  DRAW_ORDER_LABELS,
  DRAW_ORDERS,
  drawdownAges,
  drawdownPath,
  drawdownRange,
  MAX_AMOUNT,
  pensionOpen,
  totalOf,
  type DrawdownContext,
  type DrawdownInputs,
  type DrawdownYear,
  type PlanningSeed,
  type SchemePension,
  type YearSources,
} from '../../../shared/planning';
import type { AssumptionInUse } from '../../../shared/api';
import { PAYABLE_AGE } from '../../../shared/enums';
import { describeIncrease, INCREASE_PRESETS, increaseCode, increaseOfCode, increaseRate } from '../../../shared/pension-increases';
import type { PensionIncrease } from '../../../shared/schema';
import { ageOn, PENSION_AGE_57_FROM, pensionAccessDate, taxYearOf, taxYearParams } from '../../../shared/uk';
import { cn, compact, formatDate, money } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { ChartFrame, SERIES } from '../charts/common';
import { PublicFigure } from '../Private';
import { Callout, Card, Money, Segmented, Stat, Switch, TableScroll, tableClasses, useDebounced } from '../ui';
import { AmountField, ChoiceField, Disclaimer, FieldGroup, RateField, StartedFrom, Workbench } from './fields';
import { PlanChart, type PlanSeries } from './PlanChart';

const SOURCES: { key: keyof YearSources; label: string }[] = [
  { key: 'pensionTaxed', label: 'Pension, taxed' },
  { key: 'pensionTaxFree', label: 'Pension, tax-free' },
  { key: 'statePension', label: 'State Pension' },
  { key: 'isa', label: 'ISAs' },
  { key: 'gia', label: 'General investments' },
  { key: 'cash', label: 'Cash savings' },
  { key: 'otherPension', label: 'Other pension' },
];
const PHASES: Record<DrawdownYear['phase'], string> = { working: 'Working', bridge: 'Bridge', pension: 'Pension', 'state-pension': 'State Pension' };

/** How a scheme's pension rises: the usual rules, with those it started with when they are others. */
function RiseField({ label, rule, started, inflation, onRule }: { label: string; rule: PensionIncrease | undefined; started: (PensionIncrease | undefined)[]; inflation: number; onRule: (r: PensionIncrease | undefined) => void }) {
  const options = new Map([...INCREASE_PRESETS, ...started, rule].map((r) => [increaseCode(r), describeIncrease(r)]));
  return (
    <ChoiceField
      label={label}
      value={increaseCode(rule)}
      onValue={(code) => onRule(code === increaseCode(undefined) ? undefined : increaseOfCode(code))}
      options={[...options].map(([value, name]) => ({ value, label: name }))}
      hint={<><span className="sensitive tabular-nums">{Number((increaseRate(rule, inflation) * 100).toFixed(2))}%</span> a year at this plan’s inflation</>}
      mine
    />
  );
}

/** `starts`: your own figures, and those an address opened with. A pension's own rule can be chosen again after another is tried. */
export function DrawdownTab({ inputs, starts = [], ctx, seed, assumptions, onChange }: { inputs: DrawdownInputs; starts?: readonly DrawdownInputs[]; ctx: DrawdownContext; seed: PlanningSeed; assumptions: AssumptionInUse[]; onChange: (next: DrawdownInputs) => void }) {
  const set = <K extends keyof DrawdownInputs>(key: K) => (v: DrawdownInputs[K]) => onChange({ ...inputs, [key]: v });
  const setScheme = (n: number, x: Partial<SchemePension>) => onChange({ ...inputs, schemePensions: inputs.schemePensions.map((p, k) => (k === n ? { ...p, ...x } : p)) });
  const { privacy } = usePrefs();
  const [units, setUnits] = useState<'real' | 'nominal'>('real');
  const settled = useDeferredValue(inputs);
  const path = useMemo(() => drawdownPath(settled, ctx), [settled, ctx]);
  const orders = useMemo(() => compareOrders(settled, ctx), [settled, ctx]);
  // Four hundred paths take a moment: they follow once a slider rests.
  const rested = useDebounced(inputs, 300);
  const range = useMemo(() => drawdownRange(rested, ctx), [rested, ctx]);
  const ages = drawdownAges(inputs.age, ctx, inputs.retireAge);
  const p = taxYearParams(taxYearOf(ctx.on));
  const lumpSumAllowance = p.lumpSumAllowance ?? 0;

  const grown = (t: number) => (units === 'real' ? 1 : Math.pow(1 + settled.inflation, t));
  const per = (y: DrawdownYear) => (units === 'real' ? 1 / y.deflator : 1);
  const retired = path.years.filter((y) => y.phase !== 'working');
  const planned = settled.spending > 0 && retired.length > 0;
  const locked = path.years.find((y) => y.locked);
  // Shut in that year, it opens at 55 or 57: after it was open at 55, 57; and 57 when no year of the plan begins while it is open at 55.
  const opensAt = locked ? Math.max(ages.pensionAge, ageOn(ages.dateOfBirth, pensionAccessDate(ages.dateOfBirth, locked.date))) : ages.pensionAge;
  // Said only of some ages, so not in privacy mode.
  const drewWhileShut = !privacy && locked !== undefined && path.years.some((y) => y.date <= locked.date && y.sources.pensionTaxed > 0 && !pensionOpen(ages.dateOfBirth, y.date));
  const firstPension = path.years.find((y) => y.age >= settled.retireAge && pensionOpen(ages.dateOfBirth, y.date))?.age;
  const shuts = ages.pensionFrom < PENSION_AGE_57_FROM && !pensionOpen(ages.dateOfBirth, PENSION_AGE_57_FROM);
  const bridge = inputs.retireAge < ages.pensionAge;

  const ageAxis = range.bands.map((b) => b.age);
  const central = [totalOf(path.open), ...path.years.map((y) => totalOf(y.close) / (y.deflator * (1 + settled.inflation)))];
  const balances: PlanSeries[] = [
    { id: 'range', label: '80% range', color: SERIES[0]!, kind: 'band', values: range.bands.map((b, t) => b.p90 * grown(t)), lower: range.bands.map((b, t) => b.p10 * grown(t)) },
    { id: 'central', label: 'Central path', color: SERIES[0]!, kind: 'line', values: ageAxis.map((_, t) => (central[t] === undefined ? null : central[t] * grown(t))) },
  ];
  // The best tenth of paths can end many times the central one: past this the chart is cut, not flattened.
  const reach = Math.max(...ageAxis.map((_, t) => (central[t] ?? 0) * grown(t))) * 2.5;
  const cut = reach > 0 && range.bands.some((b, t) => b.p90 * grown(t) > reach);
  const used = SOURCES.map((s, n) => ({ ...s, color: SERIES[n]! })).filter((s) => retired.some((y) => y.sources[s.key] > 0.5));
  const income: PlanSeries[] = [
    ...used.map((s): PlanSeries => ({ id: s.key, label: s.label, color: s.color, kind: 'column', values: retired.map((y) => y.sources[s.key] * per(y)) })),
    { id: 'target', label: 'Spending, after tax', color: 'var(--ink-2)', kind: 'line', dashed: true, values: retired.map((y) => y.target * per(y)) },
  ];
  const whole = (v: number) => money(v, { decimals: 0 });
  const inUnits = units === 'real' ? 'In today’s money.' : 'In future pounds.';

  return (
    <>
      <Disclaimer>One path at a typical year’s return, and {range.paths} others at better and worse ones. A real retirement will follow none of them exactly.</Disclaimer>
      <Workbench
        headline={
          !planned ? (
            <Callout tone="neutral" title="How much would you spend a year?">Enter your spending in retirement to see how long what you have would last. Without it, this shows only what your savings and pensions grow to.</Callout>
          ) : (
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat label="On the central path" value={path.shortAge === null ? <>Lasts to <span className="sensitive">{inputs.toAge}</span></> : <>Short at <span className="sensitive">{path.shortAge}</span></>} sub={path.shortAge === null ? 'every year paid for in full' : 'the first age it cannot pay for in full'} />
              <Stat label="Paths that last" value={<span className="sensitive">{Math.round(range.survival * 100)}%</span>} sub={range.shortBy.p10 !== null ? <span>1 in 10 fall short by <span className="sensitive">{range.shortBy.p10}</span></span> : 'fewer than 1 in 10 fall short'} />
              <Stat label="Tax over retirement" value={<Money value={path.taxToday} decimals={0} />} sub="today’s money, central path" />
              <Stat label="Left at the end" value={<Money value={path.leftToday} decimals={0} />} sub="today’s money, central path" />
            </div>
          )
        }
        inputs={
          <>
            <FieldGroup title="Your plan">
              <AmountField label="Spending a year in retirement" value={inputs.spending} onValue={set('spending')} max={MAX_AMOUNT} step={500} slider hint="After tax, in today’s money" />
              <AmountField label="Stop work at" value={inputs.retireAge} onValue={(v) => onChange({ ...inputs, retireAge: v, toAge: Math.max(inputs.toAge, v + 1) })} min={inputs.age} max={90} step={1} unit="age" whole slider />
              <AmountField label="Your age" value={inputs.age} onValue={(v) => onChange({ ...inputs, age: v, retireAge: Math.max(inputs.retireAge, v), toAge: Math.max(inputs.toAge, v + 1) })} min={18} max={95} step={1} unit="age" whole />
              <AmountField label="Plan to age" value={inputs.toAge} onValue={set('toAge')} min={inputs.retireAge + 1} max={110} step={1} unit="age" whole hint="How long the money should last" />
            </FieldGroup>
            <FieldGroup title="How it is drawn">
              <ChoiceField label="Once your pension is open" value={inputs.order} onValue={set('order')} options={DRAW_ORDERS.map((o) => ({ value: o, label: DRAW_ORDER_LABELS[o].label }))} hint={DRAW_ORDER_LABELS[inputs.order].detail} />
              <ChoiceField
                label="Tax-free cash"
                value={inputs.taxFree}
                onValue={set('taxFree')}
                options={[
                  { value: 'each-withdrawal', label: 'A quarter of each withdrawal' },
                  { value: 'phased', label: 'First, in stages (flexi-access)' },
                ]}
                hint={inputs.taxFree === 'phased' ? 'Taxed income up to your personal allowance, then tax-free cash for the rest while it lasts' : 'Each withdrawal is part tax-free and part taxed'}
              />
              <ChoiceField
                label="Tax bands"
                value={inputs.bands}
                onValue={set('bands')}
                options={[
                  { value: 'inflation', label: 'Rise with inflation' },
                  { value: 'frozen', label: 'Stay frozen in pounds' },
                ]}
              />
              <Switch checked={inputs.scottish} onChange={set('scottish')} label="Scottish taxpayer" />
            </FieldGroup>
            <FieldGroup title="What you have">
              <AmountField label="Pensions" value={inputs.pension} onValue={set('pension')} max={MAX_AMOUNT} />
              <AmountField label="ISAs" value={inputs.isa} onValue={set('isa')} max={MAX_AMOUNT} />
              <AmountField label="Lifetime ISA" value={inputs.lisa} onValue={set('lisa')} max={MAX_AMOUNT} hint="Used from 60" />
              <AmountField label="Cash savings" value={inputs.cash} onValue={set('cash')} max={MAX_AMOUNT} />
              <AmountField label="General investments" value={inputs.gia} onValue={(v) => onChange({ ...inputs, gia: v, giaCost: inputs.giaCost === inputs.gia ? v : Math.min(inputs.giaCost, v) })} max={MAX_AMOUNT} />
              <AmountField label="What those cost you" value={inputs.giaCost} onValue={set('giaCost')} max={MAX_AMOUNT} hint="The rest is a gain, taxed when sold" />
            </FieldGroup>
            <FieldGroup title="Paid in a month until you stop" folded>
              <AmountField label="Pensions" value={inputs.payPension} onValue={set('payPension')} max={MAX_AMOUNT} step={50} hint="With your employer’s and tax relief" />
              <AmountField label="ISAs" value={inputs.payIsa} onValue={set('payIsa')} max={MAX_AMOUNT} step={50} />
              <AmountField label="Lifetime ISA" value={inputs.payLisa} onValue={set('payLisa')} max={MAX_AMOUNT} step={50} hint="Without the bonus, which is added until 50" />
              <AmountField label="General investments" value={inputs.payGia} onValue={set('payGia')} max={MAX_AMOUNT} step={50} />
              <AmountField label="Cash savings" value={inputs.payCash} onValue={set('payCash')} max={MAX_AMOUNT} step={50} />
            </FieldGroup>
            <FieldGroup title="Pensions paid to you" folded>
              <AmountField label="State Pension a year" value={inputs.statePension} onValue={set('statePension')} max={MAX_AMOUNT} hint={<>In today’s money, from age <span className="sensitive">{ages.statePensionAge}</span></>} />
              {inputs.schemePensions.map((p, n) => (
                <Fragment key={n}>
                  <AmountField label={`${p.name}, a year`} value={p.annual} onValue={(annual) => setScheme(n, { annual })} max={MAX_AMOUNT} hint="In today’s money" />
                  <AmountField label={`${p.name}, from age`} value={p.age} onValue={(age) => setScheme(n, { age })} min={PAYABLE_AGE.min} max={PAYABLE_AGE.max} step={1} unit="age" whole />
                  <RiseField label={`${p.name}, rises until paid`} rule={p.revaluation} started={starts.map((s) => s.schemePensions[n]?.revaluation)} inflation={inputs.inflation} onRule={(revaluation) => setScheme(n, { revaluation })} />
                  <RiseField label={`${p.name}, rises once paid`} rule={p.increases} started={starts.map((s) => s.schemePensions[n]?.increases)} inflation={inputs.inflation} onRule={(increases) => setScheme(n, { increases })} />
                </Fragment>
              ))}
              <AmountField label={inputs.schemePensions.length ? 'Any other pension a year' : 'Final-salary or other pension a year'} value={inputs.otherPension} onValue={set('otherPension')} max={MAX_AMOUNT} hint="In today’s money" />
              <AmountField label="From age" value={inputs.otherPensionAge} onValue={set('otherPensionAge')} min={PAYABLE_AGE.min} max={PAYABLE_AGE.max} step={1} unit="age" whole />
              <AmountField label="Tax-free cash already taken" value={inputs.lumpSumTaken} onValue={set('lumpSumTaken')} max={MAX_AMOUNT} />
            </FieldGroup>
            <FieldGroup title="Assumptions a year" folded>
              <RateField label="Return on investments" value={inputs.expectedReturn} onValue={set('expectedReturn')} min={-0.2} max={0.3} hint="Average, before charges and inflation" />
              <RateField label="Volatility" value={inputs.volatility} onValue={set('volatility')} max={1} hint="How far a year can swing" />
              <RateField label="Uncertainty in the return" value={inputs.returnUncertainty} onValue={set('returnUncertainty')} max={0.2} />
              <RateField label="Charges" value={inputs.fee} onValue={set('fee')} max={0.1} />
              <RateField label="Interest on cash" value={inputs.cashRate} onValue={set('cashRate')} max={0.25} />
              <RateField label="Inflation" value={inputs.inflation} onValue={set('inflation')} min={-0.05} max={0.2} />
              <RateField label="Growth in what you pay in" value={inputs.contributionGrowth} onValue={set('contributionGrowth')} min={-0.1} max={0.3} />
              <RateField label="State Pension growth" value={inputs.statePensionGrowth} onValue={set('statePensionGrowth')} min={-0.05} max={0.2} />
              <RateField label="Dividends from general investments" value={inputs.giaYield} onValue={set('giaYield')} max={0.2} />
            </FieldGroup>
          </>
        }
      >
        {planned && locked && (
          <Callout tone="warn" title="Your pension cannot fill this gap">
            {drewWhileShut ? 'Savings, ISAs and what is in drawdown run out at' : 'Savings and ISAs run out at'} <span className="sensitive">{locked.age}</span>, before {drewWhileShut ? 'the rest of your pension' : 'your pension'} opens at <span className="sensitive">{opensAt}</span>. Stopping later, spending less, or saving more outside your pension would cover it.
          </Callout>
        )}
        {planned && bridge && !locked && (
          <Callout tone="neutral" title="The years before your pension opens">
            You can take a private pension from <span className="sensitive">{ages.pensionAge}</span>. From <span className="sensitive">{inputs.retireAge}</span> to <span className="sensitive">{firstPension ?? ages.pensionAge}</span> this plan spends savings, general investments and ISAs, in that order.
          </Callout>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-ink">Year by year</h2>
          <Segmented
            label="Shown in"
            value={units}
            onChange={setUnits}
            options={[
              { value: 'real', label: 'Today’s money' },
              { value: 'nominal', label: 'Future pounds' },
            ]}
          />
        </div>
        {privacy ? (
          <Callout tone="neutral" title="Your drawdown charts are hidden">
            The number of bars and where retirement starts would show your age and target retirement age. Turn privacy mode off to see them.
          </Callout>
        ) : (
          <>
            <ChartFrame
              title="What you have left, by age"
              subtitle={`The line is the central path; the shaded range covers 80% of ${range.paths} simulated ones${cut ? ', whose top runs off the chart (the table has it)' : ''}. ${inUnits}`}
              legend={[
                { label: 'Central path', color: SERIES[0]!, kind: 'line' },
                { label: '80% range', color: SERIES[0]!, kind: 'area' },
              ]}
              loading={rested !== inputs}
              table={{
                columns: ['Age', 'Central path', '10th percentile', '50th percentile', '90th percentile'],
                private: [0],
                rows: range.bands.map((b, t) => [String(b.age), whole((central[t] ?? 0) * grown(t)), whole(b.p10 * grown(t)), whole(b.p50 * grown(t)), whole(b.p90 * grown(t))]),
              }}
            >
              <PlanChart x={ageAxis} series={balances} height={280} yMax={cut ? reach : undefined} xFormat={(v) => `Age ${v}`} xTick={(v) => String(Math.round(v))} privateX yFormat={whole} yTick={(v) => compact(v)} marker={retired.length && inputs.retireAge > inputs.age ? { x: inputs.retireAge, label: 'Stop work' } : undefined} ariaLabel="What is left at each age, with a range" />
            </ChartFrame>

            {planned && (
              <ChartFrame
                title="What each year is paid from"
                subtitle={`Before tax. What rises above the dashed line goes on tax, or into savings. ${inUnits}`}
                legend={[...used.map((s) => ({ label: s.label, color: s.color, kind: 'bar' as const })), { label: 'Spending, after tax', color: 'var(--ink-2)', kind: 'dash' }]}
                table={{
                  columns: ['Age', ...used.map((s) => s.label), 'Tax', 'Spending'],
                  private: [0],
                  rows: retired.map((y) => [String(y.age), ...used.map((s) => whole(y.sources[s.key] * per(y))), whole(y.tax * per(y)), whole((y.target - y.shortfall) * per(y))]),
                }}
              >
                <PlanChart x={retired.map((y) => y.age)} series={income} height={280} xFormat={(v) => `Age ${v}`} xTick={(v) => String(Math.round(v))} privateX yFormat={whole} yTick={(v) => compact(v)} detail={(n) => <div className="mt-1 flex justify-between gap-4 border-t border-line pt-1 text-ink-3"><span>Tax</span><Money value={(retired[n]?.tax ?? 0) * (retired[n] ? per(retired[n]) : 1)} decimals={0} /></div>} ariaLabel="Where each year of retirement is paid from" />
              </ChartFrame>
            )}
          </>
        )}

        {planned && (
          <Card title="Which to draw on first" description="The same plan with each order, on the central path, in today’s money" padded={false}>
            <TableScroll label="Which to draw on first">
              <table className={tableClasses.table} aria-label="Orders of drawing compared">
                <thead>
                  <tr>
                    <th scope="col" className={tableClasses.th}>Order</th>
                    <th scope="col" className={cn(tableClasses.th, 'text-right')}>Lasts</th>
                    <th scope="col" className={cn(tableClasses.th, 'text-right')}>Tax</th>
                    <th scope="col" className={cn(tableClasses.th, 'text-right')}>Left at the end</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map(({ order, path: o }) => (
                    <tr key={order} className={order === inputs.order ? 'bg-accent-soft' : ''}>
                      <td className={cn(tableClasses.td, 'min-w-[200px]')}>
                        <button type="button" className="text-left font-medium text-ink hover:underline" aria-pressed={order === inputs.order} onClick={() => set('order')(order)}>
                          {DRAW_ORDER_LABELS[order].label}
                        </button>
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num)}>{o.shortAge === null ? 'to the end' : <>short at <span className="sensitive">{o.shortAge}</span></>}</td>
                      <td className={cn(tableClasses.td, tableClasses.num)}><Money value={o.taxToday} decimals={0} /></td>
                      <td className={cn(tableClasses.td, tableClasses.num)}><Money value={o.leftToday} decimals={0} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          </Card>
        )}

        <Card title="Every year" description={`${inUnits} The tax-free allowance is in pounds of the day: it does not rise with prices.`} padded={false}>
          <TableScroll label="Every year" className="max-h-[440px] overflow-y-auto">
            <table className={cn(tableClasses.table, 'text-xs')} aria-label="Every year of the plan">
              <thead className="sticky top-0 z-[1] bg-panel">
                <tr>
                  <th scope="col" className={cn(tableClasses.th, 'pl-3 pr-1.5')}>Age</th>
                  {[
                    { h: 'Spending', mobile: true },
                    { h: 'Tax', mobile: true },
                    { h: 'Short', mobile: false },
                    { h: 'Cash', mobile: false },
                    { h: 'General', mobile: false },
                    { h: 'ISAs', mobile: false },
                    { h: 'Pension', mobile: false },
                    { h: 'All left', mobile: true },
                    { h: 'Tax-free left', mobile: false },
                  ].map(({ h, mobile }, i, arr) => (
                    <th key={h} scope="col" className={cn(tableClasses.th, !mobile && 'hidden sm:table-cell', i === arr.length - 1 ? 'pl-1.5 pr-3' : h === 'All left' ? 'pl-1.5 pr-3 sm:px-1.5' : 'px-1.5', 'text-right whitespace-nowrap')}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {/* The phase is hidden with the age: rows counted back from the one a pension opens in would give it. */}
                {path.years.map((y) => {
                  const k = units === 'real' ? 1 / (y.deflator * (1 + settled.inflation)) : 1;
                  return (
                    <tr key={y.age}>
                      <td className={cn(tableClasses.td, 'pl-3 pr-1.5 py-2 whitespace-nowrap')}>
                        <div className="sensitive font-medium tabular-nums">{y.age}</div>
                        <div className="sensitive text-xs text-ink-3">{PHASES[y.phase]}</div>
                      </td>
                      {[y.target, y.tax].map((v, n) => (
                        <td key={n} className={cn(tableClasses.td, tableClasses.num, 'px-1.5 py-2')}>{y.phase === 'working' ? <span className="sensitive text-ink-3">–</span> : <Money value={v * per(y)} decimals={0} />}</td>
                      ))}
                      <td className={cn(tableClasses.td, tableClasses.num, 'hidden px-1.5 py-2 sm:table-cell', y.shortfall > 0 ? 'font-semibold text-bad-ink' : 'text-ink-3')}>{y.shortfall > 0 ? <Money value={y.shortfall * per(y)} decimals={0} /> : '–'}</td>
                      {[y.close.cash, y.close.gia, y.close.isa + y.close.lisa, y.close.pension].map((v, n) => (
                        <td key={n} className={cn(tableClasses.td, tableClasses.num, 'hidden px-1.5 py-2 text-ink-2 sm:table-cell')}><Money value={v * k} decimals={0} /></td>
                      ))}
                      <td className={cn(tableClasses.td, tableClasses.num, 'pl-1.5 pr-3 py-2 font-medium sm:px-1.5')}><Money value={totalOf(y.close) * k} decimals={0} /></td>
                      <td className={cn(tableClasses.td, tableClasses.num, 'hidden pl-1.5 pr-3 py-2 text-ink-3 sm:table-cell')}><Money value={y.lumpSumLeft} decimals={0} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScroll>
        </Card>

        <Card title="The rules it follows">
          <ul className="max-w-[65ch] list-disc space-y-1 pl-4 text-[13px] text-ink-2">
            <li>A private pension opens at <span className="sensitive">{ages.pensionAge}</span> for you, under the law as it is. The State Pension starts at <span className="sensitive">{ages.statePensionAge}</span>: when HMRC’s forecast says, if you have one and the age is yours, else by the same law.</li>
            {/* Said only of some ages, so not in privacy mode. */}
            {!privacy && shuts && <li>From {formatDate(PENSION_AGE_57_FROM, { year: true })} the age is 57: with no protected pension age, what you have not moved into drawdown by then shuts until you are 57. This plan starts with none in drawdown.</li>}
            <li>A quarter of a pension is tax-free, up to <PublicFigure className="whitespace-nowrap tabular-nums">£{lumpSumAllowance.toLocaleString('en-GB')}</PublicFigure> over your life. The rest is taxed as income, with the State Pension.</li>
            <li>General investments are sold up to the year’s capital gains exemption first, then cash is used, then the rest of them, then ISAs.</li>
            <li>A year counts a pension or a Lifetime ISA as open only when it is open as the year begins.</li>
            <li>A final-salary pension is paid from the age given for it, from the first year that begins with you at that age. It rises by its scheme’s rule until then and by its rule for pensions in payment after, as chosen for it; one with no rule matches inflation. Where a rise is under inflation, what it buys falls every year.</li>
            <li>Any other pension rises with inflation.</li>
            <li>While you work, only what you pay in is counted: pay, tax on it, and a State Pension or final-salary pension paid before you stop are not.</li>
          </ul>
        </Card>
        <StartedFrom seed={seed} assumptions={assumptions} />
      </Workbench>
    </>
  );
}
