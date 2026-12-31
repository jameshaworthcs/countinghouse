// Planning, "Tax & taper" (docs/FORMULAS.md §23): what is left of a year's income, where each next pound
// goes, what is left of the pension allowance, and the same income under 2026/27's and 2027/28's rules.

import { useDeferredValue, useMemo, useState } from 'react';
import {
  carryKnown,
  compareOutcomes,
  compareTaxYears,
  emptyTaxInputs,
  escapeThreshold,
  inTaxYear,
  MAX_AMOUNT,
  PENSION_METHODS,
  PLANNING_TAX_YEARS,
  rateSweep,
  STUDENT_LOAN_CHOICES,
  taxOutcome,
  yearCaveats,
  zoneAt,
  type ComparedLine,
  type PensionMethod,
  type PlanningSeed,
  type RateParts,
  type RateStep,
  type RateZone,
  type StudentLoanChoice,
  type SweepAxis,
  type TaxInputs,
} from '../../../shared/planning';
import { taxYear, taxYearParams } from '../../../shared/uk';
import { cn, compact, money, pct } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { ChartFrame, SERIES } from '../charts/common';
import { PrivateText, PublicFigure } from '../Private';
import { Callout, Card, Delta, Money, Segmented, Stat, Switch, TableScroll, tableClasses } from '../ui';
import { AmountField, ChoiceField, Disclaimer, FieldGroup, Rate, StartedFrom, Threshold, Workbench } from './fields';
import { PlanChart } from './PlanChart';

const METHOD_LABELS: Record<PensionMethod, string> = { 'salary-sacrifice': 'Salary sacrifice', 'net-pay': 'From pay before tax (net pay)', 'relief-at-source': 'From your bank (relief at source)' };
const LOAN_LABELS: Record<StudentLoanChoice, string> = { none: 'None', plan1: 'Plan 1', plan2: 'Plan 2', plan4: 'Plan 4 (Scotland)', plan5: 'Plan 5' };
const label = (year: number) => taxYear(year).label;
const rateText = (v: number) => `${Number((v * 100).toFixed(1))}%`;

/** Zones narrower than this are where one limit follows another by a few pounds: a spike a pixel or two wide, so not drawn. The tables list every one. */
const NARROW = 500;
const SWEEP_TO: Record<SweepAxis, number> = { pay: 200_000, pension: 60_000 };

