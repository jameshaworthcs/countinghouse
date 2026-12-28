import { isISODate } from './dates';
import { toMinor } from './money';

/** A limit on the absolute amount in pounds. Keep zero distinct from an absent limit. */
export function amountLimit(value: string | null | undefined): number | undefined {
  if (!value || !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value)) return undefined;
  const amount = Number(value);
  return Number.isSafeInteger(toMinor(amount)) ? amount : undefined;
}

export function dateLimit(value: string | null | undefined): string | undefined {
  return isISODate(value) ? value : undefined;
}

/** All three values are in pence. A payment without a rate matches only an unbounded search. */
export function matchesAmount(pence: number | null, min: number | undefined, max: number | undefined): boolean {
  if (min === undefined && max === undefined) return true;
  if (pence === null) return false;
  return (min === undefined || Math.abs(pence) >= min) && (max === undefined || Math.abs(pence) <= max);
}
