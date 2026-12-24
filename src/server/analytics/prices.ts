// Published prices (research of kind instrument.prices), and what they say an account of
// investments was worth between its valuations (docs/FORMULAS.md §9, "Between valuations"):
//   - its holdings path: the units it held each day, walked from a holdings snapshot through its
//     trades, at each day's published price, with its cash;
//   - failing that, its price index: its holdings' prices weighted as on a snapshot;
// and after the last of them ("After the last valuation"): what it held then at the prices published
// since (`forwardValue`), always an estimate.

import { addDays, diffDays, type ISODate } from '../../shared/dates';
import { toMinor } from '../../shared/money';
import { tradeOf } from '../../shared/trades';
import type { HoldingsSnapshot, Instrument, Research, Trade, Transaction } from '../../shared/schema';
import type { FxBook } from './fx';
import { matchInstrument } from './research';

/** The rules, named. */
export const PRICE_RULES = {
  /** An index needs prices for at least this share of the holdings' value (cash counts as priced). */
  minPricedShare: 0.5,
  /** A price series covers a day when its first point is no later than this many days after it. */
  startSlackDays: 7,
  /** A trade is of the holding whose published price that day is within this of the trade's own price. */
  tradePriceTolerance: 0.15,
  /** Holdings with no prices may be at most this share of the value for a holdings path. */
  maxUnpricedShare: 0.05,
  /** After the last valuation, a price stands for at most this many days after its own (weekends, holidays): older, and it is not used. */
  forwardStaleDays: 7,
  /** A series this far from what a unit was worth in the snapshot is another share class's: only how it moves is used. */
  standInFrom: 0.05,
  /** Two prices running further apart than this many times are a split, or two kinds of unit, not a day's trading: nothing after is used. */
  runWithin: 1.4,
} as const;

interface PricePoint {
  date: ISODate;
  price: number;
}

/**
 * Every instrument's published prices in one currency (pounds, unless another is asked for), newest
 * research winning on a day both give (docs/FORMULAS.md §9, "Between valuations").
 *
 * A series quoted in another currency is turned into it price by price, each at the exchange rate
 * published for its own day (`FxBook`). With no published rate for a day, that price is left out: at the
 * one rate in Settings, or read as if it were in the book's currency, it would value a holding wrongly.
 * An instrument with any prices in the book's own currency goes by those alone, never a mix of the two.
 */
export class PriceBook {
  private readonly series = new Map<string, PricePoint[]>();

  constructor(research: readonly Research[], fx?: FxBook, currency = 'GBP') {
    const published = (of: string, date: ISODate): number | undefined => {
      const r = fx?.rateOn(of, date);
      return r && r.source !== 'fallback' ? r.rate : undefined;
    };
    /** A quoted price in the book's currency; undefined when it cannot be put in it. */
    const priceIn = (quoted: string, date: ISODate, price: number): number | undefined => {
      if (quoted === currency) return price;
      const [from, to] = [published(quoted, date), published(currency, date)];
      if (from !== undefined && to !== undefined) return (price * from) / to;
      // An account in another currency with no published rate for it: its prices in pounds still say how
      // its holdings moved, which is all it takes from them (`indexNear`).
      return currency !== 'GBP' && quoted === 'GBP' && !fx?.span(currency) ? price : undefined;
    };
    const byInstrument = new Map<string, Map<ISODate, number>>();
    const sorted = [...research].flatMap((r) => (r.kind === 'instrument.prices' && r.subject.instrumentId ? [r] : [])).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const own = new Set(sorted.filter((r) => r.data.currency === currency).map((r) => r.subject.instrumentId!));
    for (const r of sorted) {
      const id = r.subject.instrumentId!;
      if (own.has(id) && r.data.currency !== currency) continue;
      for (const p of r.data.points) {
        const price = priceIn(r.data.currency, p.date, p.price);
        if (price !== undefined) (byInstrument.get(id) ?? byInstrument.set(id, new Map()).get(id)!).set(p.date, price);
      }
    }
    for (const [id, days] of byInstrument) this.series.set(id, [...days.entries()].map(([date, price]) => ({ date, price })).sort((a, b) => a.date.localeCompare(b.date)));
  }

