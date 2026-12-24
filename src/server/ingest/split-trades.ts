// The same trades told by two sources (docs/INGESTION.md, "Duplicates", 3e): Trading 212's API lists each fill
// of an order, and its export numbers trades in its own way and can have one row for the whole of an order, or
// the other way about. Here the one's fills are matched with the other's rows, for the sync that offers orders
// (feeds/t212-orders.ts) and for the check of any import's rows (dedup.ts) alike, so both say the same.
//
// What makes two of them one trade: the side, the fund, the units, and the moment. Two buys of the same units
// are common (a plan that buys each day, an order placed again), so when both say when they were filled, the
// moments must agree to within a couple of minutes: another time that day is another order. Only when a
// source gives no time does the day stand for it.
//
// Each fill and each row is used once, the surest matches first:
//   1. an order of one fill, with a row of its units;
//   2. an order of several, each fill with a row of its own, all or none;
//   3. an order's fills together, with the row or rows that come to the same units and money;
//   4. what fills are left, one for one (an export made while an order was still filling);
//   5. as 3, where the units agree and the money does not: never certain.

import { diffDays, ukDateTimeOfUtc, type ISODate } from '../../shared/dates';

/** What of a trade says which it is. */
export interface TradePart {
  side: 'buy' | 'sell';
  units: number;
  isin?: string | undefined;
  /** The ticker as an exchange knows it. */
  symbol?: string | undefined;
  date: ISODate;
  /** When it was filled, on `date` (HH:MM[:SS]), when its source says. */
  time?: string | undefined;
  /** Whether `time` is the UK's for certain. An older export prints a time with no zone, which is UTC's: an hour off in summer. */
  ukTime?: boolean | undefined;
  /** The cash that moved, in pence, without its sign. */
  minor: number;
  /** Its source's own number for it. */
  id?: string | undefined;
  /** Numbers of rows known to be other orders': never matched with these. */
  not?: readonly string[] | undefined;
}

export interface TradeMatch {
  /** Their places in the two lists. */
  fills: number[];
  rows: number[];
  /** The cash agrees too. */
  certain: boolean;
  /** Both say when, and the moment is one. */
  timed: boolean;
}

/** The rules, named. */
export const TRADE_MATCH_RULES = {
  /** Two sources' times for one fill are within this. */
  minutes: 2,
  /** The rows of an order in parts are each within this of its fills, and one of them within `minutes`. */
  partsMinutes: 10,
  /** With no time on one side, days this far apart can be one: an older export gives UTC's. */
  days: 1,
  /** An order is looked for in this many rows at most, of this many near it; and this many ways of adding them are tried. */
  parts: 12,
  rows: 24,
  tries: 20_000,
} as const;

const sameUnits = (a: number, b: number) => Math.abs(a - b) <= 1e-8 + Math.max(a, b) * 1e-9;

/** Two trades of one fund, the same way. By ISIN when both have one, else by ticker. */
const sameHolding = (a: TradePart, b: TradePart): boolean =>
  a.side === b.side && (a.isin && b.isin ? a.isin.toUpperCase() === b.isin.toUpperCase() : Boolean(a.symbol && b.symbol && a.symbol.toUpperCase() === b.symbol.toUpperCase()));

/** A trade's moment by the clock its source prints, in minutes: only ever compared with another's. */
function clock(p: TradePart): number | undefined {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?/.exec(p.time ?? '');
  if (!m) return undefined;
  const [y, mo, d] = p.date.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, mo - 1, d, Number(m[1]), Number(m[2]), Number(m[3] ?? 0)) / 60_000;
}
const summers = new Map<ISODate, boolean>();
const summer = (date: ISODate): boolean => summers.get(date) ?? summers.set(date, ukDateTimeOfUtc(`${date}T12:00:00Z`)?.time.startsWith('13') ?? false).get(date)!;

/** How many minutes apart two trades are, or undefined when one says no time. An hour that is only the clocks' is none. */
export function minutesApart(a: TradePart, b: TradePart): number | undefined {
  const [x, y] = [clock(a), clock(b)];
  if (x === undefined || y === undefined) return undefined;
  const apart = Math.abs(x - y);
  if ((a.ukTime && b.ukTime) || !summer(a.date)) return apart;
  // UTC's clock reads an hour before the UK's, never after.
  return Math.min(apart, Math.abs((a.ukTime ? x - y : y - x) - 60));
}

/** An older export's time is UTC's, so in summer one an hour before the UK's is surer than one that reads the same. */
const readsUtc = (fill: TradePart, row: TradePart): boolean => row.ukTime || !summer(fill.date) || (clock(fill) ?? 0) - (clock(row) ?? 0) > 30;

const near = (a: TradePart, b: TradePart, minutes: number): boolean => {
  const apart = minutesApart(a, b);
  return apart === undefined ? Math.abs(diffDays(a.date, b.date)) <= TRADE_MATCH_RULES.days : apart <= minutes;
};
const allowed = (fill: TradePart, row: TradePart): boolean => !(row.id !== undefined && fill.not?.includes(row.id)) && !(fill.id !== undefined && row.not?.includes(fill.id));

/** Whether a fill and a row are the same trade, whatever their money says. */
export const sameTrade = (fill: TradePart, row: TradePart): boolean => allowed(fill, row) && sameHolding(fill, row) && sameUnits(fill.units, row.units) && near(fill, row, TRADE_MATCH_RULES.minutes);

