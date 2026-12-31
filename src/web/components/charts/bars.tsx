// Columns (grouped or diverging), horizontal bar lists, heatmap, sparkline, meter, allocation bar.

import { scaleBand, scaleLinear } from 'd3-scale';
import { line as d3line } from 'd3-shape';
import { TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { cn, compact, money, pct } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { PublicFigure, usePrivateTitle } from '../Private';
import { ChartTooltip, SEQ, SEQ_INK, TooltipRow, useWidth } from './common';
import { heatSteps } from './scale';

// ─── Columns ─────────────────────────────────────────────────────────────────────────────────────

export interface ColumnSeries {
  id: string;
  label: string;
  color: string;
  values: number[];
}

/** Path for a bar with 4px rounded data-end and a square baseline. */
function barPath(x: number, w: number, y0: number, y1: number, r = 4): string {
  const up = y1 < y0;
  const h = Math.abs(y1 - y0);
  const rr = Math.min(r, h, w / 2);
  if (h < 0.5) return '';
  if (up) {
    return `M${x},${y0} V${y1 + rr} Q${x},${y1} ${x + rr},${y1} H${x + w - rr} Q${x + w},${y1} ${x + w},${y1 + rr} V${y0} Z`;
  }
  return `M${x},${y0} V${y1 - rr} Q${x},${y1} ${x + rr},${y1} H${x + w - rr} Q${x + w},${y1} ${x + w},${y1 - rr} V${y0} Z`;
}

export function ColumnChart({
  labels,
  series,
  mode = 'grouped',
  marker,
  height = 240,
  ariaLabel,
  format = (v) => money(v),
  onSelect,
}: {
  labels: string[];
  series: ColumnSeries[];
  /** grouped: side by side; diverging: first series up, second series down (shown as negative). */
  mode?: 'grouped' | 'diverging';
  /** A dot per column; null leaves the column without one. */
  marker?: { label: string; color: string; values: (number | null)[] };
  height?: number;
  ariaLabel: string;
  format?: (v: number) => string;
  onSelect?: (index: number) => void;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const hide = usePrivateTitle();
  const margin = { top: 10, right: 8, bottom: 26, left: 58 };
  const innerW = Math.max(0, width - margin.left - margin.right);
  const innerH = height - margin.top - margin.bottom;
  if (innerW <= 0) return <div ref={ref} style={{ height }} />;

  const band = scaleBand<number>()
    .domain(labels.map((_, i) => i))
    .range([0, innerW])
    .paddingInner(0.3)
    .paddingOuter(0.15);
  let lo = 0;
  let hi = 0;
  labels.forEach((_, i) => {
    if (mode === 'diverging') {
      hi = Math.max(hi, series[0]?.values[i] ?? 0);
      lo = Math.min(lo, -(series[1]?.values[i] ?? 0));
    } else for (const s of series) {
      hi = Math.max(hi, s.values[i] ?? 0);
      lo = Math.min(lo, s.values[i] ?? 0);
    }
    if (marker) {
      hi = Math.max(hi, marker.values[i] ?? 0);
      lo = Math.min(lo, marker.values[i] ?? 0);
    }
  });
  if (hi === lo) hi = lo + 1;
  const y = scaleLinear().domain([lo, hi]).nice(5).range([innerH, 0]);
  const yTicks = y.ticks(5);
  const groupW = band.bandwidth();
  const n = mode === 'diverging' ? 1 : series.length;
  const gap = 2;
  const barW = Math.min(24, (groupW - gap * (n - 1)) / n);
  const totalW = barW * n + gap * (n - 1);
  const labelEvery = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor(innerW / 44))));

  return (
    <div ref={ref} className="relative select-none">
      <svg width={width} height={height} className="chart-svg block" role="img" aria-label={ariaLabel}>
        <g transform={`translate(${margin.left},${margin.top})`}>
          {yTicks.map((t) => (
            <g key={t} transform={`translate(0,${y(t)})`}>
              <line x1={0} x2={innerW} stroke={t === 0 ? 'var(--axis)' : 'var(--grid)'} shapeRendering="crispEdges" />
              <text x={-8} dy="0.32em" textAnchor="end" className="sensitive tabular">
                {compact(t)}
              </text>
            </g>
          ))}
          {labels.map((l, i) => {
            const x0 = (band(i) ?? 0) + (groupW - totalW) / 2;
            const active = hover === i;
            return (
              <g key={i} opacity={hover === null || active ? 1 : 0.55}>
                {mode === 'diverging' ? (
                  <>
                    <path d={barPath(x0, barW, y(0), y(series[0]?.values[i] ?? 0))} fill={series[0]?.color} />
                    <path d={barPath(x0, barW, y(0), y(-(series[1]?.values[i] ?? 0)))} fill={series[1]?.color} />
                  </>
                ) : (
                  series.map((s, si) => <path key={s.id} d={barPath(x0 + si * (barW + gap), barW, y(0), y(s.values[i] ?? 0))} fill={s.color} />)
                )}
                {marker && marker.values[i] !== null && marker.values[i] !== undefined && <circle cx={x0 + totalW / 2} cy={y(marker.values[i])} r={4.5} fill={marker.color} stroke="var(--panel)" strokeWidth={2} />}
                {i % labelEvery === 0 && (
                  <text x={(band(i) ?? 0) + groupW / 2} y={innerH + 18} textAnchor="middle">
                    {l}
                  </text>
                )}
                <rect
                  x={band(i)}
                  y={0}
                  width={groupW}
                  height={innerH}
                  fill="transparent"
                  onPointerEnter={() => setHover(i)}
                  onPointerLeave={() => setHover(null)}
                  onClick={onSelect ? () => onSelect(i) : undefined}
                  style={{ cursor: onSelect ? 'pointer' : undefined }}
                  role="img"
                  tabIndex={0}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                  aria-label={hide(`${l}: ${series.map((s) => `${s.label} ${format(s.values[i] ?? 0)}`).join(', ')}`)}
                />
              </g>
            );
          })}
        </g>
      </svg>
      {hover !== null && (
        <ChartTooltip x={margin.left + (band(hover) ?? 0) + groupW / 2} y={margin.top} width={width}>
          <div className="mb-1 font-medium text-ink">{labels[hover]}</div>
          {series.map((s) => (
            <TooltipRow key={s.id} color={s.color} kind="bar" label={s.label} value={format(s.values[hover] ?? 0)} />
          ))}
          {marker && marker.values[hover] !== null && marker.values[hover] !== undefined && <TooltipRow color={marker.color} kind="dot" label={marker.label} value={format(marker.values[hover])} />}
        </ChartTooltip>
      )}
    </div>
  );
}

