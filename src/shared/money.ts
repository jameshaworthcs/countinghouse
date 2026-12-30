// Money handling.
//
// On disk and over the API, money is a JSON number in MAJOR units (pounds) with at most 2 decimal
// places, e.g. -4.5 or 1234.56. That keeps the data readable by people, jq, DuckDB and LLMs alike.
// All arithmetic in this codebase happens in integer MINOR units (pence) via these helpers, so sums
// are exact; values are converted back to major units only at the edges.
//
// Sign convention everywhere: from the owner's point of view. Positive increases net worth (money
// in, an asset balance); negative decreases it (money out, a debt such as a credit-card balance).

/** Convert major units (e.g. 12.34) to integer minor units (1234). */
export function toMinor(amount: number): number {
  // Scale then round; the tiny epsilon nudges values like 1.005 that are stored as 1.00499999.
  const rounded = Math.round(Math.abs(amount) * 100 + 1e-7);
  return rounded === 0 ? 0 : amount < 0 ? -rounded : rounded;
}

/** Convert integer minor units back to major units. Always yields at most 2 decimal places. */
export function fromMinor(minor: number): number {
  const v = minor / 100;
  return Object.is(v, -0) ? 0 : v;
}

/** Round an arbitrary number to a valid money value (2 dp). */
export function roundMoney(amount: number): number {
  return fromMinor(toMinor(amount));
}

/** Exact sum of money values. */
export function sumMoney(values: Iterable<number>): number {
  let total = 0;
  for (const v of values) total += toMinor(v);
  return fromMinor(total);
}

/** Add two money values exactly. */
export function addMoney(a: number, b: number): number {
  return fromMinor(toMinor(a) + toMinor(b));
}

/** Subtract b from a exactly. */
export function subMoney(a: number, b: number): number {
  return fromMinor(toMinor(a) - toMinor(b));
}

/**
 * round(a × b ÷ c) for integers, exactly (in BigInt, so no product loses precision), half away from
 * zero as `toMinor` rounds: 5 × 1 ÷ 2 is 3 and −5 × 1 ÷ 2 is −3. `c` must not be 0.
 */
export function mulDivRound(a: number, b: number, c: number): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || !Number.isSafeInteger(c) || c === 0) throw new RangeError(`mulDivRound takes safe integers and a divisor that is not 0 (${a}, ${b}, ${c})`);
  const n = BigInt(a) * BigInt(b);
  const d = BigInt(c);
  const negative = n < 0n !== d < 0n;
  const [an, ad] = [n < 0n ? -n : n, d < 0n ? -d : d];
  const q = an / ad;
  const r = an - q * ad;
  const rounded = 2n * r >= ad ? q + 1n : q;
  const out = Number(negative ? -rounded : rounded);
  return Object.is(out, -0) ? 0 : out;
}

/**
 * Integer pence split by weights, with cumulative rounding (docs/FORMULAS.md §22, "Apportioning"):
 * part i = round(total × W_i ÷ W) − round(total × W_{i−1} ÷ W), where W_i is the sum of the first i
 * weights and W of them all, rounded half away from zero (`mulDivRound`). The parts always add up to
 * the total exactly, a part with a weight of 0 is 0, and no part is more than a penny from its exact
 * share. Weights are non-negative integers (days, months), at least one of them more than 0.
 */
export function apportion(total: number, weights: readonly number[]): number[] {
  if (!Number.isSafeInteger(total)) throw new RangeError(`apportion splits integer pence (${total})`);
  if (weights.some((w) => !Number.isSafeInteger(w) || w < 0)) throw new RangeError('apportion takes weights that are non-negative integers');
  const whole = weights.reduce((s, w) => s + w, 0);
  if (whole <= 0 || !Number.isSafeInteger(whole)) throw new RangeError('apportion takes at least one weight more than 0');
  const out: number[] = [];
  let cumulative = 0;
  let before = 0;
  for (const w of weights) {
    cumulative += w;
    const upTo = mulDivRound(total, cumulative, whole);
    out.push(upTo - before);
    before = upTo;
  }
  return out;
}

