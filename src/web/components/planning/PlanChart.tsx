// The Planning Lab's chart: lines, steps, a range and stacked columns over a plain number (an age, a year's
// pay, years from now), where TimeChart's axis is dates. The same rules as the rest of the kit
// (charts/common.tsx): one value axis, a frame with a legend and a table, ← → on the keyboard.

import { scaleLinear } from 'd3-scale';
import { area as d3area, curveLinear, curveStepAfter, line as d3line } from 'd3-shape';
import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { cn } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { ChartTooltip, TooltipRow, useWidth } from '../charts/common';
import { axisDomain } from '../charts/scale';

export interface PlanSeries {
  id: string;
  label: string;
  color: string;
  kind: 'line' | 'step' | 'band' | 'column';
  values: (number | null)[];
  /** Bands only: the lower edge. */
  lower?: (number | null)[];
  dashed?: boolean;
}

interface Props {
  x: number[];
  series: PlanSeries[];
  height?: number;
  xFormat: (v: number) => string;
  /** The axis's own labels, when shorter than the tooltip's. */
  xTick?: (v: number) => string;
  yFormat: (v: number) => string;
  yTick?: (v: number) => string;
  /** Cut the value axis here: what is over it runs off the top (say so beside the chart). */
  yMax?: number | undefined;
  /** The axis is of your ages, or ends or turns where your own figures do: its labels are hidden in privacy mode. */
  privateX?: boolean;
  /** Where you are on the axis now. Not drawn in privacy mode: beside a readable axis its place would say the figure. */
  marker?: { x: number; label: string } | undefined;
  /** More for the tooltip, under its rows. */
  detail?: (index: number) => ReactNode;
  ariaLabel: string;
}

const MARGIN = { top: 14, right: 12, bottom: 26, left: 52 };