  has(instrumentId: string): boolean {
    return this.series.has(instrumentId);
  }

  /** The first and last days with a price. */
  span(instrumentId: string): { from: ISODate; to: ISODate } | undefined {
    const s = this.series.get(instrumentId);
    return s?.length ? { from: s[0]!.date, to: s[s.length - 1]!.date } : undefined;
  }

  /** The price on a day: the last published on or before it, else the first after it. */
  on(instrumentId: string, date: ISODate): number | undefined {
    return (this.quote(instrumentId, date) ?? this.series.get(instrumentId)?.[0])?.price;
  }

  /** The prices published after a day, oldest first. */
  after(instrumentId: string, date: ISODate): readonly PricePoint[] {
    return (this.series.get(instrumentId) ?? []).filter((p) => p.date > date);
  }

  /** The last price published on or before a day, and the day it is for; none before the first. */
  quote(instrumentId: string, date: ISODate): PricePoint | undefined {
    const s = this.series.get(instrumentId) ?? [];
    let lo = 0;
    let hi = s.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid]!.date <= date) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return s[found];
  }
}

/** How an account's holdings moved, as a number that is 1 on the holdings' own day. */
export interface PriceIndex {
  at(date: ISODate): number;
  /** The days every priced holding has a price for. */
  from: ISODate;
  to: ISODate;
  /** The holdings snapshot it is weighted by. */
  snapshot: ISODate;
}

/**
 * The index of a holdings snapshot: each holding weighted by its value on the snapshot's day, moving
 * with its own price; cash stays as it is; a holding with no prices moves with the priced ones.
 * None when the priced holdings and cash are less than half the value, or nothing is priced.
 */
export function priceIndex(snapshot: Pick<HoldingsSnapshot, 'date' | 'holdings' | 'cash'>, instruments: Instrument[], prices: PriceBook): PriceIndex | undefined {
  const cash = Math.max(0, snapshot.cash ?? 0);
  const priced: { id: string; value: number; base: number }[] = [];
  let unpriced = 0;
  for (const h of snapshot.holdings) {
    const value = Math.max(0, h.value);
    const inst = matchInstrument(h, instruments);
    const base = inst ? prices.on(inst.id, snapshot.date) : undefined;
    if (inst && base) priced.push({ id: inst.id, value, base });
    else unpriced += value;
  }
  const pricedValue = priced.reduce((s, p) => s + p.value, 0);
  const total = pricedValue + unpriced + cash;
  if (!priced.length || total <= 0 || (pricedValue + cash) / total < PRICE_RULES.minPricedShare) return undefined;
  const spans = priced.map((p) => prices.span(p.id)!);
  const from = spans.map((s) => s.from).sort().reverse()[0]!;
  const to = spans.map((s) => s.to).sort()[0]!;
  return {
    snapshot: snapshot.date,
    from: addDays(from, -PRICE_RULES.startSlackDays),
    to,
    at(date: ISODate) {
      const moved = priced.reduce((s, p) => s + p.value * (prices.on(p.id, date)! / p.base), 0);
      const ratio = moved / pricedValue;
      return (cash + moved + unpriced * ratio) / total;
    },
  };
}

/** Whether an index has prices for every day from `from` to `to`. */
export const covers = (index: PriceIndex, from: ISODate, to: ISODate): boolean => from >= index.from && diffDays(index.to, to) <= 0;

/**
 * The index for valuing an account near a day: weighted by its holdings snapshot nearest to that day
 * (the later of two equally near), when there is one and enough of it is priced.
 */
export function indexNear(snapshots: readonly HoldingsSnapshot[], day: ISODate, instruments: Instrument[], prices: PriceBook): PriceIndex | undefined {
  const ranked = [...snapshots].sort((a, b) => Math.abs(diffDays(a.date, day)) - Math.abs(diffDays(b.date, day)) || b.date.localeCompare(a.date));
  for (const s of ranked) {
    const idx = priceIndex(s, instruments, prices);
    if (idx) return idx;
  }
  return undefined;
}

