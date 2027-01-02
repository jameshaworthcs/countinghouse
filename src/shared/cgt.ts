// UK Capital Gains Tax on shares and funds (docs/FORMULAS.md §24, docs/UK_RULES.md "Capital gains"): which
// shares a sale is of, what they cost, and the tax on a year's gains. Pure: the store's side, which reads
// trades, exchange rates and your own records into it, is src/server/analytics/cgt.ts.
//
// Units are integers (`UNIT_SCALE` to one share) and money integer pence, so a fraction of a share never
// drifts however often it is split or matched. A figure is rounded once, where a cost is divided by units.
//
// Nothing is guessed. Units with no recorded purchase, a purchase with no known cost or a change to a
// holding that cannot be read leave the gain unknown (null), never a cost of £0.

import { addDays, formatDate, type ISODate } from './dates';
import type { Instrument } from './schema';
import { taxYearParams, type TaxYear } from './uk';

// ─── Units ───────────────────────────────────────────────────────────────────────────────────────

/** Units of a holding, as an integer: ten decimal places, as many as any platform prints (Trading 212). */
export type Units = bigint;
const UNIT_PLACES = 10;
export const UNIT_SCALE: Units = 10n ** BigInt(UNIT_PLACES);

/** A number of units, by its decimal digits as printed and never through a multiplication: 0.1 is exactly a tenth. */
export function toUnits(n: number): Units {
  if (!Number.isFinite(n) || Math.abs(n) >= 1e15) throw new RangeError(`Not a number of units (${n})`);
  const plain = Math.abs(n).toString();
  const [whole = '0', fraction = ''] = (plain.includes('e') ? Math.abs(n).toFixed(20) : plain).split('.');
  const kept = BigInt(whole + fraction.slice(0, UNIT_PLACES).padEnd(UNIT_PLACES, '0')) + (Number(fraction[UNIT_PLACES] ?? 0) >= 5 ? 1n : 0n);
  return n < 0 ? -kept : kept;
}

/** Units as a decimal number in words: "12.5". */
export function unitsText(u: Units): string {
  const digits = (u < 0n ? -u : u).toString().padStart(UNIT_PLACES + 1, '0');
  const fraction = digits.slice(-UNIT_PLACES).replace(/0+$/, '');
  return `${u < 0n ? '-' : ''}${digits.slice(0, -UNIT_PLACES)}${fraction ? `.${fraction}` : ''}`;
}
export const fromUnits = (u: Units): number => Number(unitsText(u));

/** round(a × b ÷ c), half away from zero, whatever their size. `c` is more than 0. */
function mulDiv(a: bigint, b: bigint, c: bigint): bigint {
  if (c <= 0n) throw new RangeError('mulDiv takes a divisor more than 0');
  const n = a * b;
  const [abs, sign] = n < 0n ? [-n, -1n] : [n, 1n];
  return (sign * (2n * abs + c)) / (2n * c);
}

/** What `u` of `of` units come to of an amount in pence, to the nearest penny. */
export const partOf = (minor: number, u: Units, of: Units): number => Number(mulDiv(BigInt(minor), u, of)) || 0;

/** Units at a split's ratio. */
const atRatio = (u: Units, to: bigint, from: bigint): Units => mulDiv(u, to, from);

/** Your share of units on a joint account (0.5 for half). */
export const shareOfUnits = (u: Units, share: number): Units => (share === 1 ? u : mulDiv(u, toUnits(share), UNIT_SCALE));

/**
 * How far short of a sale the units held may be for it to be of all of them: what rounding units to the last
 * place printed leaves, a millionth of the sale and never more than a millionth of a share.
 */
const dustOf = (u: Units): Units => {
  const part = u / 1_000_000n;
  return part < UNIT_DUST ? part : UNIT_DUST;
};
export const UNIT_DUST: Units = UNIT_SCALE / 1_000_000n;

/**
 * The ratio of a split from the units before and after it, as whole numbers: the simplest that both numbers
 * allow, given the last places they were rounded at. 0.3333333333 becoming 1.3333333332 is 4 for 1. Undefined
 * for one that is no split's (105 shares becoming 10, with the half paid in cash): nobody splits 21 for 2.
 */
export function splitRatio(before: number, after: number): { to: number; from: number } | undefined {
  if (!(before > 0) || !(after > 0)) return undefined;
  const slack = 5e-9;
  const [low, high] = [(after - slack) / (before + slack), (after + slack) / Math.max(before - slack, before / 2)];
  for (let from = 1; from <= SPLIT_LIMIT; from++) {
    const to = Math.max(1, Math.ceil(low * from - 1e-12));
    if (to <= high * from + 1e-12) return from === 1 || to === 1 || Math.max(to, from) <= SPLIT_ODD ? { to, from } : undefined;
  }
  return undefined;
}
/** No consolidation is of more shares than this into one, and one that is not n for 1 or 1 for n is of small numbers (3 for 2). */
const SPLIT_LIMIT = 5000;
const SPLIT_ODD = 20;

// ─── Rates ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The main rates of Capital Gains Tax on shares and funds, by the day of disposal: within the basic rate band
 * income leaves, and above it (TCGA 1992 s1H; Autumn Budget 2024 raised them for disposals on or after
 * 30 October 2024). `cgtRates` in uk.ts has one pair for each year, and none for 2024/25, which has two.
 */
export const CGT_RATES: readonly { from: ISODate; lower: number; higher: number }[] = [
  { from: '2016-04-06', lower: 0.1, higher: 0.2 },
  { from: '2024-10-30', lower: 0.18, higher: 0.24 },
];

export interface CgtRatePeriod {
  from: ISODate;
  to: ISODate;
  lower: number;
  higher: number;
}

export interface CgtRules {
  /** The exempt amount and the limit on proceeds are the year's in uk.ts, as is the relief's rate. */
  annualExemptAmount: number;
  /** Total proceeds over which disposals go on a return, whatever they gained (TMA 1970 s8C). */
  reportingProceeds: number;
  badrRate: number;
  /** The rates, each for the days of the year it covers: two in 2024/25. Empty before 2016/17, which is not modelled. */
  periods: CgtRatePeriod[];
}

export function cgtRules(ty: TaxYear): CgtRules {
  const p = taxYearParams(ty);
  const periods = CGT_RATES.flatMap((r, i) => {
    const until = CGT_RATES[i + 1] ? addDays(CGT_RATES[i + 1]!.from, -1) : ty.end;
    const [from, to] = [r.from > ty.start ? r.from : ty.start, until < ty.end ? until : ty.end];
    return from <= to ? [{ from, to, lower: r.lower, higher: r.higher }] : [];
  });
  return { annualExemptAmount: p.cgtAnnualExemptAmount, reportingProceeds: p.cgtReportingProceeds ?? p.cgtAnnualExemptAmount * 4, badrRate: p.badrRate, periods: periods[0]?.from === ty.start ? periods : [] };
}

// ─── What is not taxed ───────────────────────────────────────────────────────────────────────────

