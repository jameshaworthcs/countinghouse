// The dividend form's sums: each shareholder's part of a dividend, from a rate a share or a total. In
// pence throughout (shared/money.ts), so the parts always add up to the total the paper says.

import { atRate } from '../../shared/company-books';
import { apportion, fromMinor, toMinor } from '../../shared/money';
import type { CompanyDividendInput } from '../../shared/schema';

export interface HolderShares {
  name: string;
  shares: number | undefined;
}

export interface DividendSplit {
  /** Pounds a share: as given, or worked back from a total to as many places as it needs (`rateOf`). */
  ratePerShare: number;
  sharesHeld: number;
  totalAmount: number;
  /** Pounds, one for each holder, in their order. */
  amounts: number[];
}

/** Shares as whole numbers to weigh by: a holding may be a fraction, to six places. */
const weight = (shares: number) => Math.round(shares * 1_000_000);

/** A positive, finite number as the decimal it is written as, whole digits over a power of ten: 0.015 is 15 and 3 places. */
function decimalOf(n: number): { digits: bigint; places: number } {
  const [figures, exponent] = String(n).split('e');
  const [whole, fraction = ''] = figures!.split('.');
  const places = fraction.length - Number(exponent ?? 0);
  const digits = BigInt(whole! + fraction);
  return places < 0 ? { digits: digits * 10n ** BigInt(-places), places: 0 } : { digits, places };
}

/**
 * Shares at a rate, to the nearest penny, half a penny up. Worked in the decimals as typed and rounded once:
 * £0.015 is a penny and a half exactly, and £0.0149999999 is less than one.
 * An endless rate or holding has no decimal, and comes to an endless sum.
 */
function penceAt(shares: number, rate: number): number {
  if (!Number.isFinite(shares) || !Number.isFinite(rate)) return shares * rate;
  const [s, r] = [decimalOf(shares), decimalOf(rate)];
  const one = 10n ** BigInt(s.places + r.places);
  return Number((2n * s.digits * r.digits * 100n + one) / (2n * one));
}

/** Decimal places of a rate worked back from a total: these, or up to the most tried before the closest number there is. */
const RATE_PLACES = 7;
const MOST_RATE_PLACES = 24;

/**
 * The rate a total comes to, in pounds a share. Seven places, unless the shares are so many that the books
 * would refuse it (shared/company-books.ts, `atRate`): then the fewest places, to the nearest or the one
 * beside it, that the books take for every holder and that all the shares come to the same total at.
 */
function rateOf(total: number, sharesHeld: number, holders: readonly HolderShares[], parts: readonly number[]): number {
  const exact = fromMinor(total) / sharesHeld;
  const taken = (rate: number) => rate > 0 && holders.every((h, i) => atRate(h.shares!, rate, parts[i]!));
  const short = Math.round(exact * 1e7) / 1e7;
  if (taken(short)) return short;
  for (let places = RATE_PLACES + 1; places <= MOST_RATE_PLACES; places++) {
    const near = Number(exact.toFixed(places));
    const step = 10 ** -places;
    const rate = [near, near + step, near - step].map((r) => Number(r.toFixed(places))).find((r) => taken(r) && penceAt(sharesHeld, r) === total);
    if (rate !== undefined) return rate;
  }
  return exact;
}

/**
 * A dividend shared by the shares held. By `rate`, each holder has the rate on their own shares, to the
 * nearest penny; by `total`, the total is shared to the penny and the rate worked back from it. Undefined
 * until there is a figure and every holder has shares.
 */
export function splitDividend(given: { by: 'rate' | 'total'; figure: number | undefined }, holders: readonly HolderShares[]): DividendSplit | undefined {
  const { by, figure } = given;
  if (!figure || figure <= 0 || !holders.length || holders.some((h) => !h.shares || h.shares <= 0)) return undefined;
  const weights = holders.map((h) => weight(h.shares!));
  const all = weights.reduce((s, w) => s + w, 0);
  if (all <= 0) return undefined;
  const sharesHeld = all / 1_000_000;
  if (by === 'rate') {
    // Every place of it: one cut short comes to another total over many shares.
    const amounts = holders.map((h) => penceAt(h.shares!, figure));
    return { ratePerShare: figure, sharesHeld, totalAmount: fromMinor(amounts.reduce((s, a) => s + a, 0)), amounts: amounts.map(fromMinor) };
  }
  const total = toMinor(figure);
  const parts = apportion(total, weights);
  return { ratePerShare: rateOf(total, sharesHeld, holders, parts), sharesHeld, totalAmount: fromMinor(total), amounts: parts.map(fromMinor) };
}

/** The sums of a dividend as it is recorded. */
export type RecordedSums = Pick<CompanyDividendInput, 'ratePerShare' | 'sharesHeld' | 'totalAmount' | 'shareholders'>;

/**
 * How a recorded dividend was given: by the share, unless its rate is the one its total works back to.
 * £0.015 a share on 333 shares comes to £5.00, which would work back to £0.015015: it was the rate.
 */
export function givenBy(d: RecordedSums): 'rate' | 'total' {
  const back = splitDividend({ by: 'total', figure: d.totalAmount }, d.shareholders);
  return back?.ratePerShare === d.ratePerShare ? 'total' : 'rate';
}

/**
 * The sums of a dividend being changed. While its figure and every holding are still ones in `kept` (as
 * recorded, or as they were when the form was turned from a total to a rate or back), they are those sums
 * to the last place, never worked out again: its papers have been made from them, and a rate worked back
 * from a rounded total is another rate. Anything else is `splitDividend`.
 */
export function dividendSums(given: { by: 'rate' | 'total'; figure: number | undefined }, holders: readonly HolderShares[], ...kept: readonly (RecordedSums | undefined)[]): DividendSplit | undefined {
  const same = kept.find(
    (k) =>
      k &&
      given.figure === (given.by === 'total' ? k.totalAmount : k.ratePerShare) &&
      holders.length === k.shareholders.length &&
      holders.every((h, i) => h.shares === k.shareholders[i]!.shares),
  );
  if (!same) return splitDividend(given, holders);
  return { ratePerShare: same.ratePerShare, sharesHeld: same.sharesHeld, totalAmount: same.totalAmount, amounts: same.shareholders.map((h) => h.amount) };
}