/** Words that tell one fund from another, without those every fund name has. */
const COMMON = new Set(['ETF', 'UCITS', 'USD', 'GBP', 'ACC', 'ACCUMULATION', 'INC', 'INCOME', 'INDEX', 'IDX', 'FUND', 'CLASS', 'TRUST', 'UNIT', 'TR', 'THE', 'OF', 'AND', 'DEL', 'DATE', 'PLC', 'FUNDS', 'SHARES']);
const words = (s: string): string[] => (s.toUpperCase().match(/[A-Z][A-Z0-9]+/g) ?? []).filter((w) => !COMMON.has(w));

/** What a trade row says: how many units (a "Purchase 20 …", "12 EXAMPLE ETF Del 25.10 …"). */
const UNITS = /^\s*(?:purchase|sale|bought|sold|buy|sell)?\s*([\d,]*\.?\d+)\s+(.+)$/i;

/**
 * An account's holdings path: what its holdings were worth each day at published prices, in pence.
 * The units held are walked from a holdings snapshot through the trades recorded either side of it
 * (a purchase adds units, a sale takes them away), and the cash by every row recorded.
 */
export interface HoldingsPath {
  at(date: ISODate): number;
  /** The days it is good for: prices for every holding, and no holding walked below none. */
  from: ISODate;
  to: ISODate;
  snapshot: ISODate;
}

/**
 * The holdings path from a snapshot, or none: when a holding with no prices is more than a little of
 * the value, or a trade cannot be told apart as one holding's (by its units at that day's price).
 * `cash` is the snapshot's uninvested cash, when known; else nothing is taken to be.
 */
export function holdingsPath(snapshot: Pick<HoldingsSnapshot, 'date' | 'holdings' | 'cash'>, cash: number | undefined, rows: readonly Pick<Transaction, 'date' | 'amount' | 'description' | 'category'>[], instruments: Instrument[], prices: PriceBook): HoldingsPath | undefined {
  const S = snapshot.date;
  const held = new Map<string, { units: number }>();
  let unpriced = 0;
  let total = 0;
  for (const h of snapshot.holdings) {
    total += Math.max(0, h.value);
    const inst = matchInstrument(h, instruments);
    const price = inst ? prices.on(inst.id, S) : undefined;
    if (!inst || !price) {
      unpriced += Math.max(0, h.value);
      continue;
    }
    const units = h.units ?? h.value / price;
    held.set(inst.id, { units: (held.get(inst.id)?.units ?? 0) + units });
  }
  if (!held.size || (total > 0 && unpriced / total > PRICE_RULES.maxUnpricedShare)) return undefined;
  // Each trade, as units of one holding: of those whose price that day is near the trade's own, the
  // one its words name best ("iShares Automation&Robotics" over an S&P 500 fund at a similar
  // price), else the nearest in price.
  const names = new Map([...held.keys()].map((id) => {
    const inst = instruments.find((i) => i.id === id)!;
    return [id, new Set([inst.name, ...inst.aliases].flatMap(words))] as const;
  }));
  const trades: { date: ISODate; id: string; units: number }[] = [];
  for (const t of rows) {
    if (t.category !== 'trade') continue;
    const m = UNITS.exec(t.description);
    const units = m ? Number(m[1]!.replace(/,/g, '')) : NaN;
    if (!(units > 0)) return undefined;
    const own = Math.abs(t.amount) / units;
    const said = words(m![2]!);
    let best: { id: string; named: number; miss: number } | undefined;
    for (const id of held.keys()) {
      const p = prices.on(id, t.date);
      if (!p) continue;
      const miss = Math.abs(Math.log(own / p));
      if (miss > Math.log(1 + PRICE_RULES.tradePriceTolerance)) continue;
      const named = said.filter((w) => names.get(id)!.has(w)).length;
      if (!best || named > best.named || (named === best.named && miss < best.miss)) best = { id, named, miss };
    }
    if (!best) return undefined;
    trades.push({ date: t.date, id: best.id, units: t.amount < 0 ? units : -units });
  }
  const unitsOn = (id: string, date: ISODate) => {
    let u = held.get(id)!.units;
    for (const tr of trades) if (tr.id === id) u += date >= S ? (tr.date > S && tr.date <= date ? tr.units : 0) : tr.date > date && tr.date <= S ? -tr.units : 0;
    return u;
  };
  // Back from the snapshot, it is good until a holding would be walked below none.
  let from = [...held.keys()].map((id) => prices.span(id)!.from).sort().reverse()[0]!;
  // (A snapshot that gives values alone has units worked out from prices, so a little below is none.)
  for (const tr of [...trades].sort((a, b) => b.date.localeCompare(a.date))) if (tr.date <= S && unitsOn(tr.id, addDays(tr.date, -1)) < -(0.01 + 0.02 * held.get(tr.id)!.units)) {
    if (tr.date > from) from = tr.date;
    break;
  }
  const to = [...held.keys()].map((id) => prices.span(id)!.to).sort()[0]!;
  const cashS = toMinor(cash ?? 0);
  const rowsMinor = rows.map((r) => ({ date: r.date, minor: toMinor(r.amount) }));
  return {
    snapshot: S,
    from,
    to,
    at(date: ISODate) {
      let c = cashS;
      for (const r of rowsMinor) {
        if (date < S && r.date > date && r.date <= S) c -= r.minor;
        else if (date > S && r.date > S && r.date <= date) c += r.minor;
      }
      let value = c + toMinor(unpriced);
      for (const id of held.keys()) value += Math.max(0, unitsOn(id, date)) * prices.on(id, date)! * 100;
      return value;
    },
  };
}

