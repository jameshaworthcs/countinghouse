// A tax year's gains as a whole: the headline figures, the tax worked out step by step (2024/25 in two parts, as its
// rates changed on 30 October 2024), the boxes they go in on SA108, and what is left of this year's exempt amount.

import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { CgtLossView, CgtResponse } from '../../../shared/api';
import { addDays, formatDate } from '../../../shared/dates';
import { parseTaxYear, taxYearParams } from '../../../shared/uk';
import { cn, money, plural } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { PublicFigure } from '../Private';
import { Card, Money, Stat, TableScroll, tableClasses } from '../ui';
import { actionsFor } from './actions';
import type { Draft } from './kinds';
import { CgtText, codeOf, Day, Share, TaxRate, Units } from './text';

const { th, td, num } = tableClasses;
const pounds = (v: number) => money(v, { decimals: 0 });
/** A limit of the tax tables: anyone could look it up. */
export const Limit = ({ value }: { value: number }) => <PublicFigure className="whitespace-nowrap tabular-nums">{pounds(value)}</PublicFigure>;

const BASIS: Record<NonNullable<CgtResponse['tax']>['basis'], string> = {
  return: 'By the income on your return',
  documents: 'By the income in your documents',
  estimate: 'By an estimate of your income',
  minimum: 'By the least your income can be: it may be more',
};

/**
 * What a year's totals lack: `unknown`, a sale whose gain is not worked out, among the disposals or one that does not
 * say what was sold; `check`, something they rest on is still to settle (a sale may be missing, days have no records).
 */
export function gapOf(v: Pick<CgtResponse, 'complete' | 'disposals' | 'problems'>): 'unknown' | 'check' | null {
  if (v.disposals.some((d) => d.incomplete) || v.problems.some((p) => p.effect === 'unknown')) return 'unknown';
  return v.complete ? null : 'check';
}

/** Beside each total it touches, not only the first: each is read alone. */
function Caveat({ gap }: { gap: 'unknown' | 'check' | null }) {
  if (!gap) return null;
  return (
    <span className="flex items-start gap-1 font-medium text-warn-ink">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      {gap === 'unknown' ? 'Leaves out sales not worked out' : 'May change: checks to settle'}
    </span>
  );
}

export function Headlines({ v }: { v: CgtResponse }) {
  const s = v.summary;
  const gap = gapOf(v);
  const box = (no: string) => (v.boxes.find((b) => b.box === no)?.check ? 'check' : null);
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
      <Stat
        label="Net gain or loss"
        value={<Money value={s.net} />}
        sub={
          <>
            <Caveat gap={gap} />
            <span>
              <Money value={s.gains} /> of gains, <Money value={s.losses} /> of losses
            </span>
          </>
        }
      />
      <Stat label="Annual exempt amount" value={<Limit value={v.rules.annualExemptAmount} />} sub={<span><Money value={s.exemptAmountUsed} /> used</span>} />
      <Stat label="Taxable gain" value={<Money value={s.taxable} />} sub={<><Caveat gap={gap} />{s.lossesBroughtForward ? <span><Money value={s.lossesUsed} /> of earlier losses used</span> : 'After the exempt amount'}</>} />
      <Stat label="Estimated Capital Gains Tax" value={v.tax ? <Money value={v.tax.amount} /> : '—'} sub={v.tax ? <><Caveat gap={gap} />{BASIS[v.tax.basis]}</> : 'Not worked out before 2016/17'} />
      <Stat label="Disposals" value={<span className="sensitive">{s.disposals}</span>} sub={<><Caveat gap={box('23')} />One for each share and day</>} />
      <Stat label="Gross proceeds" value={<Money value={s.grossProceeds} />} sub={<><Caveat gap={box('24')} /><span>Reported over <Limit value={v.rules.reportingProceeds} /></span></>} />
    </div>
  );
}

function Step({ label, amount, rate, tax, strong }: { label: ReactNode; amount?: number; rate?: number; tax?: number; strong?: boolean }) {
  return (
    <tr className={cn(strong ? 'font-semibold text-ink' : 'text-ink-2')}>
      <th scope="row" className={cn('py-1.5 pr-3 text-left', strong ? 'font-semibold' : 'font-normal')}>{label}</th>
      <td className="py-1.5 pr-3 text-right tabular-nums">{amount !== undefined && <Money value={amount} />}</td>
      <td className="py-1.5 pr-3 text-right tabular-nums">{rate !== undefined && <TaxRate value={rate} />}</td>
      <td className="py-1.5 text-right tabular-nums">{tax !== undefined && <Money value={tax} />}</td>
    </tr>
  );
}

