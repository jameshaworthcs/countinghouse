// What Ask gives the model, and what it takes back as the app's own (docs/FORMULAS.md §19):
// - `fitResult` cuts a tool's result to the size the model reads by leaving out whole entries of its
//   longest lists, never part of one, and says how many;
// - `markFigures` says which figures of an answer the app computed. A figure is compared with the typed
//   values of the results (money with its currency and sign, per cent, counts, dates), never with
//   digits that happen to be in a date, an id or a description.

import type { AskFigure, AskStep } from '../shared/ask';

// ─── Fitting a result ────────────────────────────────────────────────────────────────────────────

/** Lists that sum the others up: cut only when nothing else is left to cut. */
const SUMMARIES = new Set(['byYear', 'byOriginalCurrency', 'comparedWith', 'period']);
/** Lists in date order, whose earliest entries go first; every other list gives its most telling entries first, and loses its last. */
const EARLIEST_FIRST = new Set(['months']);

interface Listed {
  path: string;
  key: string;
  list: unknown[];
  size: number;
}

function listsIn(value: unknown, path = '', key = ''): Listed[] {
  if (Array.isArray(value)) return [{ path, key, list: value, size: JSON.stringify(value).length }, ...value.flatMap((v, i) => listsIn(v, `${path}[${i}]`, ''))].filter((l) => l.key);
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => listsIn(v, path ? `${path}.${k}` : k, k));
  return [];
}

/**
 * A result as JSON of at most `max` characters, always whole JSON. When it is longer, entries are taken
 * off its longest lists, whole ones, and `cut` at the top says from which and how many; totals, counts
 * and the lists that sum up (`byYear`) are kept.
 */
export function fitResult(result: unknown, max: number): string {
  const json = JSON.stringify(result);
  if (json.length <= max || !result || typeof result !== 'object' || Array.isArray(result)) return json;
  const root = JSON.parse(json) as Record<string, unknown>;
  const cuts = new Map<string, { list: string; listed: number; of: number; leftOut: string }>();
  const out = () => JSON.stringify({ cut: [...cuts.values()], cutNote: 'Too long to give whole: the lists named in cut are short of the entries said. Every total and count covers all of them.', ...root });
  for (;;) {
    const text = cuts.size ? out() : json;
    if (text.length <= max && cuts.size) return text;
    const lists = listsIn(root).filter((l) => l.list.length > 0);
    const longest = (of: Listed[]) => of.reduce<Listed | undefined>((a, b) => (!a || b.size > a.size ? b : a), undefined);
    const l = longest(lists.filter((x) => !SUMMARIES.has(x.key))) ?? longest(lists);
    if (!l) return text;
    const each = l.size / l.list.length;
    const n = Math.min(l.list.length, Math.max(1, Math.floor((text.length - max) / each)));
    const earliest = EARLIEST_FIRST.has(l.key);
    l.list.splice(earliest ? 0 : l.list.length - n, n);
    const before = cuts.get(l.path)?.of ?? l.list.length + n;
    const gone = before - l.list.length;
    cuts.set(l.path, { list: l.path, listed: l.list.length, of: before, leftOut: `the ${earliest ? 'earliest' : 'last'} ${gone}` });
  }
}

// ─── The typed values of a result ────────────────────────────────────────────────────────────────

type Kind = 'money' | 'percent' | 'count';

interface TypedValue {
  kind: Kind;
  /** Money's currency. */
  currency?: string;
  value: number;
  key: string;
}

interface Typed {
  values: TypedValue[];
  /** Days, months and years the result gives as such: "2026-03-25", "2026-03", "2026". */
  dates: string[];
}

const COUNT_KEY = /^(count|payments|months|monthsComplete|monthsCounted|listed|of|.*LeftOut|.*[dD]ays|notInPounds)$/;
const PERCENT_KEY = /percent/i;
/** Text the tools give as an amount in its own currency: "-25 MYR". */
const AMOUNT_TEXT_KEYS = new Set(['original', 'ownCurrency']);
const DATE_TEXT = /^\d{4}-\d{2}(?:-\d{2})?(?: to \d{4}-\d{2}(?:-\d{2})?)?$/;