// ─── After the last valuation ────────────────────────────────────────────────────────────────────

/** What an account is worth on days after its last valuation, at published prices. */
export interface ForwardValue {
  /** In pence (or its currency's own); undefined on a day the prices do not reach: the valuation then stands. */
  at(date: ISODate): number | undefined;
  /** The holdings snapshot it is worked out from. */
  snapshot: ISODate;
}

interface ForwardHolding {
  id: string;
  /** Units on the snapshot's day. */
  units: number;
  /** What the published price is multiplied by: 1, but for a series standing in for another share class. */
  scale: number;
  /** Worth on the valuation's day, in pence. */
  base: number;
  /** The first day its prices are not to be believed from. */
  until?: ISODate;
}

/** Rows as the forward value reads them. */
type ForwardRow = Pick<Transaction, 'date' | 'amount' | 'currency' | 'description'> & Partial<Pick<Transaction, 'category' | 'type' | 'payee' | 'raw' | 'attributes' | 'trade'>>;

/** Words of a sale, on a row nothing categorised. */
const SOLD = /\b(?:sell|sold|sale|redemption|disposal)\b/i;

/** The first day of a series that runs on from `price` by more than a day's trading could. */
export function brokenFrom(points: readonly PricePoint[], price: number): ISODate | undefined {
  let last = price;
  for (const p of points) {
    if (p.price > last * PRICE_RULES.runWithin || p.price < last / PRICE_RULES.runWithin) return p.date;
    last = p.price;
  }
  return undefined;
}

/**
 * An account's value after its last valuation V on day v (docs/FORMULAS.md §9, "After the last
 * valuation"), from its latest holdings snapshot:
 *
 *   value(t) = V + Σ (units(t) × price(t) − worth on v) + the cash that moved since
 *
 * which, when the snapshot is the valuation's own, is Σ units × price(t) + cash. The units follow the
 * trades recorded since. Something bought that the snapshot does not hold changes nothing (cash became a
 * holding, at cost). From the day of a sale that cannot be followed (no units given, of what is not known, or of
 * more units than were held), a split or another corporate action, there is no estimate: the units held then are
 * not known, and valuing the old ones would count what was sold as well as the money for it. A holding with no price since v, or only an
 * old one, stays as it was valued.
 *
 * None at all when the holdings cannot be told to be most of the valuation: when what has a price since
 * v, with the cash, is under half of it, or a snapshot of another day does not come to it within 5%.
 * `external`: the money moved in or out since v, by a day, in pence; `rows`: the account's own rows.
 */
