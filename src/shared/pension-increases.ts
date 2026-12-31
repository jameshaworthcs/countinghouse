// How a final-salary pension rises (docs/FORMULAS.md §23, "Drawdown"): by one rule from today until its scheme
// pays it (revaluation), and by another once it does (increases). A rule is kept on the account; with none it
// matches inflation. Pure, and with no Zod in it: the engine, the addresses and the forms all read a rule here.

import { PENSION_INCREASE_RATE } from './enums';
import type { PensionIncrease } from './schema';
import { PENSION_INCREASE_CAPS } from './uk';

/** What a pension pays when it can, and how it gets there and on from there. */
export interface RisingPension {
  /** A year, in today's money. */
  annual: number;
  /** Until it is paid. Absent: with inflation. */
  revaluation?: PensionIncrease | undefined;
  /** Once it is paid. Absent: with inflation. */
  increases?: PensionIncrease | undefined;
}

export const matchesInflation = (rule: PensionIncrease | null | undefined): boolean => !rule || rule.rule === 'inflation';

/** What a rule comes to in a year of this inflation. */
export function increaseRate(rule: PensionIncrease | null | undefined, inflation: number): number {
  if (!rule || rule.rule === 'inflation') return inflation;
  return rule.rule === 'fixed' ? rule.rate : Math.min(rule.cap, Math.max(rule.floor ?? inflation, inflation));
}

/**
 * What it pays a year, in today's money, `until` years from today to its start and `since` years after it.
 * A rule that keeps up with inflation multiplies by exactly 1, so nothing is lost to rounding.
 */
export function paidToday(p: RisingPension, until: number, since: number, inflation: number): number {
  const real = (rule: PensionIncrease | undefined, years: number) => Math.pow((1 + increaseRate(rule, inflation)) / (1 + inflation), years);
  return p.annual * real(p.revaluation, until) * real(p.increases, since);
}

/** A rate as its percentage, every digit kept: 0.033333333 is "3.3333333". The point is moved in the text, as multiplying would round it. */
export function ratePercent(rate: number): string {
  const [digits = '', power = '0'] = String(rate).split('e');
  const [whole = '', part = ''] = digits.split('.');
  const places = part.length - Number(power) - 2;
  const all = places > 0 ? (whole + part).padStart(places + 1, '0') : whole + part + '0'.repeat(-places);
  const text = places > 0 ? `${all.slice(0, -places)}.${all.slice(-places)}`.replace(/\.?0+$/, '') : all;
  return text.replace(/^0+(?=\d)/, '');
}
/** The rate a percentage in digits is ("2.5" is 0.025): exactly the one it was written from. */
export const rateOfPercent = (digits: string): number => Number(`${digits}e-2`);

/** The rule in a few words: "CPI capped at 2.5%". */
export function describeIncrease(rule: PensionIncrease | null | undefined): string {
  if (!rule || rule.rule === 'inflation') return 'Matches inflation';
  if (rule.rule === 'fixed') return rule.rate === 0 ? 'Fixed 0% (level)' : `Fixed ${ratePercent(rule.rate)}% a year`;
  if (rule.floor) return `CPI from ${ratePercent(rule.floor)}% to ${ratePercent(rule.cap)}%`;
  return `CPI capped at ${ratePercent(rule.cap)}%${rule.floor === undefined ? ', falling when prices do' : ''}`;
}

/** The rules most UK schemes have: inflation, the two statutory caps (never less than nothing), and none at all. */
export const INCREASE_PRESETS: readonly PensionIncrease[] = [{ rule: 'inflation' }, ...PENSION_INCREASE_CAPS.map((cap) => ({ rule: 'inflation_capped' as const, cap, floor: 0 })), { rule: 'fixed', rate: 0 }];

/** A rule as a short code, in an address or as a list's value: "i", "c2.5-0" (a cap, and the least), "c5", "f3". */
export function increaseCode(rule: PensionIncrease | null | undefined): string {
  if (!rule || rule.rule === 'inflation') return 'i';
  return rule.rule === 'fixed' ? `f${ratePercent(rule.rate)}` : `c${ratePercent(rule.cap)}${rule.floor === undefined ? '' : `-${ratePercent(rule.floor)}`}`;
}

/** The rule a code is for; undefined when it is not one, or its rates are not ones a rule can have. */
export function increaseOfCode(code: string): PensionIncrease | undefined {
  if (code === 'i') return { rule: 'inflation' };
  const m = /^([cf])(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?$/.exec(code);
  if (!m) return undefined;
  const [first, floor] = [rateOfPercent(m[2]!), m[3] === undefined ? undefined : rateOfPercent(m[3])];
  if (first > PENSION_INCREASE_RATE.max || (floor !== undefined && (m[1] === 'f' || floor > first))) return undefined;
  return m[1] === 'f' ? { rule: 'fixed', rate: first } : { rule: 'inflation_capped', cap: first, ...(floor !== undefined ? { floor } : {}) };
}