function typedOf(value: unknown, key = '', currency = 'GBP', out: Typed = { values: [], dates: [] }): Typed {
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.values.push(COUNT_KEY.test(key) ? { kind: 'count', value, key } : PERCENT_KEY.test(key) ? { kind: 'percent', value, key } : { kind: 'money', currency, value, key });
  } else if (typeof value === 'string') {
    if (DATE_TEXT.test(value)) out.dates.push(...value.split(' to '));
    else if (key === 'year' && /^\d{4}$/.test(value)) out.dates.push(value);
    else if (AMOUNT_TEXT_KEYS.has(key)) {
      const m = /^(-?\d+(?:\.\d+)?) ([A-Z]{3})$/.exec(value);
      if (m) out.values.push({ kind: 'money', currency: m[2]!, value: Number(m[1]), key: 'amount' });
    }
  } else if (Array.isArray(value)) for (const v of value) typedOf(v, key, currency, out);
  else if (value && typeof value === 'object') {
    // An amount beside its currency is in it.
    const own = 'currency' in value && typeof value.currency === 'string' ? value.currency : currency;
    for (const [k, v] of Object.entries(value)) typedOf(v, k, own, out);
  }
  return out;
}

/** The result a step was given, from its text ("Result of step 1 (month):" and its JSON). Nothing when it is not whole JSON. */
function resultOf(text: string): Typed {
  const at = text.indexOf('{');
  if (at < 0) return { values: [], dates: [] };
  try {
    return typedOf(JSON.parse(text.slice(at)));
  } catch {
    return { values: [], dates: [] };
  }
}

// ─── The figures of an answer ────────────────────────────────────────────────────────────────────

interface FigureNumber {
  value: number;
  /** The sign it was written with; 0 when none was. */
  sign: -1 | 0 | 1;
  /** What it says it is; undefined when it does not say. */
  kind?: Kind;
  currency?: string;
}

interface FigureParts {
  numbers: FigureNumber[];
  /** Each date as a test of a result's date. */
  dates: ((date: string) => boolean)[];
}

const SYMBOLS: Record<string, string> = { '£': 'GBP', '€': 'EUR', $: 'USD', '¥': 'JPY' };
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const COUNTED = /^(payments?|transactions?|purchases?|refunds?|rows?|groups?|accounts?|pots?|trips?|times|days?|weeks?|months?|years?)$/i;
const two = (n: string | number) => String(n).padStart(2, '0');
const monthNumber = (name: string) => two(MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1);

