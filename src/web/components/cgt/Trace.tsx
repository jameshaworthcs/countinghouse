// Two tables whose rows open to show where their figures came from: each disposal with the shares it was matched
// with (HS284), and each section 104 pool with what went in and out of it.

import { ChevronDown, ChevronRight, CircleAlert, TriangleAlert } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { CgtDisposalView, CgtLegView, CgtPoolView, CgtProblemView, CgtTradeView } from '../../../shared/api';
import { cn, plural } from '../../lib/format';
import { Button, Money, TableScroll, tableClasses } from '../ui';
import { codeOf, CgtText, Day, FxRate, PerUnit, Share, Units } from './text';

const { th, td, num } = tableClasses;
/** Rows drawn before the rest are asked for: a busy year has hundreds of sales. */
const ROWS = 50;

/**
 * A row that opens. What opens is as wide as the table's window and stays put while the table scrolls sideways
 * under it, so on a phone it is read without scrolling.
 */
function OpenRow({ name, code, span, cells, children, label }: { name: string; code?: string | undefined; span: number; cells: ReactNode; children: ReactNode; label?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <>
      <tr className={open ? '[&>*]:border-b-0' : undefined}>
        <th scope="row" className={cn(td, 'min-w-0 text-left font-normal sm:min-w-40')}>
          <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((v) => !v)} className="flex w-full items-start gap-1.5 rounded text-left hover:text-accent">
            <Icon className="mt-0.5 size-3.5 shrink-0 text-ink-3" aria-hidden />
            <Share name={name} code={code} />
          </button>
          {label && <div className="mt-0.5 ml-5">{label}</div>}
        </th>
        {cells}
      </tr>
      {open && (
        <tr id={id}>
          <td colSpan={span} className="border-b border-line bg-panel-2 py-4">
            <div className="sticky left-5 w-[calc(100cqw-40px)]">{children}</div>
          </td>
        </tr>
      )}
    </>
  );
}

/** One line of a breakdown: words, then its figures under the same heads on every line. On a phone each figure has its head beside it. */
export function Line({ heads, figures, children, className }: { heads: string[]; figures: ReactNode[]; children: ReactNode; className?: string }) {
  return (
    <li className={cn('grid grid-cols-2 gap-x-4 gap-y-1 py-2.5 sm:grid-cols-[minmax(0,1fr)_repeat(4,6.75rem)]', className)}>
      <div className="col-span-2 min-w-0 sm:col-span-1">{children}</div>
      {heads.map((head, i) => (
        <div key={head} className="flex justify-between gap-2 text-ink tabular-nums sm:block sm:text-right">
          <span className="text-xs text-ink-3 sm:sr-only">{head}</span>
          <span>{figures[i]}</span>
        </div>
      ))}
    </li>
  );
}

export function Breakdown({ first, heads, children }: { first: string; heads: string[]; children: ReactNode }) {
  return (
    <div className="text-[13px]">
      <div aria-hidden className="hidden grid-cols-[minmax(0,1fr)_repeat(4,6.75rem)] gap-x-4 border-b border-line pb-1.5 text-xs font-medium text-ink-3 sm:grid">
        <span>{first}</span>
        {heads.map((h) => (
          <span key={h} className="text-right">
            {h}
          </span>
        ))}
      </div>
      <ul className="divide-y divide-line">{children}</ul>
    </div>
  );
}

const Unknown = () => <span className="whitespace-nowrap text-ink-3">Not known</span>;
export const orUnknown = (v: number | null) => (v === null ? <Unknown /> : <Money value={v} />);

const YOURS: Record<NonNullable<CgtTradeView['record']> | 'sale', string> = {
  sale: 'A sale you gave',
  return_of_capital: 'Capital paid back, as you gave it',
  share_exchange: 'Money from a takeover, as you gave it',
  spouse_transfer_in: 'From your spouse or civil partner, at what they cost your partner',
};

/** A recorded trade in a line: where, when, how many, for what, with its charges and its exchange rate. */
function TradeLine({ t }: { t: CgtTradeView }) {
  const where = t.yours ? YOURS[t.record ?? 'sale'] : (t.accountName ?? 'An account');
  const charge = (label: string, v: number | null) => (v === null ? `, ${label} not known` : v > 0 && <>, {label} <Money value={v} /></>);
  return (
    <li className="[overflow-wrap:anywhere]">
      {t.accountId ? (
        <Link to={`/transactions?accounts=${t.accountId}&period=custom&from=${t.date}&to=${t.date}`} className="text-ink-2 underline decoration-line-strong underline-offset-2 hover:decoration-current">
          {where}
        </Link>
      ) : (
        where
      )}
      , <Day date={t.date} />: {t.units > 0 && <><Units value={t.units} unit /> for </>}{t.gross === null ? 'an amount not known' : <Money value={t.gross} />}
      {charge('fees', t.fees)}
      {charge('stamp duty', t.stampDuty)}
      {t.fx.source !== 'pounds' && <>; <FxRate fx={t.fx} /></>}
    </li>
  );
}