function CompareTable({ lines, from, to, caption }: { lines: ComparedLine[]; from: string; to: string; caption: string }) {
  const { privacy } = usePrefs();
  return (
    <TableScroll label={caption}>
      <table className={tableClasses.table} aria-label={caption}>
        <thead>
          <tr>
            <th scope="col" className={tableClasses.th}>A year</th>
            <th scope="col" className={cn(tableClasses.th, 'text-right')}>{from}</th>
            <th scope="col" className={cn(tableClasses.th, 'text-right')}>{to}</th>
            <th scope="col" className={cn(tableClasses.th, 'text-right')}>Change</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} className={l.total ? 'bg-panel-2/60 font-semibold' : ''}>
              <th scope="row" className={cn(tableClasses.td, 'text-left', l.total ? 'font-semibold' : 'font-normal')}>{l.label}</th>
              <td className={cn(tableClasses.td, tableClasses.num)}><Money value={l.a} decimals={0} /></td>
              <td className={cn(tableClasses.td, tableClasses.num)}><Money value={l.b} decimals={0} /></td>
              <td className={cn(tableClasses.td, tableClasses.num, privacy ? '' : Math.round(l.change) === 0 ? 'text-ink-3' : l.change > 0 === l.cost ? 'text-bad-ink' : 'text-good-ink')}>
                {Math.round(l.change) === 0 && !privacy ? <span aria-label="no change">–</span> : <Money value={l.change} decimals={0} sign />}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

/** What takes each pound, by the axis it is along: a contribution saves the first five and gains the last. */
const PART_LABELS: [keyof RateParts, string][] = [
  ['incomeTax', 'Income tax'],
  ['ni', 'National Insurance'],
  ['studentLoan', 'Student loan'],
  ['hicbc', 'Child Benefit charge'],
  ['pensionCharge', 'Pension charge'],
  ['relief', 'Relief added at source'],
];
/** Why an amount comes all at once: the two allowances that change by a step. */
const stepReason = (s: RateStep, more: boolean) => (s.part === 'pensionCharge' ? `your pension allowance is ${more ? 'larger' : 'smaller'} from there` : `${more ? 'more' : 'less'} of your interest is tax-free from there`);

/**
 * The marginal rate along pay or your contribution. Not drawn in privacy mode: with every label hidden, how
 * far it goes and where it turns would still say which tax band you are in.
 */
function MarginalCurve({ inputs }: { inputs: TaxInputs }) {
  const [axis, setAxis] = useState<SweepAxis>('pay');
  const at = axis === 'pay' ? inputs.pay : inputs.pension;
  const upTo = Math.max(SWEEP_TO[axis], Math.ceil((at * 1.15) / 10_000) * 10_000);
  // Beyond pay there is nothing to sacrifice; beyond any allowance a contribution is charged.
  const end = axis === 'pay' || inputs.pensionMethod === 'relief-at-source' ? Math.min(upTo, 1_000_000) : Math.min(upTo, Math.max(1_000, inputs.pay));
  const { zones, steps } = useMemo(() => rateSweep(inputs, axis, end), [inputs, axis, end]);
  const wide = zones.filter((z) => z.to - z.from >= NARROW);
  const drawn = wide.length ? wide : zones;
  // Two points a zone, so the step is drawn at the threshold itself and the tooltip finds it. One runs on to
  // the next drawn, over any too narrow to be, so every step is upright.
  const xs = drawn.flatMap((z, n) => [z.from, (drawn[n + 1]?.from ?? z.to) - 0.01]);
  const rates = drawn.flatMap((z) => [z.rate, z.rate]);
  const part = (n: number): RateZone => drawn[Math.floor(n / 2)]!;
  const shown = PART_LABELS.filter(([key]) => zones.some((z) => Math.abs(z.parts[key]) >= 0.0005));
  // What is taken once between the row before and this one.
  const stepInto = (n: number) => steps.filter((s) => s.at <= zones[n]!.from && s.at >= (zones[n - 1]?.to ?? 0)).reduce((sum, s) => sum + s.amount, 0);
  const pounds = (v: number) => money(v, { decimals: 0 });
  return (
    <>
      <ChartFrame
        title={axis === 'pay' ? 'Marginal rate, by pay' : 'What a pension contribution saves'}
        subtitle={axis === 'pay' ? 'The share of the next pound of pay that goes in tax, National Insurance, student loan and Child Benefit' : 'The share of the next pound to reach your pension that does not come out of your take-home'}
        actions={
          <Segmented
            size="sm"
            label="What to vary"
            value={axis}
            onChange={setAxis}
            options={[
              { value: 'pay', label: 'By pay' },
              { value: 'pension', label: 'By contribution' },
            ]}
          />
        }
        table={{
          columns: ['From', 'To', axis === 'pay' ? 'Marginal rate' : 'Saved', ...shown.map(([, name]) => name)],
          rows: zones.map((z) => [pounds(z.from), pounds(z.to), pct(z.rate), ...shown.map(([key]) => pct(z.parts[key]))]),
          numeric: Array.from({ length: 3 + shown.length }, (_, n) => n),
        }}
      >
        <PlanChart
          x={xs}
          series={[{ id: 'rate', label: axis === 'pay' ? 'Marginal rate' : 'Saved', color: SERIES[0]!, kind: 'line', values: rates }]}
          xFormat={(v) => `${axis === 'pay' ? 'Pay' : 'Your contribution'} from ${pounds(zoneAt(drawn, v)?.from ?? v)}`}
          xTick={(v) => compact(v)}
          yFormat={(v) => rateText(v)}
          yTick={(v) => pct(v, 0)}
          marker={{ x: Math.min(at, end), label: axis === 'pay' ? 'Your pay' : 'Yours now' }}
          detail={(n) => (
            <div className="mt-1 border-t border-line pt-1 text-xs text-ink-3">
              {shown.map(([key, name]) => (Math.abs(part(n).parts[key]) >= 0.0005 ? <div key={key} className="flex justify-between gap-4"><span>{name}</span><span className="tabular-nums">{rateText(part(n).parts[key])}</span></div> : null))}
              {part(n).taper && <div className="mt-0.5">The personal allowance is being withdrawn here.</div>}
            </div>
          )}
          ariaLabel={axis === 'pay' ? 'Marginal rate by pay' : 'Relief by pension contribution'}
        />
        {steps.length > 0 && (
          <div className="mt-3 text-[13px] text-ink-2">
            Once, and not in the rate:
            <ul className="mt-1 max-w-[70ch] list-disc space-y-0.5 pl-4">
              {steps.map((s) => {
                const saves = axis === 'pay' ? s.amount < 0 : s.amount > 0;
                return (
                  <li key={`${s.part}-${s.at}`}>
                    <Money value={Math.abs(s.amount)} decimals={0} /> {saves ? 'saved' : 'more taken'} as {axis === 'pay' ? 'pay' : 'your contribution'} passes <Money value={s.at} decimals={0} />: {stepReason(s, saves)}.
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </ChartFrame>
      {axis === 'pay' && inputs.pay > 0 && (
        <Card title="Where the rate changes" description="Each stretch of pay with one rate, on top of your other income" padded={false}>
          <TableScroll label="Where the rate changes">
            <table className={tableClasses.table} aria-label="Marginal rate by stretch of pay">
              <thead>
                <tr>
                  <th scope="col" className={tableClasses.th}>Pay from</th>
                  <th scope="col" className={cn(tableClasses.th, 'text-right')}>To</th>
                  <th scope="col" className={cn(tableClasses.th, 'text-right')}>Marginal rate</th>
                  {shown.map(([key, name]) => (
                    <th key={key} scope="col" className={cn(tableClasses.th, 'text-right')}>{name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {zones.map((z, n) => {
                  const here = at >= z.from && at < z.to;
                  const step = stepInto(n);
                  return (
                    <tr key={z.from} className={here ? 'bg-accent-soft' : ''} aria-current={here ? 'true' : undefined}>
                      <td className={cn(tableClasses.td, 'whitespace-nowrap tabular-nums')}>
                        <Money value={z.from} decimals={0} />
                        {here && <span className="ml-2 text-xs text-ink-3">you are here</span>}
                        {step > 0 && <div className="text-xs text-ink-3">and <Money value={step} decimals={0} /> once, to reach it</div>}
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num)}><Money value={z.to} decimals={0} /></td>
                      <td className={cn(tableClasses.td, tableClasses.num, 'font-semibold')}>
                        <Rate value={z.rate} mine />
                        {z.taper && <div className="text-xs font-normal text-ink-3">allowance withdrawn</div>}
                      </td>
                      {shown.map(([key]) => (
                        <td key={key} className={cn(tableClasses.td, tableClasses.num, 'text-ink-2')}>{Math.abs(z.parts[key]) < 0.0005 ? '–' : <Rate value={z.parts[key]} mine />}</td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScroll>
        </Card>
      )}
    </>
  );
}

/** What the tables say is different between two tax years, in a sentence: read from them, so a Budget changes it there. */
function whatChanges(from: number, to: number): string {
  const [a, b] = [taxYearParams(from), taxYearParams(to)];
  const list = (r: { basic: number; higher: number; additional: number }) => `${rateText(r.basic)}, ${rateText(r.higher)} and ${rateText(r.additional)}`;
  const out: string[] = [];
  const same = (x: object, y: object) => JSON.stringify(x) === JSON.stringify(y);
  if (!same(a.savingsTaxRates, b.savingsTaxRates)) out.push(`Interest is taxed at ${list(b.savingsTaxRates)} (${list(a.savingsTaxRates)} before).`);
  if (b.propertyTaxRates && !a.propertyTaxRates) out.push(`Property income has rates of its own, ${list(b.propertyTaxRates)}, outside Scotland.`);
  out.push(same(a.dividendTaxRates, b.dividendTaxRates) ? 'Dividend rates stay as they are.' : `Dividends are taxed at ${list(b.dividendTaxRates)} (${list(a.dividendTaxRates)} before).`);
  if (a.allowanceOrdering !== b.allowanceOrdering) out.push('The personal allowance goes against pay, pensions and profits first, not wherever it saves most.');
  if (a.personalAllowance === b.personalAllowance) out.push(`The personal allowance stays at £${b.personalAllowance.toLocaleString('en-GB')}.`);
  return out.join(' ');
}

export function TaxTab({ inputs, base, seed, onChange }: { inputs: TaxInputs; base: TaxInputs; seed: PlanningSeed; onChange: (next: TaxInputs) => void }) {
  const set = <K extends keyof TaxInputs>(key: K) => (v: TaxInputs[K]) => onChange({ ...inputs, [key]: v });
  const settled = useDeferredValue(inputs);
  // What is said only of some incomes says which yours is, so in privacy mode the page says what it would of anyone's.
  const { privacy } = usePrefs();
  const now = useMemo(() => taxOutcome(inputs), [inputs]);
  const before = useMemo(() => taxOutcome(inTaxYear(base, inputs.taxYear, base)), [base, inputs.taxYear]);
  const years = useMemo(() => compareTaxYears(settled, 2026, 2027, base), [settled, base]);
  const next = useMemo(() => zoneAt(rateSweep(settled, 'pay', Math.max(20_000, settled.pay + 10_000)).zones, settled.pay), [settled]);
  const p = taxYearParams(inputs.taxYear);
  const year = label(inputs.taxYear);
  const ani = now.calc.adjustedNetIncome;
  const gone = p.personalAllowanceTaperThreshold + 2 * p.personalAllowance;
  const inTaper = ani > p.personalAllowanceTaperThreshold && ani < gone;
  const clawback = now.hicbc > 0 && ani < p.hicbc.fullAt;
  const outOfTaper = inTaper ? escapeThreshold(inputs, p.personalAllowanceTaperThreshold, now) : null;
  const outOfClawback = clawback ? escapeThreshold(inputs, p.hicbc.threshold, now) : null;
  const top = inputs.scottish && p.scottishBands ? p.scottishBands.findLast((b) => b.upTo !== null)!.rate : p.incomeTaxRates.higher;
  const pen = now.pension;
  const lines = compareOutcomes(before, now, privacy);
  const caveated: TaxInputs = privacy ? { ...emptyTaxInputs(inputs.taxYear), scottish: true, studentLoan: 'plan2', children: 1 } : inputs;
  const caveats = [...new Set([...yearCaveats(caveated), ...yearCaveats({ ...caveated, taxYear: 2027 })])];
  const against = (change: number) => (Math.round(change) === 0 ? 'as your figures are' : <Delta value={Math.round(change)} label="on your figures" />);
  const earlier = (n: number) => inputs.taxYear - inputs.carryForward.length + n;

  return (
    <>
      <Disclaimer>Tax on the figures you enter, by the year’s rules, as if the whole year were like this. HMRC’s own calculation is the one that counts.</Disclaimer>
      <Workbench
        headline={
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="Take-home a year" value={<Money value={now.takeHome} decimals={0} />} sub={against(now.takeHome - before.takeHome)} />
            <Stat label="With your pension" value={<Money value={now.retained} decimals={0} />} sub={against(now.retained - before.retained)} />
            <Stat label="Marginal rate on your pay" value={<span className="sensitive">{next ? rateText(next.rate) : '–'}</span>} sub={next?.taper && !privacy ? 'personal allowance being withdrawn' : 'of the next pound: tax, NI, loan and Child Benefit'} />
            <Stat label="Pension allowance left" value={<Money value={pen.remaining} decimals={0} />} sub={!privacy && pen.excess > 0 ? 'over it: a charge applies' : !privacy && pen.tapered ? 'after the high-income taper' : 'with what is carried forward'} />
          </div>
        }
        inputs={
          <>
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-medium text-ink-2">Tax year</span>
              <Segmented label="Tax year" value={String(inputs.taxYear)} onChange={(v) => onChange(inTaxYear(inputs, Number(v) as TaxInputs['taxYear'], base))} options={PLANNING_TAX_YEARS.map((y) => ({ value: String(y), label: label(y) }))} className="self-start" />
            </div>
            <FieldGroup title="Income a year">
              <AmountField label="Pay, before pension contributions" value={inputs.pay} onValue={set('pay')} max={MAX_AMOUNT} step={1_000} slider />
              <AmountField label="Interest" value={inputs.interest} onValue={set('interest')} max={MAX_AMOUNT} hint="Outside ISAs" />
              <AmountField label="UK dividends" value={inputs.ukDividends} onValue={set('ukDividends')} max={MAX_AMOUNT} hint="Outside ISAs" />
              <AmountField label="Rent, less its costs" value={inputs.property} onValue={set('property')} max={MAX_AMOUNT} hint="Not mortgage interest: its relief is not worked out here" />
            </FieldGroup>
            <FieldGroup title="Pension contributions a year">
              <AmountField label="Yours, as it reaches the pension" value={inputs.pension} onValue={set('pension')} max={MAX_AMOUNT} step={500} slider hint={now.pensionLimited && !privacy ? 'More than your pay: only your pay is counted' : undefined} />
              <ChoiceField label="How yours is paid" value={inputs.pensionMethod} onValue={set('pensionMethod')} options={PENSION_METHODS.map((m) => ({ value: m, label: METHOD_LABELS[m] }))} />
              <AmountField label="Your employer’s" value={inputs.employerPension} onValue={set('employerPension')} max={MAX_AMOUNT} />
            </FieldGroup>
            <FieldGroup title="You and your family">
              <AmountField label="Children you get Child Benefit for" value={inputs.children} onValue={set('children')} max={12} step={1} unit="age" whole hint="If yours is the higher income" />
              <ChoiceField label="Student loan" value={inputs.studentLoan} onValue={set('studentLoan')} options={STUDENT_LOAN_CHOICES.map((m) => ({ value: m, label: LOAN_LABELS[m] }))} />
              <Switch checked={inputs.postgraduateLoan} onChange={set('postgraduateLoan')} label="Postgraduate Loan" />
              <Switch checked={inputs.scottish} onChange={set('scottish')} label="Scottish taxpayer" />
            </FieldGroup>
            <FieldGroup title="More income and gifts" folded>
              <AmountField label="Self-employment profit" value={inputs.selfEmployment} onValue={set('selfEmployment')} max={MAX_AMOUNT} />
              <AmountField label="Foreign dividends" value={inputs.foreignDividends} onValue={set('foreignDividends')} max={MAX_AMOUNT} hint="Before foreign tax" />
              <AmountField label="Foreign tax taken off them" value={inputs.foreignTax} onValue={set('foreignTax')} max={MAX_AMOUNT} hint="All of it, as it was not paid to you" />
              <AmountField label="What of it the UK credits" value={inputs.foreignTaxCredit ?? inputs.foreignTax} onValue={set('foreignTaxCredit')} max={MAX_AMOUNT} hint={!privacy && (inputs.foreignTaxCredit ?? 0) > inputs.foreignTax ? 'More than was taken off: only that much is counted' : 'At most the treaty rate, 15% for most: the rest is reclaimed abroad'} />
              <AmountField label="Pensions you receive" value={inputs.pensionIncome} onValue={set('pensionIncome')} max={MAX_AMOUNT} hint="State, workplace and private: the taxable part" />
              <AmountField label="Other income" value={inputs.other} onValue={set('other')} max={MAX_AMOUNT} hint="Taxable, and not pay, a pension or anything above" />
              <AmountField label="Gift Aid donations" value={inputs.giftAid} onValue={set('giftAid')} max={MAX_AMOUNT} hint="What you give" />
            </FieldGroup>
            <FieldGroup title="Pension allowance carried forward" folded>
              {inputs.carryForward.map((v, n) => (
                <AmountField key={n} label={`Unused from ${label(earlier(n))}`} hint={carryKnown(base, earlier(n)) ? undefined : 'Not worked out here: enter it if you know it'} value={v} onValue={(x) => set('carryForward')(inputs.carryForward.map((c, k) => (k === n ? x : c)))} max={MAX_AMOUNT} />
              ))}
              <Switch checked={inputs.flexiblyAccessed} onChange={set('flexiblyAccessed')} label="Flexible income already taken from a pension" />
            </FieldGroup>
          </>
        }
      >
        {privacy && (
          <Callout tone="neutral" title="Your marginal rates are hidden">
            Where your rate changes, what a contribution saves, and which allowances and charges apply to you would say roughly what you earn. Turn privacy mode off to see them.
          </Callout>
        )}
        {inTaper && !privacy && (
          <Callout tone="warn" title={<>You are in the <PublicFigure>£{p.personalAllowanceTaperThreshold.toLocaleString('en-GB')} to £{gone.toLocaleString('en-GB')}</PublicFigure> trap</>}>
            Every pound over it takes half a pound off your personal allowance, so income tax on it is <Rate value={top * 1.5} />, not <Rate value={top} />. You have <Money value={now.personalAllowance} decimals={0} /> of the allowance left.
            {outOfTaper && (
              <>
                {' '}
                Paying <Money value={outOfTaper.contribution} decimals={0} /> more into your pension would bring you out of it, for <Money value={outOfTaper.cost} decimals={0} /> less take-home
                {inputs.pension + outOfTaper.contribution + inputs.employerPension > pen.allowance + pen.carriedIn ? ', though it is more than your pension allowance takes' : ''}.
              </>
            )}
          </Callout>
        )}
        {clawback && !privacy && (
          <Callout tone="warn" title="Child Benefit is being taken back">
            Between <PublicFigure>£{p.hicbc.threshold.toLocaleString('en-GB')} and £{p.hicbc.fullAt.toLocaleString('en-GB')}</PublicFigure> of income, 1% of it goes for each <PublicFigure>£{(p.hicbc.fullAt - p.hicbc.threshold) / 100}</PublicFigure>. You keep <Money value={now.childBenefit - now.hicbc} decimals={0} /> of <Money value={now.childBenefit} decimals={0} />.
            {outOfClawback && (
              <>
                {' '}
                Paying <Money value={outOfClawback.contribution} decimals={0} /> more into your pension would keep all of it, for <Money value={outOfClawback.cost} decimals={0} /> less take-home.
              </>
            )}
          </Callout>
        )}
        {pen.excess > 0 && !privacy && (
          <Callout tone="warn" title="More than your pension allowance">
            <Money value={pen.excess} decimals={0} /> of what goes in is over this year’s allowance and all that is carried forward, so a charge of <Money value={pen.charge} decimals={0} /> would be due on it.
          </Callout>
        )}

        {!privacy && <MarginalCurve inputs={settled} />}

        <Card title={`Your figures and this scenario, ${year}`} description="Income tax by what it is on, and everything else taken" padded={false}>
          <CompareTable lines={lines} from="Your figures" to="Scenario" caption="Your figures and this scenario" />
        </Card>

        <Card title={`The same income in ${label(2026)} and ${label(2027)}`} description={<PrivateText rules>{whatChanges(2026, 2027)}</PrivateText>} padded={false}>
          <CompareTable lines={privacy ? compareOutcomes(years.from, years.to, true) : years.lines} from={label(2026)} to={label(2027)} caption={`The same income in ${label(2026)} and ${label(2027)}`} />
          {caveats.length > 0 && <p className="max-w-[75ch] px-5 py-3 text-xs text-ink-3"><PrivateText rules>{caveats.join(' ')}</PrivateText></p>}
        </Card>

        <Card title={`Pension allowance, ${year}`}>
          <dl className="grid gap-x-8 gap-y-2 text-[13px] sm:grid-cols-2">
            {(
              [
                ['Paid in, yours and your employer’s', <Money key="v" value={pen.paidIn} decimals={0} />],
                [privacy ? 'The year’s allowance' : inputs.flexiblyAccessed ? 'Money purchase allowance' : pen.tapered ? 'The year’s allowance, tapered' : 'The year’s allowance', <Money key="v" value={pen.allowance} decimals={0} />],
                ['Carried forward, and used', <span key="v"><Money value={pen.carriedIn} decimals={0} /> <span className="text-ink-3">/</span> <Money value={pen.carriedUsed} decimals={0} /></span>],
                ['Still free', <Money key="v" value={pen.remaining} decimals={0} />],
                [<>Threshold income (taper over <Threshold value={p.pensionTaperThresholdIncome} />)</>, <Money key="v" value={pen.thresholdIncome} decimals={0} />],
                [<>Adjusted income (taper over <Threshold value={p.pensionTaperAdjustedIncome} />)</>, <Money key="v" value={pen.adjustedIncome} decimals={0} />],
              ] as const
            ).map(([k, v], n) => (
              <div key={n} className="flex items-baseline justify-between gap-3 border-b border-line pb-1.5">
                <dt className="text-ink-2">{k}</dt>
                <dd className="shrink-0 font-medium text-ink">{v}</dd>
              </div>
            ))}
          </dl>
        </Card>
        <StartedFrom seed={seed} />
      </Workbench>
    </>
  );
}