/** A figure's numbers and dates, apart: a day or a year is never one of its numbers. */
function partsOf(written: string): FigureParts {
  const dates: FigureParts['dates'] = [];
  let text = written.replace(/[−‒]/g, '-');
  const take = (re: RegExp, test: (m: string[]) => (date: string) => boolean) => {
    text = text.replace(re, (...m) => {
      dates.push(test(m as string[]));
      return ' ';
    });
  };
  const day = (y: string | undefined, m: string, d: string) => (date: string) => (y ? date === `${y}-${m}-${two(d)}` : date.length === 10 && date.endsWith(`-${m}-${two(d)}`));
  take(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => day(m[1], m[2]!, m[3]!));
  take(/\b((?:19|20)\d{2})-(0[1-9]|1[0-2])\b(?!-)/g, (m) => (date) => date.startsWith(`${m[1]}-${m[2]}`));
  take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH}\\b\\.?(?:,? (\\d{4})\\b)?`, 'gi'), (m) => day(m[3], monthNumber(m[2]!), m[1]!));
  take(new RegExp(`\\b${MONTH}\\.? (\\d{4})\\b`, 'gi'), (m) => (date) => date.startsWith(`${m[2]}-${monthNumber(m[1]!)}`));
  take(new RegExp(`\\b${MONTH}\\.? (\\d{1,2})(?:st|nd|rd|th)?\\b(?:,? (\\d{4})\\b)?`, 'gi'), (m) => day(m[3], monthNumber(m[1]!), m[2]!));
  take(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, (m) => (date) => date.length === 10 && date.endsWith(`-${two(m[1]!)}`));
  // A tax year ("2025/26"), and a year on its own: not an amount, a decimal or a count of something.
  take(/(?<![\d£€$¥.])((?:19|20)\d{2})\/\d{2}\b/g, (m) => (date) => date.startsWith(m[1]!));
  take(/(?<![\d£€$¥.,+-])((?:19|20)\d{2})\b(?!,\d|[.%]\d|%| ?(?:payments?|transactions?|purchases?|days?|per cent|percent)\b)/gi, (m) => (date) => date.startsWith(m[1]!));

  text = text.replace(/(\d),(?=\d{3}\b)/g, '$1');
  const numbers: FigureNumber[] = [];
  for (const m of text.matchAll(/(?<![\w£€$¥.])([+-])?\s?(?:([£€$¥])|([A-Z]{3})(?=[ +\-\d]))?\s?([+-])?(\d+(?:\.\d+)?)\s?(%|[A-Za-z]+)?(?: (cent))?/g)) {
    const [, before, symbol, code, after, digits, unit, cent] = m;
    const sign = before === '-' || after === '-' ? -1 : before === '+' || after === '+' ? 1 : 0;
    const n: FigureNumber = { value: Number(digits), sign };
    if (symbol) Object.assign(n, { kind: 'money', currency: SYMBOLS[symbol] });
    else if (code && CURRENCIES.has(code)) Object.assign(n, { kind: 'money', currency: code });
    else if (unit === '%' || /^percent$/i.test(unit ?? '') || (/^per$/i.test(unit ?? '') && cent)) n.kind = 'percent';
    else if (unit && /^[A-Z]{3}$/.test(unit) && CURRENCIES.has(unit)) Object.assign(n, { kind: 'money', currency: unit });
    else if (unit && COUNTED.test(unit)) n.kind = 'count';
    numbers.push(n);
  }
  return { numbers, dates };
}

const SAYS_OUT = /\b(money out|out|spen[dt]|spending|cost|costs|owed?|owing|debts?|liabilit(?:y|ies)|overdrawn|less|fewer|down|lower|below|decreased?|fell|drop(?:ped)?|shortfall|negative|withdrawn|charged?|fees?|covered)\b/i;
const SAYS_IN = /\b(money in|paid in|came in|income|received|earned|salary|refund(?:ed|s)?|more|up|higher|above|increased?|rose|surplus|left over|saved|positive)\b/i;
/** Values that can be either way round, so a negative one written without its sign says the opposite. */
const EITHER_WAY = /^(net|difference|change|changePercent|balance|start|end|total|spendable|setAside|amountLeft)$/;

/** Is this the value the figure gives? The same amount to the penny, of the same kind and currency, the same way round. */
function same(n: FigureNumber, v: TypedValue, said: string): boolean {
  if (n.kind && n.kind !== v.kind) return false;
  // With no unit of its own a figure may be a count or pounds, never per cent or another currency.
  if (!n.kind && (v.kind === 'percent' || (v.kind === 'money' && v.currency !== 'GBP'))) return false;
  if (n.currency && n.currency !== v.currency) return false;
  if (Math.abs(Math.abs(v.value) - n.value) >= 0.005) return false;
  if (v.value === 0) return true;
  if (n.sign) return Math.sign(v.value) === n.sign;
  if (v.value > 0) return true;
  // Money out written without its sign ("£412.50" of moneyOut −412.50) is right only as money out.
  const out = SAYS_OUT.test(said);
  const into = SAYS_IN.test(said);
  return out || (!into && !EITHER_WAY.test(v.key));
}

/**
 * Which figures the app computed: each number and date in the figure is one the result of the step it
 * names gave (any step, when it names none).
 */
export function markFigures(figures: { label: string; value: string; step: number | null }[] | null, steps: AskStep[]): AskFigure[] {
  const results = new Map<AskStep, Typed>();
  const typed = (s: AskStep) => results.get(s) ?? results.set(s, resultOf(s.resultText)).get(s)!;
  return (figures ?? []).slice(0, 20).map((f) => {
    const parts = partsOf(f.value);
    const from = f.step !== null ? steps.filter((s) => s.n === f.step) : steps;
    const said = `${f.label} ${f.value}`;
    const any = parts.numbers.length + parts.dates.length > 0;
    const found = any ? from.find((s) => !s.error && parts.numbers.every((n) => typed(s).values.some((v) => same(n, v, said))) && parts.dates.every((is) => typed(s).dates.some(is))) : undefined;
    return { label: f.label.slice(0, 200), value: f.value.slice(0, 100), step: f.step, computed: Boolean(found), ...(found?.href ? { href: found.href } : {}) };
  });
}