function Losses({ title, list }: { title: string; list: CgtLossView[] }) {
  if (!list.length) return null;
  return (
    <div className="min-w-0">
      <div className="font-medium text-ink-2">{title}</div>
      <ul className="mt-1 flex flex-col gap-1">
        {list.map((l) => (
          <li key={`${l.taxYear}-${l.basis}`} className="flex justify-between gap-3 text-ink-2">
            <span className="min-w-0">
              {l.taxYear} <span className="text-ink-3">{l.basis === 'stated' ? 'the loss you gave' : 'from your records'}</span>
            </span>
            <Money value={l.amount} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The tax, step by step. A year with two sets of rates has a part for each. */
export function TaxWorking({ v }: { v: CgtResponse }) {
  const { summary: s, tax } = v;
  const gap = gapOf(v);
  const parted = (tax?.periods.length ?? 0) > 1;
  return (
    <Card title="How the tax is worked out" description="This year’s losses come off first, then the exempt amount, then losses from earlier years." className="min-w-0">
      <TableScroll label="How the tax is worked out">
        <table className="w-full text-[13px]" aria-label="How the tax is worked out">
          <thead className="text-xs text-ink-3">
            <tr>
              <th scope="col" className="pb-1 text-left font-medium">Step</th>
              <th scope="col" className="pr-3 pb-1 text-right font-medium">Amount</th>
              <th scope="col" className="pr-3 pb-1 text-right font-medium">Rate</th>
              <th scope="col" className="pb-1 text-right font-medium">Tax</th>
            </tr>
          </thead>
          <tbody>
            <Step label="Gains" amount={s.gains} />
            <Step label="Less losses this year" amount={-s.losses || 0} />
            <Step label="Less the annual exempt amount" amount={-s.exemptAmountUsed || 0} />
            {s.lossesBroughtForward > 0 && <Step label="Less losses from earlier years" amount={-s.lossesUsed || 0} />}
            <Step label="Taxable gain" amount={s.taxable} strong />
            {tax?.periods.flatMap((p) => [
              ...(parted
                ? [
                    <tr key={p.from}>
                      <th scope="colgroup" colSpan={4} className="border-t border-line pt-2.5 pb-0.5 text-left text-[13px] font-medium text-ink">
                        <PublicFigure>{p.from === v.taxYear.start ? `Sold before ${formatDate(addDays(p.to, 1))}` : `Sold from ${formatDate(p.from)}`}</PublicFigure>
                      </th>
                    </tr>,
                    <Step key={`${p.from}-gains`} label="Taxable gain in this part" amount={p.taxable} />,
                  ]
                : []),
              <Step key={`${p.from}-lower`} label="Within the basic rate band" amount={p.atLower} rate={p.lower} />,
              <Step key={`${p.from}-higher`} label="Above it" amount={p.atHigher} rate={p.higher} {...(parted ? { tax: p.tax } : {})} />,
            ])}
            {tax && <Step label="Estimated Capital Gains Tax" tax={tax.amount} strong />}
          </tbody>
        </table>
      </TableScroll>
      <div className="mt-3 flex flex-col gap-2 border-t border-line pt-3 text-xs text-ink-3">
        {gap && (
          <p className="flex max-w-[65ch] items-start gap-1.5 font-medium text-warn-ink">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {gap === 'unknown' ? 'Some sales are not worked out, so this is not the whole year’s gains or tax. Settle the checks above.' : 'Something these figures rest on is still to settle, so they may change. See the checks above.'}
          </p>
        )}
        {tax && (
          <p className="max-w-[65ch]">
            Your income leaves <Money value={tax.basicBandLeft} /> of the basic rate band for gains. {BASIS[tax.basis]}.
          </p>
        )}
        {tax?.adjustment !== undefined && (
          <p className="max-w-[65ch]">
            HMRC’s calculation for {v.taxYear.label} uses only the rates from before <PublicFigure>30 October 2024</PublicFigure>. The difference, <Money value={tax.adjustment} />, goes in SA108 box 51. The exempt amount, losses and unused band are set where they save the most tax.
          </p>
        )}
      </div>
      {(v.losses.broughtForward.length > 0 || v.losses.carriedForward.length > 0) && (
        <div className="mt-3 grid gap-4 border-t border-line pt-3 text-[13px] sm:grid-cols-2">
          <Losses title="Losses brought into the year" list={v.losses.broughtForward} />
          <Losses title="Losses left for later years" list={v.losses.carriedForward} />
        </div>
      )}
    </Card>
  );
}

/** SA108's boxes from these records, before any figure of yours on the return itself. */
export function ReturnBoxes({ v }: { v: CgtResponse }) {
  const { reporting: r } = v;
  const over = r.proceedsOverLimit && r.gainsOverExemptAmount ? 'Both are over.' : r.proceedsOverLimit ? 'Proceeds are over.' : r.gainsOverExemptAmount ? 'Gains are over.' : 'Neither is over so far.';
  return (
    <Card title="For your return: SA108" description="To the penny, from your records. The return rounds them to whole pounds, as its form says." padded={false} className="min-w-0">
      <ul className="divide-y divide-line border-t border-line text-[13px]">
        {v.boxes.map((b) => (
          <li key={b.box} className="grid grid-cols-[2rem_minmax(0,1fr)_auto] items-baseline gap-x-3 px-5 py-2">
            <span className="font-semibold text-ink-2 tabular-nums">{b.box}</span>
            <span className="min-w-0 text-ink">
              {b.label}
              {b.check && (
                <span className="ml-1.5 inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap text-warn-ink">
                  <TriangleAlert className="size-3.5 shrink-0 self-center" aria-hidden /> Check
                </span>
              )}
            </span>
            <span className="text-right font-medium text-ink tabular-nums">{b.value === null ? '—' : b.box === '23' ? <span className="sensitive">{b.value}</span> : <Money value={b.value} />}</span>
          </li>
        ))}
      </ul>
      <div className="border-t border-line px-5 py-3 text-xs text-ink-3">
        <p className="max-w-[65ch]">
          A return must have these when proceeds are over <Limit value={v.rules.reportingProceeds} />, gains before losses are over <Limit value={v.rules.annualExemptAmount} />, or you claim a loss. <span className="sensitive">{over}</span>
        </p>
        <Link to={`/tax/self-assessment?year=${encodeURIComponent(v.taxYear.label)}`} className="no-print mt-1.5 inline-block font-medium text-accent hover:underline">
          Your {v.taxYear.label} return
        </Link>
      </div>
    </Card>
  );
}

function Amount({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-3">{label}</dt>
      <dd className="mt-0.5 text-base font-semibold text-ink tabular-nums">{children}</dd>
    </div>
  );
}

/** Each holding against what is left of this year's exempt amount: what could be sold inside it, and the losses that would count. */
export function Headroom({ v, onAdd }: { v: CgtResponse; onAdd: (d: Draft) => void }) {
  const h = v.headroom;
  /** The opening holding that settles what leaves a share out, as the same check above would start it: the whole of it after a merger. */
  const opening = (x: (typeof h.left)[number]): Draft => {
    const p = v.pools.find((y) => y.key === x.key)?.problems.find((y) => y.text === x.reason);
    return (p ? actionsFor(p, v, []) : []).flatMap((a) => ('add' in a && a.add.kind === 'opening_pool' ? [a.add] : []))[0] ?? { kind: 'opening_pool', share: x.key };
  };
  const known = h.remaining !== null;
  // With nothing to sell inside it, no line says what that would raise; in privacy mode every row has one, as a missing one would tell.
  const { privacy } = usePrefs();
  const recent = h.holdings.flatMap((x) => (x.repurchaseWindow ? [{ ...x.repurchaseWindow, key: x.key, name: x.name }] : []));
  const label = `Holdings against the ${h.taxYear} exempt amount`;
  // This year's, whichever year is on the page.
  const exempt = taxYearParams(parseTaxYear(h.taxYear)!).cgtAnnualExemptAmount;
  return (
    <Card title={`Bed and ISA and loss headroom, ${h.taxYear}`} description={h.notAdvice} padded={false}>
      <div className="border-t border-line px-5 py-4">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
          <Amount label="Net gains so far">{h.netGains === null ? <span className="font-normal text-ink-3">Not known</span> : <Money value={h.netGains} />}</Amount>
          <Amount label="Exempt amount"><Limit value={exempt} /></Amount>
          <Amount label="Exempt amount left">{h.remaining === null ? <span className="font-normal text-ink-3">Not known</span> : <Money value={h.remaining} />}</Amount>
        </dl>
        {!known && <p className="mt-3 max-w-[75ch] text-[13px] text-ink-2">Some of this year’s gains are not worked out or are to check, so nothing here rests on them. Settle the checks for {h.taxYear} first.</p>}
        {h.check && (
          <div className="mt-3 flex max-w-[80ch] gap-2 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-ink-2">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn-ink" aria-hidden />
            <p className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-medium text-ink">What is left rests on this.</span> <CgtText>{h.check}</CgtText>
            </p>
          </div>
        )}
        <p className="mt-3 max-w-[75ch] text-xs text-ink-3">
          Shares sold and bought back in an ISA (“Bed and ISA”) or a pension are not matched with the sale, so its gain or loss stands. Bought back in a taxable account within <PublicFigure>30 days</PublicFigure>, they are.
        </p>
      </div>
      {h.holdings.length > 0 && (
        <TableScroll label={label} className="border-t border-line">
          <table className={tableClasses.table} aria-label={label}>
            <thead>
              <tr>
                <th scope="col" className={th}>Share or fund</th>
                <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Value</th>
                <th scope="col" className={cn(th, 'text-right')}>Gain or loss if sold</th>
                <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Could sell inside it</th>
                <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Loss to harvest</th>
                <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Offsets gains now</th>
              </tr>
            </thead>
            <tbody>
              {h.holdings.map((x) => (
                <tr key={x.key}>
                  <th scope="row" className={cn(td, 'min-w-0 text-left align-top font-normal sm:min-w-40')}>
                    <Share name={x.name} code={x.isin ?? codeOf(x.key)} />
                    <div className="mt-1 space-y-0.5 text-xs text-ink-3 sm:hidden">
                      <div>
                        Value <Money value={x.value} /> ({x.valueFrom === 'prices' ? 'price' : 'holdings'} of <Day date={x.valuedOn} />)
                      </div>
                      {known && (privacy || x.withinExemptAmount.units > 0) && (
                        <div>
                          Could sell <Units value={x.withinExemptAmount.units} unit /> (<Money value={x.withinExemptAmount.value} />)
                        </div>
                      )}
                      {x.harvestableLoss > 0 && (
                        <div>
                          Loss to harvest <Money value={x.harvestableLoss} />
                          {known && <> · offsets <Money value={x.usefulLoss} /></>}
                        </div>
                      )}
                    </div>
                  </th>
                  <td className={cn(td, num, 'hidden align-top sm:table-cell')}>
                    <Money value={x.value} />
                    <span className="block text-xs text-ink-3">{x.valueFrom === 'prices' ? 'price' : 'holdings'} of <Day date={x.valuedOn} /></span>
                  </td>
                  <td className={cn(td, num, 'align-top')}><Money value={x.unrealisedGain} /></td>
                  <td className={cn(td, num, 'hidden align-top sm:table-cell')}>
                    {known ? (
                      <>
                        <Units value={x.withinExemptAmount.units} unit />
                        {(privacy || x.withinExemptAmount.units > 0) && <span className="block text-xs text-ink-3"><Money value={x.withinExemptAmount.value} />, gaining <Money value={x.withinExemptAmount.gain} /></span>}
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className={cn(td, num, 'hidden align-top sm:table-cell')}><Money value={x.harvestableLoss} /></td>
                  <td className={cn(td, num, 'hidden align-top sm:table-cell')}>{known ? <Money value={x.usefulLoss} /> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {recent.length > 0 && (
        <div className="border-t border-line px-5 py-4 text-[13px]">
          <div className="font-medium text-ink">
            Sold in the last <PublicFigure>30 days</PublicFigure>
          </div>
          <ul className="mt-1.5 flex flex-col gap-1 text-ink-2">
            {recent.map((x) => (
              <li key={x.key} className="max-w-[75ch]">
                <span className="font-medium text-ink">{x.name}</span>: <Units value={x.units} unit />, the last on <Day date={x.soldOn} />. Bought back in a taxable account by <Day date={x.until} />, they are matched with that sale.
              </li>
            ))}
          </ul>
        </div>
      )}
      {h.left.length > 0 && (
        <div className="border-t border-line px-5 py-4 text-[13px]">
          <div className="font-medium text-ink">{plural(h.left.length, 'holding')} left out</div>
          <ul className="mt-1.5 flex flex-col gap-2">
            {h.left.map((x) => (
              <li key={x.key} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <span className="min-w-0 max-w-[75ch] flex-[1_1_18rem] [overflow-wrap:anywhere] text-ink-2">
                  <span className="font-medium text-ink">{x.name}</span>: <CgtText>{x.reason}</CgtText>
                </span>
                {/opening holding/.test(x.reason) && (
                  <button type="button" onClick={() => onAdd(opening(x))} className="no-print font-medium text-accent hover:underline">
                    Add opening holding
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
