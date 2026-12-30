// What Ask gives the model, and what it takes back as the app's own (docs/FORMULAS.md §19):
// - `fitResult` cuts a tool's result to the size the model reads by leaving out whole entries of its
//   longest lists, never part of one, and says how many;
// - `markFigures` says which figures of an answer the app computed. A figure is compared with the typed
//   values of the results (money with its currency and sign, per cent, counts, dates), never with
//   digits that happen to be in a date, an id or a description.

import type { AskFigure, AskStep } from '../shared/ask';
import { today } from '../shared/dates';
import { toMinor } from '../shared/money';
import { figuresIn, gives } from './agents/known-figures';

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
  /** Where in the result it is: "netWorth.end", "rows.amount". */
  path: string;
  /** What the whole result is about, when it is one or the other: its totals are spending, or money in. */
  about?: 'spending' | 'income';
  /** Of a day still to come: under a `projected` field, or in the projection tool's result. */
  projected?: true;
  /** A tax return's settling with HMRC: still yours to pay, due back to you, paid already, or the tax for the whole year. */
  settles?: 'pay' | 'back' | 'paid' | 'whole';
}

interface Typed {
  /** One object of the result gives both, so a bare "Paid in" or "Value" can be told from the other. */
  hasPaidInAndValue?: boolean;
  values: TypedValue[];
  /** Days, months and years the result gives as such: "2026-03-25", "2026-03", "2026". */
  dates: { date: string; projected?: true }[];
  /** What it names of yours (a payee, a goal, a fund): a word in one says nothing of the figure. */
  names: string[];
}

const NAME_KEY = /^(?:name|label|payee|description|category)$/;
/** Names of the app's own: what an assumption or a scenario is called. */
const OWN_NAMES = /(^|\.)(?:assumptions|scenario|otherScenarios|projected)(\.|$)/;
const COUNT_KEY = /^(count|payments|months|monthsComplete|monthsCounted|listed|of|.*Count|.*LeftOut|.*[dD]ays|daysLeft|years|units|notInPounds)$/;
const PERCENT_KEY = /percent/i;
/** Text the tools give as an amount in its own currency: "-25 MYR". */
const AMOUNT_TEXT_KEYS = new Set(['original', 'ownCurrency']);
const DATE_TEXT = /^\d{4}-\d{2}(?:-\d{2})?(?: to \d{4}-\d{2}(?:-\d{2})?)?$/;

function typedOf(value: unknown, key = '', path = '', currency = 'GBP', out: Typed = { values: [], dates: [], names: [] }): Typed {
  const ahead = /(^|\.)projected(\.|$)/.test(path) ? { projected: true as const } : {};
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.values.push({ ...(COUNT_KEY.test(key) ? { kind: 'count' as const } : PERCENT_KEY.test(key) ? { kind: 'percent' as const } : { kind: 'money' as const, currency }), value, key, path, ...ahead });
  } else if (typeof value === 'string') {
    if (NAME_KEY.test(key) && !OWN_NAMES.test(path)) out.names.push(value);
    if (DATE_TEXT.test(value)) out.dates.push(...value.split(' to ').map((date) => ({ date, ...ahead })));
    else if (key === 'year' && /^\d{4}$/.test(value)) out.dates.push({ date: value, ...ahead });
    else if (AMOUNT_TEXT_KEYS.has(key)) {
      const m = /^(-?\d+(?:\.\d+)?) ([A-Z]{3})$/.exec(value);
      if (m) out.values.push({ kind: 'money', currency: m[2]!, value: Number(m[1]), key, path });
    }
  } else if (Array.isArray(value)) for (const v of value) typedOf(v, key, path, currency, out);
  else if (value && typeof value === 'object') {
    if ('paidIn' in value && 'value' in value) out.hasPaidInAndValue = true;
    // An amount beside its currency is in it.
    const own = 'currency' in value && typeof value.currency === 'string' ? value.currency : currency;
    for (const [k, v] of Object.entries(value)) typedOf(v, k, path ? `${path}.${k}` : k, own, out);
  }
  return out;
}

/**
 * Which way a tax return's figure settles with HMRC. A balance there is what you owe, so its sign is the other way
 * round from money of yours, and `dueBack` is the same amount above nothing. HMRC's own figures say which by its outcome.
 */
