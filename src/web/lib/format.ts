import { twMerge } from 'tailwind-merge';
import { formatDate, formatMonth, relativeDays, today } from '../../shared/dates';
import type { TaxBandEstimate } from '../../shared/api';
import type { Rule } from '../../shared/schema';
import { formatMoney, formatPercent, parseAmount } from '../../shared/money';

export { formatDate, formatMonth, formatMoney, formatPercent, relativeDays, today };

export const money = (v: number | null | undefined, opts: Parameters<typeof formatMoney>[1] = {}) => (v === null || v === undefined ? '—' : formatMoney(v, opts));

/** A currency's sign on its own, for an empty amount field: "£", "€", "US$". */
export const currencySign = (currency: string) => formatMoney(0, { currency, decimals: 0 }).replace(/[\d\s]/g, '');

/** A rule's match in words: "the description holds “Tesco”, money out, £5 to £50". */
export function matchWords(m: Rule['match']): string {
  const field = m.field === 'payee' ? 'the payee' : 'the description';
  const how = { contains: 'holds', equals: 'is', startsWith: 'starts with', endsWith: 'ends with', regex: 'matches the pattern' }[m.op];
  const dir = m.direction === 'in' ? ', money in' : m.direction === 'out' ? ', money out' : '';
  const size =
    m.amountMin !== undefined && m.amountMax !== undefined
      ? `, ${money(m.amountMin, { decimals: m.amountMin % 1 ? 2 : 0 })} to ${money(m.amountMax, { decimals: m.amountMax % 1 ? 2 : 0 })}`
      : m.amountMin !== undefined
        ? `, ${money(m.amountMin, { decimals: m.amountMin % 1 ? 2 : 0 })} or more`
        : m.amountMax !== undefined
          ? `, up to ${money(m.amountMax, { decimals: m.amountMax % 1 ? 2 : 0 })}`
          : '';
  return `${field} ${how} “${m.value}”${dir}${size}`;
}

/** £12.3k style, for axes and tiles. */
export const compact = (v: number | null | undefined, currency?: string) => (v === null || v === undefined ? '—' : formatMoney(v, { compact: true, ...(currency ? { currency } : {}) }));

export const pct = (v: number | null | undefined, decimals = 1, sign = false) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : formatPercent(v, decimals, sign));

/** Text with a minus as documents and web pages print it ("−120.50", or a dash) made the one on the keyboard. */
export const plainMinus = (text: string): string => text.replace(/[−‒–—]/g, '-');

/** Digits with no separators, or in threes by commas (or spaces, as some statements print them); then any decimals. */
const NUMBER = /^(?=\.?\d)(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?:\s\d{3})+)?(?:\.\d*)?$/;

/**
 * What a number field's text means: undefined when empty, null while it is not a number ("-", "."). A comma in
 * the wrong place ("12,34") makes it none, as in `amountOf`: read without it, £12.34 would be £1,234.
 */
export function parseNumberText(text: string): number | undefined | null {
  const t = plainMinus(text.trim());
  if (t === '' || t === '£') return undefined;
  const digits = t.replace(/^(?:-\s?£?|£\s?-?)\s?/, '');
  if (!NUMBER.test(digits)) return null;
  const n = Number(digits.replace(/[,\s]/g, ''));
  return t.slice(0, t.length - digits.length).includes('-') ? -n : n;
}

/**
 * What a number field holds once this is typed in it. Text that is no number ("12,34", "-") leaves it what it held
 * before the typing (`was`): never nothing, and never a number the text was on its way through ("12").
 */
export function numberTyped(text: string, was: number | undefined): { value: number | undefined; slip: boolean } {
  const n = parseNumberText(text);
  return n === null ? { value: was, slip: true } : { value: n, slip: false };
}

/** An amount typed in its account's own currency; null when it is none. Imports read "12,34" as 12.34; here it is a slip. */
export function typedAmount(text: string): number | null {
  const digits = text.replace(/[^\d.,\s]/g, '').trim();
  return NUMBER.test(digits) ? parseAmount(text) : null;
}

/** A number field's text with its sign changed: "12" and "-12" swap, as do "£12" and "-£12"; empty text becomes "-" to type after. */
export function flipSign(text: string): string {
  const t = plainMinus(text.trim());
  const before = /^[-£\s]*/.exec(t)![0];
  return before.includes('-') ? before.replace(/[-\s]/g, '') + t.slice(before.length) : `-${t}`;
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n.toLocaleString('en-GB')} ${n === 1 ? word : pluralWord}`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function timeAgo(iso: string | undefined | null): string {
  if (!iso) return '—';
  return relativeDays(iso.slice(0, 10), today());
}

/** Join class names; later Tailwind utilities override earlier conflicting ones (h-8 beats h-9). */
export const cn = (...parts: (string | false | null | undefined)[]) => twMerge(parts.filter(Boolean).join(' '));

/** A computed tax band in words, with how sure it is. */
export function bandLabel(t: Pick<TaxBandEstimate, 'band' | 'basis'>): string {
  if (t.band === 'none') return t.basis === 'minimum' ? 'no income tax found yet' : t.basis === 'estimate' ? 'no income tax, estimated' : 'no income tax';
  const band = `${t.band} rate`;
  return t.basis === 'documents' ? band : t.basis === 'estimate' ? `${band}, estimated` : `at least ${band}`;
}
