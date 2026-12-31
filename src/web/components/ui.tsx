// The small component kit every page is built from.

import { ArrowDown, ArrowDownRight, ArrowUp, ArrowUpDown, ArrowUpRight, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Info, LoaderCircle, Minus, TriangleAlert, X } from 'lucide-react';
import { Dialog as RDialog } from 'radix-ui';
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { Link } from 'react-router';
import { plainDecimal } from '../../shared/money';
import { cn, compact as compactMoney, flipSign, money, numberTyped, pct } from '../lib/format';
import type { SortProps } from '../lib/sort';

// ─── Buttons ─────────────────────────────────────────────────────────────────────────────────────

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent-fill text-white hover:bg-accent-fill-hover border border-transparent shadow-sm',
  secondary: 'bg-panel text-ink border border-line-strong hover:bg-panel-2',
  ghost: 'bg-transparent text-ink-2 hover:bg-panel-2 hover:text-ink border border-transparent',
  danger: 'bg-panel text-bad-ink border border-line-strong hover:bg-bad-soft',
  subtle: 'bg-panel-2 text-ink hover:bg-panel-3 border border-transparent',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: ReactNode;
  /** Saves what its form's number fields hold: off while one of them holds text that is no number (`NumberFields`). */
  saves?: boolean;
}

const buttonClass = (variant: ButtonVariant, size: 'sm' | 'md' | 'lg', className?: string) =>
  cn(
    'inline-flex items-center justify-center gap-1.5 rounded-lg font-medium whitespace-nowrap transition-colors disabled:opacity-50',
    size === 'sm' ? 'h-8 px-2.5 text-[13px]' : size === 'lg' ? 'h-11 px-5 text-[15px]' : 'h-9 px-3.5 text-sm',
    BUTTON_VARIANTS[variant],
    className,
  );

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = 'secondary', size = 'md', loading, icon, saves, className, children, disabled, ...rest }, ref) {
  const { slips } = useContext(NumberSlipsContext);
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled || loading || (saves && slips > 0)}
      className={buttonClass(variant, size, className)}
      {...rest}
    >
      {loading ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
});

/**
 * A link that looks like a button: to a page of the app (`to`), or to a file or another site (`href`). A Button
 * inside a link is two stops for the keyboard, and a screen reader says both.
 */
export function ButtonLink({ to, variant = 'secondary', size = 'md', icon, className, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to?: string; variant?: ButtonVariant; size?: 'sm' | 'md' | 'lg'; icon?: ReactNode }) {
  const looks = buttonClass(variant, size, className);
  return to === undefined ? (
    <a className={looks} {...rest}>
      {icon}
      {children}
    </a>
  ) : (
    <Link to={to} className={looks} {...rest}>
      {icon}
      {children}
    </Link>
  );
}

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string }>(function IconButton({ label, className, children, ...rest }, ref) {
  return (
    <button ref={ref} type="button" aria-label={label} title={label} className={cn('inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-2 hover:bg-panel-2 hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent', className)} {...rest}>
      {children}
    </button>
  );
});

// ─── Surfaces ────────────────────────────────────────────────────────────────────────────────────

