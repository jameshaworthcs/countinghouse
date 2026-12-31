// Which rows of a CSV are left out as no money moved, for the reader (src/server/ingest/csv.ts) and the
// column form's preview (src/web/lib/csv-preview.ts) alike.

import type { CsvProfile } from './schema';

/** A column that says how far a payment has got, and what it says of one that has moved no money, yet or ever. */
const STATUS = /^(?:(?:transaction|payment) )?(?:status|state)$/;
const NOT_MOVED = /^(?:pending|processing|uncleared|declined|rejected|failed|cancell?ed|reverted|void(?:ed)?|expired)$/i;

/**
 * Why a row is left out by its status, if it is: the layout's own filter, else a status that says no money
 * moved. `norm`: a heading as it is compared, in lower case. `cell`: the row's value under a heading.
 */
export function leftOutBy(filter: CsvProfile['filter'], headers: readonly string[], norm: (heading: string) => string): (cell: (heading: string) => string | undefined) => string | undefined {
  if (filter) {
    return (cell) => {
      const v = cell(filter.column) ?? '';
      return filter.values.some((x) => x.toLowerCase() === v.toLowerCase()) ? undefined : `${filter.column} is "${v || '(blank)'}"`;
    };
  }
  // Each such column is looked at: a "State" can be a place, with the status in another.
  const columns = headers.filter((h) => STATUS.test(norm(h)));
  return (cell) => {
    const column = columns.find((h) => NOT_MOVED.test(cell(h)?.trim() ?? ''));
    return column && `${column} is "${cell(column)}"`;
  };
}