/** Kinds of holding that are not a gilt, whatever their name says of what they hold. A bond may be one. */
const NOT_GILTS: ReadonlySet<Instrument['type']> = new Set(['fund', 'etf', 'investment_trust', 'share', 'money_market', 'crypto']);
/** What only a fund, a note or a bill is called: none is a gilt, whatever else the name says. */
const OTHER_KIND = /\b(?:funds?|etfs?|ucits|oeic|trusts?|tracker|notes?|bills?)\b/i;
/** What other countries call theirs, whatever parts the words: "Treasury Bond", "Treasury-Bond", "Treas. Bond". */
const TREASURY_BOND = /\b(?:treasury|treas|tsy)[\W_]+(?:bonds?|bds)\b/i;
const TREASURY_WORD = /\b(?:treasury|treas|tsy)\b/i;
const BOND_WORD = /\b(?:bonds?|bds)\b/i;
/** A sign of money that is not the pound's: "$", "€". */
const OTHER_MONEY = /[^\P{Sc}£]/u;
/** The UK by its long names, whose words mean nothing apart ("Ireland"). */
const UK_NAMES = /\b(?:united kingdom|great britain)(?:\s+(?:of great britain\s+)?(?:and|&)\s+northern ireland)?\b/gi;
const INDEX_LINKED = /\b(?:index(?:ed)?|idx)[\s-]*(?:linked|link|lkd|lnkd|lnk)\b|\bi\/l\b/gi;
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
/** The day or year a bond is repaid: "07/12/2027", "01/31/29", "7-Dec-27", "2027". */
const REPAID = new RegExp(String.raw`(?<![\d./])\d{1,2}[/.-]\d{1,2}[/.-](?:20)?\d{2}\b|(?<![\d./])(?:\d{1,2}[\s/-]?)?${MONTH}[\s/'-]*(?:20)?\d{2}\b|\b20\d{2}\b`, 'gi');
/** The interest a bond is named by: "4.25%", "0 1/8%", "1⅛%", and with no sign "4.125", "4 1/4", "UKT 4". */
const COUPON = /[\d½¼¾⅛⅜⅝⅞]\s*%|\b\d{1,2}[\s-]\d\/\d{1,2}\b|\d?[½¼¾⅛⅜⅝⅞]|\b\d{1,2}\.\d+\b|\bukti?\s+\d{1,2}\b/i;
const GILT_WORD = /\b(?:treasury|treas|tsy|exchequer|exch|gilts?|ukti?)\b/i;
const UK_GOVERNMENT = /\b(?:uk|united kingdom|great britain|british)\W+(?:government|govt?)\b/i;
/** Words that say a gilt is the UK's, with no code or currency to say it. */
const UK_WORD = /\b(?:uk|hm|united kingdom|great britain|british|exchequer|exch|gilts?|ukti?)\b/i;
/** Whether a name is of a Treasury Bond, with nothing in it that says it is the UK's ("Treasury 4.5% Bond 2036"). */
const isTreasuryBond = (name: string) => TREASURY_BOND.test(name) || (TREASURY_WORD.test(name) && BOND_WORD.test(name) && !UK_WORD.test(name));
/** The whole of what some brokers call a gilt, beside its interest and year: "UK 0.125% 31/01/28". */
const ONLY_UK = /^(?:uk|gbp)$/i;
/** Every word a gilt's name is made of. Any other is another country's, a company's or a fund's. */
const GILT_WORDS: ReadonlySet<string> = new Set(
  'uk hm gb british government govt gov of the treasury treas tsy exchequer exch gilt gilts ukt ukti green conventional conversion conv stock stk loan ln bond bonds bds snr sr red redeemable reg registered regd strip strips coupon cpn principal due gbp xd cd'.split(' '),
);
/** The tickers gilts have in London: "TN28", "T26", "TR30", "TG34". */
const GILT_TICKER = /^T[NRG]?\d{2}$/;

/** What your records say of one holding, in every row and record of it: no answer rests on which came last. */
export interface CgtHoldingSays {
  /** The kinds its instruments were given, by you or by research. */
  types: readonly Instrument['type'][];
  isins: readonly string[];
  /** Without the market a platform prints beside one. */
  tickers: readonly string[];
  names: readonly string[];
  /** What it is priced in. None: nothing says. */
  currencies: readonly string[];
}

/**
 * Whether a holding is a gilt, a UK government bond: no gain on one is chargeable (TCGA 1992 s115(1)(a)), nor a loss
 * allowable (s16(2)). None has another country's ISIN or a fund's name, whatever kind it was given, as research may
 * have given it. Past those the kind decides. Else it must be in sterling, and have a gilt's name in some row: its
 * interest, the year it is repaid and no word a gilt's has not. One that cannot be told is taxed: tax that is not
 * due is seen and put right, and tax left out is not.
 */
export function isGilt(h: CgtHoldingSays): boolean {
  if (h.isins.some((i) => !i.startsWith('GB')) || h.names.some((n) => OTHER_KIND.test(n))) return false;
  if (h.types.includes('gilt')) return true;
  if (h.types.some((t) => NOT_GILTS.has(t)) || h.currencies.some((c) => c !== 'GBP' && c !== 'GBX')) return false;
  const uk = h.isins.length > 0;
  const read = h.names.map((name) => {
    const says = name.replace(REPAID, ' ');
    const words = says.replace(UK_NAMES, ' ').replace(INDEX_LINKED, ' ').replace(/\bGB[A-Z0-9]{9}\d\b/g, ' ').match(/[a-z]+/gi) ?? [];
    const only = words.every((w) => GILT_WORDS.has(w.toLowerCase()));
    const gilt = GILT_WORD.test(name) || UK_GOVERNMENT.test(name);
    const dated = says !== name && COUPON.test(says);
    return { name, only, gilt, whole: only && gilt && dated, bare: dated && /\b(?:uk|united kingdom)\b/i.test(name) && words.every((w) => ONLY_UK.test(w)) };
  });
  // With no ISIN to hold rows together by, one that says more, such as whose Treasury it is, is believed.
  if (h.names.some((n) => OTHER_MONEY.test(n)) || (!uk && read.some((r) => (r.gilt && !r.only) || isTreasuryBond(r.name)))) return false;
  // "UK" alone is anyone's word: it takes a UK ISIN, and no row that says more.
  if (uk && read.some((r) => r.bare) && read.every((r) => r.only)) return true;
  if (read.some((r) => r.whole && (uk || h.currencies.length > 0 || UK_WORD.test(r.name)))) return true;
  const plain = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return h.currencies.length > 0 && h.tickers.some((t) => GILT_TICKER.test(t) && read.every((r) => r.only || plain(r.name) === t));
}

/** A sale that is in no figure, as no gain or loss on it counts. */
export interface CgtExemptSale {
  key: string;
  name: string;
  date: ISODate;
  /** Null when its row does not say. */
  units: number | null;
  /** What it raised before the costs of selling: null when that is not known. */
  proceeds: number | null;
}

// ─── Which shares a sale is of ───────────────────────────────────────────────────────────────────

export const CGT_PROBLEMS = [
  'missing-cost',
  'unknown-cost',
  'missing-rate',
  'rate-fallback',
  'rate-unverified',
  'split-ratio',
  'split-not-recorded',
  'corporate-action',
  'unread-trade',
  'identity',
  'units-mismatch',
  'missing-disposal',
  'possible-move',
  'not-covered',
  'window-open',
  'price-gap',
  'platform-differs',
  'cost-with-no-holding',
  'stated-cost',
  'unmatched-record',
  'value-needed',
  'over-cost',
] as const;
export type CgtProblemCode = (typeof CGT_PROBLEMS)[number];

export interface CgtProblem {
  code: CgtProblemCode;
  /** What is wrong and what settles it, in words. */
  text: string;
  /** `unknown`: the gain cannot be worked out. `check`: it is worked out, resting on something to check. */
  effect: 'unknown' | 'check';
  /**
   * What the words above give, for the record that settles it: the day a rate, a split or a list of holdings is
   * of, how many units, and the currency there is no rate of that day's for.
   */
  about?: {
    date?: ISODate;
    units?: number;
    currency?: string;
    /** The share the record is to be of, when that is not the one the problem is on: the one another came from. */
    share?: string;
  };
}

