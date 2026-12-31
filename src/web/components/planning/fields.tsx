// What the Planning Lab's four tabs are built from: an amount with a slider under it, a rate, a choice, the
// disclaimer every tab has, and an amount that is a statutory limit or yours.

import { Info } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { PLANNING_DISCLAIMER, type PlanningSeed } from '../../../shared/planning';
import type { AssumptionInUse } from '../../../shared/api';
import { formatAssumptionValue } from '../../../shared/assumptions';
import { cn, money } from '../../lib/format';
import { usePrefs } from '../../lib/prefs';
import { isStatutory } from '../../lib/statutory';
import { AssumptionsLink, SourceTag } from '../Intel';
import { PrivateText, PublicFigure } from '../Private';
import { Card, Input, Money, NumberInput, Select, useNumberText } from '../ui';

const SLIDER = 'h-6 w-full min-w-0 cursor-pointer accent-[var(--accent)]';

function Shell({ id, label, hint, children, className }: { id: string; label: ReactNode; hint?: ReactNode; children: ReactNode; className?: string | undefined }) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1', className)}>
      <label htmlFor={id} className="text-[13px] font-medium text-ink-2">
        {label}
      </label>
      {children}
      {hint && <div className="text-xs text-ink-3">{hint}</div>}
    </div>
  );
}

/** Pounds, or an age: yours, so privacy mode hides the field and the slider's place. With `onClear` it may be empty (null): not known, which is not nothing. */
export function AmountField({ label, hint, value, onValue, onClear, min = 0, max, step = 100, slider = false, unit = '£', whole = false, className }: { label: string; hint?: ReactNode; value: number | null; onValue: (v: number) => void; onClear?: () => void; min?: number; max: number; step?: number; slider?: boolean; unit?: '£' | 'age'; whole?: boolean; className?: string }) {
  const id = useId();
  const { privacy } = usePrefs();
  const set = (v: number) => onValue(Math.min(max, Math.max(min, whole ? Math.round(v) : Math.round(v * 100) / 100)));
  // A slider reaches a useful amount; the field takes more.
  const reach = Math.max(slider && unit === '£' ? Math.min(max, step * 200) : max, value ?? 0);
  return (
    <Shell id={id} label={label} hint={hint} className={className}>
      <div className="relative">
        {unit === '£' && <span className="pointer-events-none absolute top-0 left-3 flex h-9 items-center text-sm text-ink-3" aria-hidden>£</span>}
        <NumberInput id={id} value={value ?? undefined} onValue={(v) => (v === undefined && onClear ? onClear() : set(v ?? min))} placeholder={onClear ? 'Not recorded' : undefined} className={cn('tabular-nums', unit === '£' && 'pl-7')} />
      </div>
      {slider && !privacy && <input type="range" min={min} max={reach} step={step} value={Math.min(reach, value ?? 0)} onChange={(e) => set(Number(e.target.value))} className={cn(SLIDER, 'sensitive')} aria-label={`${label}, slider`} />}
    </Shell>
  );
}

/** NumberInput for a figure that is nobody's: an assumption's rate, readable in privacy mode. */
function PublicNumber({ value, onValue, ...rest }: { id: string; value: number; onValue: (v: number | undefined) => void; className?: string }) {
  const { text, onText, onLeave, invalid, problem } = useNumberText(value, onValue);
  return (
    <>
      <Input {...rest} {...invalid} inputMode="decimal" value={text} onChange={(e) => onText(e.target.value)} onBlur={onLeave} />
      {problem}
    </>
  );
}

/** A yearly rate, typed as a percentage. `mine`: about you (a debt's rate), so hidden in privacy mode; else an assumption, which is not. */
export function RateField({ label, hint, value, onValue, min = 0, max, step = 0.001, slider = false, mine = false, className }: { label: string; hint?: ReactNode; value: number; onValue: (v: number) => void; min?: number; max: number; step?: number; slider?: boolean; mine?: boolean; className?: string }) {
  const id = useId();
  const { privacy } = usePrefs();
  const set = (v: number) => onValue(Number(Math.min(max, Math.max(min, v)).toFixed(6)));
  const shown = Number((value * 100).toFixed(4));
  const Typed = mine ? NumberInput : PublicNumber;
  return (
    <Shell id={id} label={label} hint={hint} className={className}>
      <div className="relative" {...(mine ? {} : { 'data-public': 'true' })}>
        <Typed id={id} value={shown} onValue={(v) => set((v ?? 0) / 100)} className="pr-8 tabular-nums" />
        <span className="pointer-events-none absolute top-0 right-3 flex h-9 items-center text-sm text-ink-3" aria-hidden>%</span>
      </div>
      {slider && !(mine && privacy) && (
        <input
          type="range"
          min={min * 100}
          max={max * 100}
          step={step * 100}
          value={shown}
          onChange={(e) => set(Number(e.target.value) / 100)}
          className={cn(SLIDER, mine && 'sensitive')}
          aria-label={`${label}, slider`}
          {...(mine ? {} : { 'data-public': 'true' })}
        />
      )}
    </Shell>
  );
}

