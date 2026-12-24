// The dividend form's sums: each shareholder's part of a dividend, from a rate a share or a total. In
// pence throughout (shared/money.ts), so the parts always add up to the total the paper says.

import { apportion, fromMinor, toMinor } from '../../shared/money';
import type { CompanyDividendInput } from '../../shared/schema';

export interface HolderShares {
  name: string;
  shares: number | undefined;
}

export interface DividendSplit {
  /** Pounds a share, to a hundred-thousandth of a penny, as the record keeps it. */
  ratePerShare: number;
  sharesHeld: number;
  totalAmount: number;
  /** Pounds, one for each holder, in their order. */
  amounts: number[];
}

/** Shares as whole numbers to weigh by: a holding may be a fraction, to six places. */
const weight = (shares: number) => Math.round(shares * 1_000_000);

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
    const ratePerShare = Math.round(figure * 1e7) / 1e7;
    const amounts = holders.map((h) => Math.round(Number((h.shares! * ratePerShare * 100).toFixed(6))));
    return { ratePerShare, sharesHeld, totalAmount: fromMinor(amounts.reduce((s, a) => s + a, 0)), amounts: amounts.map(fromMinor) };
  }
  const total = toMinor(figure);
  return { ratePerShare: Math.round((fromMinor(total) / sharesHeld) * 1e7) / 1e7, sharesHeld, totalAmount: fromMinor(total), amounts: apportion(total, weights).map(fromMinor) };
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
 * The sums of a dividend being changed. While its figure and every holding are still the ones recorded,
 * they are the recorded sums to the last place, never worked out again: its papers have been made from
 * them, and a rate worked back from a rounded total is another rate. Anything else is `splitDividend`.
 */
export function dividendSums(given: { by: 'rate' | 'total'; figure: number | undefined }, holders: readonly HolderShares[], recorded: RecordedSums | undefined): DividendSplit | undefined {
  const same =
    recorded &&
    given.figure === (given.by === 'total' ? recorded.totalAmount : recorded.ratePerShare) &&
    holders.length === recorded.shareholders.length &&
    holders.every((h, i) => h.shares === recorded.shareholders[i]!.shares);
  if (!same) return splitDividend(given, holders);
  return { ratePerShare: recorded.ratePerShare, sharesHeld: recorded.sharesHeld, totalAmount: recorded.totalAmount, amounts: recorded.shareholders.map((h) => h.amount) };
}
