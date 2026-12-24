// Which figures of an answer about a company the app computed (docs/FORMULAS.md §22, "Questions about a
// company"). It reads a figure as Ask does (`markFigures`, ask-figures.ts: its currency, sign, kind and dates),
// against what a company's tools give, whose results are not Ask's:
//
// - a box's number on a VAT return or a CT600 ("box": 440) says which box it is, and is no amount;
// - a figure is what it is called: net assets are not net current assets, nor profit turnover, and box 1's
//   amount is not box 4's (`METRICS`). A name neither side has is no reason to doubt it;
// - a cost, or money out, is negative in the results and usually said without a sign. A profit, net assets
//   and the like are results that go either way: said without a sign they are positive, and a loss is one;
// - the amounts in the answer's own words are checked too: each must be one that a tool gave, or that the
//   question asked about.

import type { AskFigure, AskStep } from '../shared/ask';
import { markFigures } from './ask-figures';

// ─── What the results give ───────────────────────────────────────────────────────────────────────────

/** A number a result gives, with what the result calls it. */
interface Fact {
  kind: 'amount' | 'percent' | 'count';
  value: number;
  /** Its key and, where it is one of a list, what the entry is called, in words: "amount Turnover". */
  name: string;
  /** The box it is in. */
  box?: number;
  metric?: Metric;
}

const PERCENT_KEY = /percent/i;
const COUNT_KEY = /^(count|of|listed|notInPounds|.*LeftOut)$/;
/** What an entry of a list is called. */
const NAMED_BY = ['line', 'label', 'what', 'name', 'description'] as const;
const DATE_TEXT = /^\d{4}-\d{2}(?:-\d{2})?$/;

/** `netCurrentAssets` as words. */
const words = (key: string) => key.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

interface Result {
  facts: Fact[];
  dates: string[];
  /** The VAT return's direction, as the result says it. */
  direction?: string;
}

function read(value: unknown, key: string, within: string, box: number | undefined, out: Result): void {
  if (typeof value === 'number') {
    if (key === 'box' || !Number.isFinite(value)) return;
    const name = `${words(key)} ${within}`.trim();
    const kind = PERCENT_KEY.test(key) ? 'percent' : COUNT_KEY.test(key) ? 'count' : 'amount';
    const metric = kind === 'amount' ? metricOf(name, box) : undefined;
    out.facts.push({ kind, value, name, ...(box === undefined ? {} : { box }), ...(metric ? { metric } : {}) });
  } else if (typeof value === 'string') {
    if (DATE_TEXT.test(value)) out.dates.push(value);
    if (key === 'direction') out.direction = value;
  } else if (Array.isArray(value)) for (const v of value) read(v, key, within, box, out);
  else if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const called = NAMED_BY.map((k) => o[k]).find((x): x is string => typeof x === 'string');
    const inBox = typeof o.box === 'number' ? o.box : box;
    // An entry's own name says what its amounts are; without one, the key it is under does ("atTheEnd").
    const inside = called ? called.toLowerCase() : [within, words(key)].filter(Boolean).join(' ');
    for (const [k, v] of Object.entries(o)) read(v, k, inside, inBox, out);
  }
}

/** A step's result, from its text ("Result of step 1 (company_vat):" and its JSON); empty when it is not whole JSON. */
function resultOf(step: AskStep): Result {
  const out: Result = { facts: [], dates: [] };
  const at = step.resultText.indexOf('{');
  if (at < 0 || step.error) return out;
  try {
    read(JSON.parse(step.resultText.slice(at)), '', step.tool === 'company_director_loan' ? 'director’s loan' : step.tool === 'company_ct' ? 'corporation tax' : '', undefined, out);
  } catch {
    return { facts: [], dates: [] };
  }
  return out;
}

// ─── What figures are called ─────────────────────────────────────────────────────────────────────────

type Metric = 'net-current' | 'net-assets' | 'net-vat' | 'reserves' | 'profit-before-tax' | 'losses' | 'profit' | 'turnover' | 'loan' | 'tax';

