// Checking the £ figures a month in review writes (docs/AGENTS.md, "Checking a review"). Each must be
// traceable to one thing the app has:
//   - the place in the digest, or the payment, the review says it is from (its `figures`, or the
//     evidence of the key point or action it is in), which must hold that very amount;
//   - with no source given, one of the month's few headline figures; or an amount written to the penny
//     that the digest or a payment has exactly.
// A whole-pound figure that only happens to equal something somewhere is not grounded: a month's digest
// and two years of payments hold about 60% of the whole pounds up to £500 (demo data), and the sums and
// differences of any two of them hold every one, which is what this check used to accept.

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
  /** not-found: nowhere in the data. no-source: in the data somewhere, but the review does not say where from. wrong-source: what it names does not give it. */
  why: 'not-found' | 'no-source' | 'wrong-source';
}

export interface KnownFigures {
  digest: unknown;
  /** Each payment's amount in pence, without its sign; null when it is not in pounds. */
  payments: Map<string, number | null>;
  /** The month's headline figures (HEADLINE), in pence: known without saying where from. */
  headline: number[];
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

const abs = (v: number) => Math.abs(toMinor(v));

/** Every amount in a digest, in pence without its sign, with where it is. A figure the app gives in words ("£210 a month over the last 3 months") counts too. */
export function moneyIn(digest: unknown): { path: string; pence: number }[] {
  const out: { path: string; pence: number }[] = [];
  const walk = (v: unknown, at: string, key: string) => {
    if (MODEL_WORDS.test(at)) return;
    if (typeof v === 'number') {
      if (Number.isFinite(v) && isMoneyField(key)) out.push({ path: at, pence: abs(v) });
    } else if (typeof v === 'string') for (const f of figuresIn(v)) out.push({ path: at, pence: f.pence });
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k, k);
  };
  walk(digest, '', '');
  return out;
}

/** What a review of this digest, with this file of payments beside it (transactions.jsonl), may quote. */
export function indexFigures(digest: unknown, transactions: string): KnownFigures {
  const found = moneyIn(digest);
  const payments = new Map<string, number | null>();
  for (const line of transactions.split('\n')) {
    if (!line.trim()) continue;
    const t = JSON.parse(line) as { id?: unknown; amount?: unknown; currency?: unknown };
    if (typeof t.id !== 'string' || typeof t.amount !== 'number') continue;
    payments.set(t.id, t.currency === undefined ? abs(t.amount) : null);
  }
  return {
    digest,
    payments,
    headline: [...new Set(found.filter((f) => HEADLINE.some((re) => re.test(f.path))).map((f) => f.pence))],
    all: new Set([...found.map((f) => f.pence), ...[...payments.values()].filter((v) => v !== null)]),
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
  pence: number;
  /** Written to the penny. */
  toThePenny: boolean;
  /** What it was rounded to, in pence, when it is written as a rounded one: "about £900" to £50, "£1.2k" to £100. */
  rounded?: { to: number; way: Rounding };
}

const OVER = 'just over|over|above|more than|at least';
const UNDER = 'just under|under|below|less than|nearly|almost|up to|at most';
const ABOUT = 'about|around|roughly|approximately|circa|near|some';
const FIGURE = new RegExp(`(?:\\b(${OVER}|${UNDER}|${ABOUT})\\s+|(~)\\s*)?[−–-]?\\s?(£\\s?(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?(?:\\s?(k|thousand|m|mn|million|bn|billion)\\b)?)`, 'gi');
const TIMES: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mn: 1e6, million: 1e6, bn: 1e9, billion: 1e9 };

/** The roundest amount (£1, £5, £10, £50…) a figure is a whole number of, no more than a tenth of it: what "about £900" was rounded to. */
function roundTo(pence: number): number {
  let to = 100;
  for (let unit = 100, five = true; unit <= pence / 10; unit *= five ? 5 : 2, five = !five) if (pence % unit === 0) to = unit;
  return to;
}

export function figuresIn(text: string): WrittenFigure[] {
  return [...text.matchAll(FIGURE)].map((m) => {
    const [, word, tilde, written, whole, decimals, scale] = m;
    const times = scale ? TIMES[scale.toLowerCase()]! : 1;
    const pence = Math.round(Number(`${whole!.replace(/,/g, '')}.${decimals ?? 0}`) * times * 100);
    const way: Rounding | undefined = word ? (new RegExp(`^(?:${OVER})$`, 'i').test(word) ? 'over' : new RegExp(`^(?:${UNDER})$`, 'i').test(word) ? 'under' : 'about') : tilde || scale ? 'about' : undefined;
    const to = scale ? Math.round((times * 100) / 10 ** (decimals?.length ?? 0)) : roundTo(pence);
    return { text: written!.trim(), pence, toThePenny: !scale && decimals !== undefined, ...(way ? { rounded: { to, way } } : {}) };
  });
}

/** Is `source` the amount this figure gives: to the penny, to the pound either way (£142 or £143 for £142.40), or rounded as it says? */
export function gives(f: WrittenFigure, source: number): boolean {
  if (f.toThePenny) return source === f.pence;
  if (Math.floor(source / 100) * 100 === f.pence || Math.ceil(source / 100) * 100 === f.pence) return true;
  if (!f.rounded) return false;
  const over = source - f.pence;
  if (f.rounded.way === 'about') return Math.abs(over) <= f.rounded.to / 2;
  return f.rounded.way === 'over' ? over > 0 && over < f.rounded.to : over < 0 && -over < f.rounded.to;
}

/** The amounts, in pence, that a source holds: none when it leads nowhere, is not money, or is a model's own words. */
function amountsAt(source: Omit<FigureCitation, 'figure'>, known: KnownFigures): number[] {
  const out: number[] = [];
  // A payment's id given as the place is taken for what it is.
  const txId = source.txId ?? (source.path && /^tx_[0-9a-f]+$/.test(source.path.trim()) ? source.path.trim() : null);
  const paid = txId ? known.payments.get(txId.trim()) : undefined;
  if (paid !== undefined && paid !== null) out.push(paid);
  if (source.path) {
    for (const f of lookUp(known.digest, source.path)) {
      if (MODEL_WORDS.test(f.path)) continue;
      if (typeof f.value === 'number' && isMoneyField(f.key)) out.push(abs(f.value));
      else if (typeof f.value === 'string') out.push(...figuresIn(f.value).map((x) => x.pence));
    }
  }
  return out;
}

const WHY: Record<FigureProblem['why'], string> = { 'not-found': '', 'no-source': ' (no source given)', 'wrong-source': ' (its source differs)' };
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
      if ([...named, ...own].some((s) => amountsAt(s, known).some((v) => gives(f, v)))) continue;
      if (known.headline.some((v) => gives(f, v))) continue;
      if (f.toThePenny && known.all.has(f.pence)) continue;
      out.set(f.text, { figure: f.text, why: !all.some((v) => gives(f, v)) ? 'not-found' : named.length ? 'wrong-source' : 'no-source' });
    }
  }
  return [...out.values()].slice(0, 20);
}