export function PlanChart({ x: xs, series, height = 260, xFormat, xTick = xFormat, yFormat, yTick = yFormat, yMax, privateX = false, marker, detail, ariaLabel }: Props) {
  const clip = useId();
  const { privacy } = usePrefs();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const innerW = Math.max(0, width - MARGIN.left - MARGIN.right);
  const innerH = height - MARGIN.top - MARGIN.bottom;
  const columns = series.filter((s) => s.kind === 'column');

  const y = useMemo(() => {
    let lo = Infinity;
    let hi = -Infinity;
    const see = (v: number | null | undefined) => {
      if (v === null || v === undefined || !Number.isFinite(v)) return;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    };
    const stacked = series.filter((s) => s.kind === 'column');
    xs.forEach((_, n) => {
      if (stacked.length) see(stacked.reduce((sum, s) => sum + (s.values[n] ?? 0), 0));
      for (const s of series) {
        if (s.kind !== 'column') see(s.values[n]);
        see(s.lower?.[n]);
      }
    });
    if (!Number.isFinite(lo)) [lo, hi] = [0, 1];
    if (yMax !== undefined) hi = Math.min(hi, yMax);
    return scaleLinear().domain(axisDomain(Math.min(0, lo), Math.max(hi, 0))).nice(5).range([innerH, 0]);
  }, [xs, series, innerH, yMax]);

  if (!xs.length || innerW <= 0) return <div ref={ref} style={{ height }} />;
  // Columns stand in bands of their own; lines run from edge to edge.
  const slot = columns.length ? innerW / xs.length : 0;
  const barWidth = Math.max(1, slot - Math.min(3, slot * 0.25));
  const [first, last] = [xs[0]!, xs.at(-1)!];
  const x = scaleLinear().domain([first, last === first ? first + 1 : last]).range([slot / 2, innerW - slot / 2]);
  // At round figures; or, when they are hidden, evenly along the axis, as where a round one falls would give its scale away.
  const ticks =
    privateX && privacy
      ? [...new Set([0.1, 0.3, 0.5, 0.7, 0.9].map((k) => (columns.length ? xs[Math.round(k * (xs.length - 1))]! : first + k * (last - first))))]
      : x.ticks(Math.max(2, Math.min(xs.length, Math.floor(innerW / 64)))).filter((t) => t <= last && (!columns.length || Number.isInteger(t)));
  const xClass = privateX ? 'sensitive tabular' : 'tabular';
  const xScale = privateX ? {} : { 'data-public': 'true' };

  const nearest = (px: number) => {
    let best = 0;
    for (let n = 1; n < xs.length; n++) if (Math.abs(x(xs[n]!) - px) < Math.abs(x(xs[best]!) - px)) best = n;
    return best;
  };
  const onMove = (e: PointerEvent<SVGRectElement>) => setHover(nearest(e.clientX - e.currentTarget.getBoundingClientRect().left));
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowLeft') setHover((h) => Math.max(0, (h ?? xs.length) - 1));
    else if (e.key === 'ArrowRight') setHover((h) => Math.min(xs.length - 1, (h ?? -1) + 1));
    else if (e.key === 'Escape') setHover(null);
    else return;
    e.preventDefault();
  };
  const path = (s: PlanSeries) =>
    d3line<number | null>()
      .defined((v) => v !== null)
      .x((_, n) => x(xs[n]!))
      .y((v) => y(v!))
      .curve(s.kind === 'step' ? curveStepAfter : curveLinear)(s.values) ?? undefined;
  const at = hover !== null && hover < xs.length ? hover : null;

  return (
    <div ref={ref} className="relative select-none">
      <svg
        width={width}
        height={height}
        className="chart-svg block overflow-visible focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        role="img"
        aria-label={ariaLabel}
        tabIndex={0}
        onKeyDown={onKey}
        onBlur={() => setHover(null)}
      >
        <clipPath id={clip}>
          <rect width={innerW} height={innerH} />
        </clipPath>
        <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
          {y.ticks(5).map((t) => (
            <g key={t} transform={`translate(0,${y(t)})`}>
              <line x1={0} x2={innerW} stroke={t === 0 ? 'var(--axis)' : 'var(--grid)'} strokeWidth={1} shapeRendering="crispEdges" />
              <text x={-8} dy="0.32em" textAnchor="end" className="sensitive tabular">
                {yTick(t)}
              </text>
            </g>
          ))}
          {ticks.map((t) => (
            <text key={t} x={x(t)} y={innerH + 18} textAnchor="middle" className={xClass} {...xScale}>
              {xTick(t)}
            </text>
          ))}
          {series
            .filter((s) => s.kind === 'band')
            .map((s) => (
              <path
                key={s.id}
                clipPath={`url(#${clip})`}
                d={
                  d3area<number | null>()
                    .defined((v, n) => v !== null && s.lower?.[n] !== null && s.lower?.[n] !== undefined)
                    .x((_, n) => x(xs[n]!))
                    .y0((_, n) => y(s.lower![n]!))
                    .y1((v) => y(v!))(s.values) ?? undefined
                }
                fill={s.color}
                fillOpacity={0.14}
              />
            ))}
          {columns.length > 0 &&
            xs.map((v, n) => {
              let base = 0;
              return (
                <g key={v} opacity={at === null || at === n ? 1 : 0.55}>
                  {columns.map((s) => {
                    const amount = s.values[n] ?? 0;
                    if (amount <= 0) return null;
                    const top = y(base + amount);
                    const bottom = y(base);
                    base += amount;
                    return <rect key={s.id} x={x(v) - barWidth / 2} width={barWidth} y={top} height={Math.max(0, bottom - top - (bottom - top > 3 ? 1 : 0))} fill={s.color} />;
                  })}
                </g>
              );
            })}
          {series
            .filter((s) => s.kind === 'line' || s.kind === 'step')
            .map((s) => (
              <path key={s.id} d={path(s)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" strokeDasharray={s.dashed ? '6 4' : undefined} />
            ))}
          {marker && !privacy && marker.x >= first && marker.x <= last && (
            <g transform={`translate(${x(marker.x)},0)`}>
              <line y1={0} y2={innerH} stroke="var(--ink-3)" strokeWidth={1} strokeDasharray="3 3" />
              <text x={x(marker.x) > innerW - 90 ? -5 : 5} y={2} textAnchor={x(marker.x) > innerW - 90 ? 'end' : 'start'} style={{ fill: 'var(--ink-2)', fontSize: 12 }}>
                {marker.label}
              </text>
            </g>
          )}
          {at !== null && (
            <g>
              {!columns.length && <line x1={x(xs[at]!)} x2={x(xs[at]!)} y1={0} y2={innerH} stroke="var(--ink-3)" strokeWidth={1} />}
              {series.map((s) => {
                const v = s.values[at];
                return s.kind === 'band' || s.kind === 'column' || v === null || v === undefined ? null : <circle key={s.id} cx={x(xs[at]!)} cy={y(v)} r={4} fill={s.color} stroke="var(--panel)" strokeWidth={2} />;
              })}
            </g>
          )}
          <rect width={innerW} height={innerH} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)} style={{ touchAction: 'pan-y' }} />
        </g>
      </svg>
      {at !== null && (
        <ChartTooltip x={MARGIN.left + x(xs[at]!)} y={MARGIN.top} width={width}>
          <div className={cn('mb-1 font-medium text-ink tabular-nums', privateX && 'sensitive')} {...xScale}>
            {xFormat(xs[at]!)}
          </div>
          {series.map((s) => {
            const v = s.values[at];
            if (v === null || v === undefined || (s.kind === 'column' && v <= 0)) return null;
            const low = s.lower?.[at];
            return <TooltipRow key={s.id} color={s.color} kind={s.kind === 'band' || s.kind === 'column' ? 'area' : s.dashed ? 'dash' : 'line'} label={s.label} value={s.kind === 'band' && low !== null && low !== undefined ? `${yTick(low)} – ${yTick(v)}` : yFormat(v)} />;
          })}
          {detail?.(at)}
        </ChartTooltip>
      )}
    </div>
  );
}