/** Whether two trades are other trades for certain: another side, fund or moment, or a row known to be another order's. What one of them does not say tells nothing. */
export const toldApart = (a: TradePart | undefined, b: TradePart | undefined): boolean =>
  Boolean(a && b && (a.side !== b.side || (a.isin && b.isin && a.isin.toUpperCase() !== b.isin.toUpperCase()) || !allowed(a, b) || (minutesApart(a, b) ?? 0) > TRADE_MATCH_RULES.minutes));

/** Which of some rows come to these units: fewest first, and only with this money when `minor` is given. */
function comingTo(rows: readonly { at: number; part: TradePart }[], units: number, minor: number | undefined): number[] | undefined {
  const list = [...rows].sort((a, b) => b.part.units - a.part.units || a.part.minor - b.part.minor);
  // What the rows from each place on come to, to give up early on a sum that can no longer be reached.
  const rest = [...list.map(() => 0), 0];
  for (let i = list.length - 1; i >= 0; i--) rest[i] = rest[i + 1]! + list[i]!.part.units;
  let tries: number = TRADE_MATCH_RULES.tries;
  const look = (from: number, size: number, left: number, chosen: number[], cash: number): number[] | undefined => {
    // Each part's money is rounded to the penny on its own.
    if (!size) return sameUnits(units, units - left) && (minor === undefined || Math.abs(cash - minor) <= chosen.length + 1) ? chosen.map((i) => list[i]!.at) : undefined;
    for (let i = from; i <= list.length - size; i++) {
      if (tries-- <= 0 || (rest[i]! < left && !sameUnits(rest[i]!, left))) return undefined;
      const { part } = list[i]!;
      // One just like the row before it would only give the same sums again.
      const before = i > from ? list[i - 1]!.part : undefined;
      if ((before && before.units === part.units && before.minor === part.minor) || (part.units > left && !sameUnits(part.units, left))) continue;
      const found = look(i + 1, size - 1, left - part.units, [...chosen, i], cash + part.minor);
      if (found) return found;
    }
    return undefined;
  };
  for (let size = 1; size <= Math.min(TRADE_MATCH_RULES.parts, list.length); size++) {
    const found = look(0, size, units, [], 0);
    if (found) return found;
  }
  return undefined;
}

/** `fills`: the API's, each with the number of the order it is of. `rows`: anything else's. */
export function matchTrades(fills: readonly (TradePart & { order: string })[], rows: readonly TradePart[]): TradeMatch[] {
  const out: TradeMatch[] = [];
  const [usedFills, usedRows] = [new Set<number>(), new Set<number>()];
  const take = (m: TradeMatch) => {
    out.push(m);
    for (const i of m.fills) usedFills.add(i);
    for (const i of m.rows) usedRows.add(i);
  };
  const orders = new Map<string, number[]>();
  fills.forEach((f, i) => (orders.get(f.order) ?? orders.set(f.order, []).get(f.order)!).push(i));
  const open = (at: readonly number[]) => at.filter((i) => !usedFills.has(i));
  /** One for one, the nearest in money and then in time first. */
  const pairs = (at: readonly number[]): TradeMatch[] => {
    const all = at.flatMap((fill) =>
      rows.flatMap((r, row) => {
        const f = fills[fill]!;
        if (usedRows.has(row) || !sameTrade(f, r)) return [];
        const money = Math.abs(f.minor - r.minor);
        return [{ fill, row, money, off: Math.abs(diffDays(f.date, r.date)) * (minutesApart(f, r) === undefined ? 1e6 : 0) + money + (readsUtc(f, r) ? 0 : 0.1) + (minutesApart(f, r) ?? 0) / 1e4 }];
      }),
    );
    const [f, r] = [new Set<number>(), new Set<number>()];
    return all
      .sort((a, b) => a.off - b.off)
      .flatMap((p) => {
        if (f.has(p.fill) || r.has(p.row)) return [];
        f.add(p.fill);
        r.add(p.row);
        return [{ fills: [p.fill], rows: [p.row], certain: p.money <= 1, timed: minutesApart(fills[p.fill]!, rows[p.row]!) !== undefined }];
      });
  };
  const together = (certain: boolean) => {
    for (const all of orders.values()) {
      const at = open(all);
      if (!at.length) continue;
      const own = at.map((i) => fills[i]!);
      const by = rows.map((part, i) => ({ at: i, part })).filter(({ at: i, part }) => !usedRows.has(i) && sameHolding(own[0]!, part) && own.every((f) => allowed(f, part)) && own.some((f) => near(f, part, TRADE_MATCH_RULES.partsMinutes)));
      if (!by.length || by.length > TRADE_MATCH_RULES.rows) continue;
      const sum = (k: 'units' | 'minor') => own.reduce((s, f) => s + f[k], 0);
      const found = comingTo(by, sum('units'), certain ? sum('minor') : undefined);
      // One of its rows is of the very moment: rows that only come near it are other orders'.
      if (!found || !found.some((r) => own.some((f) => near(f, rows[r]!, TRADE_MATCH_RULES.minutes)))) continue;
      take({ fills: at, rows: found, certain, timed: found.some((r) => own.some((f) => minutesApart(f, rows[r]!) !== undefined)) });
    }
  };
  const several = [...orders.values()].filter((at) => at.length > 1);
  pairs([...orders.values()].filter((at) => at.length === 1).flat()).forEach(take);
  for (const at of several) {
    const each = pairs(at);
    if (each.length === at.length && each.every((m) => m.certain)) each.forEach(take);
  }
  together(true);
  pairs(open(several.flat())).forEach(take);
  together(false);
  return out;
}
