// Checking the £ figures a month in review writes (docs/AGENTS.md, "Checking a review"). Each must be
// traceable to one thing the app has:
//   - the place in the digest, or the payment, the review says it is from (its `figures`, or the
//     evidence of the key point or action it is in), which must hold that very amount;
//   - with no source given, one of the month's few headline figures; or an amount written with pence
//     that the digest or a payment has exactly.
// A whole-pound figure that only happens to equal something somewhere is not grounded: a month's digest
// and two years of payments hold about 60% of the whole pounds up to £500 (demo data), and the sums and
// differences of any two of them hold every one, which is what this check used to accept.
//
// Amounts are compared by size. A sign is compared only where both sides have one: a figure written with
// a plus or a minus, and a source whose sign means something (a change, what was left over, a payment).
// Which way words say it went ("up", "better off") is not checked here.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { toMinor } from '../../shared/money';
import { lookUp } from './digest-path';

/** Where a review says a figure it wrote is from: a place in digest.json, or a payment's id. */
export interface FigureCitation {
  figure: string;
  path: string | null;
  txId: string | null;
}

/** Text to check, with what it rests on beyond the review's own list of figures. */
export interface FigureText {
  text: string;
  sources?: Omit<FigureCitation, 'figure'>[];
}

export interface FigureProblem {
  /** As written, less its sign and any word before it. */
  figure: string;
  /** not-found: nowhere in the data. no-source: in the data somewhere, but the review does not say where from. wrong-source: what it names does not give it. wrong-way: its source has the other sign. */
  why: 'not-found' | 'no-source' | 'wrong-source' | 'wrong-way';
}

/** An amount in pence, without its sign, and the sign: 0 when its field has none that means anything (spending is a positive number of money out). */
export interface Amount {
  pence: number;
  sign: -1 | 0 | 1;
}

export interface KnownFigures {
  digest: unknown;
  /** Each payment's amount; null when it is not in pounds. */
  payments: Map<string, Amount | null>;
  /** The month's headline figures (HEADLINE): known without saying where from. */
  headline: Amount[];
  /** Every amount the digest gives and every payment's, in pence. */
  all: Set<number>;
}

/** Numbers of the digest that are not money, by the name of their field. */
const NOT_MONEY = /^(?:count|months|days|daysLeft|age|retirementAge|rate|aer|full|otherPayments|qualifyingYears|yearsNeeded|paidInUnknown|units|shares|totalShares|taxYear|year)$|(?:Pct|Share|Months|Days|Count)$|^months[A-Z]|^typicalRestsOn/;
export const isMoneyField = (key: string): boolean => !NOT_MONEY.test(key);

/**
 * Parts of the digest a model wrote (earlier reviews and insights, the actions they asked): a figure in
 * them is not a source, or one invented last month would be known this month.
 */
const MODEL_WORDS = /^(?:previousReview|earlierReviews|earlierInsights|actions)(?:[.[]|$)/;

/** The figures the review rests on and names all the time: few enough that an invented amount is hardly ever one of them. */
const HEADLINE = [
  /^verdictInputs\.(?:income|borrowed|spending|spendingMedian|leftOver|worthChange|accessibleCash|worthSplit\.\w+)$/,
  /^focus\.moneyIn\.(?:income|borrowed|total|lines\[\d+\]\.amount)$/,
  /^focus\.spending\.(?:total|lines\[\d+\]\.amount)$/,
  /^focus\.net\.amount$/,
  /^focus\.worth\.(?:start|end|change)$/,
  /^derived\.\w+$/,
];

/** Fields whose sign says which way money went: changes, what was left over, payments. Everywhere else a size is a size. */
const SIGNED = [/^derived\.(?!year\.(?:income|spending)$)/, /^verdictInputs\.(?:leftOver|worthChange|worthSplit\.\w+)$/, /^focus\.(?:net\.amount|worth\.(?:change|split\.\w+)|moved\[\d+\]\.amount|transactions\.\w+\[\d+\]\.amount)$/, /^history\[\d+\]\.net$/];

const signOf = (v: number): Amount['sign'] => (v < 0 ? -1 : v > 0 ? 1 : 0);
/** A number of the digest as an amount, by where it is. */
const amountOf = (v: number, at: string): Amount => ({ pence: Math.abs(toMinor(v)), sign: SIGNED.some((re) => re.test(at)) ? signOf(v) : 0 });

/** Every amount in a digest, with where it is. A figure the app gives in words ("£210 a month over the last 3 months") counts too. */
export function moneyIn(digest: unknown): (Amount & { path: string })[] {
  const out: (Amount & { path: string })[] = [];
  const walk = (v: unknown, at: string, key: string) => {
    if (MODEL_WORDS.test(at)) return;
    if (typeof v === 'number') {
      if (Number.isFinite(v) && isMoneyField(key)) out.push({ path: at, ...amountOf(v, at) });
    } else if (typeof v === 'string') for (const f of figuresIn(v)) out.push({ path: at, pence: f.pence, sign: 0 });
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k, k);
  };
  walk(digest, '', '');
  return out;
}