function settlesOf(v: TypedValue, outcome: unknown): TypedValue['settles'] {
  if (v.kind !== 'money' || v.value === 0) return undefined;
  if (/^(?:tax\.dueBack|payments\.januaryCredit)$/.test(v.path)) return 'back';
  if (/^tax\.(?:takenOffAlready|paidOnAccountAlready)$/.test(v.path)) return 'paid';
  if (v.path === 'tax.forTheYear') return 'whole';
  if (/^(?:tax\.(?:balance|leftToPay)|payments\.\w+|orThroughYourTaxCode\.\w+)$/.test(v.path)) return v.value > 0 ? 'pay' : 'back';
  if (/^hmrcWorkedOut\.(?:amount|outstanding)$/.test(v.path)) return outcome === 'overpaid' ? 'back' : outcome === 'underpaid' ? 'pay' : undefined;
  return undefined;
}

/** The result a step was given, from its text ("Result of step 1 (month):" and its JSON). Nothing when it is not whole JSON. */
function resultOf({ tool, resultText: text }: Pick<AskStep, 'tool' | 'resultText'>): Typed {
  const at = text.indexOf('{');
  if (at < 0) return { values: [], dates: [], names: [] };
  try {
    const result = JSON.parse(text.slice(at)) as Record<string, unknown>;
    const typed = typedOf(result);
    // `spending_by` says what it groups spending by; `compare` says its measure.
    const about = result.measure === 'money in' ? 'income' : result.measure === 'spending' || typeof result.by === 'string' ? 'spending' : undefined;
    if (about) for (const v of typed.values) v.about = about;
    if (tool === 'self_assessment') {
      const outcome = (result.hmrcWorkedOut as { outcome?: unknown } | undefined)?.outcome;
      for (const v of typed.values) {
        const settles = settlesOf(v, outcome);
        if (settles) v.settles = settles;
      }
    }
    // A projection starts from today's figures and is one all the same: balances gives what is so today.
    if (tool === 'projection') for (const v of [...typed.values, ...typed.dates]) v.projected = true;
    return typed;
  } catch {
    return { values: [], dates: [], names: [] };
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
/** What a word or letter after a number makes of it. */
const MULTIPLIERS: Record<string, number> = { p: 0.01, pence: 0.01, hundred: 100, k: 1000, thousand: 1000, m: 1e6, mn: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };
const two = (n: string | number) => String(n).padStart(2, '0');
const monthNumber = (name: string) => two(MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1);

/** A figure's numbers and dates, apart: a day or a year is never one of its numbers. */
function partsOf(written: string): FigureParts {
  const dates: FigureParts['dates'] = [];
  let text = written.replace(/[−‒]/g, '-');
  // Digits right after a currency, or that go on from other digits, are an amount: "£25 March 2026" is £25.
  const amountBefore = (before: string) => /[£€$¥][+-]?\s?[+-]?$|[\d.,]$/.test(before) || CURRENCIES.has(/(?:^|[^A-Za-z])([A-Z]{3})\s?[+-]?$/.exec(before)?.[1] ?? '');
  const take = (re: RegExp, test: (m: string[]) => (date: string) => boolean) => {
    text = text.replace(re, (...m: unknown[]) => {
      const at = m.findIndex((x) => typeof x === 'number');
      const [whole, offset, all] = [m[0] as string, m[at] as number, m[at + 1] as string];
      if (/^\d/.test(whole) && amountBefore(all.slice(0, offset))) return whole;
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
  for (const m of text.matchAll(/(?<![\w£€$¥.])([+-])?\s?(?:([£€$¥])|([A-Z]{3})(?=[ +\-\d]))?\s?([+-])?(\d+(?:\.\d+)?)(\s*)(%|[A-Za-z]+)?(?: (cent))?/g)) {
    const [, before, symbol, code, after, digits, gap, unit, cent] = m;
    const sign = before === '-' || after === '-' ? -1 : before === '+' || after === '+' ? 1 : 0;
    const n: FigureNumber = { value: Number(digits), sign };
    if (symbol) Object.assign(n, { kind: 'money', currency: SYMBOLS[symbol] });
    else if (code && CURRENCIES.has(code)) Object.assign(n, { kind: 'money', currency: code });
    else if (unit === '%' || /^percent$/i.test(unit ?? '') || (/^per$/i.test(unit ?? '') && cent)) n.kind = 'percent';
    else if (unit && /^[A-Z]{3}$/.test(unit) && CURRENCIES.has(unit)) Object.assign(n, { kind: 'money', currency: unit });
    else if (unit && COUNTED.test(unit)) n.kind = 'count';
    // "£2k" is £2,000, never £2. Any other letters joined to the digits ("2x") are not a figure of the app's.
    const times = unit ? MULTIPLIERS[unit.toLowerCase()] : undefined;
    if (times !== undefined) n.value = Math.round(n.value * times * 100) / 100;
    else if (unit && !gap && !n.kind) n.value = NaN;
    else if (unit && !gap && symbol) n.value = NaN;
    if (unit && /^(?:p|pence)$/i.test(unit) && !symbol) Object.assign(n, { kind: 'money', currency: 'GBP' });
    numbers.push(n);
  }
  return { numbers, dates };
}

/** Words that say money went out, or is owed. */
const SAYS_OUT = /\b(money out|out|spen[dt]|spending|overspent|costs?|paid (?:to|out|for)|bought|purchases?|bills?|owed?|owing|debts?|liabilit(?:y|ies)|overdrawn|withdraw(?:n|als?)|charged?|fees?|negative|shortfall)\b/i;
/** Words that say one amount is under another. */
const SAYS_LESS = /\b(less|fewer|down|lower|below|decreased?|reduced|fell|fall|drop(?:ped)?|negative|shortfall)\b/i;
/** Words that say money came in, or one amount is over another. "Paid in December" is when, not which way. */
const SAYS_IN = new RegExp(`\\b(money in|paid in(?! (?:${MONTH}|(?:19|20)\\d{2})\\b)|came in|income|received|earned|wages?|salary|refund(?:ed|s)?|more|up|higher|above|increased?|rose|surplus|left over|saved|positive)\\b`, 'i');
/** Words that say tax is yours to pay: "Left to pay", "Tax owed", "Tax bill", "Tax due by 31 January". */
const SAYS_TO_PAY = /\b(?:to pay|pay|payable|owe|owing|owed(?! (?:back|to (?:you|me|us))\b)|bill|underpa(?:id|yment)|payments?|(?:tax|balance|amount) due(?! back\b)(?! to (?:you|me|us)\b))\b/i;
/** Words that say tax is yours to pay unless others say it is coming back: "Still due" and "To be paid", but not "Refund due". */
const SAYS_DUE = /\b(?:due|outstanding|(?:to|must|should) be paid|be paid to HMRC)\b/i;
/** Words that say tax is still to pay, so neither the whole year's nor any of what was paid already. */
const SAYS_LEFT = /\b(?:left (?:to (?:pay|be paid)|owing)|still|remaining|outstanding|underpaid|(?:due|owed|owing|pay|payable|bill)\b.*\bafter)\b/i;
/** Words that say tax was paid, or taken off before you had it. "To be paid", "not yet paid" and "not been paid" are not. */
const SAYS_PAID = /(?<!\b(?:be|not|yet|never)(?: been)? )\b(?:paid|made|taken off|deducted|withheld|collected)\b|\b(?:PAYE|at source)\b/i;
/** What tax paid ahead is called, when nothing after it says it is still to come: "Your payments on account". */
const PAID_AHEAD = /^\W*(?:(?:your|total|the|all|HMRC) )*payments? on account\b(?!.*\b(?:to|due|by|payable|owed?|owing|must|will|should)\b)/i;
/** Words that tell you to pay, or say you will: "Pay HMRC", "You will pay". The "pay" in "taken off your pay" is wages. */
const SAYS_PAY_IT = /^\W*pay\b|\b(?:to|will|must|should|shall|can|now|please) pay\b|\bpay HMRC\b/i;
/** Words that say it was paid already, so is not what there is to pay. */
const SAYS_PAID_ALREADY = /\balready (?:been )?(?:paid|made|taken off|deducted|withheld)\b|\b(?:paid|made|taken off|deducted|withheld)(?: on account)? already\b/i;
/**
 * Words that say HMRC is the one paying: "Tax payable by HMRC", "You're owed", "HMRC is due to pay you". Their "owed"
 * and "pay" are not yours. "Due by HMRC's deadline" is when, not who.
 */
const HMRC_PAYS = new RegExp(
  [
    `\\b(?:payments?(?: due)?|due|owed|payable|paid|made) (?:from|by) HMRC\\b(?!['’]s\\b| (?:\\w+ )?deadline\\b)`,
    `\\bHMRC\\b[^.,;:]{0,30}?\\b(?:(?:re)?pay(?:s|ing)?|owes?) (?:back )?(?:you|me|us)\\b`,
    `\\bHMRC (?:must|will|should|has to|needs to|is (?:due )?to) (?:re)?pay\\b`,
    `\\bHMRC to (?:repay|pay back)\\b(?! (?:to )?HMRC\\b)`,
    `\\b(?:you(?: are|['’]re)|I(?: am|['’]m)|we(?: are|['’]re)) (?:owed|due(?! to\\b))\\b`,
    `\\b(?:payable|payments?(?: due| owed)?) to (?:you|me|us)\\b`,
    `\\b(?:refund|rebate|repayment) (?:payments?|payable)\\b`,
    `\\bbe paid (?:out )?(?:back|(?:in)?to (?:you|me|us|your|my|our))\\b`,
    `\\bbe paid\\b[^.,;:]{0,30}? by HMRC\\b(?!['’]s\\b| (?:\\w+ )?deadline\\b)`,
    `\\b(?:you|I|we)(?: are|['’]re| am|['’]m)?(?: due| owed)? (?:to|must|should|will) be paid\\b`,
  ].join('|'),
  'gi',
);
/**
 * Words that say you are the one paying it back: "You must repay HMRC", "Repayment to HMRC", "Pay HMRC back". Tested once
 * what says HMRC pays is taken out, so "HMRC will repay you" is none of them; nor is "Refund due to HMRC error".
 */
const YOU_REPAY = new RegExp(
  [
    `\\b(?:you|I|we)(?:['’]ll)?(?: \\w+){0,3} (?:repay|pay (?:it |tax )?back)\\b(?! (?:to )?(?:you|me|us)\\b)`,
    `(?<!\\bHMRC\\b[^.,;:]{0,30})\\b(?:repay(?:ing)?|pay(?:ing)? (?:it |tax )?back)\\b(?! (?:to )?(?:you|me|us)\\b)`,
    `\\bpay(?:ing)? HMRC back\\b`,
    `\\b(?:to|must|should|will) return to HMRC\\b`,
    `\\brepayments? (?:you|I|we) (?:must|should|will|have to|need to) make\\b`,
    `\\b(?:repayments?|repayable|refund(?:s|ed)?|(?:due|owed) back)(?: (?:due|owed|payable|made))? to HMRC\\b(?! (?:errors?|mistakes?|delays?)\\b)`,
  ].join('|'),
  'i',
);
/** The pay a job gives you, which is nothing to pay; and payments, which may be made or still to come. */
const PAY_YOU_GET = /\b(?:your|my|our|gross|off|from|through) pay\b|\bpayments?\b/gi;
/** Words that say what was paid or taken off is not this figure, but is set against it: "Balance after tax deducted". */
const NOT_THE_PAID = /(?:\b(?:be|after|less|net of|not|never|without|besides|minus|outside|on top of|too little|not enough|includ(?:es|ing)|plus|and)\b|n['’]t\b).*\b(?:paid|made|taken off|deducted|withheld|collected|PAYE|at source)\b/i;
/** Words that say a tax code collects it: a bill, though it is taken off your pay. */
const BY_TAX_CODE = /\btax code\b|\bcod(?:ed|ing)\b/i;
/** Words that say tax is coming back to you: "Refund due", "Overpaid", "HMRC owes you". */
const SAYS_DUE_BACK = /\b(?:refund(?:ed|s|able)?|repa(?:id|yment|yable)|rebate|reclaim|overpa(?:id|yment)|credit|too much|excess|HMRC owes|(?:repay|repays|repaying) (?:you|me|us)|(?:due|owed|paid|pay|money|tax) back|(?:due|owed|back) to (?:you|me|us))\b/i;
/** Changes: which way they go is said by "less" and "more", not by money going in or out. */
const CHANGES = /^(difference|change|changePercent)$/;
const SAYS_CHANGE = /\b(?:changed?|difference)\b/i;

/**
 * What a figure is called, and the values that are it: a "Net" of £412.50 is not money out of £412.50 in
 * the same result. A figure with several of these names may be any of them; one with none, any value.
 */
const METRICS: { says: RegExp; is: (v: TypedValue, said: string) => boolean }[] = [
  // The estate's net worth is its total: its assets and its debts are not. A projection's is its median, low or high.
  { says: /\bnet worth\b/i, is: (v, said) => /(^|\.)(netWorth\.|estate\.total$)/.test(v.path) && (!SAYS_CHANGE.test(said) || CHANGES.test(v.key)) },
  { says: /\bnet\b(?! (?:worth|of)\b)/i, is: (v) => v.key === 'net' },
  // "Net spending", "Spent, net of refunds": what was spent less its refunds, not what was paid before them.
  { says: /\bnet (?:spen[dt]|spending)\b|\bspen(?:t|d|ding) net\b|\bnet of refunds?\b/i, is: (v) => v.key === 'spent' || v.key === 'total' },
  // A projected pot can be called a balance: it is marked projected whatever it is called.
  { says: /\bbalances?\b/i, is: (v) => v.projected === true || ['balance', 'ownCurrency', 'everydayTotal', 'balanceAtIt', 'dueBack', 'leftToPay'].includes(v.key) || /(^|\.)accounts\.value$/.test(v.path) },
  { says: SAYS_CHANGE, is: (v) => CHANGES.test(v.key) },
  { says: /\baverage\b/i, is: (v) => v.key === 'averagePerMonth' || /(^|\.)compared\./.test(v.path) },
  { says: /\bspendable\b/i, is: (v) => v.key === 'spendable' },
  { says: /\bset aside\b/i, is: (v) => v.key === 'setAside' || /(^|\.)pots\./.test(v.path) },
];

/** Is this the value the figure gives? The same amount to the penny (or as `about` says), of the same kind and currency, and the one it is called, before checking the sign. */
function sameMagnitude(n: FigureNumber, v: TypedValue, said: string, about?: (n: FigureNumber, v: TypedValue) => boolean): boolean {
  if (n.kind && n.kind !== v.kind) return false;
  // With no unit of its own a figure may be a count or pounds, never per cent or another currency.
  if (!n.kind && (v.kind === 'percent' || (v.kind === 'money' && v.currency !== 'GBP'))) return false;
  if (n.currency && n.currency !== v.currency) return false;
  if (!(Math.abs(Math.abs(v.value) - n.value) < 0.005) && !about?.(n, v)) return false;
  if (v.kind === 'money') {
    const named = METRICS.filter((m) => m.says.test(said));
    if (named.length && !named.some((m) => m.is(v, said))) return false;
  }
  return true;
}

/** Whether a tax figure's words fit which way it goes. Undefined when they say neither way ("Balance"), or both. */
function fitsSettling(settles: NonNullable<TypedValue['settles']>, said: string): boolean | undefined {
  const rest = said.replace(HMRC_PAYS, ' ');
  if (rest === said && YOU_REPAY.test(said)) return settles === 'pay';
  const back = rest !== said || SAYS_DUE_BACK.test(said);
  const toPay = SAYS_TO_PAY.test(rest) || (!back && SAYS_DUE.test(rest));
  if (back) return toPay ? undefined : settles === 'back';
  if (SAYS_LEFT.test(rest)) return settles === 'pay';
  if (SAYS_PAID_ALREADY.test(rest)) return settles === 'paid';
  // Only words of what was done: "Taken off your pay" and "Payments on account", not "Pay HMRC", "Payment to HMRC" or "Tax due".
  const paid = SAYS_PAID.test(rest) && !SAYS_PAY_IT.test(rest);
  if (settles === 'paid') return paid || PAID_AHEAD.test(rest);
  // And those words are of nothing else: "Tax deducted at source" and "Paid on account" are not what is left, due back or the whole year's.
  const others = rest.replace(PAY_YOU_GET, ' ');
  if (paid && !NOT_THE_PAID.test(rest) && !BY_TAX_CODE.test(rest) && !SAYS_TO_PAY.test(others) && !SAYS_DUE.test(others)) return false;
  return toPay ? settles !== 'back' : undefined;
}

/** Is it the same way round, by its sign or, with none written, by its words? */
function sameSign(n: FigureNumber, v: TypedValue, said: string): boolean {
  // A bill is not a refund of the same size. Words that say both, or neither ("Balance"), are left to the checks below.
  if (v.settles && !n.sign) {
    const fits = fitsSettling(v.settles, said);
    if (fits !== undefined) return fits;
  }
  const out = SAYS_OUT.test(said);
  const into = SAYS_IN.test(said);
  if (v.value > 0 && !n.sign) {
    // Money in is not money out, nor spending income, though neither has a sign.
    const isIn = /(^|\.)moneyIn(\.|$)|^rows\.amount$/.test(v.path) || v.about === 'income';
    const isOut = /(^|\.)(moneyOut|spent|paid|spending)(\.|$)/.test(v.path) || v.about === 'spending';
    if (out && !into && isIn) return false;
    // A refund came in, but is one of spending's own figures; so may be "more" or "up" in a change.
    if (into && !out && isOut && v.key !== 'refunds' && !CHANGES.test(v.key)) return false;
  }
  if (v.value >= 0) return n.sign >= 0 || v.value === 0;
  if (n.sign) return n.sign < 0;
  // Below nothing and written with no minus: only when the words say so ("Money out £412.50", "£50 less").
  return CHANGES.test(v.key) ? SAYS_LESS.test(said) && !into : out && !into;
}

/**
 * Words that say a figure is a projection: it is one then, or the model's own, and never computed. "Project" and
 * "projects" are what things are called (a garden project), and so can "forecast" be: only as a figure's own word.
 */
const SAYS_PROJECTED = /\b(?:projected|projecting|projections?|forecasted|forecasting|predict(?:ed|ions?|ing|s)?)\b|^\s*forecasts?\b|(?<!\bweather )\bforecasts?\b(?=\s*(?:$|[^\w\s]|\d)| (?:to|at|as|of|for|by|in|is|net|value|total|balance|spending|income)\b)/i;
const NUMBER_WORD = '(?:\\d+|an?(?: few| couple of)?|half an?|several|many|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty)';
const SPAN = '(?:days?|weeks?|months?|years?|decades?)';
/** Words that speak of a time still to come: "by the end of the month", "at retirement", "at age 60", "five years on". */
const SAYS_LATER = new RegExp(
  [
    `\\b(?:expect(?:ed|s)?|would|could|will(?!['’]s| writing)|eventual(?:ly)?|next (?:week|month|year|decade)|on (?:track|course)|head(?:ing|ed) (?:for|to|towards?))\\b`,
    `\\b(?:at|on|by|until|after|in|into|once|when (?:you|i)) (?:your |my |full )?retire(?:ment|d|s|ing)?\\b|\\b(?:on|after|before) retiring\\b|\\bpension age\\b`,
    `\\b(?:at|by|from|until) (?:the )?age (?:of )?\\d{2}\\b|\\baged \\d{2}\\b|\\bwhen (?:you|i)(?:['’](?:re|m)| are| am| turn| reach| get to) \\d{2}\\b|\\bat [5-9]\\d(?=\\s*(?:$|[£,;:()]|\\.(?!\\d)))`,
    `\\b(?:month|year)[- ]end\\b|\\b(?:end|close) of (?:the|this|next) (?:tax |calendar )?(?:month|year|decade)\\b`,
    `\\b${NUMBER_WORD}[- ]${SPAN}['’]? (?:time|from (?:now|today)|ahead|on|later|hence|outlook)\\b`,
    `\\bin (?:the )?(?:near |distant )?future\\b|\\bin the long(?:er)? (?:run|term)\\b`,
  ].join('|'),
  'i',
);
/** A length of time, to come unless what is said before it is of the past: "in five years", but not "up £500 over 12 months". */
const IN_TIME = new RegExp(`\\b(?:in|within|after|over) (?:the next |another )?${NUMBER_WORD} (?:more )?${SPAN}\\b`, 'gi');
const SAYS_PAST = /\b(?:spent|spen[dt]ing|paid|bought|earned|received|grew|grown|risen|rose|fell|fallen|gained|lost|went|made|was|were|had|last|past|previous|since|already|average|most|least|highest|lowest|biggest|largest|up|down)\b/i;
/** Words a figure of a time to come can have, and so can one of now: enough to look for it among the projected ones first. */
const LEANS_LATER = /\b(?:future|likely|estimated?|median|middle|outcome|outlook|trends?|retire(?:d|ment)?|(?:full|whole|entire) (?:month|year)|(?:more|extra)\b.*\b(?:needed|to (?:save|put))|needed (?:a|each|every|per) month|to (?:hit|reach|meet))\b/i;
/** Words that say a figure is of today. */
const SAYS_NOW = /(?<!\bfrom )\b(?:today|now|currently|at the moment|at present|so far|already)\b/i;
const LONG_MONTH = '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)';
/** "By the end of December", "by 31 December 2026", "until 2030", "the whole of December": a time that ends then. */
const ENDS = new RegExp(`\\b(by|until|till|before|(?:end|close|whole|all|rest|remainder) of) (?:the )?(?:(?:end|close|start|middle) of )?(?:(?:(\\d{1,2})(?:st|nd|rd|th)?(?: of)? )?${LONG_MONTH}\\b\\.?(?: (\\d{1,2})(?:st|nd|rd|th)?\\b(?![,.]?\\d))?(?:,? (20\\d{2})\\b)?|(20\\d{2})\\b(?![,/.]\\d))`, 'gi');

/** Whether what comes before a place in a text, in the same clause, is of the past. */
const pastBefore = (text: string, at: number): boolean => SAYS_PAST.test(text.slice(0, at).split(/[,;:–—](?!\d)/).at(-1)!);

/** Whether a text names a day, month or year after today. An amount ("£2,031") is none. */
function namesLater(text: string, now: string): boolean {
  const after = (y: string, m?: string, d?: string) => `${y}${m ? `-${m}` : ''}${d ? `-${two(d)}` : ''}` > now.slice(0, d ? 10 : m ? 7 : 4);
  if ([...text.matchAll(/\b(20\d{2})-(\d{2})(?:-(\d{2}))?\b/g)].some((m) => after(m[1]!, m[2], m[3]))) return true;
  if ([...text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/g)].some((m) => after(m[3]!, two(m[2]!), m[1]))) return true;
  if ([...text.matchAll(new RegExp(`(?:\\b(\\d{1,2})(?:st|nd|rd|th)? )?\\b${LONG_MONTH}\\.? (20\\d{2})\\b`, 'gi'))].some((m) => after(m[3]!, monthNumber(m[2]!), m[1]))) return true;
  // The month or year it ends with is not over yet when it is this one; with no year, the next there is.
  const ends = [...text.matchAll(ENDS)].some((m) => {
    const [, word, before, month, behind, year, alone] = m;
    if (!month) return alone! > now.slice(0, 4) || (alone === now.slice(0, 4) && !pastBefore(text, m.index));
    const day = before ?? behind;
    const on = (y: string) => (day ? `${y}-${monthNumber(month)}-${two(day)}` > now.slice(0, 10) : `${y}-${monthNumber(month)}` >= now.slice(0, 7));
    return on(year ?? now.slice(0, 4)) || (!year && !/of$/i.test(word!) && !pastBefore(text, m.index));
  });
  // A year on its own, a tax year ("2031/32") or a decade ("the 2030s").
  return ends || [...text.matchAll(/(?<![\d£€$¥.,/-])(20\d{2})(?:s|\/\d{2})?\b(?![,/.-]\d)/g)].some((m) => after(m[1]!));
}

/** Whether a text speaks of what has not happened yet. */
export const speaksAhead = (text: string, now: string = today()): boolean => SAYS_PROJECTED.test(text) || SAYS_LATER.test(text) || [...text.matchAll(IN_TIME)].some((m) => !pastBefore(text, m.index)) || namesLater(text, now);

/** Whether a text says it is of today, and of no time to come. */
export const speaksOfNow = (text: string, now: string = today()): boolean => SAYS_NOW.test(text) && !speaksAhead(text, now);

/**
 * A text without the names a result gives that speak of a time to come themselves (a goal called "House by 2030", an
 * "Example Retirement 2050 Fund"): what is said of one is not of that time.
 */
function withoutNames(text: string, names: readonly string[], now: string): string {
  const telling = [...new Set(names)].filter((x) => x.length > 2 && (speaksAhead(x, now) || LEANS_LATER.test(x))).sort((a, b) => b.length - a.length);
  return telling.reduce((t, x) => t.replace(new RegExp(`(?<!\\w)${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`, 'gi'), ' '), text);
}
/** A text as `withoutNames`, for the results of these steps. */
export const withoutNamesOf = (text: string, steps: readonly Pick<AskStep, 'tool' | 'resultText' | 'error'>[]): string => withoutNames(text, steps.flatMap((s) => (s.error ? [] : resultOf(s).names)), today());

/** A result's projected amounts, in its currency's main unit, that are not among its figures of now too. */
export function projectedAmounts(step: Pick<AskStep, 'tool' | 'resultText' | 'error'>): number[] {
  if (step.error) return [];
  const { values } = resultOf(step);
  const money = values.filter((v) => v.kind === 'money');
  const now = new Set(money.filter((v) => !v.projected).map((v) => Math.abs(v.value)));
  return money.filter((v) => v.projected && v.value !== 0 && !now.has(Math.abs(v.value))).map((v) => Math.abs(v.value));
}
/** Whether a result has anything projected in it at all. */
export function hasProjected(step: Pick<AskStep, 'tool' | 'resultText' | 'error'>): boolean {
  if (step.error) return false;
  const { values, dates } = resultOf(step);
  return [...values, ...dates].some((v) => v.projected);
}

/**
 * Which figures the app computed: each number and date in the figure is one the result of the step it
 * names gave (any step, when it names none).
 *
 * One the app projected is `projected`, never computed, and its label says so. The same amount can be both
 * (a rent paid already is what the month is heading for), so the words decide:
 * - a figure that speaks of a time to come ("in five years", "by 2031") is looked for among the projected
 *   values first, rounded as it is written ("£250k" for £250,431), and among those of now only when it is none
 *   of them (a payment due next month is no projection);
 * - one that says it is a projection is never computed: it is projected when any step projects it, whichever
 *   it names, and the model's own otherwise;
 * - any other is of now, when it is given for now.
 * What a result calls something of yours ("Garden project", "House by 2030") says nothing of when.
 */
export function markFigures(figures: { label: string; value: string; step: number | null }[] | null, steps: AskStep[]): AskFigure[] {
  const results = new Map<AskStep, Typed>();
  const typed = (s: AskStep) => results.get(s) ?? results.set(s, resultOf(s)).get(s)!;
  const now = today();
  return (figures ?? []).slice(0, 20).map((f) => {
    // What a bare "Paid in" or "Value" is of: with more said ("£600 in pensions", "£1,000 of £1,075"), it may be of something else.
    const labelKey = /^\s*[+-]?£?[\d,]+(?:\.\d+)?\s*$/.test(f.value) ? f.label.trim().toLowerCase() : '';
    const field = labelKey === 'paid in' ? 'paidIn' : labelKey === 'value' || labelKey === 'investment value' ? 'value' : undefined;
    const parts = partsOf(f.value);
    const from = f.step !== null ? steps.filter((s) => s.n === f.step) : steps;
    const said = `${f.label} ${f.value}`;
    const loss = /\b(?:loss|lost|negative|(?:less than|below) paid in)\b/i.test(said);
    const gain = /\b(?:gain|gained|profit|positive|more than paid in)\b/i.test(said);
    // "Gain/loss", or "-£45 this year, £120 last year": it says no one direction, so only the ordinary checks apply.
    const oneWay = loss !== gain && new Set(parts.numbers.map((n) => n.sign)).size === 1;
    const any = parts.numbers.length + parts.dates.length > 0;
    // Its words of when, without those that are only something's name.
    const when = withoutNames(said, steps.flatMap((s) => (s.error ? [] : typed(s).names)), now);
    const written = figuresIn(f.value);
    const about = (n: FigureNumber, v: TypedValue) => Boolean(v.projected && v.kind === 'money' && v.currency === 'GBP' && written.some((w) => w.pence === Math.round(n.value * 100) && gives(w, Math.abs(toMinor(v.value)))));
    type Match = { ok: boolean; projected: boolean };
    /** Every part found in a step; `projected` when one of them is found only as such, or first (`ahead`). */
    const inStep = (s: AskStep, ahead: boolean): Match => {
      const pick = (hits: { projected?: true }[]): Match => ({ ok: hits.length > 0, projected: ahead ? hits.some((h) => h.projected) : hits.every((h) => h.projected) });
      const result = typed(s);
      const values = field && result.hasPaidInAndValue ? result.values.filter((v) => v.key === field || v.projected) : result.values;
      const matchNumber = (n: FigureNumber) => {
        const matches = values.filter((v) => sameMagnitude(n, v, said, ahead ? about : undefined));
        if (oneWay) {
          const growth = matches.filter((v) => v.key === 'growth' || v.key === 'growthPercent');
          // An equal balance cannot rescue a contradiction in the growth figure.
          if (growth.length) return pick(growth.filter((v) => (loss ? v.value < 0 && n.sign <= 0 : (v.value > 0 || n.sign < 0) && sameSign(n, v, said))));
        }
        return pick(matches.filter((v) => sameSign(n, v, said)));
      };
      const found = [...parts.numbers.map(matchNumber), ...parts.dates.map((is) => pick(typed(s).dates.filter((d) => is(d.date))))];
      return { ok: found.every((x) => x.ok), projected: found.some((x) => x.projected) };
    };
    const lookIn = (list: readonly AskStep[], ahead: boolean, projected: boolean) => (any ? list.find((s) => { const m = s.error ? undefined : inStep(s, ahead); return m?.ok && m.projected === projected; }) : undefined);
    const claims = SAYS_PROJECTED.test(when);
    const later = claims || speaksAhead(when, now) || (LEANS_LATER.test(when) && !SAYS_NOW.test(when));
    const as = (step: AskStep | undefined, projected: boolean) => step && { step, projected };
    const found = claims
      ? (as(lookIn(from, true, true), true) ?? as(lookIn(steps, true, true), true))
      : later
        ? (as(lookIn(from, true, true), true) ?? as(lookIn(from, false, false), false))
        : (as(lookIn(from, false, false), false) ?? as(lookIn(from, false, true), true));
    const label = found?.projected && !claims && !/\b(?:expected|would|could)\b/i.test(said) ? `${f.label.slice(0, 180)} (projected)` : f.label.slice(0, 200);
    return { label, value: f.value.slice(0, 100), step: f.step, computed: Boolean(found && !found.projected), ...(found?.projected ? { projected: true as const } : {}), ...(found?.step.href ? { href: found.step.href } : {}) };
  });
}
