// The tax year a document's figure is shown under in Settings → Tax documents (docs/FORMULAS.md §11).

import { taxYearOf } from './uk';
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