/** Shares bought in one row, in pence with fees and stamp duty in the cost (TCGA 1992 s38). A cost not known is null, never 0. */
export interface CgtPurchase {
  id: string;
  date: ISODate;
  units: Units;
  costMinor: number | null;
  problems?: readonly CgtProblem[];
}

/** Shares sold in one row: what they raised before the costs of selling them, and those costs. */
export interface CgtSale {
  id: string;
  date: ISODate;
  units: Units;
  grossMinor: number | null;
  feesMinor: number;
  problems?: readonly CgtProblem[];
  /**
   * Given to your spouse or civil partner: matched as a sale is, and at just what they cost, so there is no gain
   * and no loss (TCGA 1992 s58).
   */
  noGain?: true;
}

/** Money a company or a fund paid back out of what its shares cost, in place of income. */
export interface CgtReturn {
  id: string;
  date: ISODate;
  minor: number;
  /** What the shares were worth just after it. Needed when it is not small. */
  valueAfterMinor?: number;
  /** A fund's equalisation: part of the price paid back, and no distribution (CG57705), so it only ever takes from the cost. */
  equalisation?: true;
}

/**
 * Shares given for others, that stand in their place (TCGA 1992 ss126 to 136): no sale of the old and no purchase of
 * the new. `exchange`: all of the old for the new, at the end of `date`. `demerger`: new ones beside the old, from its start.
 */
export interface CgtReorganisation {
  id: string;
  date: ISODate;
  kind: 'exchange' | 'demerger';
  from: string;
  to: string;
  /** How many of the new came. */
  units: Units;
  /** What those were worth: needed to share the cost out with anything else. */
  newValueMinor?: number;
  /** What the old ones, kept, were worth after a demerger. */
  keptValueMinor?: number;
  /** Money that came with the new ones in an exchange. */
  cashMinor?: number;
  /** What is to check of how many came: with the new ones from then on. */
  problems?: readonly CgtProblem[];
}

/** Shares that came in the place of others, with what those cost. They are no purchase, so no sale is matched with them (HS284, HS285). */
export interface CgtJoined {
  id: string;
  date: ISODate;
  kind: CgtReorganisation['kind'];
  units: Units;
  costMinor: number | null;
  problems: readonly CgtProblem[];
}

/** Everything that happened to one class of share or unit in your taxable accounts, whichever it was in. */
export interface CgtHistory {
  /** What it is called, for the words of what is wrong. */
  name?: string;
  purchases: readonly CgtPurchase[];
  sales: readonly CgtSale[];
  /** New units for old, from the start of `date`: trades that day are in new units. */
  splits?: readonly { date: ISODate; to: bigint; from: bigint }[];
  /**
   * A holding from before the records, at the start of `date`. `whole`: it is all that was physically held then, so
   * what the records say of the days before is inside it; otherwise it adds to them.
   */
  openings?: readonly { date: ISODate; units: Units; costMinor: number; whole?: boolean }[];
  /** Income a fund kept that was taxed as yours (a notional distribution, excess reportable income): more cost, and no more units. */
  additions?: readonly { id: string; date: ISODate; amountMinor: number }[];
  returns?: readonly CgtReturn[];
  /** What became of these shares, and what came to be these. `matchAll` fills in `joined`. */
  leaving?: readonly CgtReorganisation[];
  joined?: readonly CgtJoined[];
  /**
   * A sale you gave with a cost of its own: its shares are matched and leave the pool like any other's, but its
   * gain rests on your cost. `from`: how many of them were among these shares, when that is not all of them.
   */
  stated?: readonly { id: string; date: ISODate; units: Units; from?: Units }[];
  /** Shares that came in with nothing to say what they cost, from the start of `date`: yours all along, so not a purchase to match. */
  arrivals?: readonly { date: ISODate; units: Units; problem: CgtProblem }[];
  /** From the start of `date` the units held are not known (a merger, a split whose ratio cannot be read), until a `whole` opening says. */
  doubts?: readonly { date: ISODate; problem: CgtProblem }[];
}

export type CgtRule = 'same-day' | 'thirty-day' | 'section-104';

/** Part of a disposal, and the shares it was matched with. */
export interface CgtLeg {
  rule: CgtRule;
  /** In the units of the day of the sale. */
  units: Units;
  proceedsMinor: number | null;
  costMinor: number | null;
  /** The purchases matched, for the same day and the 30 days after: the day, how many of the units bought then, and the rows. */
  acquired?: { date: ISODate; units: Units; ids: readonly string[] };
  /** The pool before it, for what came out of that. */
  pool?: { units: Units; costMinor: number };
}

/** All of one class of share sold on one day: one disposal (TCGA 1992 s105(1)(a)). */
export interface CgtDisposal {
  date: ISODate;
  ids: readonly string[];
  units: Units;
  /** What it raised before the costs of selling: what the limit on proceeds and SA108 box 24 take. */
  grossMinor: number | null;
  feesMinor: number;
  legs: CgtLeg[];
  /** Units with no recorded purchase behind them. */
  missingUnits: Units;
  /** What the shares sold cost, without the costs of selling them. Null when any of it is not known. */
  costMinor: number | null;
  gainMinor: number | null;
  problems: CgtProblem[];
  /** Nothing was sold: it is money that came for the shares, and is a disposal of part of what they are (TCGA 1992 ss122, 128(3)). `units` is 0. */
  cash?: 'return' | 'exchange';
}

/** How money paid for shares that were not sold is taken: off their cost, as a part disposal, or as a gain past all they cost. */
export type CgtCashTreatment = 'off-cost' | 'part-disposal' | 'past-cost' | 'not-known';

export interface CgtPoolChange {
  date: ISODate;
  /** `exchange` and `demerger` are out of one pool and into another, by the sign. */
  kind: 'opening' | 'arrival' | 'purchase' | 'split' | 'addition' | 'disposal' | 'return' | 'equalisation' | 'exchange' | 'demerger' | 'transfer';
  units: Units;
  /** What it added to the pool's cost, or took from it. Null when that is not known, never 0. */
  costMinor: number | null;
  /** What the pool holds after it. Its cost is null while any of it is not known; a pool with nothing left in it cost nothing. */
  after: { units: Units; costMinor: number | null };
  /** The rows bought, for a purchase; the record it is from, for what no trade says. */
  ids?: readonly string[];
}

/** Shares given to a spouse or civil partner on one day: what they cost, which is what your partner has them at. */
export interface CgtTransfer {
  date: ISODate;
  ids: readonly string[];
  units: Units;
  legs: CgtLeg[];
  missingUnits: Units;
  costMinor: number | null;
  problems: CgtProblem[];
}

export interface CgtMatching {
  disposals: CgtDisposal[];
  pool: { units: Units; costMinor: number; problems: CgtProblem[]; changes: CgtPoolChange[] };
  transfers: CgtTransfer[];
  /** What was done with each sum paid back, or paid in an exchange: how much of the pool's cost went with it (null: not known). */
  cash: { id: string; treatment: CgtCashTreatment; costMinor: number | null }[];
  /** What went to the shares that came for these. */
  carried: { id: string; costMinor: number | null; problems: CgtProblem[] }[];
  /** Additions to the cost of a pool that held nothing that day, and money paid back out of it: they count for nothing. */
  unapplied: string[];
  /** Each sale you gave the cost of: how many of its shares were found here, and what those cost by the rules (null: not known). */
  stated: { id: string; date: ISODate; units: Units; costMinor: number | null; missingUnits: Units }[];
}

/** The days after a sale whose purchases it is matched with before the pool (TCGA 1992 s106A(5)). */
export const THIRTY_DAYS = 30;