// ─── Horizontal bar list ─────────────────────────────────────────────────────────────────────────

export interface BarRow {
  id: string;
  label: ReactNode;
  value: number;
  sub?: ReactNode;
  note?: ReactNode;
}

/** One series, one hue: nominal categories never get a value ramp. */
export function BarList({ rows, color = 'var(--s1)', format = (v: number) => money(v, { decimals: 0 }), onSelect, max }: { rows: BarRow[]; color?: string; format?: (v: number) => string; onSelect?: (id: string) => void; max?: number }) {
  const top = max ?? Math.max(1, ...rows.map((r) => Math.abs(r.value)));
  return (
    <ul className="flex flex-col gap-2.5">
      {rows.map((r) => (
        <li key={r.id}>
          <button type="button" className={cn('group w-full text-left', onSelect ? 'cursor-pointer' : 'cursor-default')} onClick={onSelect ? () => onSelect(r.id) : undefined} disabled={!onSelect}>
            <div className="mb-1 flex items-baseline justify-between gap-3 text-[13px]">
              <span className="min-w-0 truncate text-ink group-hover:underline">{r.label}</span>
              <span className="flex shrink-0 items-baseline gap-2">
                {r.note}
                <span className="sensitive tabular font-medium text-ink">{format(r.value)}</span>
              </span>
            </div>
            <div className="h-2 rounded-r bg-transparent">
              {r.value !== 0 && <div className="h-2 rounded-r-[4px]" style={{ width: `${Math.max(0.5, (Math.abs(r.value) / top) * 100)}%`, background: color }} />}
            </div>
            {r.sub && <div className="mt-0.5 text-[12px] text-ink-3">{r.sub}</div>}
          </button>
        </li>
      ))}
    </ul>
  );
}