/** What a name says a figure is: the first that fits. */
const METRICS: readonly [Metric, RegExp][] = [
  ['net-current', /\bnet current (?:assets|liabilities)\b/i],
  ['net-assets', /\b(?:total )?net (?:assets|liabilities)\b|\bshareholders.? funds\b|\bcapital and reserves\b/i],
  ['net-vat', /\bnet vat\b|\bvat (?:to (?:pay|reclaim)|payable|repayable|owed|bill)\b/i],
  ['loan', /\bloan\b/i],
  ['reserves', /\breserves?\b/i],
  ['profit-before-tax', /\bprofit (?:or loss |\(loss\) )?before tax\b|\bpre-tax profit\b/i],
  // Losses brought or carried forward, or used, are an amount of their own, not a profit below nothing.
  ['losses', /\blosses\b|\bloss (?:brought|carried|relief|used)\b/i],
  ['profit', /\bprofits?\b|\bloss(?:es)?\b/i],
  ['turnover', /\bturnover\b|\btotal sales\b|^sales\b/i],
  ['tax', /\bcorporation tax\b|^tax\b/i],
];
/** The names given to a value by its key or its entry; box 5 is net VAT, whatever its label. */
function metricOf(name: string, box?: number): Metric | undefined {
  // Turnover "with vat" and a loan's own entries are named by what they are under; "profit and loss account" names a statement.
  const said = name.replace(/\bprofit and loss(?: account)?\b/gi, ' ');
  const found = METRICS.find(([, says]) => says.test(said))?.[0];
  return found === 'tax' && box !== undefined ? undefined : found;
}

/** A plain "profit" may be either; every other name is its own. */
const fits = (said: Metric, is: Metric) => said === is || (said === 'profit' && is === 'profit-before-tax');
/** Said "after tax", profit is not the profit before it. */
const AFTER_TAX = /\bafter tax\b/i;

/** Names that are one figure each: where a result gives a figure of that name, no other of its figures is it. */
const ONE_FIGURE: ReadonlySet<Metric> = new Set(['net-current', 'net-assets', 'net-vat', 'reserves', 'profit-before-tax', 'profit']);
/** Results that go either way: said without a sign, each is what it says it is. */
const EITHER_WAY: ReadonlySet<Metric> = new Set(['net-current', 'net-assets', 'reserves', 'profit-before-tax', 'profit']);
const BELOW_NOTHING = /\b(?:loss(?:es)?|liabilities|deficit|negative|shortfall|overdrawn|below nothing)\b/i;
/** Words that say money came in. */
const CAME_IN = /\b(?:received|money in|income|turnover|sales|refund(?:ed)?|came in|paid in)\b/i;
const TO_PAY = /\b(?:to pay|payable|owed? (?:to )?hmrc|due to hmrc)\b/i;
const TO_RECLAIM = /\b(?:to reclaim|reclaimable|repayable|refund|due from hmrc)\b/i;
/** Ask's own names for figures, which would be looked for under Ask's own keys: taken off what is given to its reader. */
const ASKS_NAMES = /\b(?:net worth|net|balances?|average|spendable|set aside|changed?|difference)\b/gi;

/** The values of a result a figure of this name may be, as Ask's reader takes them: signed, and without a sign where it need not be said. */
function valuesFor(label: string, r: Result): { amount: number[]; percent: number[]; count: number[]; dates: string[] } {
  const box = /\bbox (\d{1,3})\b/i.exec(label)?.[1];
  const said = metricOf(label);
  const amount: number[] = [];
  const given = Boolean(said && ONE_FIGURE.has(said) && r.facts.some((f) => f.metric && fits(said, f.metric)));
  for (const f of r.facts) {
    if (f.kind !== 'amount' || (box === undefined && given && !f.metric)) continue;
    // "Box 1": the amount in box 1, and no other. Box 5 is net VAT too.
    if (box !== undefined && f.box !== Number(box) && !(box === '5' && f.metric === 'net-vat' && f.box === undefined)) continue;
    if (box === undefined && said && f.metric && !(fits(said, f.metric) && !(said === 'profit' && f.metric === 'profit-before-tax' && AFTER_TAX.test(label)))) continue;
    if (f.metric === 'net-vat' && r.direction && ((TO_PAY.test(label) && /reclaim/.test(r.direction)) || (TO_RECLAIM.test(label) && /to pay/.test(r.direction)))) continue;
    if (f.metric && EITHER_WAY.has(f.metric)) {
      // "Loss £89,000" is a profit of −£89,000, and only that; "Profit £89,000" is not.
      const below = BELOW_NOTHING.test(label.replace(/\(?(?:loss|liabilities)\)/gi, ' ').replace(/\bnet current liabilities\b|\bnet liabilities\b/gi, 'liabilities'));
      if (below && f.value < 0) amount.push(-f.value, f.value);
      else if (!below) amount.push(f.value);
    } else if (f.value < 0) amount.push(...(CAME_IN.test(label) ? [f.value] : [f.value, -f.value]));
    else amount.push(f.value);
  }
  return { amount, percent: r.facts.filter((f) => f.kind === 'percent').map((f) => f.value), count: r.facts.filter((f) => f.kind === 'count').map((f) => f.value), dates: r.dates };
}

