// Which way round a file lists its rows. Many banks export newest first, and a file of one day's
// rows has no dates to say so: its running balances do (docs/INGESTION.md, "Deterministic formats").

import { toMinor } from '../../shared/money';

/** What a row says of its place in the account: its day, its amount and the balance after it. */
export interface Placed {
  date: string;
  amount: number;
  balanceAfter?: number | null | undefined;
  time?: string | null | undefined;
}

/** How many consecutive rows' balances can be checked in this order, and how many do not follow. */
function follow(rows: readonly Placed[]): { checked: number; broken: number } {
  let checked = 0;
  let broken = 0;
  for (let i = 1; i < rows.length; i++) {
    const [before, row] = [rows[i - 1]!, rows[i]!];
    if (before.balanceAfter == null || row.balanceAfter == null) continue;
    checked++;
    if (toMinor(before.balanceAfter) + toMinor(row.amount) !== toMinor(row.balanceAfter)) broken++;
  }
  return { checked, broken };
}

/**
 * A file's rows oldest first, whichever way round it lists them:
 * - by its first and last days, when they differ;
 * - within one day (or a file of only one), by the order in which each running balance follows from
 *   the one before it; when the balances fit both ways, or there are none, by the rows' times, else
 *   as the file has them.
 */
export function oldestFirst<T>(rows: readonly T[], placeOf: (row: T) => Placed): T[] {
  if (rows.length < 2) return [...rows];
  const at = rows.map(placeOf);
  const newestFirst = at[0]!.date > at.at(-1)!.date;
  const listed = rows.map((_, i) => i);
  if (newestFirst) listed.reverse();
  const out: number[] = [];
  for (let i = 0; i < listed.length; ) {
    const day = at[listed[i]!]!.date;
    let j = i;
    while (j < listed.length && at[listed[j]!]!.date === day) j++;
    const run = listed.slice(i, j);
    out.push(...(run.length > 1 && dayRunsBackwards(run.map((k) => at[k]!), out.length ? at[out.at(-1)!] : undefined) ? run.reverse() : run));
    i = j;
  }
  return out.map((i) => rows[i]!);
}

function dayRunsBackwards(run: Placed[], before: Placed | undefined): boolean {
  const from = before ? [before] : [];
  const back = [...run].reverse();
  const [asIs, turned] = [follow([...from, ...run]), follow([...from, ...back])];
  if (asIs.broken !== turned.broken) return turned.broken < asIs.broken;
  // Balances that fit neither way better say nothing; nor do ones that fit both.
  const [first, last] = [run[0]!.time, run.at(-1)!.time];
  return !asIs.checked && Boolean(first && last && first > last);
}