// ─── Heatmap ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Amounts by month as shades of one hue, by rank (`heatSteps`), with its own key: which way the
 * shades run differs in dark mode. In whole pounds; the table view beside it has the same figures.
 */
export function Heatmap({ columns, rows, format = (v: number) => money(v, { decimals: 0 }), onSelect }: { columns: string[]; rows: { id: string; name: string; values: number[] }[]; format?: (v: number) => string; onSelect?: (rowId: string, col: number) => void }) {
  const hide = usePrivateTitle();
  const step = heatSteps(
    rows.flatMap((r) => r.values),
    SEQ.length,
  );
  return (
    <div>
      <div className="scroll-cue scrollbar-thin relative overflow-x-auto" data-scroll-x>
        <table className="w-full border-separate border-spacing-[2px] text-xs">
          <thead>
            <tr>
              <th className="sticky left-0 bg-panel">
                <span className="sr-only">Category</span>
              </th>
              {columns.map((c) => (
                <th key={c} scope="col" className="px-1 pb-1 text-center font-normal whitespace-nowrap text-ink-3">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <th scope="row" className="sticky left-0 max-w-[150px] truncate bg-panel pr-2 text-left font-normal whitespace-nowrap text-ink-2">
                  {r.name}
                </th>
                {r.values.map((v, i) => {
                  const s = step(v);
                  const text = v > 0 ? <span className="sensitive tabular-nums">{format(v)}</span> : null;
                  return (
                    <td key={i} className="h-7 min-w-[52px] rounded-[3px] p-0 text-center" style={{ background: s < 0 ? 'var(--panel-2)' : SEQ[s], color: s < 0 ? 'var(--ink-3)' : SEQ_INK[s] }}>
                      {onSelect && v > 0 ? (
                        <button type="button" onClick={() => onSelect(r.id, i)} title={hide(`${r.name}, ${columns[i]}: ${money(v)}`)} className="h-7 w-full rounded-[3px] px-1 hover:outline hover:outline-1 hover:outline-[var(--ink-3)]">
                          {text}
                        </button>
                      ) : (
                        text
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-2 flex items-center justify-end gap-1.5 text-xs text-ink-3" aria-hidden>
        Less
        <span className="inline-flex gap-[2px]">
          {SEQ.map((c) => (
            <span key={c} className="h-2.5 w-4 rounded-[2px]" style={{ background: c }} />
          ))}
        </span>
        More
      </div>
    </div>
  );
}

// ─── Sparkline ───────────────────────────────────────────────────────────────────────────────────

export function Sparkline({ values, width = 96, height = 28, color = 'var(--deemph)', accent = 'var(--s1)' }: { values: (number | null)[]; width?: number; height?: number; color?: string; accent?: string }) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return <svg width={width} height={height} aria-hidden />;
  const ys = pts.map((p) => p[1]);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const x = scaleLinear().domain([0, values.length - 1]).range([3, width - 5]);
  const y = scaleLinear()
    .domain(lo === hi ? [lo - 1, hi + 1] : [lo, hi])
    .range([height - 4, 4]);
  const d = d3line<readonly [number, number]>()
    .x((p) => x(p[0]))
    .y((p) => y(p[1]))(pts);
  const last = pts[pts.length - 1]!;
  return (
    <svg width={width} height={height} aria-hidden className="overflow-visible">
      <path d={d ?? undefined} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" />
      <circle cx={x(last[0])} cy={y(last[1])} r={2.75} fill={accent} stroke="var(--panel)" strokeWidth={1.5} />
    </svg>
  );
}

// ─── Mini bars ───────────────────────────────────────────────────────────────────────────────────

/**
 * A row's months as small columns, the last in the accent and months that do not count for typical
 * lighter. Decoration beside figures a table already gives; nothing below nothing is drawn.
 */
export function MiniBars({ values, width = 84, height = 22, color = 'var(--deemph)', accent = 'var(--s1)' }: { values: { value: number; faint?: boolean }[]; width?: number; height?: number; color?: string; accent?: string }) {
  const max = Math.max(0, ...values.map((v) => v.value));
  if (!values.length || max <= 0) return <svg width={width} height={height} aria-hidden />;
  const step = width / values.length;
  const bar = Math.max(2, step - 2);
  return (
    <svg width={width} height={height} aria-hidden>
      {values.map((v, i) => {
        const h = v.value > 0 ? Math.max(1.5, (v.value / max) * (height - 2)) : 0;
        return <rect key={i} x={i * step + (step - bar) / 2} y={height - h} width={bar} height={h} rx={1} fill={i === values.length - 1 ? accent : color} opacity={v.faint && i !== values.length - 1 ? 0.45 : 1} />;
      })}
    </svg>
  );
}

/**
 * What a screen reader is told of a meter. Its value has to be within its range, so one over the limit is at the
 * end of it and `text` says the real figures. In privacy mode none of them is there to be read.
 */
export function useMeterValue(value: number, limit: number | null, text: string): { 'aria-valuemin': number; 'aria-valuemax': number; 'aria-valuenow': number; 'aria-valuetext': string } {
  const { privacy } = usePrefs();
  if (privacy) return { 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0, 'aria-valuetext': 'Amounts hidden' };
  const max = Math.max(0, limit ?? value);
  return { 'aria-valuemin': 0, 'aria-valuemax': max, 'aria-valuenow': Math.min(max, Math.max(0, value)), 'aria-valuetext': text };
}

// ─── Meter ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Use of an allowance: one ratio against a limit anyone can look up, on a track a lighter step of the
 * same ramp. `atLeast`: the data does not cover the whole period, so `used` is a minimum. Its colour
 * near and over the limit is always said in words too.
 */
export function Meter({ used, limit, label, sub, overLabel = 'Over the limit', atLeast = false }: { used: number; limit: number; label: ReactNode; sub?: ReactNode; overLabel?: string; atLeast?: boolean }) {
  const ratio = limit > 0 ? used / limit : 0;
  const over = used > limit;
  const near = !over && ratio >= 0.9;
  const whole = (n: number) => money(n, { decimals: 0 });
  const value = useMeterValue(used, limit, `${atLeast ? 'at least ' : ''}${whole(used)} of ${whole(limit)}${over ? `, ${overLabel.toLowerCase()} by ${whole(used - limit)}` : ''}`);
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-medium text-ink">{label}</span>
        <span className="text-xs text-ink-3">
          {atLeast && 'at least '}
          <span className="sensitive tabular-nums font-semibold text-ink">{money(used, { decimals: 0 })}</span> of{' '}
          <PublicFigure className="tabular-nums">{money(limit, { decimals: 0 })}</PublicFigure>
        </span>
      </div>
      <div className="h-2.5 overflow-hidden rounded-full" style={{ background: 'var(--seq-1)' }} role="meter" {...value} aria-label={typeof label === 'string' ? label : undefined}>
        <div className="h-full rounded-full" style={{ width: `${Math.min(100, ratio * 100)}%`, background: over ? 'var(--bad)' : near ? 'var(--serious)' : 'var(--seq-5)' }} />
      </div>
      <div className="mt-1 flex items-baseline justify-between gap-3 text-xs text-ink-3">
        <span className="min-w-0">{sub}</span>
        {over ? (
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-bad-ink">
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> {overLabel} by <span className="sensitive tabular-nums">{money(used - limit, { decimals: 0 })}</span>
          </span>
        ) : (
          <span className="shrink-0 tabular-nums">
            {near && (
              <span className="mr-1 inline-flex items-center gap-1 font-medium text-warn-ink">
                <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> {used >= limit ? 'All used' : 'Nearly used'} ·
              </span>
            )}
            {atLeast && 'up to '}
            <span className="sensitive">{money(Math.max(0, limit - used), { decimals: 0 })}</span> left
            {/* Beside a limit anyone knows, the share gives the amount away: it is hidden with it. */}
            {!atLeast && (
              <>
                {' '}
                · <span className="sensitive">{pct(ratio, 0)}</span>
              </>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * A budget against the month's spending. The tick marks how much of a usual month's spending is
 * done by the day the data reaches; status colours only for status (over, on pace to go over, nearly
 * spent).
 */
export function BudgetMeter({ spent, budget, expected, status, label, sub }: { spent: number; budget: number; expected: number | null; status: 'over' | 'pace' | 'near' | 'ok'; label: ReactNode; sub?: ReactNode }) {
  const ratio = budget > 0 ? spent / budget : 0;
  const whole = (n: number) => money(n, { decimals: 0 });
  const value = useMeterValue(spent, budget, `${whole(spent)} of ${whole(budget)}${spent > budget ? `, over by ${whole(spent - budget)}` : ''}`);
  const fill = status === 'over' ? 'var(--bad)' : status === 'pace' || status === 'near' ? 'var(--serious)' : 'var(--seq-5)';
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-[13px] font-medium text-ink">{label}</span>
        <span className="shrink-0 text-xs text-ink-3">
          <span className="sensitive tabular-nums font-semibold text-ink">{money(spent, { decimals: 0 })}</span> of <span className="sensitive tabular-nums">{money(budget, { decimals: 0 })}</span>
        </span>
      </div>
      <div className="relative h-2.5 rounded-full" style={{ background: 'var(--seq-1)' }} role="meter" {...value} aria-label={typeof label === 'string' ? label : undefined}>
        <div className="h-full rounded-full" style={{ width: `${Math.min(100, ratio * 100)}%`, background: fill }} />
        {expected !== null && expected > 0 && expected < 1 && <div className="absolute -top-0.5 -bottom-0.5 w-0.5 rounded-full bg-ink-2" style={{ left: `calc(${expected * 100}% - 1px)` }} title="Usual by now" aria-hidden />}
      </div>
      {sub && <div className="mt-1 text-[12px] text-ink-3">{sub}</div>}
    </div>
  );
}

// ─── Part-to-whole bar ───────────────────────────────────────────────────────────────────────────

export function AllocationBar({ parts }: { parts: { id: string; label: string; value: number; color: string }[] }) {
  const hide = usePrivateTitle();
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  if (!total) return null;
  return (
    <div>
      <div className="flex h-3 w-full gap-[2px] overflow-hidden rounded-[4px]" role="img" aria-label={parts.map((p) => `${p.label} ${pct(p.value / total, 0)}`).join(', ')}>
        {parts
          .filter((p) => p.value > 0)
          .map((p) => (
            <div key={p.id} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} title={hide(`${p.label}: ${money(p.value)} (${pct(p.value / total)})`)} />
          ))}
      </div>
      <ul className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2">
        {parts
          .filter((p) => p.value > 0)
          .map((p) => (
            <li key={p.id} className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2.5 rounded-[3px]" style={{ background: p.color }} />
              {p.label} <span className="text-ink-3 tabular-nums">{pct(p.value / total, 0)}</span>
            </li>
          ))}
      </ul>
    </div>
  );
}