/** A step as Ask's reader sees it: only the values a figure may be. */
const stepWith = (s: AskStep, values: object): AskStep => ({ ...s, resultText: JSON.stringify(values) });

// ─── The answer's words ──────────────────────────────────────────────────────────────────────────────

/** Amounts of money in words: after a pound sign or GBP (including signed/bracketed), before "pounds", with pence, comma-grouped, or scaled (k/m/bn). */
const AMOUNTS = /(?:£|\bGBP)\s?[-−(]?\d(?:[\d,]*\d)?(?:\.\d+)?\)?(?:\s?(?:k|m|bn|thousand|million|billion)\b)?|\b\d(?:[\d,]*\d)?(?:\.\d+)?\s?(?:pounds|GBP)\b|(?<![\d.,£-])\d(?:[\d,]*\d)?\.\d{2}(?![\d%]|\s?(?:%|per cent|percent))|(?<![\d.,£-])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d%]|\s?(?:%|per cent|percent|shares?|units?|days?|months?|years?|employees?|returns?))|(?<![\d.,£a-z-])\d+(?:\.\d+)?\s?(?:k|m|bn)\b/gi;
/** As the reader takes it: "1,101.75 pounds" or "£(987,654)" is £1,101.75 / £987,654. */
const asPounds = (amount: string) => `£${amount.replace(/£|GBP|pounds|[-−()]/gi, '').trim()}`;
const plain = (amount: string) => asPounds(amount).replace(/,/g, '').replace(/\.00$/, '').toLowerCase();

/** The amounts in an answer's words that no tool gave (whichever way round) and the questions did not name: each once, as written. */
function madeUp(answer: string, steps: readonly AskStep[], questions: readonly string[]): string[] {
  const asked = new Set(questions.flatMap((q) => q.match(AMOUNTS) ?? []).map(plain));
  const given = steps.map((s) => stepWith(s, { amount: resultOf(s).facts.filter((f) => f.kind === 'amount').map((f) => Math.abs(f.value)) }));
  const out = new Map<string, string>();
  for (const found of answer.match(AMOUNTS) ?? []) {
    const key = plain(found);
    if (asked.has(key) || out.has(key)) continue;
    if (!markFigures([{ label: '', value: asPounds(found), step: null }], given)[0]!.computed) out.set(key, found.trim());
  }
  return [...out.values()];
}

// ─── The check ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Which figures of an answer about a company the app computed, and which amounts in its words it did not.
 * `earlier` are the steps of the conversation's earlier questions: the answer's words may go back to them.
 */
export function checkCompanyFigures(out: { answer: string; figures: { label: string; value: string; step: number | null }[] | null }, steps: readonly AskStep[], opts: { questions?: readonly string[]; earlier?: readonly AskStep[] } = {}): { figures: AskFigure[]; madeUp: string[] } {
  const results = new Map(steps.map((s) => [s, resultOf(s)]));
  const figures = (out.figures ?? []).slice(0, 20).map((f) => {
    const label = `${f.label} ${f.value}`;
    const seen = steps.map((s) => stepWith(s, valuesFor(label, results.get(s)!)));
    // The name is judged here; the reader is given the figure alone.
    const [marked] = markFigures([{ label: '', value: f.value.replace(ASKS_NAMES, ' '), step: f.step }], seen);
    return { ...marked!, label: f.label.slice(0, 200), value: f.value.slice(0, 100) };
  });
  return { figures, madeUp: madeUp(out.answer, [...steps, ...(opts.earlier ?? [])], opts.questions ?? []) };
}
