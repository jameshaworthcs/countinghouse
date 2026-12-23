// What of a foreign investment's gain in pounds its own price made, and what exchange rates did
// (docs/FORMULAS.md §12, "Growth and exchange rates"). Pure integer pence, so the two always add up to
// the growth shown.

import { atRate } from './fx';

/** An amount in the investment's own currency, in minor units, and the pounds one unit of it was worth that day. */
export interface AtRate {
  minor: number;
  rate: number;
}

/** Amounts in one currency in pence, each at its own rate: those at one rate are added up first, so nothing is rounded twice. */
export function sumAtRates(items: readonly AtRate[]): number {
  const by = new Map<number, number>();
  for (const i of items) by.set(i.rate, (by.get(i.rate) ?? 0) + i.minor);
  return [...by].reduce((s, [rate, minor]) => s + atRate(minor, rate), 0);
}

export interface Attribution {
  /** What the investment itself made: its gain in its own currency, at the opening rate. */
  underlying: number;
  /** What exchange rates did to it: the rest. */
  currency: number;
  total: number;
}

/**
 * The gain between two days, split in two, in pence. With V₀ and V₁ the opening and closing values, r₀
 * and r₁ the rates on those days, and each flow Fᵢ (money put in, positive) at the rate rᵢ of its day:
 *   total      = V₁r₁ − V₀r₀ − Σ Fᵢrᵢ
 *   underlying = (V₁ − V₀ − Σ Fᵢ) × r₀
 *   currency   = V₁(r₁ − r₀) − Σ Fᵢ(rᵢ − r₀)
 * The first two are rounded to the penny and `currency` is what is left of the total, which is its own
 * formula to within the pennies the others were rounded by: so the two add up to it exactly.
 */
export function attributeGain(opening: AtRate, closing: AtRate, flows: readonly AtRate[]): Attribution {
  const total = atRate(closing.minor, closing.rate) - sumAtRates([opening, ...flows]);
  // Every rate the same: exchange rates did nothing, not a penny of rounding.
  if ([closing, ...flows].every((x) => x.rate === opening.rate)) return { underlying: total, currency: 0, total };
  const local = closing.minor - opening.minor - flows.reduce((s, f) => s + f.minor, 0);
  const underlying = atRate(local, opening.rate);
  return { underlying, currency: total - underlying, total };
}