const byDate = <T extends { date: ISODate }>(a: T, b: T) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
/** Each problem once, however many shares it came with. */
export const distinctProblems = (list: readonly CgtProblem[]): CgtProblem[] => [...new Map(list.map((p) => [`${p.code}|${p.text}`, p])).values()];

interface BoughtDay {
  date: ISODate;
  units: Units;
  costMinor: number | null;
  ids: string[];
  problems: CgtProblem[];
  taken: Units;
  /** The changes of no known ratio that how many of them are left after the 30-day matches rests on. None: `taken` is exact. */
  rests: CgtDoubt[];
}
interface SoldDay {
  /** The one sale it is, when you gave its cost: apart from the day's others. */
  stated?: string;
  date: ISODate;
  units: Units;
  /** Those of them given to a spouse or civil partner, and their rows. */
  given: Units;
  givenIds: string[];
  grossMinor: number | null;
  feesMinor: number;
  ids: string[];
  problems: CgtProblem[];
  left: Units;
  legs: CgtLeg[];
  missing: Units;
  costUnknown: boolean;
  /** As a purchase's: what `left` rests on. */
  rests: CgtDoubt[];
}
type CgtDoubt = NonNullable<CgtHistory['doubts']>[number];

function dayOf<T extends { date: ISODate }>(days: Map<ISODate, T>, date: ISODate, make: () => T): T {
  return days.get(date) ?? days.set(date, make()).get(date)!;
}
const sumUnits = (list: readonly Units[]): Units => list.reduce((a, b) => a + b, 0n);
const plus = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);

/**
 * How much money for shares that were not sold may be and still be small, which takes it off their cost with no
 * disposal (TCGA 1992 s122(2)): 5% of what the shares were worth just before it, or £3,000 whatever they were worth (CG57835).
 */
export const SMALL_CASH = { minor: 300_000, percent: 5 } as const;
export const isSmallCash = (minor: number, restMinor: number | undefined): boolean => minor <= SMALL_CASH.minor || (restMinor !== undefined && minor * 100 <= (minor + restMinor) * SMALL_CASH.percent);

/**
 * What of a holding's cost goes with money paid for it when no share was sold. Small: all of the money comes off the
 * cost, and past that the rest is a gain (s122(2) and (4), HS285). Else it is a part disposal, whose cost is
 * `cost × money ÷ (money + what the rest is worth)` (s42; ss128(4) and 129 in an exchange).
 */
export function cashFromCost(costMinor: number, minor: number, restMinor: number | undefined): { treatment: CgtCashTreatment; costMinor: number | null } {
  if (isSmallCash(minor, restMinor)) return minor <= costMinor ? { treatment: 'off-cost', costMinor: minor } : { treatment: 'past-cost', costMinor };
  if (restMinor === undefined) return { treatment: 'not-known', costMinor: null };
  return { treatment: 'part-disposal', costMinor: partOf(costMinor, BigInt(minor), BigInt(minor + restMinor)) };
}

/**
 * Each sale matched with the shares it was of, in the order the law sets (HS284): purchases the same day
 * (TCGA 1992 s105), purchases in the 30 days after it, the earliest first (s106A), then the pool of the rest
 * at its average cost (s104). All of a day's purchases are one purchase and all its sales one sale; an earlier
 * sale is matched before a later one; and a share is matched once, so what the first two take never enters the
 * pool. A sale of more than the pool holds is short of a purchase: it is not matched with one made later, as
 * for a sale of shares not yet owned, since far likelier the records do not go back to it.
 *
 * Across a split of no known ratio, how many units a 30-day match took is not known. So neither is what is left of
 * that sale for the pool, or of that purchase for later sales and the pool: `rests` carries it to each of them.
 */