export function forwardValue(o: {
  valuation: { date: ISODate; minor: number };
  snapshot: Pick<HoldingsSnapshot, 'date' | 'holdings' | 'cash'>;
  cash: number | undefined;
  rows: readonly ForwardRow[];
  isExternal: (row: ForwardRow) => boolean;
  external: (date: ISODate) => number;
  instruments: Instrument[];
  prices: PriceBook;
}): ForwardValue | undefined {
  const { valuation, snapshot, prices, instruments } = o;
  const [v, S] = [valuation.date, snapshot.date];
  if (valuation.minor <= 0) return undefined;

  // What the rows between the two days, and since, did: units of a holding held, or cash.
  const start = v < S ? v : S;
  const trades: { date: ISODate; id: string; units: number; minor: number }[] = [];
  const cashRows: { date: ISODate; minor: number }[] = [];
  const heldIds = new Set(snapshot.holdings.flatMap((h) => matchInstrument(h, instruments)?.id ?? []));
  // Bought since, and not among the snapshot's: selling one of these sells none of what the snapshot has. Its
  // units, or undefined when a purchase did not say.
  const boughtSince = new Map<string, number | undefined>();
  const more = (sold: number, had: number) => sold > had + 1e-6 + had * 1e-6;
  const nameOf = (t: Trade) => (t.isin ?? t.sedol ?? t.symbol ?? t.name ?? '').toUpperCase();
  let unclear: ISODate | undefined;
  /** The first day units may have changed that nothing here can follow: what is held from then on is not known. */
  const unclearFrom = (date: ISODate) => {
    if (!unclear || date < unclear) unclear = date;
  };
  // What was bought in a day comes before what was sold in it.
  for (const r of [...o.rows].sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount)) {
    if (r.date <= start || o.isExternal(r)) continue;
    const dealt = r.category === 'trade' || r.category === undefined;
    const t = dealt ? tradeOf(r) : undefined;
    const inst = t && matchInstrument({ name: t.name ?? t.symbol ?? r.description, ...(t.isin ? { isin: t.isin } : {}), ...(t.symbol ? { ticker: t.symbol } : {}), sedol: t.sedol }, instruments);
    const ours = Boolean(inst && heldIds.has(inst.id));
    if (t && (t.side === 'buy' || t.side === 'sell')) {
      if (ours && t.units) trades.push({ date: r.date, id: inst!.id, units: t.side === 'buy' ? t.units : -t.units, minor: toMinor(r.amount) });
      // Money that became a holding is worth what it cost, whatever it bought.
      else if (t.side === 'buy') {
        const had = boughtSince.has(nameOf(t)) ? boughtSince.get(nameOf(t)) : 0;
        boughtSince.set(nameOf(t), had === undefined || !t.units ? undefined : had + t.units);
      } else if (ours || !boughtSince.has(nameOf(t))) unclearFrom(r.date);
      else {
        const had = boughtSince.get(nameOf(t));
        if (had !== undefined && t.units && more(t.units, had)) unclearFrom(r.date);
        else if (had !== undefined && t.units) boughtSince.set(nameOf(t), Math.max(0, had - t.units));
      }
    } else if (t && (t.side === 'split' || t.side === 'corporate_action')) unclearFrom(r.date);
    else if (dealt) {
      // A trade its source gives no more of than words and money. Money in is a sale, of what is not said; no
      // money at all is units that came or went.
      if (!t && r.amount >= 0 && (r.category === 'trade' || SOLD.test(r.description))) unclearFrom(r.date);
    } else cashRows.push({ date: r.date, minor: toMinor(r.amount) });
  }
  const unitsOn = (h: Pick<ForwardHolding, 'id' | 'units'>, t: ISODate): number => {
    let units = h.units;
    for (const x of trades) if (x.id === h.id) units += t >= S ? (x.date > S && x.date <= t ? x.units : 0) : x.date > t && x.date <= S ? -x.units : 0;
    return Math.max(0, units);
  };
  const moved = (list: readonly { date: ISODate; minor: number }[], from: ISODate, to: ISODate) => list.reduce((s, r) => s + (r.date > from && r.date <= to ? r.minor : 0), 0);

  const near = (id: string, day: ISODate) => {
    const q = prices.quote(id, day);
    return q && diffDays(q.date, day) <= PRICE_RULES.startSlackDays ? q.price : undefined;
  };
  // More sold than the snapshot has, with what was bought since: some came from what is not here.
  const inSnapshot = new Map<string, { units: number | undefined; value: number }>();
  for (const h of snapshot.holdings) {
    const id = matchInstrument(h, instruments)?.id;
    if (!id) continue;
    const had = inSnapshot.get(id) ?? { units: 0, value: 0 };
    inSnapshot.set(id, { units: had.units === undefined || !h.units ? undefined : had.units + h.units, value: had.value + h.value });
  }
  for (const [id, had] of inSnapshot) {
    const price = had.units === undefined ? near(id, S) : undefined;
    // Units worked out from a price are only about right.
    let left = had.units ?? (price && (had.value / price) * (1 + PRICE_RULES.standInFrom));
    if (left === undefined) continue;
    const days = new Map<ISODate, number>();
    for (const x of trades) if (x.id === id && x.date > S) days.set(x.date, (days.get(x.date) ?? 0) + x.units);
    for (const [date, units] of days) {
      if (more(-units, left)) unclearFrom(date);
      left = Math.max(0, left + units);
    }
  }
  // One holding on two lines (bought twice, or in two pots) is one.
  const lines = new Map<string, { units: number | undefined; value: number }>();
  let unpriced = 0;
  for (const h of snapshot.holdings) {
    const inst = matchInstrument(h, instruments);
    if (!inst || !prices.has(inst.id) || h.value <= 0) {
      unpriced += Math.max(0, toMinor(h.value));
      continue;
    }
    const line = lines.get(inst.id) ?? { units: 0, value: 0 };
    lines.set(inst.id, { units: line.units === undefined || h.units === undefined ? undefined : line.units + h.units, value: line.value + h.value });
  }
  const held: ForwardHolding[] = [];
  for (const [id, line] of lines) {
    const published = near(id, S);
    const units = line.units ? line.units : published ? line.value / published : undefined;
    const own = units ? line.value / units : undefined;
    const scale = own && published && Math.abs(own / published - 1) > PRICE_RULES.standInFrom ? own / published : 1;
    // Its worth on the valuation's day: as the snapshot gives it, when it is the same day.
    const onDay = v === S ? undefined : near(id, v);
    const base = v === S ? toMinor(line.value) : units && onDay ? unitsOn({ id, units }, v) * onDay * scale * 100 : undefined;
    if (!units || !own || base === undefined) {
      unpriced += toMinor(line.value);
      continue;
    }
    const until = brokenFrom(prices.after(id, v), v === S ? own / scale : onDay!);
    held.push({ id, units, scale, base, ...(until ? { until } : {}) });
  }
  if (!held.length) return undefined;
  // The cash on the valuation's day: the snapshot's, carried there by every row between.
  const between = o.rows.reduce((s, r) => s + (r.date > start && r.date <= (v > S ? v : S) ? toMinor(r.amount) : 0), 0);
  const cash = o.cash === undefined ? 0 : Math.max(0, toMinor(o.cash) + (v > S ? between : v < S ? -between : 0));
  const based = held.reduce((s, h) => s + h.base, 0);
  if (v !== S && Math.abs(based + unpriced + cash - valuation.minor) > valuation.minor * PRICE_RULES.maxUnpricedShare) return undefined;
  return {
    snapshot: S,
    at(date: ISODate) {
      if (date <= v || (unclear && date >= unclear)) return undefined;
      let change = 0;
      let moving = 0;
      for (const h of held) {
        const q = prices.quote(h.id, date);
        const fresh = q && q.date > v && diffDays(q.date, date) <= PRICE_RULES.forwardStaleDays && !(h.until && h.until <= date);
        // Units bought or sold since, with no price to value them at, are worth what they cost.
        const since = trades.filter((t) => t.id === h.id && t.date > v && t.date <= date).reduce((s, t) => s + t.minor, 0);
        if (!fresh) continue;
        moving += h.base;
        change += unitsOn(h, date) * q.price * h.scale * 100 - h.base + since;
      }
      if (moving <= 0 || moving + cash < valuation.minor * PRICE_RULES.minPricedShare) return undefined;
      return Math.max(0, Math.round(valuation.minor + change + o.external(date) + moved(cashRows, v, date)));
    },
  };
}
