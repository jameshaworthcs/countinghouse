// Planning, "Debt & runway" (docs/FORMULAS.md §23): when each debt is cleared and what it costs, what more a
// month would do on the dearest or the smallest first, overpaying against an ISA, and how long cash lasts.

import { Plus, Trash2 } from 'lucide-react';
import { useDeferredValue, useMemo } from 'react';
import { comparePlans, DEBT_KIND_LABELS, DEBT_KINDS, MAX_AMOUNT, MAX_MONTHS, monthlyRate, overpayOrInvest, paymentKnown, runway, type Debt, type DebtInputs, type DebtStrategy, type PlanningSeed } from '../../../shared/planning';
import type { AssumptionInUse } from '../../../shared/api';
import { isISODate, type ISODate } from '../../../shared/dates';
import { taxYearOf, taxYearParams } from '../../../shared/uk';
import { cn, compact, formatMonth, money } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { ChartFrame, SERIES } from '../charts/common';
import { Button, Callout, Card, EmptyState, Field, IconButton, Input, Money, Stat, TableScroll, tableClasses } from '../ui';
import { AmountField, ChoiceField, Disclaimer, duration, FieldGroup, Rate, RateField, StartedFrom, Threshold, Workbench } from './fields';
import { PlanChart } from './PlanChart';

const STRATEGY: Record<DebtStrategy, { label: string; detail: string }> = {
  'as-now': { label: 'As you pay now', detail: 'each debt its own payment' },
  avalanche: { label: 'Dearest first (avalanche)', detail: 'the highest rate, then the next' },
  snowball: { label: 'Smallest first (snowball)', detail: 'the least owed, then the next' },
};
/** One decimal for a few months, whole ones after that. */
const months = (v: number) => (v < 24 ? v.toFixed(1) : String(Math.round(v)));

function DebtFields({ debt, on, onDebt, onRemove }: { debt: Debt; on: ISODate; onDebt: (d: Debt) => void; onRemove: () => void }) {
  const set = <K extends keyof Debt>(key: K) => (v: Debt[K]) => onDebt({ ...debt, [key]: v });
  const { privacy } = usePrefs();
  const short = debt.balance > 0 && debt.payment !== null && debt.payment <= debt.balance * monthlyRate(debt.kind, debt.rate);
  const payment = !paymentKnown(debt) ? 'Not recorded: enter it' : privacy || !short ? undefined : <span className="text-bad-ink">{debt.payment === 0 ? 'Nothing comes off it' : 'Does not cover the interest'}</span>;
  return (
    <fieldset className="min-w-0 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <legend className="sr-only">{debt.name}</legend>
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere] text-ink">{debt.name}</span>
        <IconButton label={`Leave out ${debt.name}`} onClick={onRemove} className="-my-1.5">
          <Trash2 className="size-4" />
        </IconButton>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-3.5">
        <AmountField label="You owe" value={debt.balance} onValue={set('balance')} max={MAX_AMOUNT} />
        <RateField label="Interest a year" value={debt.rate} onValue={set('rate')} max={1} mine />
        <AmountField label="You pay a month" value={debt.payment} onValue={set('payment')} onClear={() => onDebt({ ...debt, payment: null })} max={MAX_AMOUNT} hint={payment} />
        <ChoiceField label="Kind" value={debt.kind} onValue={set('kind')} options={DEBT_KINDS.map((k) => ({ value: k, label: DEBT_KIND_LABELS[k] }))} />
        {debt.kind !== 'credit-card' && (
          <>
            <RateField label="Early charge" value={debt.ercRate} onValue={set('ercRate')} max={0.2} mine hint="On what you overpay" />
            <RateField label="Free a year" value={debt.ercFree} onValue={set('ercFree')} max={1} mine hint="Of what you owe" />
            {debt.ercRate > 0 && (
              <Field label="Charge ends" className="col-span-2">
                <Input
                  type="date"
                  className="sensitive"
                  value={debt.ercUntil ?? ''}
                  min={on}
                  onChange={(e) => {
                    const { ercUntil: _was, ...rest } = debt;
                    onDebt(isISODate(e.target.value) ? { ...rest, ercUntil: e.target.value } : rest);
                  }}
                />
              </Field>
            )}
          </>
        )}
      </div>
    </fieldset>
  );
}