export function matchShares(history: CgtHistory): CgtMatching {
  const splits = [...(history.splits ?? [])].sort(byDate);
  const doubts = [...(history.doubts ?? [])].sort(byDate);
  /** New units for old between two days: the splits after the first, to the second. */
  const ratio = (after: ISODate, to: ISODate) => splits.reduce((r, s) => (s.date > after && s.date <= to ? { to: r.to * s.to, from: r.from * s.from } : r), { to: 1n, from: 1n });

  const boughtOn = new Map<ISODate, BoughtDay>();
  for (const p of history.purchases) {
    const d = dayOf(boughtOn, p.date, () => ({ date: p.date, units: 0n, costMinor: 0, ids: [], problems: [], taken: 0n, rests: [] }));
    d.units += p.units;
    d.costMinor = plus(d.costMinor, p.costMinor);
    d.ids.push(p.id);
    d.problems.push(...(p.problems ?? []));
  }
  const soldOn = new Map<ISODate, SoldDay>();
  for (const s of history.sales) {
    const d = dayOf(soldOn, s.date, () => ({ date: s.date, units: 0n, grossMinor: 0, feesMinor: 0, ids: [], problems: [], given: 0n, givenIds: [], left: 0n, legs: [], missing: 0n, costUnknown: false, rests: [] }));
    d.units += s.units;
    d.left += s.units;
    if (s.noGain) {
      // One disposal with the day's sales (s105(1)(a)), at no money of its own.
      d.given += s.units;
      d.givenIds.push(s.id);
      d.problems.push(...(s.problems ?? []));
      continue;
    }
    d.grossMinor = plus(d.grossMinor, s.grossMinor);
    d.feesMinor += s.feesMinor;
    d.ids.push(s.id);
    d.problems.push(...(s.problems ?? []));
  }
  const bought = [...boughtOn.values()].filter((d) => d.units > 0n).sort(byDate);
  // One with a cost of its own comes after the day's others, so theirs is what it would be without it.
  const stated = (history.stated ?? []).map((s): SoldDay => ({ stated: s.id, date: s.date, units: s.from ?? s.units, grossMinor: null, feesMinor: 0, ids: [s.id], problems: [], given: 0n, givenIds: [], left: s.from ?? s.units, legs: [], missing: 0n, costUnknown: false, rests: [] }));
  const sold = [...soldOn.values(), ...stated].filter((d) => d.units > 0n).sort(byDate);

  /**
   * What `rests` leaves in doubt of a figure on a day: not known, until a `whole` opening holding after the change
   * gives the units again. Past that it is worked out as if the units had not changed, and to check: the holding says
   * what you had, and not how many of the shares bought back since stand for ones sold before the change.
   */
  const inDoubt = (rests: readonly CgtDoubt[], on: ISODate): CgtProblem[] =>
    rests.map(({ date, problem }) =>
      (history.openings ?? []).some((o) => o.whole && o.date >= date && o.date <= on)
        ? { ...problem, effect: 'check', text: `${problem.text} You have given the whole holding since, but shares sold before the change were bought back after it, and how many of those they were matched with is not known: this is worked out as if the units had not changed.` }
        : problem,
    );

  /** The cost of the next `u` units of a day's purchases: by running total, so the parts add up to the whole. */
  const take = (d: BoughtDay, u: Units): number | null => {
    const before = d.taken;
    d.taken += u;
    return d.costMinor === null ? null : partOf(d.costMinor, d.taken, d.units) - partOf(d.costMinor, before, d.units);
  };

  // 1. The same day, every day first: it comes before the 30 days of any earlier sale (s106A(9)).
  for (const s of sold) {
    const b = boughtOn.get(s.date);
    const free = b ? b.units - b.taken : 0n;
    if (!b || free <= 0n) continue;
    const u = s.left < free ? s.left : free;
    const cost = take(b, u);
    if (cost === null || b.problems.some((p) => p.effect === 'unknown')) s.costUnknown = true;
    s.legs.push({ rule: 'same-day', units: u, proceedsMinor: null, costMinor: cost, acquired: { date: b.date, units: u, ids: b.ids } });
    s.left -= u;
    s.problems.push(...b.problems);
  }

  // 2. The 30 days after, the earliest sale and the earliest purchase first.
  for (const s of sold) {
    const until = addDays(s.date, THIRTY_DAYS);
    for (const b of bought) {
      if (s.left <= 0n && !s.rests.length) break;
      if (b.date <= s.date || b.date > until || (b.taken >= b.units && !b.rests.length)) continue;
      const crossed = doubts.filter((d) => d.date > s.date && d.date <= b.date);
      const rests = [...new Set([...s.rests, ...b.rests, ...crossed])];
      let known = true;
      if (rests.length) {
        // How many of each go together is not known, nor what that leaves of either.
        s.rests = rests;
        b.rests = rests;
        const unclear = inDoubt(rests, s.date);
        s.problems.push(...unclear);
        known = !unclear.some((p) => p.effect === 'unknown');
        if (!known) s.costUnknown = true;
      }
      const r = ratio(s.date, b.date);
      const free = b.units - b.taken;
      const wanted = atRatio(s.left, r.to, r.from);
      // Bought after a split, in new units: what is left of the sale in those, or all there is in the sale's.
      const [mine, theirs] = wanted <= free ? [s.left, wanted] : [atRatio(free, r.from, r.to), free];
      const units = mine < s.left ? mine : s.left;
      if (units <= 0n || theirs <= 0n) continue;
      const cost = take(b, theirs);
      if (cost === null || b.problems.some((p) => p.effect === 'unknown')) s.costUnknown = true;
      s.legs.push({ rule: 'thirty-day', units, proceedsMinor: null, costMinor: known ? cost : null, acquired: { date: b.date, units: theirs, ids: b.ids } });
      s.left -= units;
      s.problems.push(...b.problems);
    }
  }

  // 3. The pool, day by day: what the day starts with, what was bought and not matched, then what was sold.
  const pool = { units: 0n, costMinor: 0 };
  const changes: CgtPoolChange[] = [];
  const unapplied: string[] = [];
  /** What a cost in the pool rests on: gone once the pool is empty. */
  let costProblems: CgtProblem[] = [];
  /** Units that may be there and are not known: until you say what the whole holding was. */
  let unitProblems: CgtProblem[] = [];
  /** Whether what the pool cost, or how much of it there is, is not known: `pool.costMinor` is then only what is known of it. */
  const unsure = () => [...costProblems, ...unitProblems].some((p) => p.effect === 'unknown');
  const log = (date: ISODate, kind: CgtPoolChange['kind'], units: Units, costMinor: number | null, ids?: readonly string[]) =>
    changes.push({ date, kind, units, costMinor, after: { units: pool.units, costMinor: unsure() ? null : pool.costMinor }, ...(ids ? { ids } : {}) });
  const openings = history.openings ?? [];
  const additions = history.additions ?? [];
  const arrivals = history.arrivals ?? [];
  const returns = history.returns ?? [];
  const joined = history.joined ?? [];
  const leaving = history.leaving ?? [];
  const cash: CgtMatching['cash'] = [];
  const carried: CgtMatching['carried'] = [];
  const received: CgtDisposal[] = [];
  const called = history.name ?? 'These shares';
  const told = (date: ISODate) => formatDate(date, { year: true });
  /**
   * Shares sold before a day and bought back after it are in the pool that day, and were not yours to be paid for
   * or given others beside: what came was on fewer than the pool has.
   */
  const boughtBackSince = (date: ISODate) => {
    if (!sold.some((s) => s.date < date && s.legs.some((l) => l.rule === 'thirty-day' && l.acquired!.date >= date))) return;
    costProblems.push({ code: 'corporate-action', effect: 'check', text: `${called}: some were sold in the 30 days before ${told(date)} and bought back since, so the pool that day has more than you held. What came for them that day is shared over all of it. Check what the rest cost, and give the whole holding after it if that is not right.`, about: { date } });
  };
  /** Money that came for the shares, with none sold: what of the pool's cost goes with it, and the gain when that is a disposal. */
  const paid = (id: string, date: ISODate, minor: number, restMinor: number | undefined, kind: 'return' | 'exchange'): number | null => {
    const before = { ...pool };
    const known = !unsure();
    const taken = cashFromCost(pool.costMinor, minor, restMinor);
    // With some of the cost not known, small money comes off it whatever it comes to: nothing says it is past it.
    if (!known && taken.treatment === 'past-cost') Object.assign(taken, { treatment: 'off-cost' });
    const problems = [...costProblems, ...unitProblems];
    if (taken.treatment === 'not-known') {
      const needed: CgtProblem = { code: 'value-needed', effect: 'unknown', text: `${called}: the money that came on ${told(date)} with no share sold is over £3,000, so what goes with it of the cost rests on what ${kind === 'return' ? 'the holding was worth just after it' : 'the new shares were worth that day'}, which is not given. Take the record away, and add it again with that.`, about: { date } };
      costProblems.push(needed);
      problems.push(needed);
    }
    const costMinor = known ? taken.costMinor : null;
    cash.push({ id, treatment: taken.treatment, costMinor });
    pool.costMinor -= taken.costMinor ?? 0;
    if (taken.treatment !== 'off-cost') {
      received.push({ date, ids: [id], units: 0n, grossMinor: minor, feesMinor: 0, legs: [{ rule: 'section-104', units: 0n, proceedsMinor: minor, costMinor, pool: before }], missingUnits: 0n, costMinor, gainMinor: costMinor === null ? null : minor - costMinor, problems: distinctProblems(problems), cash: kind });
    }
    return costMinor;
  };
  /** Shares there were before a day that the pool did not have: what it gave until then was not at the whole pool's average. */
  const heldBefore = (date: ISODate, problem: CgtProblem) => {
    const since = openings.reduce<ISODate>((d, o) => (o.whole && o.date <= date && o.date > d ? o.date : d), '');
    for (const e of sold) if (e.date < date && e.date >= since && e.legs.some((l) => l.rule === 'section-104')) e.problems.push({ ...problem, effect: 'check' });
  };
  /**
   * Units sold before a day and matched with ones bought on it or after. A whole holding is of the shares there were
   * that day, and by the rules these had not left the pool: what is bought back stands for them, and never enters it.
   */
  const owedTo = (date: ISODate): Units =>
    sumUnits(sold.filter((s) => s.date < date).flatMap((s) => s.legs.map((l) => {
      if (l.rule !== 'thirty-day' || l.acquired!.date < date) return 0n;
      const r = ratio(date, l.acquired!.date);
      return atRatio(l.acquired!.units, r.from, r.to);
    })));
  /** What the matches of sales before a day with purchases on it or after rest on. */
  const restsOver = (date: ISODate): CgtDoubt[] => {
    const since = bought.filter((b) => b.date >= date && b.rests.length > 0);
    return [...new Set(sold.filter((s) => s.date < date && since.some((b) => b.date <= addDays(s.date, THIRTY_DAYS))).flatMap((s) => s.rests))];
  };
  const days = [...new Set([...bought, ...sold, ...splits, ...doubts, ...openings, ...additions, ...arrivals, ...returns, ...joined, ...leaving].map((x) => x.date))].sort();
  for (const date of days) {
    for (const s of splits) {
      if (s.date !== date || pool.units <= 0n) continue;
      const next = atRatio(pool.units, s.to, s.from);
      const more = next - pool.units;
      pool.units = next;
      log(date, 'split', more, 0);
    }
    for (const d of doubts) if (d.date === date) unitProblems.push(d.problem);
    // In the place of others: with what those cost, and never a purchase a sale is matched with (s127).
    for (const j of joined) {
      if (j.date !== date) continue;
      pool.units += j.units;
      pool.costMinor += j.costMinor ?? 0;
      costProblems.push(...j.problems);
      log(date, j.kind, j.units, j.costMinor, [j.id]);
    }
    for (const o of openings.filter((x) => x.date === date).sort((a, b) => Number(b.whole ?? false) - Number(a.whole ?? false))) {
      if (o.whole) {
        pool.units = 0n;
        pool.costMinor = 0;
        costProblems = [];
        unitProblems = [];
      }
      pool.units += o.units;
      pool.costMinor += o.costMinor;
      log(date, 'opening', o.units, o.costMinor);
      // How many are added back below is not known when a sale before the day was matched across a change of no known ratio.
      if (o.whole) unitProblems.push(...inDoubt(restsOver(date), date));
      const owed = o.whole ? owedTo(date) : 0n;
      if (owed > 0n) {
        // Every share of a pool cost the same, so they are at what those you gave did.
        const cost = partOf(o.costMinor, owed, o.units);
        pool.units += owed;
        pool.costMinor += cost;
        log(date, 'opening', owed, unsure() ? null : cost);
      }
    }
    for (const a of arrivals) {
      if (a.date !== date) continue;
      pool.units += a.units;
      costProblems.push(a.problem);
      heldBefore(date, a.problem);
      log(date, 'arrival', a.units, null);
    }
    for (const e of leaving) if (e.date === date && e.kind === 'demerger') demerge(e, date);
    for (const x of returns) {
      if (x.date !== date || x.equalisation) continue;
      if (pool.units <= 0n) {
        unapplied.push(x.id);
        continue;
      }
      boughtBackSince(date);
      const cost = paid(x.id, date, x.minor, x.valueAfterMinor, 'return');
      log(date, 'return', 0n, cost === null ? null : -cost || 0, [x.id]);
    }
    const b = boughtOn.get(date);
    // Nor how many of a day's purchases are left for the pool, though by the count there may be none.
    if (b) unitProblems.push(...inDoubt(b.rests, date));
    if (b && b.units > b.taken) {
      const units = b.units - b.taken;
      const cost = take(b, units);
      pool.units += units;
      pool.costMinor += cost ?? 0;
      costProblems.push(...b.problems);
      log(date, 'purchase', units, cost, b.ids);
    }
    for (const a of additions) {
      if (a.date !== date) continue;
      if (pool.units <= 0n) {
        unapplied.push(a.id);
        continue;
      }
      pool.costMinor += a.amountMinor;
      log(date, 'addition', 0n, a.amountMinor);
    }
    for (const x of returns) {
      if (x.date !== date || !x.equalisation) continue;
      if (pool.units <= 0n) {
        unapplied.push(x.id);
        continue;
      }
      const known = !unsure();
      const cost = Math.min(x.minor, pool.costMinor);
      if (known && x.minor > cost) costProblems.push({ code: 'over-cost', effect: 'check', text: `${called}: the equalisation you gave for ${told(date)} is more than everything the units cost, and it is part of what was paid for them. Their cost is taken down to nothing. Check the amount, or add the units it was paid on.`, about: { date } });
      pool.costMinor -= cost;
      cash.push({ id: x.id, treatment: 'off-cost', costMinor: known ? cost : null });
      log(date, 'equalisation', 0n, known ? -cost || 0 : null, [x.id]);
    }
    for (const s of sold) {
      if (s.date !== date) continue;
      // Some of it may be of the pool, whatever the count says is left of it: so what the pool has after it is not known.
      unitProblems.push(...inDoubt(s.rests, date));
      if (s.left > 0n) fromPool(s, date);
    }
    for (const e of leaving) if (e.date === date && e.kind === 'exchange') exchange(e, date);
  }

  /** None held that day: what the new ones cost is not known, and never nothing. */
  function noneToGive(e: CgtReorganisation, date: ISODate): boolean {
    if (pool.units > 0n) return false;
    carried.push({ id: e.id, costMinor: null, problems: [{ code: 'missing-cost', effect: 'unknown', text: `${called}: none are in your records by ${told(date)}, when others came in their place, so what those cost is not known. Add the old ones as an opening holding from before that day, with what they cost, or import the statements they were bought on.`, about: { date, share: e.from } }] });
    return true;
  }

  /** New shares beside the old: what the old cost is shared by what each was worth (TCGA 1992 ss129, 130 and 192). */
  function demerge(e: CgtReorganisation, date: ISODate): void {
    if (noneToGive(e, date)) return;
    boughtBackSince(date);
    const [kept, came] = [e.keptValueMinor ?? 0, e.newValueMinor ?? 0];
    const cost = kept + came > 0 ? partOf(pool.costMinor, BigInt(came), BigInt(kept + came)) : 0;
    const known = !unsure();
    pool.costMinor -= cost;
    carried.push({ id: e.id, costMinor: known ? cost : null, problems: distinctProblems([...costProblems, ...unitProblems]) });
    log(date, 'demerger', 0n, known ? -cost || 0 : null, [e.id]);
  }

  /** All of these for others: the pool goes to them, less what goes with any money that came too (ss127, 128(3) and 135). */
  function exchange(e: CgtReorganisation, date: ISODate): void {
    if (noneToGive(e, date)) return;
    const units = pool.units;
    const before = unsure() ? null : pool.costMinor;
    if (e.cashMinor) paid(e.id, date, e.cashMinor, e.newValueMinor, 'exchange');
    const known = !unsure();
    carried.push({ id: e.id, costMinor: known ? pool.costMinor : null, problems: distinctProblems([...costProblems, ...unitProblems]) });
    pool.units = 0n;
    pool.costMinor = 0;
    costProblems = [];
    unitProblems = [];
    log(date, 'exchange', -units, before === null ? null : -before || 0, [e.id]);
  }

  /** What is left of a day's sale, from the pool. */
  function fromPool(s: SoldDay, date: ISODate): void {
    const before = { ...pool };
    const short = s.left - pool.units;
    /** What left the pool, said once it is known whether that was all of the sale. */
    let left: { units: Units; costMinor: number | null } | undefined;
    if (pool.units > 0n) {
      const all = short >= -dustOf(s.units);
      const units = short > 0n && short > dustOf(s.units) ? pool.units : s.left;
      const cost = all ? pool.costMinor : partOf(pool.costMinor, s.left, pool.units);
      if (unsure()) s.costUnknown = true;
      s.legs.push({ rule: 'section-104', units, proceedsMinor: null, costMinor: cost, pool: before });
      s.problems.push(...costProblems, ...unitProblems);
      pool.units = all ? 0n : pool.units - s.left;
      pool.costMinor -= cost;
      s.left -= units;
      left = { units: -(before.units - pool.units), costMinor: unsure() ? null : -cost };
      if (pool.units === 0n) costProblems = [];
    } else {
      s.problems.push(...unitProblems);
      // The last place of a purchase and a sale rounded apart: of the shares it was matched with already.
      const last = s.legs.at(-1);
      if (last && s.left <= dustOf(s.units)) {
        last.units += s.left;
        s.left = 0n;
      }
    }
    if (s.left > 0n) {
      s.missing = s.left;
      s.left = 0n;
      // One with a cost of its own needs none from here.
      if (!s.stated) {
        s.costUnknown = true;
        const problem = missingCost(s.missing, date);
        s.problems.push(problem);
        // There may have been more of them: whatever is sold after rests on the same gap.
        unitProblems.push(problem);
        // And they were held all along, so what was in the pool was not all it cost.
        heldBefore(date, problem);
        if (left) left.costMinor = null;
      }
    }
    if (left) log(date, s.given === s.units ? 'transfer' : 'disposal', left.units, left.costMinor, s.given === s.units ? s.givenIds : undefined);
  }
  for (const s of history.stated ?? []) {
    const own = stated.find((d) => d.stated === s.id)!;
    const missing = s.units - own.units + own.missing;
    if (missing > dustOf(s.units)) heldBefore(s.date, { code: 'units-mismatch', effect: 'check', text: `${unitsText(missing)} of the units you gave as sold on ${formatDate(s.date, { year: true })}, at a cost of your own, are not in your records. They are of one pool with the rest, so what any sold before them cost may be wrong: add them as an opening holding, with what they cost.` });
  }

  const transfers: CgtMatching['transfers'] = [];
  // What was given away of a day's shares has its part of each match; the rest are the day's sale.
  for (const s of sold) {
    if (!s.given) continue;
    const of = s.units;
    let [through, gone] = [0n, 0n];
    /** Their part of the next `u`, by running total. */
    const part = (u: Units): Units => {
      through += u;
      const next = mulDiv(through, s.given, of);
      const own = next - gone;
      gone = next;
      return own;
    };
    const theirs: CgtLeg[] = [];
    const kept: CgtLeg[] = [];
    for (const l of s.legs) {
      const units = part(l.units);
      const cost = l.costMinor === null ? null : partOf(l.costMinor, units, l.units);
      const acquired = l.acquired && mulDiv(l.acquired.units, units, l.units);
      if (units > 0n) theirs.push({ ...l, units, costMinor: cost, ...(l.acquired ? { acquired: { ...l.acquired, units: acquired! } } : {}) });
      if (units < l.units) kept.push({ ...l, units: l.units - units, costMinor: cost === null ? null : l.costMinor! - cost, ...(l.acquired ? { acquired: { ...l.acquired, units: l.acquired.units - acquired! } } : {}) });
    }
    const missing = part(s.missing);
    const known = !s.costUnknown && !missing && theirs.every((l) => l.costMinor !== null) && !s.problems.some((p) => p.effect === 'unknown');
    transfers.push({ date: s.date, ids: s.givenIds, units: s.given, legs: theirs, missingUnits: missing, costMinor: known ? theirs.reduce((sum, l) => sum + l.costMinor!, 0) : null, problems: distinctProblems(s.problems) });
    Object.assign(s, { legs: kept, units: s.units - s.given, missing: s.missing - missing });
  }

  const matched = sold.filter((s) => !s.stated && s.units > 0n).map((s): CgtDisposal => {
    const problems = distinctProblems(s.problems);
    const net = s.grossMinor === null ? null : s.grossMinor - s.feesMinor;
    let units = 0n;
    for (const leg of s.legs) {
      const before = units;
      units += leg.units;
      if (net !== null) leg.proceedsMinor = partOf(net, units, s.units) - partOf(net, before, s.units);
    }
    const unknownCost = s.costUnknown || s.missing > 0n || s.legs.some((l) => l.costMinor === null);
    const costMinor = unknownCost ? null : s.legs.reduce((sum, l) => sum + l.costMinor!, 0);
    const unknownGain = costMinor === null || net === null || problems.some((p) => p.effect === 'unknown');
    return { date: s.date, ids: s.ids, units: s.units, grossMinor: s.grossMinor, feesMinor: s.feesMinor, legs: s.legs, missingUnits: s.missing, costMinor, gainMinor: unknownGain ? null : net - costMinor, problems };
  });
  return {
    disposals: received.length ? [...matched, ...received].sort(byDate) : matched,
    transfers,
    cash,
    carried,
    pool: { ...pool, problems: distinctProblems([...costProblems, ...unitProblems]), changes },
    unapplied,
    stated: (history.stated ?? []).map((s) => {
      const own = stated.find((d) => d.stated === s.id)!;
      const known = own.legs.every((l) => l.costMinor !== null) && !own.problems.some((p) => p.effect === 'unknown');
      return { id: s.id, date: s.date, units: own.units - own.missing, costMinor: known ? own.legs.reduce((sum, l) => sum + l.costMinor!, 0) : null, missingUnits: s.units - own.units + own.missing };
    }),
  };
}