/** What a review of this digest, with this file of payments beside it (transactions.jsonl), may quote. */
export function indexFigures(digest: unknown, transactions: string): KnownFigures {
  const found = moneyIn(digest);
  const payments = new Map<string, Amount | null>();
  for (const line of transactions.split('\n')) {
    if (!line.trim()) continue;
    const t = JSON.parse(line) as { id?: unknown; amount?: unknown; currency?: unknown };
    if (typeof t.id !== 'string' || typeof t.amount !== 'number') continue;
    payments.set(t.id, t.currency === undefined ? { pence: Math.abs(toMinor(t.amount)), sign: signOf(t.amount) } : null);
  }
  return {
    digest,
    payments,
    headline: found.filter((f) => HEADLINE.some((re) => re.test(f.path))).map(({ pence, sign }) => ({ pence, sign })),
    all: new Set([...found.map((f) => f.pence), ...[...payments.values()].flatMap((v) => (v ? [v.pence] : []))]),
  };
}

export async function knownFigures(scratch: string): Promise<KnownFigures> {
  const digest: unknown = JSON.parse(await readFile(path.join(scratch, 'digest.json'), 'utf8'));
  const rows = await readFile(path.join(scratch, 'transactions.jsonl'), 'utf8').catch(() => '');
  return indexFigures(digest, rows);
}

// ─── The figures of a text ───────────────────────────────────────────────────────────────────────

type Rounding = 'about' | 'over' | 'under';

export interface WrittenFigure {
  /** As written, less its sign and any word before it: "£1,240", "£1.2k". */
  text: string;
  /** Where in the text its £ is. */
  at: number;
  pence: number;
  /** The plus or minus it was written with; 0 when none was. */
  sign: -1 | 0 | 1;
  /** Written with pence. */
  toThePenny: boolean;
  /** What it was rounded to, in pence, when it is written as a rounded one: "about £900" to £50, "£1.2k" to £100. */
  rounded?: { to: number; way: Rounding };
}

const OVER = 'just over|over|above|more than|at least';
const UNDER = 'just under|under|below|less than|nearly|almost|up to|at most';
const ABOUT = 'about|around|roughly|approximately|circa|near|some';
const FIGURE = new RegExp(`(?:\\b(${OVER}|${UNDER}|${ABOUT})\\s+|(~)\\s*)?([+−-]?)(£\\s?([+−-]?)(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?)`, 'gi');

/** The roundest amount (£1, £5, £10, £50…) a figure is a whole number of, no more than a tenth of it: what "about £900" was rounded to. */
function roundTo(pence: number): number {
  let to = 100;
  for (let unit = 100, five = true; unit <= pence / 10; unit *= five ? 5 : 2, five = !five) if (pence % unit === 0) to = unit;
  return to;
}

const TIMES: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mn: 1e6, million: 1e6, bn: 1e9, billion: 1e9 };

/**
 * What stands right after a number and says how large it is: "£45m", "£45 m", "£45 million". A letter
 * that begins a name does not ("£45 M&S shop", "£30 K-Mart", "£20 M Smith").
 */
