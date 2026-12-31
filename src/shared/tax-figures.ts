// The tax year a document's figure is shown under in Settings → Tax documents (docs/FORMULAS.md §11).

import { parseTaxYear, taxYearOf } from './uk';
import type { Figure } from './schema';

const OF_NO_YEAR: ReadonlySet<Figure['kind']> = new Set(['earned_pay', 'pension_income_forecast']);
const CONTRIBUTIONS: ReadonlySet<Figure['kind']> = new Set(['pension_contribution_employee', 'pension_contribution_employer']);

/**
 * The year a figure names, else the one its last day is in, as the return counts it. Undefined for one of no
 * year: work not paid yet, a forecast, and a pension's total paid in since it opened (no year and no first day).
 */
export function figureTaxYear(f: Pick<Figure, 'kind' | 'taxYear' | 'periodStart' | 'periodEnd' | 'date'>): string | undefined {
  if (f.taxYear) return f.taxYear;
  if (OF_NO_YEAR.has(f.kind) || (CONTRIBUTIONS.has(f.kind) && !f.periodStart)) return undefined;
  const day = f.periodEnd ?? f.date;
  return day ? taxYearOf(day).label : undefined;
}

/** Gift Aid receipts share a kind with annual statements. As in the overlap check (§11),
 * a named year's last day or a later issue date can belong to the annual statement. */
export function giftAidReceiptDay(f: { kind: Figure['kind']; taxYear?: string | null; periodStart?: string | null; periodEnd?: string | null }, date?: string | null): string | undefined {
  if (f.kind !== 'gift_aid_donation' || f.periodStart || f.periodEnd || !date) return undefined;
  const year = f.taxYear && parseTaxYear(f.taxYear);
  return !year || (date >= year.start && date < year.end) ? date : undefined;
}

/** Two known, different days are two gifts. A day that is not known cannot tell them apart. */
export const differentGiftDays = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && a !== b;