export function Card({ title, description, actions, children, className, padded = true, id }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string; padded?: boolean; id?: string }) {
  return (
    <section id={id} className={cn('print-plain rounded-xl border border-line bg-panel shadow-card', className)}>
      {(title || actions) && (
        <header className={cn('flex flex-wrap items-start justify-between gap-2', padded ? 'px-5 pt-4' : 'px-5 py-4')}>
          {/* Takes the room beside the actions, which go under it only when less than 16rem is left. */}
          <div className="min-w-0 flex-[1_1_16rem]">
            {title && <h2 className="text-[15px] font-semibold [overflow-wrap:anywhere] text-ink">{title}</h2>}
            {description && <p className="mt-0.5 text-[13px] [overflow-wrap:anywhere] text-ink-3">{description}</p>}
          </div>
          {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={padded ? 'p-5' : 'card-flush'}>{children}</div>
    </section>
  );
}

/** Room for words not here yet, the length they will be, so that nothing under them moves when they come. */
export function Holding({ children }: { children: string }) {
  return (
    <span aria-hidden className="invisible">
      {children}
    </span>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-[22px] font-semibold tracking-tight [overflow-wrap:anywhere] text-ink">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-ink-3">{subtitle}</p>}
      </div>
      {actions && <div className="no-print flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

// ─── Status ──────────────────────────────────────────────────────────────────────────────────────

export type Tone = 'neutral' | 'accent' | 'good' | 'warn' | 'bad' | 'muted';

const BADGE_TONES: Record<Tone, string> = {
  neutral: 'bg-panel-2 text-ink-2 border-line',
  accent: 'bg-accent-soft text-accent border-transparent',
  good: 'bg-good-soft text-good-ink border-transparent',
  warn: 'bg-warn-soft text-warn-ink border-transparent',
  bad: 'bg-bad-soft text-bad-ink border-transparent',
  muted: 'bg-transparent text-ink-3 border-line',
};

export function Badge({ tone = 'neutral', children, className, icon }: { tone?: Tone; children: ReactNode; className?: string; icon?: ReactNode }) {
  return <span className={cn('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs font-medium whitespace-nowrap', BADGE_TONES[tone], className)}>{icon}{children}</span>;
}

/** Status always travels with an icon and a label, never colour alone. */
export function StatusBadge({ status, children }: { status: 'good' | 'warn' | 'bad' | 'info' | 'pending'; children: ReactNode }) {
  const map = {
    good: { tone: 'good' as Tone, icon: <CircleCheck className="size-3.5" aria-hidden /> },
    warn: { tone: 'warn' as Tone, icon: <TriangleAlert className="size-3.5" aria-hidden /> },
    bad: { tone: 'bad' as Tone, icon: <CircleAlert className="size-3.5" aria-hidden /> },
    info: { tone: 'accent' as Tone, icon: <Info className="size-3.5" aria-hidden /> },
    pending: { tone: 'neutral' as Tone, icon: <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> },
  }[status];
  return (
    <Badge tone={map.tone} icon={map.icon}>
      {children}
    </Badge>
  );
}

export function Callout({ tone = 'accent', title, children, className, action }: { tone?: 'accent' | 'good' | 'warn' | 'bad' | 'neutral'; title?: ReactNode; children?: ReactNode; className?: string; action?: ReactNode }) {
  const styles = {
    accent: 'bg-accent-soft border-transparent',
    good: 'bg-good-soft border-transparent',
    warn: 'bg-warn-soft border-transparent',
    bad: 'bg-bad-soft border-transparent',
    neutral: 'bg-panel-2 border-line',
  }[tone];
  const Icon = tone === 'good' ? CircleCheck : tone === 'warn' ? TriangleAlert : tone === 'bad' ? CircleAlert : Info;
  const iconColor = { accent: 'text-accent', good: 'text-good-ink', warn: 'text-warn-ink', bad: 'text-bad-ink', neutral: 'text-ink-3' }[tone];
  return (
    <div className={cn('flex gap-3 rounded-lg border px-3.5 py-3 text-[13px] text-ink', styles, className)} role={tone === 'bad' ? 'alert' : undefined}>
      <Icon className={cn('mt-0.5 size-4 shrink-0', iconColor)} aria-hidden />
      <div className="min-w-0 flex-1">
        {title && <div className="font-semibold">{title}</div>}
        {children && <div className={cn(title ? 'mt-0.5' : '', 'text-ink-2')}>{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

export function Spinner({ className, label = 'Loading' }: { className?: string; label?: string }) {
  return <LoaderCircle className={cn('size-5 animate-spin text-ink-3', className)} aria-label={label} />;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-10 text-sm text-ink-3" role="status">
      <Spinner className="size-4" /> {label}
    </div>
  );
}

/** `compact`: a line or two at the left of a card that has more in it, not a page with nothing on it. */
export function EmptyState({ icon, title, children, action, className, compact = false }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode; className?: string; compact?: boolean }) {
  if (compact)
    return (
      <div className={cn('flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[13px]', className)}>
        <div className="min-w-0 flex-[1_1_16rem]">
          <div className="font-medium text-ink">{title}</div>
          {children && <div className="mt-0.5 max-w-[65ch] text-ink-3">{children}</div>}
        </div>
        {action}
      </div>
    );
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-12 text-center', className)}>
      {icon && <div className="mb-3 text-ink-3">{icon}</div>}
      <div className="text-[15px] font-semibold text-ink">{title}</div>
      {children && <div className="mt-1 max-w-md text-[13px] text-ink-3">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** The page numbers to offer: all of them when few, else the first, the last and this page's neighbours; null is a gap. */
function pageNumbers(page: number, pages: number): (number | null)[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const keep = [...new Set([1, page - 1, page, page + 1, pages])].filter((p) => p >= 1 && p <= pages).sort((a, b) => a - b);
  const out: (number | null)[] = [];
  let last = 0;
  for (const p of keep) {
    // A gap of one page shows that page: "…" would take the same room.
    if (p - last === 2) out.push(last + 1);
    else if (p - last > 2) out.push(null);
    out.push(p);
    last = p;
  }
  return out;
}

/** Numbered pages with previous and next; `children` sits on the left (what this page shows). */
export function Pager({ page, pages, onPage, label, children, className }: { page: number; pages: number; onPage: (page: number) => void; label: string; children?: ReactNode; className?: string }) {
  return (
    <nav aria-label={label} className={cn('flex flex-wrap items-center justify-between gap-x-3 gap-y-1', className)}>
      {children}
      <div className="flex items-center gap-0.5">
        <Button size="sm" variant="ghost" className="px-2" icon={<ChevronLeft className="size-4" />} aria-label="Previous page" title="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)} />
        {pageNumbers(page, pages).map((p, i) =>
          p === null ? (
            <span key={`gap-${i}`} className="w-6 text-center text-[13px] text-ink-3" aria-hidden>
              …
            </span>
          ) : (
            <Button key={p} size="sm" variant={p === page ? 'subtle' : 'ghost'} className="min-w-8 px-2 tabular-nums" aria-current={p === page ? 'page' : undefined} aria-label={`Page ${p}`} onClick={p === page ? undefined : () => onPage(p)}>
              {p}
            </Button>
          ),
        )}
        <Button size="sm" variant="ghost" className="px-2" icon={<ChevronRight className="size-4" />} aria-label="Next page" title="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)} />
      </div>
    </nav>
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return <Callout tone="bad" title="Something went wrong">{error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unexpected error'}</Callout>;
}

/** What was asked of the server, as `useApi` gives it. */
export interface Asked {
  data: unknown;
  error: unknown;
  isFetching: boolean;
  /** How often asking for it has failed: it still counts while it is asked for again, when `error` is gone. */
  errorUpdateCount?: number;
  refetch: () => Promise<unknown>;
}

const isGone = (error: unknown): boolean => (error as { status?: number } | null | undefined)?.status === 404;

/** Asked for, failed, and nothing is held, or what is held is no longer there: a part that would say there is none, or leave itself out, shows `LoadState` instead. */
export const failedToLoad = (query: Asked): boolean => isGone(query.error) || (query.data === undefined && (Boolean(query.error) || (query.errorUpdateCount ?? 0) > 0));

/**
 * In place of what is not here yet: that it is loading or, once asking has failed, that it could not be loaded, with
 * a way to ask again. It stays while it is asked for again, so what is asked for on a timer does not flicker. Held
 * figures are never replaced by it: beside those goes `StaleNote`. `what` ends "Couldn’t load"; `page` is a page's
 * title, kept over the message when it is all there is; `compact` is a line, for something small beside the rest,
 * and says so too when what it holds may be out of date.
 */
export function LoadState({ query, what, page, compact = false, className }: { query: Asked | Asked[]; what: string; page?: string; compact?: boolean; className?: string }) {
  const failed = [query].flat().filter(failedToLoad);
  const error = failed.find((q) => q.error)?.error;
  const [last, setLast] = useState<unknown>(error);
  if (error && error !== last) setLast(error);
  if (!failed.length) return compact ? <StaleNote query={query} className={className} /> : <Loading />;
  const said = error ?? last;
  // What is not there never will be: anything else may pass.
  const again = isGone(said) ? undefined : (
    <Button size="sm" variant={compact ? 'ghost' : 'secondary'} className="shrink-0" loading={failed.some((q) => q.isFetching)} onClick={() => failed.forEach((q) => void q.refetch())}>
      Try again
    </Button>
  );
  if (compact)
    return (
      <div role="status" className={cn('flex items-center gap-1 text-xs text-ink-3', className)}>
        <span className="min-w-0">Couldn’t load {what}.</span>
        {again}
      </div>
    );
  const note = (
    <Callout tone="bad" title={`Couldn’t load ${what}`} action={again} className={className}>
      {said instanceof Error ? said.message : 'Something went wrong.'}
    </Callout>
  );
  return page ? (
    <div>
      <PageHeader title={page} />
      {note}
    </div>
  ) : (
    note
  );
}

/**
 * Beside figures already on screen when asking for them again failed: they stay, and this says so. Nothing when it
 * worked, or with nothing held (`LoadState`, in their place). Everything that shows what it holds has one, for each
 * request it rests on: tests/load-stale.test.ts holds every page to it.
 */
export function StaleNote({ query, className }: { query: Asked | Asked[]; className?: string }) {
  const stale = [query].flat().filter((q) => q.error && q.data !== undefined && !isGone(q.error));
  if (!stale.length) return null;
  return (
    <div role="status" className={cn('flex items-center gap-1 text-xs text-ink-3', className)}>
      <span className="min-w-0">Couldn’t refresh, so these figures may be out of date.</span>
      <Button size="sm" variant="ghost" className="shrink-0" loading={stale.some((q) => q.isFetching)} onClick={() => stale.forEach((q) => void q.refetch())}>
        Try again
      </Button>
    </div>
  );
}

// ─── Numbers ─────────────────────────────────────────────────────────────────────────────────────

export function Money({ value, currency, compact, sign, colored, className, decimals }: { value: number | null | undefined; currency?: string; compact?: boolean; sign?: boolean; colored?: boolean; className?: string; decimals?: number }) {
  const text = compact ? compactMoney(value) : money(value, { ...(currency ? { currency } : {}), ...(sign ? { sign: true } : {}), ...(decimals !== undefined ? { decimals } : {}) });
  const color = colored && value ? (value > 0 ? 'text-good-ink' : 'text-ink') : '';
  return <span className={cn('sensitive whitespace-nowrap tabular-nums', color, className)}>{text}</span>;
}

/** Signed change with direction icon; colour = direction × whether up is good. */
export function Delta({ value, percent, upIsGood = true, label, className }: { value: number | null | undefined; percent?: number | null; upIsGood?: boolean; label?: ReactNode; className?: string }) {
  if (value === null || value === undefined) return <span className={cn('text-[13px] text-ink-3', className)}>—{label ? <span className="ml-1">{label}</span> : null}</span>;
  const up = value > 0;
  const flat = value === 0;
  const good = flat ? null : up === upIsGood;
  const Icon = flat ? Minus : up ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[13px] font-medium tabular-nums', good === null ? 'text-ink-3' : good ? 'text-good-ink' : 'text-bad-ink', className)}>
      <span className="inline-flex items-center gap-0.5 whitespace-nowrap">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="sensitive tabular-nums">{money(Math.abs(value))}</span>
        {percent !== undefined && percent !== null && <span className="text-ink-3 tabular-nums">({pct(Math.abs(percent))})</span>}
      </span>
      {label && <span className="font-normal text-ink-3">{label}</span>}
    </span>
  );
}

export function Stat({ label, value, sub, delta, trend, surface = 'card', className }: { label: ReactNode; value: ReactNode; sub?: ReactNode; delta?: ReactNode; trend?: ReactNode; surface?: 'card' | 'subtle'; className?: string }) {
  return (
    <div
      className={cn(
        'print-plain flex min-w-0 flex-col',
        surface === 'subtle' ? 'rounded-lg bg-panel-2 px-4 py-3' : 'rounded-xl border border-line bg-panel px-4 py-3.5 shadow-card',
        className,
      )}
    >
      <div className="text-xs text-ink-3">{label}</div>
      <div className="mt-1 truncate text-[22px] font-semibold tracking-tight text-ink tabular-nums">{value}</div>
      {(delta || sub) && (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-ink-3">
          {delta}
          {sub}
        </div>
      )}
      {trend && <div className="mt-2">{trend}</div>}
    </div>
  );
}

// ─── Forms ───────────────────────────────────────────────────────────────────────────────────────

/** The id of what is wrong with a field, for the control in it to say so to a screen reader. */
const FieldError = createContext<string | undefined>(undefined);
function useFieldError(): { 'aria-invalid'?: true; 'aria-describedby'?: string } {
  const id = useContext(FieldError);
  return id ? { 'aria-invalid': true, 'aria-describedby': id } : {};
}

const inputBase = 'h-9 w-full rounded-lg border border-field bg-panel px-3 text-sm text-ink -outline-offset-1 placeholder:text-ink-3 focus:border-accent disabled:opacity-60';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return <input ref={ref} className={cn(inputBase, className)} {...useFieldError()} {...rest} />;
});

type AmountProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
  /** Adds a ± button after the field on touch screens, whose keypad may have no minus key (iPhone's has none). */
  signed?: boolean;
};

/** A field for an amount kept as the text typed. Yours, so privacy mode hides it. */
export function AmountInput({ value, onText, signed, className, ...rest }: AmountProps & { value: string; onText: (text: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const input = <Input ref={ref} inputMode="decimal" {...rest} className={cn('sensitive', signed && 'min-w-0', className)} value={value} onChange={(e) => onText(e.target.value)} />;
  if (!signed) return input;
  return (
    <span className="flex items-stretch justify-end gap-1">
      {input}
      <button
        type="button"
        aria-label="Change sign"
        title="Change sign"
        disabled={rest.disabled}
        // Keeps the field focused where a mouse is used; a tap refocuses it below.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onText(flipSign(value));
          ref.current?.focus();
        }}
        className="hidden shrink-0 items-center rounded-lg border border-line-strong bg-panel px-2.5 text-sm font-medium text-ink-2 hover:bg-panel-2 disabled:opacity-60 pointer-coarse:flex"
      >
        ±
      </button>
    </span>
  );
}

/** The number fields of a form whose text is no number: while there are any, its `saves` buttons are off. */
interface NumberSlips {
  slips: number;
  /** Counts a field as one until the function it gives back is called. */
  add: () => () => void;
}
export const NumberSlipsContext = createContext<NumberSlips>({ slips: 0, add: () => () => undefined });

/** How many number fields of this form hold text that is no number: for one that is saved by a key too. */
export const useNumberSlips = (): number => useContext(NumberSlipsContext).slips;

/** One form: its number fields, and the buttons that save them (`saves`). Every dialog is one already. */
export function NumberFields({ children }: { children: ReactNode }) {
  const [slips, setSlips] = useState(0);
  const add = useCallback(() => {
    setSlips((n) => n + 1);
    return () => setSlips((n) => n - 1);
  }, []);
  const form = useMemo(() => ({ slips, add }), [slips, add]);
  return <NumberSlipsContext.Provider value={form}>{children}</NumberSlipsContext.Provider>;
}

export const NOT_A_NUMBER = 'Not a number: commas go in threes, as in 1,234.';

/**
 * A number field's text while it is typed in. Text that is no number changes nothing: the field holds what it did, its
 * form cannot be saved, and the text stays, with what is wrong, until it is put right or the field is given another value.
 */
export function useNumberText(value: number | undefined, onValue: (value: number | undefined) => void) {
  const id = useId();
  const { add } = useContext(NumberSlipsContext);
  const [typed, setTyped] = useState<{ text: string; was: number | undefined; left: boolean } | null>(null);
  if (typed?.left && value !== typed.was) setTyped(null);
  const slip = typed !== null && numberTyped(typed.text, typed.was).slip;
  useEffect(() => (slip ? add() : undefined), [slip, add]);
  const wrong = slip && typed.left;
  return {
    text: typed?.text ?? (value === undefined ? '' : plainDecimal(value)),
    onText: (text: string) => {
      const was = typed ? typed.was : value;
      setTyped({ text, was, left: false });
      const next = numberTyped(text, was);
      if (!next.slip || next.value !== value) onValue(next.value);
    },
    onLeave: () => setTyped((t) => (t && numberTyped(t.text, t.was).slip ? { ...t, left: true } : null)),
    invalid: wrong ? ({ 'aria-invalid': true, 'aria-describedby': id } as const) : {},
    problem: wrong ? (
      <span id={id} role="alert" className="text-left text-xs whitespace-normal text-bad-ink">
        {NOT_A_NUMBER}
      </span>
    ) : null,
  };
}

/**
 * A number field that keeps what is typed ("-", "12.", "0.0") while it is focused, and reports the number whenever the
 * text is one (undefined when emptied). On blur it shows the value again, or what is wrong with the text (`useNumberText`).
 */
export function NumberInput({ value, onValue, onBlur, ...rest }: AmountProps & { value: number | undefined; onValue: (value: number | undefined) => void }) {
  const { text, onText, onLeave, invalid, problem } = useNumberText(value, onValue);
  return (
    <>
      <AmountInput
        {...rest}
        {...invalid}
        value={text}
        onText={onText}
        onBlur={(e) => {
          onLeave();
          onBlur?.(e);
        }}
      />
      {problem}
    </>
  );
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea({ className, ...rest }, ref) {
  return <textarea ref={ref} className={cn(inputBase, 'h-auto min-h-[72px] py-2', className)} {...useFieldError()} {...rest} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select({ className, children, ...rest }, ref) {
  return (
    <select ref={ref} className={cn(inputBase, 'appearance-none bg-[length:12px] bg-[right_10px_center] bg-no-repeat pr-8', className)} style={{ backgroundImage: 'url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 12 12%27%3E%3Cpath d=%27M3 4.5l3 3 3-3%27 stroke=%27%23898781%27 stroke-width=%271.5%27 fill=%27none%27/%3E%3C/svg%3E")' }} {...useFieldError()} {...rest}>
      {children}
    </select>
  );
});

export function Field({ label, hint, error, children, className }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <label className={cn('flex flex-col gap-1', className)}>
      <span className="text-[13px] font-medium text-ink-2">{label}</span>
      <FieldError.Provider value={error ? id : undefined}>{children}</FieldError.Provider>
      {hint && !error && <span className="text-xs text-ink-3">{hint}</span>}
      {error && (
        <span id={id} className="text-xs text-bad-ink">
          {error}
        </span>
      )}
    </label>
  );
}

/** The keys held while a box was ticked: a checkbox's change comes from its click, which has them. */
export interface ClickModifiers {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

export function Checkbox({ checked, onChange, label, className, disabled, indeterminate, ariaLabel }: { checked: boolean; onChange: (v: boolean, mods: ClickModifiers) => void; label?: ReactNode; className?: string; disabled?: boolean; indeterminate?: boolean; ariaLabel?: string }) {
  const id = useId();
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <input
        id={id}
        type="checkbox"
        className="size-4 shrink-0 rounded border-line-strong accent-[var(--accent)]"
        checked={checked}
        disabled={disabled}
        ref={(el) => {
          if (el) el.indeterminate = Boolean(indeterminate);
        }}
        aria-label={ariaLabel}
        onChange={(e) => {
          const n = e.nativeEvent as Partial<MouseEvent>;
          onChange(e.target.checked, { shiftKey: Boolean(n.shiftKey), ctrlKey: Boolean(n.ctrlKey), metaKey: Boolean(n.metaKey) });
        }}
      />
      {label && (
        <label htmlFor={id} className="text-sm text-ink-2">
          {label}
        </label>
      )}
    </span>
  );
}

export function Switch({ checked, onChange, label, description }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; description?: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4 py-1">
      <span>
        <span className="text-sm font-medium text-ink">{label}</span>
        {description && <span className="block text-[13px] text-ink-3">{description}</span>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn('relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors', checked ? 'bg-accent' : 'bg-field')}
      >
        <span className={cn('absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-4' : 'translate-x-0')} />
      </button>
    </label>
  );
}

/** One Tab stop per group. Move focus and activate the next choice together. */
function choiceKey(e: KeyboardEvent<HTMLDivElement>) {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const radios = e.currentTarget.getAttribute('role') === 'radiogroup';
  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>(':scope > button')];
  const index = buttons.findIndex((button) => button === e.target);
  if (index < 0) return;
  let next: number;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = buttons.length - 1;
  else if (e.key === 'ArrowLeft' || (radios && e.key === 'ArrowUp')) next = (index + buttons.length - 1) % buttons.length;
  else if (e.key === 'ArrowRight' || (radios && e.key === 'ArrowDown')) next = (index + 1) % buttons.length;
  else return;
  e.preventDefault();
  if (next === index) return;
  buttons[next]!.focus();
  buttons[next]!.click();
}

export function Segmented<T extends string>({ value, onChange, options, size = 'md', className, label }: { value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode }[]; size?: 'sm' | 'md'; className?: string; label?: string }) {
  const stop = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <div role="radiogroup" onKeyDown={choiceKey} aria-label={label} className={cn('inline-flex rounded-lg border border-line bg-panel-2 p-0.5', className)}>
      {options.map((o, i) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          tabIndex={i === stop ? 0 : -1}
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded-md font-medium whitespace-nowrap transition-colors',
            size === 'sm' ? 'px-2 py-0.5 text-xs' : 'px-3 py-1 text-[13px]',
            value === o.value ? 'bg-panel text-ink shadow-sm' : 'text-ink-3 hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: ReactNode; count?: number }[] }) {
  const list = useRef<HTMLDivElement>(null);
  // On a phone the tabs run off the side: the one open is brought into the middle. Only this row
  // scrolls (scrollIntoView would move the page to it as well).
  useEffect(() => {
    const row = list.current;
    const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (row && tab) row.scrollLeft = Math.max(0, tab.offsetLeft - row.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2);
  }, [value, tabs.length]);
  // The line is an inset shadow the active tab's border paints over. A negative margin would do it
  // too, but overflow-x-auto makes the y axis scroll as well, and it would scroll by that 1px.
  const stop = Math.max(0, tabs.findIndex((t) => t.value === value));
  return (
    <div ref={list} role="tablist" onKeyDown={choiceKey} className="scrollbar-thin mb-4 flex gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--line)]">
      {tabs.map((t, i) => (
        <button
          key={t.value}
          role="tab"
          tabIndex={i === stop ? 0 : -1}
          type="button"
          aria-selected={value === t.value}
          onClick={() => onChange(t.value)}
          className={cn('border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap focus-visible:-outline-offset-2', value === t.value ? 'border-accent text-ink' : 'border-transparent text-ink-3 hover:text-ink')}
        >
          {t.label}
          {t.count !== undefined && <span className="ml-1.5 rounded bg-panel-2 px-1.5 py-0.5 text-xs text-ink-3 tabular-nums">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

// ─── Dialogs ─────────────────────────────────────────────────────────────────────────────────────

/** What has the focus, to go back to: for a menu's item, which leaves with its menu, the button that opened the menu. */
function focused(): HTMLElement | null {
  const el = document.activeElement;
  const menu = el?.closest('[role="menu"]')?.getAttribute('aria-labelledby');
  return (menu ? document.getElementById(menu) : el) as HTMLElement | null;
}

/**
 * Closing gives the focus back to what opened it. Ours are opened by state, not by a trigger of
 * Radix's, which would otherwise leave the focus on nothing. Noted as it opens, before a field in it
 * takes the focus.
 */
export function useFocusBack(open: boolean): (e: Event) => void {
  const [was, setWas] = useState(false);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  if (open !== was) {
    setWas(open);
    if (open) setOpener(focused());
  }
  return (e) => {
    if (!opener?.isConnected || opener === document.body) return;
    e.preventDefault();
    opener.focus();
  };
}

/** Opens on the field marked `data-autofocus`, else on the first thing there. A field's own autoFocus comes too soon in a dialog opened from a menu: the menu, still closing, takes the focus back. */
function openOnField(e: Event): void {
  const field = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>('[data-autofocus]');
  if (!field) return;
  e.preventDefault();
  field.focus();
}

export function Dialog({ open, onOpenChange, title, description, children, footer, wide }: { open: boolean; onOpenChange: (o: boolean) => void; title: ReactNode; description?: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const focusBack = useFocusBack(open);
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <RDialog.Content
          onOpenAutoFocus={openOnField}
          onCloseAutoFocus={focusBack}
          className={cn(
            'fixed top-1/2 left-1/2 z-50 flex max-h-[90dvh] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-line bg-panel shadow-xl',
            wide ? 'max-w-3xl' : 'max-w-lg',
          )}
        >
          <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
            <div>
              <RDialog.Title className="text-base font-semibold text-ink">{title}</RDialog.Title>
              {description ? <RDialog.Description className="mt-0.5 text-[13px] text-ink-3">{description}</RDialog.Description> : <RDialog.Description className="sr-only">{title}</RDialog.Description>}
            </div>
            <RDialog.Close asChild>
              <IconButton label="Close" className="-mt-1 -mr-2">
                <X className="size-4" />
              </IconButton>
            </RDialog.Close>
          </div>
          <NumberFields>
            <div className="overflow-y-auto px-5 py-4">{children}</div>
            {footer && <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
          </NumberFields>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

/**
 * What a dialog asks, as a form: Enter in a field saves it, as its button does, and is still a new line in a notes box.
 * The button is in the dialog's footer, so it names the form (`type="submit" form={id}`). While it is off, so is Enter.
 */
export function DialogForm({ id, onSave, className, children, ref }: { id: string; onSave: () => void; className?: string; children: ReactNode; ref?: Ref<HTMLFormElement> }) {
  return (
    <form
      ref={ref}
      id={id}
      noValidate
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        // A dialog opened from inside another form is not that one's to save.
        e.stopPropagation();
        onSave();
      }}
    >
      {children}
    </form>
  );
}

/**
 * A panel from the right. `wide` takes most of a large screen (a document beside what was read from
 * it) and all of a small one; `flush` leaves the body's padding and scrolling to its children.
 */
export function Drawer({ open, onOpenChange, title, description, actions, wide, flush, children }: { open: boolean; onOpenChange: (o: boolean) => void; title: ReactNode; description?: ReactNode; actions?: ReactNode; wide?: boolean; flush?: boolean; children: ReactNode }) {
  const focusBack = useFocusBack(open);
  return (
    <RDialog.Root open={open} onOpenChange={onOpenChange}>
      <RDialog.Portal>
        <RDialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
        <RDialog.Content onCloseAutoFocus={focusBack} className={cn('fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-line bg-panel shadow-xl', wide ? 'lg:max-w-[min(1360px,calc(100vw-48px))]' : 'max-w-xl')}>
          <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <div className="min-w-0">
              <RDialog.Title className="truncate text-base font-semibold text-ink">{title}</RDialog.Title>
              {description ? <RDialog.Description className="truncate text-[13px] text-ink-3">{description}</RDialog.Description> : <RDialog.Description className="sr-only">Details</RDialog.Description>}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {actions}
              <RDialog.Close asChild>
                <IconButton label="Close">
                  <X className="size-4" />
                </IconButton>
              </RDialog.Close>
            </div>
          </div>
          <div className={cn('min-h-0 flex-1', flush ? 'overflow-hidden' : 'overflow-y-auto px-5 py-4')}>{children}</div>
        </RDialog.Content>
      </RDialog.Portal>
    </RDialog.Root>
  );
}

// ─── Toasts ──────────────────────────────────────────────────────────────────────────────────────

interface ToastItem {
  id: number;
  tone: 'good' | 'bad' | 'neutral';
  text: ReactNode;
  action?: { label: string; onClick: () => void };
}

const ToastContext = createContext<(t: Omit<ToastItem, 'id'>) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((t: Omit<ToastItem, 'id'>) => {
    const id = Date.now() + Math.random();
    // A form that says its own refusal, and the hosted demo's notice of it, say it once.
    setItems((xs) => (t.tone !== 'good' && xs.some((x) => x.text === t.text) ? xs : [...xs.slice(-3), { ...t, id }]));
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), t.action ? 9000 : 4500);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[min(380px,calc(100vw-32px))] flex-col gap-2" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={cn('pointer-events-auto flex items-center gap-3 rounded-lg border px-3.5 py-2.5 text-[13px] shadow-lg', t.tone === 'bad' ? 'border-transparent bg-bad-soft text-ink' : 'border-line bg-panel text-ink')}>
            {t.tone === 'good' ? <CircleCheck className="size-4 shrink-0 text-good-ink" /> : t.tone === 'bad' ? <CircleAlert className="size-4 shrink-0 text-bad-ink" /> : <Info className="size-4 shrink-0 text-accent" />}
            <div className="flex-1">{t.text}</div>
            {t.action && (
              <button className="font-medium text-accent hover:underline" onClick={t.action.onClick}>
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

// ─── Misc ────────────────────────────────────────────────────────────────────────────────────────

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-line-strong bg-panel-2 px-1 py-px font-mono text-xs text-ink-3">{children}</kbd>;
}

/** Text exactly as it is stored or was sent. It scrolls inside itself, with the keyboard too, once focused. Yours, so privacy mode hides it. */
export function Verbatim({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <pre tabIndex={0} role="region" aria-label={label} className={cn('sensitive scrollbar-thin max-h-60 overflow-auto rounded-md bg-panel-2 p-2 font-mono text-xs whitespace-pre-wrap', className)}>
      {children}
    </pre>
  );
}

export function KeyValue({ items, className }: { items: [ReactNode, ReactNode][]; className?: string }) {
  return (
    <dl className={cn('grid grid-cols-[minmax(120px,max-content)_1fr] gap-x-4 gap-y-1.5 text-[13px]', className)}>
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-ink-3">{k}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere] text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Keeps a debounced copy of a value (for search boxes). */
export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function useMediaQuery(q: string): boolean {
  const mq = useMemo(() => window.matchMedia(q), [q]);
  const [match, setMatch] = useState(mq.matches);
  useEffect(() => {
    const on = () => setMatch(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [mq]);
  return match;
}

/**
 * A table that may be wider than its card: it scrolls sideways inside itself, never the page, with a
 * shadow at whichever edge has more to see. Scrolls with the keyboard too, once focused. `relative`: a
 * label for screen readers inside it is placed from here, not from the page, which it would widen.
 */
export function TableScroll({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState({ x: false, y: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const s = getComputedStyle(el);
      const x = (s.overflowX === 'auto' || s.overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1;
      const y = (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
      setScrolls((prev) => (prev.x === x && prev.y === y ? prev : { x, y }));
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    if (el.firstElementChild) seen.observe(el.firstElementChild);
    return () => seen.disconnect();
  }, []);
  const hint = scrolls.x && scrolls.y ? 'scrolls' : scrolls.x ? 'scrolls sideways' : scrolls.y ? 'scrolls vertically' : null;
  return (
    <div ref={ref} data-scroll-x className={cn('scroll-cue scrollbar-thin relative overflow-x-auto', className)} {...(hint ? { tabIndex: 0, role: 'region', 'aria-label': `${label}, ${hint}` } : {})}>
      {children}
    </div>
  );
}

export const tableClasses = {
  table: 'data-table w-full border-collapse text-[13px]',
  th: 'border-b border-line px-3 py-2 text-left text-xs font-medium text-ink-3 whitespace-nowrap',
  td: 'border-b border-line px-3 py-2 align-middle text-ink',
  num: 'text-right tabular-nums whitespace-nowrap',
};

/**
 * A column header you can click to sort by (see `useSort`). Numeric columns right-align, with the
 * arrow before the label so labels stay flush with the figures. `as="div"` is for grid layouts.
 */
export function SortHeader({ label, sort, numeric = false, title, className, as = 'th' }: { label: ReactNode; sort: SortProps; numeric?: boolean; title?: string; className?: string; as?: 'th' | 'div' }) {
  const Icon = sort.dir === 'asc' ? ArrowUp : sort.dir === 'desc' ? ArrowDown : ArrowUpDown;
  const icon = <Icon className={cn('size-3 shrink-0', sort.dir ? 'text-ink-2' : 'opacity-40 print:hidden')} aria-hidden />;
  const Tag = as;
  return (
    <Tag className={cn(as === 'th' && tableClasses.th, numeric && 'text-right', className)} aria-sort={as === 'th' ? (sort.dir === 'asc' ? 'ascending' : sort.dir === 'desc' ? 'descending' : undefined) : undefined} title={title}>
      <button type="button" onClick={sort.onSort} className={cn('inline-flex items-center gap-1 rounded hover:text-ink focus-visible:outline-2 focus-visible:outline-accent', sort.dir && 'text-ink')}>
        {numeric && icon}
        {label}
        {!numeric && icon}
        {as === 'div' && sort.dir && <span className="sr-only">{sort.dir === 'asc' ? ' (sorted ascending)' : ' (sorted descending)'}</span>}
      </button>
    </Tag>
  );
}
