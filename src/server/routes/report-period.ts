import { isISODate } from '../../shared/dates';
import { parseTaxYear } from '../../shared/uk';
import { StoreError } from '../store';

// Leave room for comparison periods and filing deadlines, and bound monthly series.
function inRange(date: string): boolean {
  return date >= '1900-01-01' && date <= '2199-12-31' && isISODate(date);
}

export function reportYear(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const year = parseTaxYear(value);
  if (!year || !inRange(year.start) || !inRange(year.end)) throw new StoreError('Give a tax year from 1900/01 to 2198/99.', 400);
  return year.label;
}

export function reportMonth(month: string): string {
  if (!inRange(`${month}-01`)) throw new StoreError('Give a month in YYYY-MM format from 1900 to 2199.', 400);
  return month;
}

/**
 * A report's dates, checked. With `span` (the hosted demo) one outside it is brought to its nearest end:
 * centuries with no data in them cost seconds to work out, and every range past the data is then the same one,
 * worked out once.
 */
export function reportRange(from?: string, to?: string, span?: { first: string; last: string }) {
  if ((from !== undefined && !inRange(from)) || (to !== undefined && !inRange(to))) {
    throw new StoreError('Give dates in YYYY-MM-DD format from 1900 to 2199.', 400);
  }
  if (from && to && from > to) throw new StoreError('The start date must be on or before the end date.', 400);
  const within = (d: string | undefined) => (span && d !== undefined ? (d < span.first ? span.first : d > span.last ? span.last : d) : d);
  return { from: within(from), to: within(to) };
}
