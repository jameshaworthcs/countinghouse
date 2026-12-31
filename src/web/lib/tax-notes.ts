// Notes on a tax year's allowances as the page says them: the year each is about by its name, and days as people write them.

import type { AllowancesResponse } from '../../shared/api';
import { formatDate } from '../../shared/dates';

/** "2022/23", or "2021/22, 2022/23 and 2023/24". */
const listed = (years: string[]) => (years.length > 1 ? `${years.slice(0, -1).join(', ')} and ${years.at(-1)}` : (years[0] ?? ''));

/** A note on an earlier year calls it "this year", which on the page would be the year you are looking at: it says which. */
export function namedYear(note: string, years: string[]): string {
  const named = note.replace(/\bthis year\b/g, listed(years));
  return named === note ? `${listed(years)}: ${note}` : named;
}

/** Why each earlier year's unused pension allowance is not known, the years with one reason together. */
export function carryNotes(years: AllowancesResponse['pension']['carryForward']): string[] {
  const reasons = new Map<string, string[]>();
  for (const y of years) if (y.unused === null) reasons.set(y.basis, [...(reasons.get(y.basis) ?? []), y.taxYear]);
  return [...reasons].map(([basis, of]) => namedYear(basis, of));
}

/** "2025-12-01: what changed" with its day as people write it: "1 Dec 2025: what changed". */
export const datedNote = (note: string): string => note.replace(/^\d{4}-\d{2}-\d{2}(?=:)/, (day) => formatDate(day));