/** A number in plain digits, every one it has: 0.00000001, where String() gives 1e-8. */
export function plainDecimal(n: number): string {
  const s = String(n);
  const small = /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(s);
  return small ? `${small[1]}0.${'0'.repeat(Number(small[4]) - 1)}${small[2]}${small[3] ?? ''}` : s;
}

/** Integer pence to the nearest whole pound, half away from zero (a filing's figures): 150 is 2, −250 is −3. */
export const roundToPounds = (minor: number): number => mulDivRound(minor, 1, 100);

/** Integer pence in whole pounds with the pence left out (towards nothing, never rounded up): 199 is 1, −199 is −1. A VAT return's boxes 6–9. */
export const poundsWithoutPence = (minor: number): number => Math.trunc(minor / 100) || 0;

/**
 * True when `amount` is a finite number with no more than 2 decimal places: exactly the double
 * that a 2-dp decimal parses to (what fromMinor produces and JSON.parse reads). An absolute
 * tolerance would wrongly reject large amounts, where doubles are further apart than it.
 */
export function isMoney(amount: number): boolean {
  if (!Number.isFinite(amount)) return false;
  return Math.round(amount * 100) / 100 === amount;
}

/** What a dollar or yen sign can have before it to say whose it is: "US$", "C$". */
export const SIGN_PREFIX = 'US|CA?|AU?|NZ|HK|SG?|CN|JP';
const AMOUNT_NOISE = new RegExp(String.raw`\b(?:${SIGN_PREFIX})(?=[$¥])|[£$€¥\s\u00a0\u202f']|GBP|USD|EUR`, 'gi');

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
/** Currencies looked for beside other words ("Amount USD"), where any three letters could be a word. */
const COMMON = 'GBP|USD|EUR|CAD|AUD|NZD|HKD|SGD|CHF|JPY|CNY';
const SIGNS: Record<string, string> = { '£': 'GBP', '€': 'EUR', US$: 'USD', C$: 'CAD', CA$: 'CAD', A$: 'AUD', AU$: 'AUD', NZ$: 'NZD', HK$: 'HKD', S$: 'SGD', SG$: 'SGD', 'JP¥': 'JPY', 'CN¥': 'CNY' };
/** Signs several currencies share: the one meant when nothing else says, and the others it can be. */
const SHARED: Record<string, string[]> = { $: ['USD', 'CAD', 'AUD', 'NZD', 'HKD', 'SGD'], '¥': ['JPY', 'CNY'] };
const NAMES: Record<string, string> = {
  pound: 'GBP', 'pound sterling': 'GBP', sterling: 'GBP', 'british pound': 'GBP', 'british pound sterling': 'GBP', 'uk pound': 'GBP', euro: 'EUR',
  'us dollar': 'USD', 'u.s. dollar': 'USD', 'united states dollar': 'USD', 'american dollar': 'USD', 'canadian dollar': 'CAD', 'australian dollar': 'AUD', 'new zealand dollar': 'NZD', 'hong kong dollar': 'HKD', 'singapore dollar': 'SGD',
  'swiss franc': 'CHF', yen: 'JPY', 'japanese yen': 'JPY', yuan: 'CNY', 'chinese yuan': 'CNY', renminbi: 'CNY',
};

/** The sign in a text, as a currency's code, or as itself when several currencies share it ("$"). */
function signIn(text: string): string | undefined {
  const [, before = '', sign] = /([A-Z]*)([£$€¥])/i.exec(text) ?? [];
  if (!sign) return undefined;
  const prefix = before.toUpperCase();
  return SIGNS[prefix + sign] ?? (CURRENCIES.has(prefix) ? prefix : prefix ? undefined : sign);
}

/** The currency a printed amount is marked with ("£12.00", "12.00 EUR"), or a sign several share. */
const markIn = (amount: string) => signIn(amount) ?? /GBP|USD|EUR/i.exec(amount)?.[0].toUpperCase();