export function DebtTab({ inputs, on, seed, assumptions, mortgageRate, onChange }: { inputs: DebtInputs; on: ISODate; seed: PlanningSeed; assumptions: AssumptionInUse[]; mortgageRate: number; onChange: (next: DebtInputs) => void }) {
  const set = <K extends keyof DebtInputs>(key: K) => (v: DebtInputs[K]) => onChange({ ...inputs, [key]: v });
  const settled = useDeferredValue(inputs);
  const { privacy } = usePrefs();
  // A debt with no payment recorded is neither cleared nor never cleared: it is asked about, and left out until then.
  const known = useMemo(() => ({ ...settled, debts: settled.debts.filter(paymentKnown) }), [settled]);
  const plans = useMemo(() => comparePlans(known, on), [known, on]);
  const choice = useMemo(() => overpayOrInvest(known, on), [known, on]);
  const lasts = useMemo(() => runway(inputs, on), [inputs, on]);
  const plain = useMemo(() => runway({ ...inputs, incomeDrop: 1, rateRise: 0 }, on), [inputs, on]);
  const isaAllowance = taxYearParams(taxYearOf(on)).isaAllowance;
  const owing = known.debts.filter((d) => d.balance > 0);
  const unpaid = settled.debts.filter((d) => !paymentKnown(d)).map((d) => d.name);
  const named = unpaid.length > 1 ? `${unpaid.slice(0, -1).join(', ')} and ${unpaid.at(-1)}` : unpaid[0];
  const add = () => onChange({ ...inputs, debts: [...inputs.debts, { name: `Mortgage${inputs.debts.some((d) => d.kind === 'mortgage') ? ' (another)' : ''}`, kind: 'mortgage', balance: 0, rate: mortgageRate, payment: null, ercRate: 0, ercFree: 0.1 }] });

  // A point every month over a short time, every quarter over a long one: enough for the line, and for the table.
  const longest = Math.max(1, ...plans.map((p) => p.owed.length - 1));
  const step = longest > 120 ? 6 : longest > 36 ? 3 : 1;
  const unit = longest > 24 ? 12 : 1;
  const at = [...Array.from({ length: Math.floor(longest / step) + 1 }, (_, n) => n * step), ...(longest % step ? [longest] : [])];
  const owedAt = (p: (typeof plans)[number], m: number) => (m < p.owed.length ? p.owed[m]! : p.months === null ? null : 0);
  const best = plans.filter((p) => p.strategy !== 'as-now' && p.saved !== null).sort((a, b) => b.saved! - a.saved!)[0];
  const dearer = plans[2]!.interest + plans[2]!.charges - plans[1]!.interest - plans[1]!.charges;
  const whole = (v: number) => money(v, { decimals: 0 });
  const when = (m: number) => (m === 0 ? 'Today' : `After ${duration(m)}`);

  return (
    <>
      <Disclaimer>Debts are followed at today’s rates and payments. What a lender charges can change, and an ISA can fall as well as rise.</Disclaimer>
      <Workbench
        inputs={
          <>
            {inputs.debts.map((d, n) => (
              <DebtFields key={n} debt={d} on={on} onDebt={(next) => onChange({ ...inputs, debts: inputs.debts.map((x, k) => (k === n ? next : x)) })} onRemove={() => onChange({ ...inputs, debts: inputs.debts.filter((_, k) => k !== n) })} />
            ))}
            {inputs.debts.length === 0 && <p className="text-[13px] text-ink-3">No debts here.</p>}
            <Button size="sm" icon={<Plus className="size-4" />} onClick={add} disabled={inputs.debts.length >= 12} className="self-start">
              Add a debt
            </Button>
            <FieldGroup title="More a month">
              <AmountField label="Extra towards debts, or an ISA" value={inputs.extra} onValue={set('extra')} max={MAX_AMOUNT} step={25} slider />
            </FieldGroup>
            <FieldGroup title="Cash and a month’s money">
              <AmountField label="Cash you could spend at once" value={inputs.cash} onValue={set('cash')} max={MAX_AMOUNT} />
              <AmountField label="Income a month" value={inputs.income} onValue={set('income')} max={MAX_AMOUNT} />
              <AmountField label="All spending a month" value={inputs.spending} onValue={set('spending')} max={MAX_AMOUNT} />
              <AmountField label="What you could not cut" value={inputs.essential} onValue={set('essential')} max={MAX_AMOUNT} />
            </FieldGroup>
            <FieldGroup title="The ISA’s assumptions a year" folded>
              <RateField label="Return" value={inputs.isaReturn} onValue={set('isaReturn')} min={-0.2} max={0.3} hint="Average, before charges" />
              <RateField label="Low return" value={inputs.isaLow} onValue={set('isaLow')} min={-0.5} max={0.3} />
              <RateField label="High return" value={inputs.isaHigh} onValue={set('isaHigh')} min={-0.2} max={0.5} />
              <RateField label="Volatility" value={inputs.isaVolatility} onValue={set('isaVolatility')} max={1} />
              <RateField label="Charges" value={inputs.isaFee} onValue={set('isaFee')} max={0.1} />
            </FieldGroup>
          </>
        }
      >
        {owing.length === 0 && named ? (
          <Card>
            <EmptyState compact title="What do you pay a month?">
              What you pay on {named} is not recorded, so there is no saying yet when it would be cleared. Enter it in “You pay a month” to see how long it would take and what more would save.
            </EmptyState>
          </Card>
        ) : owing.length === 0 ? (
          <Card>
            <EmptyState compact title="No debts to clear">
              You owe nothing here that this compares. Add a mortgage, a loan or a card to see how long it would take and what more a month would save. Your runway is below.
            </EmptyState>
          </Card>
        ) : (
          <>
            {named && (
              <Callout tone="neutral" title="A monthly payment is missing">
                What you pay on {named} is not recorded, so it is left out of everything below but your runway. Enter it in “You pay a month” to count it.
              </Callout>
            )}
            <Card title="Ways to clear what you owe" description={<>With <Money value={inputs.extra} decimals={0} /> more a month, and the payment of each debt you clear moved on to the next</>} padded={false}>
              <TableScroll label="Ways to clear what you owe">
                <table className={tableClasses.table} aria-label="Ways to clear debts compared">
                  <thead>
                    <tr>
                      <th scope="col" className={tableClasses.th}>Order</th>
                      {['Clear in', 'Interest', 'Early charges', 'Saved', 'Sooner by'].map((h) => (
                        <th key={h} scope="col" className={cn(tableClasses.th, 'text-right')}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {plans.map((p) => (
                      <tr key={p.strategy}>
                        <th scope="row" className={cn(tableClasses.td, 'min-w-[128px] px-2.5 text-left font-normal sm:min-w-[180px] sm:px-4')}>
                          <div className="font-medium text-ink">{STRATEGY[p.strategy].label}</div>
                          <div className="text-xs text-ink-3">{STRATEGY[p.strategy].detail}</div>
                        </th>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}>
                          {p.months === null ? <span className="sensitive text-bad-ink">not within {MAX_MONTHS / 12} years</span> : <span className="sensitive">{duration(p.months)}</span>}
                          {p.clearOn && <div className="sensitive text-xs text-ink-3">{formatMonth(p.clearOn)}</div>}
                        </td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}>{p.months === null ? <span className="text-ink-3">–</span> : <Money value={p.interest} decimals={0} />}</td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}>{p.charges > 0 ? <Money value={p.charges} decimals={0} /> : <span className="text-ink-3">none</span>}</td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 font-semibold sm:px-4')}>{p.saved === null || p.strategy === 'as-now' ? <span className="font-normal text-ink-3">–</span> : <Money value={p.saved} decimals={0} />}</td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'px-2.5 sm:px-4')}>{p.monthsSooner ? <span className="sensitive">{duration(p.monthsSooner)}</span> : <span className="text-ink-3">–</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
              {best && best.saved! > 0 && owing.length > 1 && (
                <p className="max-w-[70ch] px-5 py-3 text-[13px] text-ink-2">
                  Paying the dearest first costs the least interest; paying the smallest first clears a debt soonest.{' '}
                  {Math.round(dearer) > 0 ? <>Here the smallest first would cost <Money value={dearer} decimals={0} /> more.</> : 'Here the two come to the same.'}
                </p>
              )}
              {plans[1]!.charges > 0 && (
                <p className="max-w-[70ch] px-5 pb-3 text-[13px] text-ink-2">
                  “Saved” has the early repayment charges taken off. Keeping overpayments inside each year’s free part avoids them.
                </p>
              )}
            </Card>

            {privacy ? (
              <Callout tone="neutral" title="Your debt payoff chart is hidden">
                The curve shows how long your debts take to clear. Turn privacy mode off to see it.
              </Callout>
            ) : (
              <ChartFrame
                title="What you owe, over time"
                subtitle="Every debt together, each way of paying"
                legend={plans.map((p, n) => ({ label: STRATEGY[p.strategy].label, color: SERIES[n]!, kind: n === 2 ? ('dash' as const) : ('line' as const) }))}
                table={{ private: [0], columns: ['When', ...plans.map((p) => STRATEGY[p.strategy].label)], rows: at.map((m) => [when(m), ...plans.map((p) => { const v = owedAt(p, m); return v === null ? '–' : whole(v); })]) }}
              >
                <PlanChart x={at.map((m) => m / unit)} series={plans.map((p, n) => ({ id: p.strategy, label: STRATEGY[p.strategy].label, color: SERIES[n]!, kind: 'line', dashed: n === 2, values: at.map((m) => owedAt(p, m)) }))} height={240} xFormat={(v) => when(Math.round(v * unit))} xTick={(v) => `${Number(v.toFixed(1))}${unit === 1 ? 'm' : 'y'}`} privateX yFormat={whole} yTick={(v) => compact(v)} ariaLabel="What is owed over time under each way of paying" />
              </ChartFrame>
            )}

            {choice ? (
              <Card title="Overpay, or invest in an ISA?" description={<>{choice.debt.name}: the same <Money value={inputs.extra} decimals={0} /> a month for <span className="sensitive">{duration(choice.horizon)}</span>, until the debt would be gone anyway</>}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Stat surface="subtle" label="Overpay, then invest the freed payment" value={<Money value={choice.overpay.pot} decimals={0} />} sub={<span>clear in <span className="sensitive">{duration(choice.overpay.months)}</span>, saving <Money value={choice.overpay.interestSaved} decimals={0} /> interest{choice.overpay.charges > 0 && <> for <Money value={choice.overpay.charges} decimals={0} /> in charges</>}</span>} />
                  <Stat surface="subtle" label="Invest the extra all along" value={<Money value={choice.invest.pot} decimals={0} />} sub={<span>from <Money value={choice.invest.low} decimals={0} /> to <Money value={choice.invest.high} decimals={0} /> at the low and high returns</span>} />
                </div>
                <p className="mt-3 max-w-[70ch] text-[13px] text-ink-2">
                  At a typical <Rate value={choice.growth} decimals={1} /> a year after charges, {Math.abs(choice.difference) < 1 ? 'the two come out the same' : <>{choice.difference > 0 ? 'investing' : 'overpaying'} ends <Money value={Math.abs(choice.difference)} decimals={0} /> ahead</>}.
                  {choice.breakEven !== null && <> They match at <span className="sensitive tabular-nums">{(choice.breakEven * 100).toFixed(1)}%</span>.</>} What overpaying saves is certain and needs no tax; what an ISA earns is not certain, though you can take the money back out.
                </p>
                {!privacy && choice.overIsaAllowance && (
                  <p className="mt-2 max-w-[70ch] text-[13px] text-ink-2">
                    {choice.isaYear.invest > isaAllowance ? 'The extra is more than' : 'Once the debt is gone, its payment and the extra come to more than'} the <Threshold value={isaAllowance} /> a year an ISA takes. The rest would have to go somewhere its growth can be taxed.
                  </p>
                )}
              </Card>
            ) : (
              !privacy && plans[0]!.months === null && <Callout tone="warn" title="These payments do not clear the debt">At least one payment does not cover its interest, or takes longer than {MAX_MONTHS / 12} years. Raise what you pay a month to compare overpaying with an ISA.</Callout>
            )}
          </>
        )}

        <Card title="Cash runway" description="How long your cash would last if income stopped or fell">
          {inputs.spending > 0 ? (
            <>
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Stat surface="subtle" label="If all income stopped" value={plain.months === null ? '–' : <span className="sensitive">{months(plain.months)} <span className="text-sm font-medium text-ink-2">months</span></span>} sub="at all your spending" />
                <Stat surface="subtle" label="On essentials alone" value={plain.essentialMonths === null ? '–' : <span className="sensitive">{months(plain.essentialMonths)} <span className="text-sm font-medium text-ink-2">months</span></span>} sub="what you could not cut" />
                <Stat surface="subtle" label="Under the test below" value={lasts.months === null ? 'Covered' : <span className="sensitive">{months(lasts.months)} <span className="text-sm font-medium text-ink-2">months</span></span>} sub={lasts.months === null ? 'income still meets spending' : 'at all your spending'} />
                <Stat surface="subtle" label="And on essentials" value={lasts.essentialMonths === null ? 'Covered' : <span className="sensitive">{months(lasts.essentialMonths)} <span className="text-sm font-medium text-ink-2">months</span></span>} sub={lasts.essentialMonths === null ? 'income still meets them' : 'what you could not cut'} />
              </div>
              <div className="mt-4 grid gap-x-6 gap-y-3.5 sm:grid-cols-2">
                <RateField label="Income lost" value={inputs.incomeDrop} onValue={set('incomeDrop')} max={1} step={0.05} slider hint={<><Money value={lasts.income} decimals={0} /> a month still coming in</>} />
                <RateField label="Mortgage rates rise by" value={inputs.rateRise} onValue={set('rateRise')} max={0.1} step={0.0025} slider hint={inputs.debts.some((d) => d.kind === 'mortgage' && d.balance > 0) ? <><Money value={lasts.mortgageRise} decimals={0} /> a month more to pay</> : 'You have no mortgage here'} />
              </div>
            </>
          ) : (
            <EmptyState compact title="Spending is not known yet">Enter what you spend a month to see how long your cash would last.</EmptyState>
          )}
        </Card>
        <StartedFrom seed={seed} assumptions={assumptions} />
      </Workbench>
    </>
  );
}