/**
 * Every share's own matching, with what each was exchanged for or split off as: the cost goes from one pool to the
 * other on the day, whatever came before. Taken by day, so that shares can come from ones that themselves came from
 * others, there and back again.
 */
export function matchAll(histories: ReadonlyMap<string, CgtHistory>, reorganisations: readonly CgtReorganisation[] = []): Map<string, CgtMatching> {
  const joined = new Map<string, CgtJoined[]>();
  const one = (key: string) => {
    const leaving = reorganisations.filter((e) => e.from === key);
    return matchShares({ purchases: [], sales: [], ...histories.get(key), ...(leaving.length ? { leaving } : {}), ...(joined.has(key) ? { joined: joined.get(key)! } : {}) });
  };
  const left = reorganisations.map((e, i) => ({ e, i })).sort((a, b) => byDate(a.e, b.e) || Number(a.e.kind === 'exchange') - Number(b.e.kind === 'exchange') || a.i - b.i).map((x) => x.e);
  while (left.length) {
    // Of one day's, one whose own shares came that day is after the one they came by.
    const today = left.filter((e) => e.date === left[0]!.date);
    const e = today.find((x) => !today.some((y) => y !== x && y.to === x.from)) ?? today[0]!;
    left.splice(left.indexOf(e), 1);
    const c = one(e.from).carried.find((x) => x.id === e.id)!;
    joined.set(e.to, [...(joined.get(e.to) ?? []), { id: e.id, date: e.date, kind: e.kind, units: e.units, costMinor: c.costMinor, problems: [...c.problems, ...(e.problems ?? [])] }]);
  }
  return new Map([...new Set([...histories.keys(), ...reorganisations.flatMap((e) => [e.from, e.to])])].map((key) => [key, one(key)]));
}

