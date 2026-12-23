// One order, told in different parts (docs/INGESTION.md, "Orders and exports"): Trading 212's API lists each
// fill of an order, where its export can have one row for the whole of it, or the other way about. Row by row
// nothing matches, so 4 units and 6 would be recorded beside the 10 they are. Here an order's fills, together,
// are matched with rows that come to the same units, in what is not matched one for one already.

import { diffDays, type ISODate } from '../../shared/dates';

/** What of a trade says which it is. */
export interface TradePart {
  side: 'buy' | 'sell';
  units: number;
  isin?: string | undefined;
  /** The ticker as an exchange knows it. */
  symbol?: string | undefined;
  date: ISODate;
  /** The cash that moved, in pence, without its sign. */
  minor: number;
}

export interface SplitMatch {
  /** Their places in the two lists. */
  fills: number[];
  rows: number[];
  /** The cash agrees too: the same trade, not only one like it. */
  certain: boolean;
}

/** An export's days can be a day off the API's: an older one gives UTC's. */
const DAYS = 1;
/** One order is never in more parts than this here: past it, a sum that fits says little. */
const MOST_PARTS = 6;
const MOST_ROWS = 16;

const sameUnits = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, Math.max(a, b) * 1e-6);

/** Two trades of one fund, the same way. By ISIN when both have one, else by ticker. */
export const sameHoldingTraded = (a: Pick<TradePart, 'side' | 'isin' | 'symbol'>, b: Pick<TradePart, 'side' | 'isin' | 'symbol'>): boolean =>
  a.side === b.side && (a.isin && b.isin ? a.isin.toUpperCase() === b.isin.toUpperCase() : Boolean(a.symbol && b.symbol && a.symbol.toUpperCase() === b.symbol.toUpperCase()));

/** The first choice of these rows whose units come to `units`, fewest rows first; one whose cash agrees too, if any does. */
function comingTo(rows: readonly { at: number; part: TradePart }[], units: number, minor: number): { at: number[]; certain: boolean } | undefined {
  let near: number[] | undefined;
  for (let size = 1; size <= Math.min(MOST_PARTS, rows.length); size++) {
    let sure: number[] | undefined;
    const look = (from: number, chosen: number[], left: number, cash: number): void => {
      if (sure) return;
      if (chosen.length === size) {
        if (!sameUnits(units, units - left)) return;
        const at = chosen.map((i) => rows[i]!.at);
        // Each part's cash is rounded to the penny on its own.
        if (Math.abs(cash - minor) <= size + 1) sure = at;
        else near ??= at;
        return;
      }
      for (let i = from; i < rows.length; i++) if (rows[i]!.part.units <= left * (1 + 1e-6)) look(i + 1, [...chosen, i], left - rows[i]!.part.units, cash + rows[i]!.part.minor);
    };
    look(0, [], units, 0);
    if (sure) return { at: sure, certain: true };
  }
  return near && { at: near, certain: false };
}

/**
 * Orders matched with rows in other parts. `fills` are the API's, each with the number of the order it
 * is of; `rows` anything else's. Each row is used once, by the orders whose cash agrees first. An order of one
 * fill beside one row of its own units is matched one for one by whoever asks, and is not given here unless
 * `singles` is.
 */
export function splitTrades(fills: readonly (TradePart & { order: string })[], rows: readonly TradePart[], { singles = false }: { singles?: boolean } = {}): SplitMatch[] {
  const orders = new Map<string, number[]>();
  fills.forEach((f, i) => (orders.get(f.order) ?? orders.set(f.order, []).get(f.order)!).push(i));
  const used = new Set<number>();
  const out: SplitMatch[] = [];
  const minor = (at: readonly number[]) => at.reduce((s, i) => s + fills[i]!.minor, 0);
  for (const certainOnly of [true, false]) {
    for (const [order, at] of orders) {
      const first = fills[at[0]!]!;
      const near = rows.map((part, i) => ({ at: i, part })).filter(({ at: i, part }) => !used.has(i) && sameHoldingTraded(first, part) && at.some((k) => Math.abs(diffDays(fills[k]!.date, part.date)) <= DAYS));
      if (!near.length || near.length > MOST_ROWS) continue;
      const found = comingTo(near, at.reduce((s, i) => s + fills[i]!.units, 0), minor(at));
      if (!found || (certainOnly && !found.certain) || (!singles && at.length === 1 && found.at.length === 1)) continue;
      for (const i of found.at) used.add(i);
      out.push({ fills: at, rows: found.at, certain: found.certain });
      orders.delete(order);
    }
  }
  return out;
}