/** A shared sign as the currency it is here: the first of these it can be, else the one it usually is. */
const settle = (mark: string, among: readonly string[]) => (SHARED[mark] ? (among.find((c) => SHARED[mark]!.includes(c)) ?? SHARED[mark][0]!) : mark);

/** The currency a cell or label gives alone: a code, a sign or a name ("USD", "US$", "US Dollar"), or a sign several share. */
function named(cell: string | undefined): string | undefined {
  const text = cell?.trim().replace(/\s+/g, ' ') ?? '';
  if (/^[A-Z]{3}$/i.test(text)) return text.toUpperCase();
  if (/^[A-Z]{0,3} ?[£$€¥]$/i.test(text)) return signIn(text.replace(' ', ''));
  return NAMES[text.toLowerCase().replace(/\b(pound|dollar|euro|franc)s\b/g, '$1')] ?? new RegExp(`\\b(?:${COMMON})\\b`, 'i').exec(text)?.[0].toUpperCase();
}

/** The currency a column of money is headed with: "Amount (GBP)", "Paid out (£)", "Amount in USD", "GBP". */
function headed(heading: string): string | undefined {
  const text = heading.trim();
  const code = (/^[A-Z]{3}$/i.exec(text)?.[0] ?? /\(\s*([A-Z]{3})\s*\)/i.exec(text)?.[1])?.toUpperCase();
  if (code && CURRENCIES.has(code)) return code;
  return signIn(text) ?? new RegExp(`\\s(${COMMON})$`, 'i').exec(text)?.[1]!.toUpperCase();
}

/** The currency a printed amount says it is in, when it says one. A "$" with nothing else is US dollars. */
export function currencyMarked(amount: string | null | undefined): string | undefined {
  const mark = markIn(amount ?? '');
  return mark && settle(mark, []);
}

/** The currency a cell or label gives alone. `among`: what a sign several currencies share can be, by what is beside it. */
export function currencyNamed(cell: string | undefined, among: readonly (string | undefined)[] = []): string | undefined {
  const mark = named(cell);
  return mark && settle(mark, among.flatMap((c) => c ?? []));
}

/** An ISO 4217 code as a cell gives it. */
export function currencyCode(cell: string | undefined): string | undefined {
  const code = cell?.trim().toUpperCase();
  return code && /^[A-Z]{3}$/.test(code) ? code : undefined;
}

/** What says a row's currency: the cell of its currency column, and its amounts as printed. */
export interface CurrencyCells {
  column: string | undefined;
  amounts: readonly (string | undefined)[];
}

/**
 * The currency each row of a file states: its currency column's, else the mark on its amounts, else the
 * one the headings of those give (`headings`, the first first). A "$" or "¥" is the currency a heading
 * names when it can be, as in "Amount (CAD)", else the one another row names.
 */
export function currenciesStated(rows: readonly CurrencyCells[], headings: readonly string[], above?: string): (string | undefined)[] {
  const heads = [...headings.map(headed), named(above)].flatMap((c) => c ?? []);
  const read = rows.map((r) => {
    const marks = [named(r.column), ...r.amounts.map((a) => markIn(a ?? ''))].flatMap((c) => c ?? []);
    return { mark: marks[0] ?? heads[0], beside: marks };
  });
  const file = read.flatMap((r) => r.beside);
  return read.map((r) => r.mark && settle(r.mark, [...r.beside, ...heads, ...file]));
}

/** The mark of a currency, before an amount or after it: "$", "US$", "€", "USD". */
const MARK = '(?:[A-Z]{0,3}[£$€¥]|[A-Z]{3})';
const [MARK_BEFORE, MARK_AFTER] = [new RegExp(`^${MARK}\\s*(?=[-(.\\d])`), new RegExp(`(?<=[\\d.)])\\s*${MARK}$`)];

/**
 * A number to whatever precision an export prints it, with the mark of its currency or without (US$150, -€10,
 * 150 USD), and below nothing when it is in brackets: ($150). Undefined for a blank or anything else that is
 * not one number: a space is only ever beside the mark, so "1 2" is never 12.
 */