const missingCost = (units: Units, date: ISODate): CgtProblem => ({
  code: 'missing-cost',
  effect: 'unknown',
  text: `${unitsText(units)} of the units sold on ${formatDate(date, { year: true })} have no purchase in your records, so what they cost is not known. Import the statements they were bought on, or add the holding you had before your records start.`,
});

// ─── A year's gains, losses and tax ──────────────────────────────────────────────────────────────

/** Tax at a rate on pence, down to the penny, as HMRC's calculation takes each band's (taxcalc.ts). */
const taxAt = (minor: number, rate: number): number => Math.floor((minor * Math.round(rate * 100)) / 100);

export interface CgtYearInput {
  ty: TaxYear;
  /** Each gain, and the day it was made. */
  gains: readonly { date: ISODate; minor: number }[];
  /** The year's losses added up: a positive number. */
  lossesMinor: number;
  /** Losses of earlier years not used yet. */
  broughtForwardMinor?: number;
  /** What the year's income leaves of the basic rate band. */
  basicBandLeftMinor?: number;
}

export interface CgtYearTax {
  gainsMinor: number;
  lossesMinor: number;
  /** Gains less the year's losses: negative when it lost. */
  netMinor: number;
  exemptAmountMinor: number;
  exemptUsedMinor: number;
  broughtForwardUsedMinor: number;
  taxableMinor: number;
  /** Each stretch of the year with rates of its own. */
  periods: (CgtRatePeriod & { gainsMinor: number; deductedMinor: number; taxableMinor: number; atLowerMinor: number; atHigherMinor: number; taxMinor: number })[];
  taxMinor: number;
  /**
   * For a year whose rates changed in it: the tax less what the rates it began with would come to. HMRC's
   * calculation of a 2024/25 return uses only those, so the difference goes in its SA108 box 51.
   */
  adjustmentMinor: number | null;
}