/** One of a few. `mine`: which one says something about you, so hidden in privacy mode. */
export function ChoiceField<T extends string>({ label, hint, value, onValue, options, mine = false, className }: { label: string; hint?: ReactNode; value: T; onValue: (v: T) => void; options: { value: T; label: string }[]; mine?: boolean; className?: string }) {
  const id = useId();
  return (
    <Shell id={id} label={label} hint={hint} className={className}>
      <Select id={id} className={cn('tabular-nums', mine && 'sensitive')} value={value} onChange={(e) => onValue(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
    </Shell>
  );
}

/** A group of fields, open or folded away. */
export function FieldGroup({ title, children, folded = false }: { title: string; children: ReactNode; folded?: boolean }) {
  const grid = <div className="grid grid-cols-1 gap-x-4 gap-y-3.5 sm:grid-cols-2 xl:grid-cols-1">{children}</div>;
  if (!folded)
    return (
      <fieldset className="min-w-0 border-t border-line pt-4 first:border-t-0 first:pt-0">
        <legend className="sr-only">{title}</legend>
        <div className="mb-3 text-sm font-semibold text-ink" aria-hidden>
          {title}
        </div>
        {grid}
      </fieldset>
    );
  return (
    <details className="group border-t border-line pt-3">
      <summary className="cursor-pointer text-sm font-semibold text-ink marker:text-ink-3">{title}</summary>
      <div className="mt-3">{grid}</div>
    </details>
  );
}

/** Inputs beside results on a wide screen. On a narrow one the headline figures come first, so a change shows without a long scroll back. */
export function Workbench({ inputs, headline, children }: { inputs: ReactNode; headline?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 xl:grid-cols-[320px_minmax(0,1fr)] xl:grid-rows-[auto_1fr]">
      {headline && <div className="min-w-0 xl:col-start-2 xl:row-start-1">{headline}</div>}
      <Card title="Your scenario" className="min-w-0 xl:col-start-1 xl:row-span-2 xl:row-start-1">
        <div className="flex flex-col gap-4">{inputs}</div>
      </Card>
      <div className={cn('flex min-w-0 flex-col gap-5 xl:col-start-2', headline ? 'xl:row-start-2' : 'xl:row-span-2 xl:row-start-1')}>{children}</div>
    </div>
  );
}

/** On every tab, above its results: what this is, and is not. */
export function Disclaimer({ children }: { children?: ReactNode }) {
  return (
    <div role="note" className="mb-5 flex gap-2.5 rounded-lg border border-line bg-panel-2 px-3.5 py-2.5 text-[13px] text-ink-2">
      <Info className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
      <p className="min-w-0">
        <strong className="font-semibold text-ink">{PLANNING_DISCLAIMER}</strong> {children}
      </p>
    </div>
  );
}

/** An amount that a limit in the tax tables is (readable in privacy mode), or that is worked out from your figures (hidden). */
export function Threshold({ value }: { value: number }) {
  const text = money(value, { decimals: 0 });
  return value === 0 || isStatutory(text) ? <PublicFigure className="whitespace-nowrap tabular-nums">{text}</PublicFigure> : <Money value={value} decimals={0} />;
}

/** A rate from the tax tables, or worked out from them: anyone could look it up. `mine`: one your own figures give, so hidden in privacy mode. */
export function Rate({ value, decimals = 1, mine = false }: { value: number; decimals?: number; mine?: boolean }) {
  const text = `${Number((value * 100).toFixed(decimals))}%`;
  return mine ? <span className="sensitive whitespace-nowrap tabular-nums">{text}</span> : <PublicFigure className="whitespace-nowrap tabular-nums">{text}</PublicFigure>;
}

/** Where a tab's figures started, and the assumptions it reads. */
export function StartedFrom({ seed, assumptions = [] }: { seed: PlanningSeed; assumptions?: AssumptionInUse[] }) {
  return (
    <Card title="Where these figures start" description={<>From your own data. Changing them here changes nothing else{assumptions.length ? <>; the assumptions are kept on <AssumptionsLink /></> : ''}.</>}>
      <ul className="max-w-[65ch] list-disc space-y-1 pl-4 text-[13px] text-ink-2">
        {seed.notes.map((n) => (
          <li key={n}>
            <PrivateText rules>{n}</PrivateText>
          </li>
        ))}
      </ul>
      {assumptions.length > 0 && (
        <dl className="mt-4 grid gap-x-6 gap-y-1.5 border-t border-line pt-3 text-[13px] sm:grid-cols-2">
          {assumptions.map((a) => (
            <div key={a.key} className="flex items-center justify-between gap-2">
              <dt className="text-ink-2">{a.label}</dt>
              <dd className="inline-flex items-center gap-1.5">
                <span data-public="true" className="font-medium text-ink tabular-nums">
                  {formatAssumptionValue(a.key, a.value)}
                </span>
                <SourceTag value={a} />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Card>
  );
}

/** "3 years 4 months", "8 months". */
export function duration(months: number): string {
  const [y, m] = [Math.floor(months / 12), Math.round(months % 12)];
  const part = (n: number, word: string) => (n ? [`${n} ${word}${n === 1 ? '' : 's'}`] : []);
  return [...part(y, 'year'), ...part(m, 'month')].join(' ') || 'less than a month';
}