export function printedNumber(input: string | number | null | undefined): number | undefined {
  const s = String(input ?? '').trim().replace(/[−‒–—]/g, '-').replace(MARK_BEFORE, '').replace(MARK_AFTER, '');
  const minus = s.startsWith('-');
  const bare = (minus ? s.slice(1).trimStart() : s).replace(MARK_BEFORE, '');
  const inner = /^\(([^()]*)\)$/.exec(bare)?.[1];
  if (inner !== undefined) {
    const n = printedNumber(inner);
    return n === undefined ? undefined : -Math.abs(n);
  }
  const digits = (minus ? `-${bare}` : bare).replace(/,(?=\d{3}(?:\D|$))/g, '');
  return /^-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?$/i.test(digits) ? Number(digits) : undefined;
}

/**
 * Parse an amount as it appears in bank exports and statements. Handles currency symbols and codes,
 * thousands separators, unicode minus, trailing minus, parentheses for negatives and CR/DR markers.
 * Returns null when the text is not a number. CR means credit (positive), DR debit (negative).
 */
export function parseAmount(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return Number.isFinite(input) ? roundMoney(input) : null;
  let s = input.trim();
  if (s === '' || s === '-' || s === '—') return null;
  let negative = false;
  // Unicode minus / dashes used as minus signs.
  s = s.replace(/[−‒–—]/g, '-');
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  const crdr = /\s*(CR|DR|Cr|Dr|cr|dr)\.?$/.exec(s);
  if (crdr) {
    if (crdr[1]!.toUpperCase() === 'DR') negative = true;
    s = s.slice(0, crdr.index);
  }
  s = s.replace(AMOUNT_NOISE, '');
  if (s.endsWith('-')) {
    negative = true;
    s = s.slice(0, -1);
  }
  if (s.startsWith('+')) s = s.slice(1);
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1);
  }
  // Thousands separators: "1,234.56". A lone comma followed by exactly 2 digits and no dot is a
  // European decimal ("12,34"), which UK exports never use for GBP, but be defensive.
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  else if (/^\d+,\d{2}$/.test(s)) s = s.replace(',', '.');
  if (!/^\d*\.?\d+$/.test(s)) return null;
  const value = Number(s);
  if (!Number.isFinite(value)) return null;
  return roundMoney(negative ? -value : value);
}

const formatters = new Map<string, Intl.NumberFormat>();

function formatter(currency: string, opts: { compact?: boolean; decimals?: number; sign?: boolean }): Intl.NumberFormat {
  const key = `${currency}|${opts.compact ? 1 : 0}|${opts.decimals ?? 'a'}|${opts.sign ? 1 : 0}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency,
      notation: opts.compact ? 'compact' : 'standard',
      minimumFractionDigits: opts.decimals ?? (opts.compact ? 0 : 2),
      maximumFractionDigits: opts.decimals ?? (opts.compact ? 1 : 2),
      signDisplay: opts.sign ? 'exceptZero' : 'auto',
    });
    formatters.set(key, f);
  }
  return f;
}

export interface FormatMoneyOptions {
  currency?: string;
  /** "£12.3K" style for tiles and axes. */
  compact?: boolean;
  /** Fixed number of decimals (default 2, or up to 1 when compact). */
  decimals?: number;
  /** Always show the sign, e.g. deltas: "+£12.00". */
  sign?: boolean;
}

export function formatMoney(amount: number, options: FormatMoneyOptions = {}): string {
  const currency = options.currency ?? 'GBP';
  try {
    return formatter(currency, options).format(amount);
  } catch {
    // Unknown currency code: fall back to a plain number with the code.
    return `${amount.toFixed(options.decimals ?? 2)} ${currency}`;
  }
}

/** Percentage helper: 0.1234 -> "12.3%". */
export function formatPercent(ratio: number, decimals = 1, sign = false): string {
  if (!Number.isFinite(ratio)) return '—';
  return new Intl.NumberFormat('en-GB', {
    style: 'percent',
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    signDisplay: sign ? 'exceptZero' : 'auto',
  }).format(ratio);
}