/**
 * A year's tax (TCGA 1992 ss1H to 1K). The year's losses come off its gains first, all of them, whether or not
 * the exempt amount would have covered the gains anyway; then the exempt amount; and losses of earlier years
 * only down to it, so they never waste it. With two sets of rates in a year, what comes off goes against the
 * gains taxed most (after 30 October 2024), and the basic rate band to those it saves most on (before it, 10
 * points against 6): the split that leaves the least tax, as s1I and s1K let you choose.
 */
export function cgtYearTax(input: CgtYearInput): CgtYearTax {
  const rules = cgtRules(input.ty);
  const gainsMinor = input.gains.reduce((s, g) => s + g.minor, 0);
  const netMinor = gainsMinor - input.lossesMinor;
  const exemptAmountMinor = rules.annualExemptAmount * 100;
  const exemptUsedMinor = Math.min(exemptAmountMinor, Math.max(0, netMinor));
  const broughtForwardUsedMinor = lossesUsable(netMinor, exemptAmountMinor, input.broughtForwardMinor ?? 0);
  const taxableMinor = Math.max(0, netMinor) - exemptUsedMinor - broughtForwardUsedMinor;

  const periods = rules.periods.map((p) => ({ ...p, gainsMinor: input.gains.reduce((s, g) => (g.date >= p.from && g.date <= p.to ? s + g.minor : s), 0), deductedMinor: 0, taxableMinor: 0, atLowerMinor: 0, atHigherMinor: 0, taxMinor: 0 }));
  let off = gainsMinor - taxableMinor;
  for (const p of [...periods].sort((a, b) => b.higher - a.higher)) {
    p.deductedMinor = Math.min(off, p.gainsMinor);
    p.taxableMinor = p.gainsMinor - p.deductedMinor;
    off -= p.deductedMinor;
  }
  const band = Math.max(0, input.basicBandLeftMinor ?? 0);
  let left = band;
  for (const p of [...periods].sort((a, b) => b.higher - b.lower - (a.higher - a.lower))) {
    p.atLowerMinor = Math.min(left, p.taxableMinor);
    p.atHigherMinor = p.taxableMinor - p.atLowerMinor;
    p.taxMinor = taxAt(p.atLowerMinor, p.lower) + taxAt(p.atHigherMinor, p.higher);
    left -= p.atLowerMinor;
  }
  const taxMinor = periods.reduce((s, p) => s + p.taxMinor, 0);
  const first = rules.periods[0];
  const atFirst = first ? taxAt(Math.min(band, taxableMinor), first.lower) + taxAt(Math.max(0, taxableMinor - band), first.higher) : 0;
  return { gainsMinor, lossesMinor: input.lossesMinor, netMinor, exemptAmountMinor, exemptUsedMinor, broughtForwardUsedMinor, taxableMinor, periods, taxMinor, adjustmentMinor: rules.periods.length > 1 ? taxMinor - atFirst : null };
}

/** How much of earlier years' losses a year can use: only what brings its net gain down to the exempt amount. */
export const lossesUsable = (netMinor: number, exemptAmountMinor: number, available: number): number => Math.min(Math.max(0, available), Math.max(0, netMinor - exemptAmountMinor));

/** What a tax year left of a loss, and how it is known: you said so, or your trades come to it. */
export interface CgtLoss {
  /** The year it was made in. */
  startYear: number;
  minor: number;
  basis: 'stated' | 'worked-out';
}

export interface CgtLossYear {
  startYear: number;
  /** What it began with, oldest first. */
  broughtForward: CgtLoss[];
  usedMinor: number;
  /** What came of a loss only your trades show: HMRC counts one only once it is told of it. */
  usedWorkedOutMinor: number;
  /** What it leaves for later years, its own loss among it. */
  carriedForward: CgtLoss[];
}

export const lossTotal = (list: readonly CgtLoss[]): number => list.reduce((s, l) => s + l.minor, 0);

/**
 * Losses carried from year to year. A loss you gave for a year stands for what your trades show of it. Each
 * year uses what you gave before what is only worked out, and only down to its exempt amount, or what you say it did. What
 * you say was left at its end stands for all of that, and for its own loss.
 */
export function carryLosses(years: readonly { startYear: number; netMinor: number; exemptAmountMinor: number; usedMinor?: number | undefined; leftMinor?: number | undefined }[], stated: readonly { startYear: number; minor: number }[]): CgtLossYear[] {
  const said = new Map(stated.map((s) => [s.startYear, s.minor]));
  const all = [...new Set([...years.map((y) => y.startYear), ...said.keys()])].sort((a, b) => a - b);
  const out: CgtLossYear[] = [];
  let pool: CgtLoss[] = [];
  for (const startYear of all) {
    const y = years.find((x) => x.startYear === startYear);
    const broughtForward = pool.map((l) => ({ ...l }));
    let need = y?.usedMinor !== undefined ? Math.min(y.usedMinor, lossTotal(pool)) : y ? lossesUsable(y.netMinor, y.exemptAmountMinor, lossTotal(pool)) : 0;
    let usedWorkedOutMinor = 0;
    const own = said.get(startYear);
    if (y?.leftMinor !== undefined) {
      // All that was left is yours to say. Any over what there was to bring into it is the year's own.
      need = Math.max(0, lossTotal(pool) - y.leftMinor);
      const more = y.leftMinor - lossTotal(pool);
      if (more > 0) pool.push({ startYear, minor: more, basis: 'stated' });
    }
    const usedMinor = need;
    for (const basis of ['stated', 'worked-out'] as const) {
      for (const l of pool) {
        if (l.basis !== basis) continue;
        const part = Math.min(need, l.minor);
        l.minor -= part;
        need -= part;
        if (basis === 'worked-out') usedWorkedOutMinor += part;
      }
    }
    pool = pool.filter((l) => l.minor > 0).map((l) => (y?.leftMinor === undefined ? l : { ...l, basis: 'stated' }));
    if (y?.leftMinor === undefined) {
      if (own !== undefined) pool.push({ startYear, minor: own, basis: 'stated' });
      else if (y && y.netMinor < 0) pool.push({ startYear, minor: -y.netMinor, basis: 'worked-out' });
    }
    out.push({ startYear, broughtForward, usedMinor, usedWorkedOutMinor, carriedForward: pool.map((l) => ({ ...l })) });
  }
  return out;
}

// ─── What a sale now would realise ───────────────────────────────────────────────────────────────

export interface CgtHeadroom {
  /** The value less the pool's cost: negative for a loss. */
  gainMinor: number;
  /** The most units whose gain is within what is left of the exempt amount, what they are worth and the gain on them. All of them when it covers the lot. */
  units: Units;
  valueMinor: number;
  realisedMinor: number;
}

/** What selling some of a holding at its value now would realise against `leftMinor` of the exempt amount: arithmetic, not advice. */
export function cgtHeadroom(pool: { units: Units; costMinor: number }, valueMinor: number, leftMinor: number): CgtHeadroom {
  const gainMinor = valueMinor - pool.costMinor;
  const left = Math.max(0, leftMinor);
  const of = (units: Units): CgtHeadroom => {
    const value = partOf(valueMinor, units, pool.units);
    return { gainMinor, units, valueMinor: value, realisedMinor: value - partOf(pool.costMinor, units, pool.units) };
  };
  if (gainMinor <= left) return of(pool.units);
  let units = (pool.units * BigInt(left)) / BigInt(gainMinor);
  // Rounding both amounts to a penny can take the gain one over: a penny's worth fewer.
  const penny = pool.units / BigInt(Math.max(1, gainMinor)) + 1n;
  while (units > 0n && of(units).realisedMinor > left) units = units > penny ? units - penny : 0n;
  return of(units);
}