function scaleAfter(rest: string): { text: string; times: number } | null {
  const m = /^\s?(thousand|million|billion|mn|bn)\b/i.exec(rest) ?? /^(k|m)(?![\w&])/i.exec(rest) ?? (/^\s[KM]\s+[A-Z]/.test(rest) ? null : /^\s(k|m)(?![\w&'’]|[.-]\w)/i.exec(rest));
  return m ? { text: m[0], times: TIMES[m[1]!.toLowerCase()]! } : null;
}

/** A plus or minus written against the amount, and not a dash between two of them ("£140-£190") or a sum. */
function signAt(text: string, at: number, mark: string): WrittenFigure['sign'] {
  if (!mark || /\d\s*$/.test(text.slice(0, at))) return 0;
  return mark === '+' ? 1 : -1;
}

export function figuresIn(text: string): WrittenFigure[] {
  return [...text.matchAll(FIGURE)].map((m) => {
    const [found, word, tilde, before, written, inside, whole, decimals] = m;
    const at = m.index + found.length - written!.length;
    const scale = scaleAfter(text.slice(m.index + found.length));
    const pence = Math.round(Number(`${whole!.replace(/,/g, '')}.${decimals ?? 0}`) * (scale?.times ?? 1) * 100);
    const way: Rounding | undefined = word ? (new RegExp(`^(?:${OVER})$`, 'i').test(word) ? 'over' : new RegExp(`^(?:${UNDER})$`, 'i').test(word) ? 'under' : 'about') : tilde || scale ? 'about' : undefined;
    // To the last digit written, and never more than a tenth of it: "£1m" is not said of £530,000.
    const to = scale ? Math.min((scale.times * 100) / 10 ** (decimals?.length ?? 0), pence / 10) : roundTo(pence);
    return {
      text: `${written!.replace(/[+−-]/, '')}${scale?.text ?? ''}`,
      at,
      pence,
      sign: inside ? (inside === '+' ? 1 : -1) : signAt(text, at - before!.length, before!),
      toThePenny: !scale && decimals !== undefined,
      ...(way ? { rounded: { to, way } } : {}),
    };
  });
}

/** Is `source` (in pence, without its sign) the amount this figure gives: to the penny, to the pound either way (£142 or £143 for £142.40), or rounded as it says? */
export function gives(f: WrittenFigure, source: number): boolean {
  if (f.toThePenny) return source === f.pence;
  if (Math.floor(source / 100) * 100 === f.pence || Math.ceil(source / 100) * 100 === f.pence) return true;
  if (!f.rounded) return false;
  const over = source - f.pence;
  if (f.rounded.way === 'about') return Math.abs(over) <= f.rounded.to / 2;
  return f.rounded.way === 'over' ? over > 0 && over < f.rounded.to : over < 0 && -over < f.rounded.to;
}

/** The amounts a source holds: none when it leads nowhere, is not money, or is a model's own words. */
function amountsAt(source: Omit<FigureCitation, 'figure'>, known: KnownFigures): Amount[] {
  const out: Amount[] = [];
  // A payment's id given as the place is taken for what it is.
  const txId = source.txId ?? (source.path && /^tx_[0-9a-f]+$/.test(source.path.trim()) ? source.path.trim() : null);
  const paid = txId ? known.payments.get(txId.trim()) : undefined;
  if (paid) out.push(paid);
  if (source.path) {
    for (const f of lookUp(known.digest, source.path)) {
      if (MODEL_WORDS.test(f.path)) continue;
      if (typeof f.value === 'number' && isMoneyField(f.key)) out.push(amountOf(f.value, f.path));
      else if (typeof f.value === 'string') out.push(...figuresIn(f.value).map((x) => ({ pence: x.pence, sign: 0 as const })));
    }
  }
  return out;
}

const WHY: Record<FigureProblem['why'], string> = { 'not-found': '', 'no-source': ' (no source given)', 'wrong-source': ' (its source differs)', 'wrong-way': ' (the other way round)' };
/** A problem as it is told and kept: "£312", "£312 (no source given)". */
export const problemText = (p: FigureProblem): string => `${p.figure}${WHY[p.why]}`;

/** The £ figures of these texts that are not grounded, each once, as written. */
export function figureProblems(texts: FigureText[], cited: FigureCitation[], known: KnownFigures): FigureProblem[] {
  const sources = new Map<number, Omit<FigureCitation, 'figure'>[]>();
  for (const c of cited) {
    const f = figuresIn(c.figure)[0] ?? figuresIn(`£${c.figure.trim()}`)[0];
    if (f) sources.set(f.pence, [...(sources.get(f.pence) ?? []), c]);
  }
  const all = [...known.all];
  const out = new Map<string, FigureProblem>();
  for (const { text, sources: own = [] } of texts) {
    for (const f of figuresIn(text)) {
      if (out.has(f.text)) continue;
      const named = sources.get(f.pence) ?? [];
      // One the review gives a source for stands or falls by it. Otherwise: the evidence beside it, or the headline figures.
      const from = named.length ? named.flatMap((s) => amountsAt(s, known)) : [...own.flatMap((s) => amountsAt(s, known)), ...known.headline];
      const right = from.filter((a) => gives(f, a.pence));
      if (right.some((a) => !f.sign || !a.sign || f.sign === a.sign)) continue;
      // Written with pence, it is hardly ever another amount by chance. A round one ("£200.00") is no more telling than "£200".
      if (!named.length && !right.length && f.toThePenny && f.pence % 100 !== 0 && known.all.has(f.pence)) continue;
      out.set(f.text, { figure: f.text, why: right.length ? 'wrong-way' : !all.some((v) => gives(f, v)) ? 'not-found' : named.length ? 'wrong-source' : 'no-source' });
    }
  }
  return [...out.values()].slice(0, 20);
}
