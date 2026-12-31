// Which way round a file lists its rows. Many banks export newest first, and a file of one day's
// rows has no dates to say so: its running balances do (docs/INGESTION.md, "Deterministic formats").

import { toMinor } from './money';

/** What a row says of its place in the account: its day, its amount and the balance after it. */
export interface Placed {
  date: string;
  amount: number;
  balanceAfter?: number | null | undefined;
  time?: string | null | undefined;
}

/**
 * What a payment does to the balances listed: money in raises what an account holds (1), and lowers what
 * is owed, as a card's export can list it (-1).
 */
export type BalanceSense = 1 | -1;

/** How many consecutive rows' balances can be checked in this order, and how many do not follow. */
function follow(rows: readonly Placed[], sense: BalanceSense): { checked: number; broken: number } {
  let checked = 0;
  let broken = 0;
  for (let i = 1; i < rows.length; i++) {
    const [before, row] = [rows[i - 1]!, rows[i]!];
    if (before.balanceAfter == null || row.balanceAfter == null) continue;
    checked++;
    if (toMinor(before.balanceAfter) + sense * toMinor(row.amount) !== toMinor(row.balanceAfter)) broken++;
  }
  return { checked, broken };
}

/** Which way two orders' balances fit better, each read its own way: as held, unless as owed fits better, or as well on a debt (`owes`). */
const fitsAsOwed = (held: ReturnType<typeof follow>, owed: ReturnType<typeof follow>, owes: boolean) => owed.broken < held.broken || (owes && owed.checked > 0 && owed.broken === held.broken);

/**
 * How well the rows' balances follow from their amounts, put in the order that fits best: how many do not, and
 * whether they are read the way an account of its kind lists them (as held, or as owed on a debt). Tells
 * readings of one file's amounts apart (./csv-sides.ts, `sidesPrinted`). `opening`: the balance before the first
 * of them. Equal payments on one day follow from each other either way round, so it has its say in their order,
 * as money held and as money owed each.
 */
export function balancesFit(rows: readonly Placed[], owes = false, opening?: number): { broken: number; usual: boolean } {
  if (!rows.length) return { broken: 0, usual: true };
  const start: Placed[] = opening === undefined ? [] : [{ date: '', amount: 0, balanceAfter: opening }];
  const fit = (sense: BalanceSense) => follow([...start, ...inOrder(rows, sense, start[0]).map((i) => rows[i]!)], sense);
  const [held, owed] = [fit(1), fit(-1)];
  const asOwed = fitsAsOwed(held, owed, owes);
  return { broken: (asOwed ? owed : held).broken, usual: asOwed === owes };
}

/** What the balances of rows in order (oldest first) are of. `owes`: they are a card's or a loan's, which settles it when they fit both ways. */
export function balanceSense(rows: readonly Placed[], owes = false): BalanceSense {
  return fitsAsOwed(follow(rows, 1), follow(rows, -1), owes) ? -1 : 1;
}

/**
 * A file's rows oldest first, whichever way round it lists them:
 * - by its first and last days, when they differ;
 * - within one day (or a file of only one), by the order in which each running balance follows from
 *   the one before it; when the balances fit both ways, or there are none, by the rows' times, else
 *   as the file has them.
 * Balances are tried as money held and as money owed, one way for the whole file: a card's owed balance
 * goes up as it is spent on, so read the first way it would look newest first when it is not.
 */
export function oldestFirst<T>(rows: readonly T[], placeOf: (row: T) => Placed, owes = false): T[] {
  if (rows.length < 2) return [...rows];
  const at = rows.map(placeOf);
  const [held, owed] = [inOrder(at, 1), inOrder(at, -1)];
  const placed = (order: readonly number[]) => order.map((i) => at[i]!);
  return (fitsAsOwed(follow(placed(held), 1), follow(placed(owed), -1), owes) ? owed : held).map((i) => rows[i]!);
}

/** `start`: what comes before the first row, when it is known. */
function inOrder(at: readonly Placed[], sense: BalanceSense, start?: Placed): number[] {
  const newestFirst = at[0]!.date > at.at(-1)!.date;
  const listed = at.map((_, i) => i);
  if (newestFirst) listed.reverse();
  const out: number[] = [];
  for (let i = 0; i < listed.length; ) {
    const day = at[listed[i]!]!.date;
    let j = i;
    while (j < listed.length && at[listed[j]!]!.date === day) j++;
    const run = listed.slice(i, j);
    out.push(...(run.length > 1 && dayRunsBackwards(run.map((k) => at[k]!), out.length ? at[out.at(-1)!] : start, sense) ? run.reverse() : run));
    i = j;
  }
  return out;
}

function dayRunsBackwards(run: Placed[], before: Placed | undefined, sense: BalanceSense): boolean {
  const from = before ? [before] : [];
  const back = [...run].reverse();
  const [asIs, turned] = [follow([...from, ...run], sense), follow([...from, ...back], sense)];
  if (asIs.broken !== turned.broken) return turned.broken < asIs.broken;
  // Balances that fit neither way better say nothing; nor do ones that fit both.
  const [first, last] = [run[0]!.time, run.at(-1)!.time];
  return !asIs.checked && Boolean(first && last && first > last);
}