export const RULES: Record<CgtLegView['rule'], { label: string; what: string }> = {
  'same-day': { label: 'Same day', what: 'Bought the day they were sold' },
  'thirty-day': { label: '30-day rule', what: 'Bought back in the 30 days after (“bed and breakfast”)' },
  'section-104': { label: 'Section 104 pool', what: 'The rest, at the pool’s average cost' },
  stated: { label: 'Cost you gave', what: 'At what you said they cost, not the pool’s' },
};
const LEG_HEADS = ['Units', 'Proceeds, net', 'Cost', 'Gain or loss'];

/** What a gain or a pool rests on that is wrong, beside its own working. */
export function Problems({ list }: { list: CgtProblemView[] }) {
  if (!list.length) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {list.map((p) => {
        const Icon = p.effect === 'unknown' ? CircleAlert : TriangleAlert;
        return (
          <li key={`${p.code}|${p.text}`} className="flex max-w-[75ch] gap-2 text-ink-2">
            <Icon className={cn('mt-0.5 size-3.5 shrink-0', p.effect === 'unknown' ? 'text-bad-ink' : 'text-warn-ink')} aria-hidden />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <CgtText>{p.text}</CgtText>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** How one disposal was matched, in the order the law sets, with the trades behind each part. */
export function Matching({ d }: { d: CgtDisposalView }) {
  const abroad = [...d.sales, ...d.legs.flatMap((l) => l.trades ?? [])].some((t) => t.fx.source !== 'pounds');
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <Problems list={d.problems} />
      <Breakdown first="Matched with" heads={LEG_HEADS}>
        {d.legs.map((l, i) => (
          <Line key={i} heads={LEG_HEADS} figures={[<Units value={l.units} />, orUnknown(l.proceeds), orUnknown(l.allowableCost), orUnknown(l.gain)]}>
            <div className="font-medium text-ink">{RULES[l.rule].label}</div>
            <div className="text-xs text-ink-3">
              {d.cash ? 'The part of the pool’s cost that goes with the money' : RULES[l.rule].what}
              {l.pool && <>: <Units value={l.pool.units} unit /> held{l.pool.allowableCost === null ? ', at a cost not known' : <> for <Money value={l.pool.allowableCost} />, <PerUnit cost={l.pool.allowableCost} units={l.pool.units} /> each</>}</>}
              {l.acquiredOn && l.acquiredUnits !== undefined && l.acquiredUnits !== l.units && <>: <Units value={l.acquiredUnits} unit /> as they were counted then</>}
            </div>
            {l.trades && l.trades.length > 0 && (
              <ul className="mt-1 text-xs text-ink-3">
                {l.trades.map((t) => (
                  <TradeLine key={t.id} t={t} />
                ))}
              </ul>
            )}
          </Line>
        ))}
        {d.missingCostUnits > 0 && (
          <Line heads={LEG_HEADS} figures={[<Units value={d.missingCostUnits} />, '—', <Unknown />, <Unknown />]}>
            <div className="font-medium text-ink">No purchase found</div>
            <div className="text-xs text-ink-3">Their cost is not known, and is never taken to be nothing</div>
          </Line>
        )}
      </Breakdown>
      <div className="text-xs text-ink-3">
        <div className="font-medium text-ink-2">{d.cash ? 'What came, with no share sold' : d.sales.length === 1 ? 'The sale' : 'The sales that day, taken as one'}</div>
        <ul>
          {d.sales.map((t) => (
            <TradeLine key={t.id} t={t} />
          ))}
        </ul>
        {abroad && <p className="mt-1.5">Each purchase and each sale is in pounds at the rate for its own day (CG78310), never the gain converted at the end.</p>}
      </div>
    </div>
  );
}

function RowLimit({ total, all, onAll, what }: { total: number; all: boolean; onAll: () => void; what: string }) {
  if (total <= ROWS || all) return null;
  return (
    <div className="no-print px-5 py-2">
      <Button size="sm" variant="ghost" onClick={onAll}>
        Show all {plural(total, what)}
      </Button>
    </div>
  );
}

export function DisposalsTable({ disposals, label }: { disposals: CgtDisposalView[]; label: string }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <TableScroll label={label} className="@container border-t border-line">
        <table className={tableClasses.table} aria-label={label}>
          <thead>
            <tr>
              <th scope="col" className={th}>Share or fund</th>
              <th scope="col" className={cn(th, 'hidden sm:table-cell')}>Sold on</th>
              <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Units</th>
              <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Proceeds</th>
              <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Allowable cost</th>
              <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Selling fees</th>
              <th scope="col" className={cn(th, 'text-right')}>Gain or loss</th>
            </tr>
          </thead>
          <tbody>
            {(all ? disposals : disposals.slice(0, ROWS)).map((d) => (
              <OpenRow
                key={d.id}
                name={d.name}
                code={d.isin ?? codeOf(d.key)}
                span={7}
                label={
                  <>
                    <div className="text-xs text-ink-3 sm:hidden">
                      <Day date={d.date} /> · {!d.cash && <><Units value={d.units} unit /> · </>}proceeds {orUnknown(d.grossProceeds)}
                    </div>
                    {d.cash && <div className="text-xs text-ink-3">{d.cash === 'return' ? 'Capital paid back' : 'Money from a takeover'}</div>}
                    {d.incomplete ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-bad-ink">
                        <CircleAlert className="size-3.5" aria-hidden /> Not worked out
                      </span>
                    ) : d.problems.length ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-warn-ink">
                        <TriangleAlert className="size-3.5" aria-hidden /> To check
                      </span>
                    ) : null}
                  </>
                }
                cells={
                  <>
                    <td className={cn(td, 'hidden whitespace-nowrap sm:table-cell')}><Day date={d.date} /></td>
                    <td className={cn(td, num, 'hidden sm:table-cell')}>{d.cash ? '—' : <Units value={d.units} />}</td>
                    <td className={cn(td, num, 'hidden sm:table-cell')}>{orUnknown(d.grossProceeds)}</td>
                    <td className={cn(td, num, 'hidden sm:table-cell')}>{orUnknown(d.allowableCost)}</td>
                    <td className={cn(td, num, 'hidden sm:table-cell')}>{orUnknown(d.disposalCosts)}</td>
                    <td className={cn(td, num, 'font-semibold')}>{orUnknown(d.gain)}</td>
                  </>
                }
              >
                <Matching d={d} />
              </OpenRow>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <RowLimit total={disposals.length} all={all} onAll={() => setAll(true)} what="disposal" />
    </>
  );
}

const CHANGES: Record<CgtPoolView['changes'][number]['kind'], string> = {
  opening: 'Opening holding you gave',
  arrival: 'Moved in, at a cost not known',
  purchase: 'Bought',
  split: 'Split or consolidation',
  addition: 'Income the fund kept',
  disposal: 'Sold from the pool',
  return: 'Capital paid back',
  equalisation: 'Fund equalisation',
  exchange: 'Takeover or share exchange',
  demerger: 'Demerger',
  transfer: 'Given to your spouse or civil partner',
};
/** What an exchange or a demerger did to this pool, with the other share it was with. */
function withOther(c: CgtPoolView['changes'][number]): string {
  if (!c.other) return CHANGES[c.kind];
  if (c.kind === 'exchange') return c.units < 0 ? `Given for ${c.other}` : `Came for ${c.other}`;
  return c.units > 0 ? `Split off from ${c.other}` : `Part of the cost went to ${c.other}`;
}
const POOL_HEADS = ['Units', 'Cost', 'Units after', 'Cost after'];

/** What went in and out of a pool, in turn, and what it held after each. */
export function PoolHistory({ p }: { p: CgtPoolView }) {
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <Problems list={p.problems} />
      <Breakdown first="What changed it" heads={POOL_HEADS}>
        {p.changes.map((c, i) => (
          <Line key={i} heads={POOL_HEADS} figures={[<Units value={c.units} />, c.kind === 'split' ? '—' : orUnknown(c.cost), <Units value={c.unitsAfter} />, orUnknown(c.costAfter)]}>
            <span className="text-ink">{withOther(c)}</span> <Day date={c.date} className="text-ink-3" />
            {c.kind === 'purchase' && c.trades && c.trades.length > 0 && (
              <ul className="text-xs text-ink-3">
                {c.trades.map((t) => (
                  <TradeLine key={t.id} t={t} />
                ))}
              </ul>
            )}
          </Line>
        ))}
      </Breakdown>
    </div>
  );
}

/** The pools that hold something now, whatever year is shown: what is in one, and how it came to be. */
export function PoolsTable({ pools, label }: { pools: CgtPoolView[]; label: string }) {
  return (
    <TableScroll label={label} className="@container border-t border-line">
      <table className={tableClasses.table} aria-label={label}>
        <thead>
          <tr>
            <th scope="col" className={th}>Share or fund</th>
            <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Units</th>
            <th scope="col" className={cn(th, 'text-right')}>Pool cost</th>
            <th scope="col" className={cn(th, 'hidden text-right sm:table-cell')}>Average a unit</th>
          </tr>
        </thead>
        <tbody>
          {pools.map((p) => (
            <OpenRow
              key={p.key}
              name={p.name}
              code={p.isin ?? codeOf(p.key)}
              span={4}
              label={
                <>
                  <div className="text-xs text-ink-3 sm:hidden">
                    <Units value={p.units} unit /> · <PerUnit cost={p.allowableCost} units={p.units} /> each
                  </div>
                  {p.problems.length ? (
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-warn-ink">
                      <TriangleAlert className="size-3.5" aria-hidden /> To check
                    </span>
                  ) : null}
                </>
              }
              cells={
                <>
                  <td className={cn(td, num, 'hidden sm:table-cell')}><Units value={p.units} /></td>
                  <td className={cn(td, num)}>{orUnknown(p.allowableCost)}</td>
                  <td className={cn(td, num, 'hidden sm:table-cell')}><PerUnit cost={p.allowableCost} units={p.units} /></td>
                </>
              }
            >
              <PoolHistory p={p} />
            </OpenRow>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}
