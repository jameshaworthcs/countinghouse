// Whether what your records say you bought and sold is all there was (docs/FORMULAS.md §24, "Held against
// traded" and "Days not covered"): each taxable account's trades against every list of what it held, and the
// days its records show. A sale that is in no record is in no figure either, so nothing else would say so.
//
// Every list is taken in turn, for every share the account traded or any list of it names. What a list shows
// that the trades since the one before do not explain is a gap, and stays one whatever a later list says: a
// share sold and bought back was sold. Only a record of yours settles it, or the trades themselves.

import type { CgtProblem, CgtReorganisation, Units } from '../../shared/cgt';
import { fromUnits, shareOfUnits, THIRTY_DAYS, toUnits } from '../../shared/cgt';
import { addDays, diffDays, formatDate, formatSpan, minDate, type ISODate } from '../../shared/dates';
import { likeFundName, sameFundName } from '../../shared/funds';
import { shareOf } from '../../shared/ownership';
import type { Account, CgtAdjustment, HoldingsSnapshot } from '../../shared/schema';
import type { TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { complement, coveredIntervals, missingDays, type Interval } from './coverage';
import type { Read } from './cgt';
import { matchInstrument } from './research';

/** Some day of `from` to `to`; with no `from`, any day up to it. */
export interface Days {
  from?: ISODate;
  to: ISODate;
}

/** Units of a share that an account's lists show and its trades do not explain. */
export interface HoldingGap {
  key: string;
  /** Fewer than the trades leave, and when they can have gone: a sale that is in no figure, unless they moved. */
  sold?: Days;
  /** More than the trades come to, and when they can have come. Both, for as many gone from one account and come to another. */
  bought?: Days;
  /** It says no more than a sale whose cost is not known does already. */
  minor?: boolean;
  problem: CgtProblem;
}

/** What your records and the lists of a share come to together. */
export interface Settled {
  gaps: HoldingGap[];
  /** Shares moved in from where none are recorded: nothing says what they cost. */
  arrivals: { date: ISODate; units: Units; problem: CgtProblem }[];
  /** Of each sale you gave a cost of its own: how many were among the shares your records have. */
  stated: ReadonlyMap<string, Units>;
  /** What every account should hold now, all told; null when some of it is not known. */
  units: number | null;
  /** Of each takeover and demerger of these shares: how many each account had to give for the new ones, or null where that is not known. By account, and '' for those not here. */
  gave: ReadonlyMap<string, ReadonlyMap<string, number | null>>;
}

/** What one list says of what an account held. */
interface Listed {
  date: ISODate;
  /** By share; null when it is there with no units given. */
  units: Map<string, number | null>;
  /** The holdings with no code at all, under a name none of your trades gives, by the key of that name. */
  unnamed: Map<string, number>;
  /** Those of them taken to be a share your records name another way, by the unnamed one's key. */
  taken: Set<string>;
  /** Part of what was held, by its own kind: it says nothing of the rest. */
  partial: boolean;
}

/** Since when a change can have been: `from`, or `after` a list of the day before it was taken. */
interface Since {
  from?: ISODate;
  after?: ISODate;
}
interface Reading {
  since: Since;
  change: number;
}

interface Change extends Days {
  /** A list of this day bears the records out, and it can have been later that day too. */
  after?: ISODate;
  /** None: an account that is not here. */
  account: Account | null;
  change: number;
  held: number;
  traded: number;
  /** The list before, when it was already apart from the trades. */
  before?: { date: ISODate; held: number; traded: number };
  /** More sold there that day than its records had: how many. */
  sale?: number;
  /** It is no list that says so, but the day the account closed. */
  closed?: boolean;
}

/** What a list says of one share, given the units there should be: null when it says nothing. `as`: the unnamed holding taken to be it. */
type Said = { units: number; as?: string; closed?: boolean } | null;

/** A step in the units an account should hold, in the order of a day: splits and what came in the place of other shares, a whole holding you gave, one that adds to it, what came in, what went out, and all of it given for others. */
interface Step {
  date: ISODate;
  at: 0 | 1 | 2 | 3 | 4 | 5;
  /** In, or out when under nothing. */
  units: Units;
  split?: { to: Units; from: Units };
  /** Of a move, or a sale with a cost of its own: the record. */
  move?: string;
  stated?: string;
  /** The takeover (all of it goes) or demerger (none does) that is on what is held here. */
  gives?: { id: string; all: boolean };
  /** Shares that came in the place of others: `unsure` when how many of them are this account's is not known, and `near` how far off that can be. */
  came?: { unsure: boolean; near: number };
}

/** One way of reading an account's records and lists of a share, from its first day. */
interface Walk {
  changes: Change[];
  taken: { list: Listed; as: string }[];
  /** Up to each whole holding you gave, then to the end: the units there by then (null: not known), and the first day the next that is missing can be. */
  ends: { units: number | null; since?: ISODate }[];
  /** After each whole holding you gave: what the first list since shows there was at its start. */
  bases: ({ date: ISODate; units: number } | undefined)[];
  /** Units a move took that were not there. */
  lacking: { date: ISODate; units: number; there: number; move: string }[];
  stated: Map<string, Units>;
  gave: Map<string, number | null>;
}

/** Shares can be this long between two platforms: gone from one's list, and not yet on the other's. */
const MOVE_DAYS = 60;
/** Ways of giving records of yours to accounts that are tried in full; past it, a record or two at a time, over again until none does better. */
const MAX_WAYS = 256;
const MAX_ROUNDS = 24;
/** Where a record of yours goes when it is of no account here. */
const ELSEWHERE = -1;

type SpouseIn = Extract<CgtAdjustment, { kind: 'spouse_transfer_in' }>;
type Opening = Extract<CgtAdjustment, { kind: 'opening_pool' }>;
/** Shares a record of yours brings in, and ones it takes out, with no account said for either. */
const bringsIn = (x: CgtAdjustment): x is Opening | SpouseIn => x.kind === 'opening_pool' || x.kind === 'spouse_transfer_in';
const takesOut = (x: CgtAdjustment): x is Extract<CgtAdjustment, { kind: 'manual_disposal' | 'spouse_transfer_out' }> => x.kind === 'manual_disposal' || x.kind === 'spouse_transfer_out';

/** How far a list's units may be from the exact ones: the rounding of the last place it prints, and never a hundredth of a share. */
export function listRounding(units: number): number {
  const places = /\.(\d+)$/.exec(units.toFixed(10).replace(/0+$/, ''))?.[1]?.length ?? 0;
  return Math.min(0.005, Math.max(1e-6, 0.5 / 10 ** places));
}

/** How far apart two lists' rounding can put what each says is missing: half the last place of each (`listRounding`), at most. */
const TWO_LISTS = 0.01;
/** Whether as much as `part`, or more, is in `all`, both the same way. */
const within = (part: number, all: number, near: number) => part * all > 0 && Math.abs(all) >= Math.abs(part) - near;

/** A day's trades past this many are taken in one: all done, or none. */
const MAX_DAY_TRADES = 6;
/**
 * What can have been missing before a day, for its lists to be what the account held at some time in it: 0, given
 * first, when nothing need be. Its trades can have been in any order that never leaves fewer than none, and each list
 * before, between or after them.
 */
export function missingBefore(start: number, trades: readonly number[], lists: readonly { held: number; near: number }[]): number[] {
  const moved = trades.filter((t) => t !== 0);
  const steps = moved.length > MAX_DAY_TRADES ? [sum(moved)] : moved;
  const all = 2 ** steps.length - 1;
  const came = Array.from({ length: all + 1 }, (_, done) => sum(steps.filter((_t, i) => done & (1 << i))));
  // Lists can be rounded each their own way: the one that prints the most places gives the amounts to try.
  const sharpest = lists.reduce((a, b) => (b.near < a.near ? b : a));
  const slack = Math.max(...lists.map((l) => l.near));
  /** Whether the lists are all met on one way through the day, with that much missing at its start. */
  const met = (missing: number) => {
    const there = (done: number) => start + missing + came[done]!;
    if (there(0) < -slack || there(all) < -slack) return false;
    const seen = new Set<string>();
    const go = (done: number, left: typeof lists): boolean => {
      const still = left.filter((l) => Math.abs(l.held - there(done)) > l.near);
      const id = `${done}|${still.map((l) => l.held).join()}`;
      if (!still.length) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return steps.some((_, i) => !(done & (1 << i)) && there(done | (1 << i)) >= -slack && go(done | (1 << i), still));
    };
    return go(0, lists);
  };
  const out: number[] = [];
  for (const missing of [0, ...came.map((c) => sharpest.held - start - c)]) {
    if (!out.some((n) => Math.abs(n - missing) <= slack) && met(missing)) out.push(missing);
  }
  return out;
}

/**
 * How far what a day leaves is from its lists, when its trades do not explain them: under nothing for shares gone.
 * One list is taken to be from the end of the day, unless that makes it a purchase and a sale of no more, missing
 * before the day (`missing`), explains it too: the sale is the one to say, since its gain would be left out. Several
 * are explained by the least that can have been missing before them all, again a sale before a purchase of as many.
 * Failing that, something is missing within the day: a sale when a list shows fewer than its trades could leave, a
 * purchase when one shows more than they could make.
 */
function dayChange(end: number, start: number, trades: readonly number[], lists: readonly { held: number; near: number }[], missing: readonly number[]): number {
  const [fewest, most] = [Math.min(...lists.map((l) => l.held)), Math.max(...lists.map((l) => l.held))];
  const least = missing.length ? [...missing].sort((m, n) => m - n).reduce((m, n) => (Math.abs(n) < Math.abs(m) - 1e-6 ? n : m)) : undefined;
  if (lists.every((l) => l.held - fewest <= l.near)) return least !== undefined && least < 0 && fewest > end ? least : fewest - end;
  if (least !== undefined) return least;
  const slack = Math.max(...lists.map((l) => l.near));
  const [low, high] = [start + sum(trades.filter((t) => t < 0)), start + sum(trades.filter((t) => t > 0))];
  const bought = most > high + slack && fewest >= low - slack;
  return (bought || fewest >= end ? most : fewest) - end;
}

const day = (d: ISODate) => formatDate(d, { year: true });
const count = (n: number) => String(Math.round(n * 1e4) / 1e4);
/** The same number for a form to hold: every place a platform prints, without what adding them up leaves over. */
const unitsOf = (n: number) => Number(n.toFixed(8));
const sum = (list: readonly number[]) => list.reduce((s, x) => s + x, 0);

export class AccountRecords {
  private readonly covered = new Map<string, Interval[]>();
  private readonly lists = new Map<string, Listed[]>();
  /** The accounts each share is or was in, and what each share's records come to, once worked out. */
  private readonly within = new Map<string, Account[]>();
  private readonly done = new Map<string, Settled | null>();
  /** Every share your trades, or records of yours, are of. */
  private readonly known: ReadonlySet<string>;

  constructor(
    private readonly store: Store,
    private readonly r: Read,
    /** Your taxable accounts. */
    private readonly accounts: readonly Account[],
  ) {
    this.known = new Set(r.histories.keys());
    // A list that comes to less than the account is worth is not partial for that: what is left can be the cash of
    // the very sale that is missing. One holding's own page is, marked so since imports have marked them.
    const onePage = new Set(store.imports.filter((i) => i.documentType === 'holding_detail_screenshot').map((i) => i.id));
    for (const a of accounts) {
      const lists = store.holdings(a.id).map((s): Listed => {
        const listed: Listed = { date: s.date, units: new Map(), unnamed: new Map(), taken: new Set(), partial: !(s.complete ?? !(s.holdings.length === 1 && onePage.has(s.source.importId ?? ''))) };
        for (const h of s.holdings) {
          const { key, unnamed } = this.shareOn(h);
          const had = listed.units.get(key);
          const units = h.units === undefined || had === null ? null : (had ?? 0) + h.units;
          listed.units.set(key, units);
          if (unnamed && units !== null) listed.unnamed.set(key, units);
        }
        return listed;
      });
      this.lists.set(a.id, lists);
    }
  }

  /**
   * The share a holding on a list is: by its codes; else an instrument of yours, or the one share your records have
   * that its name is near enough to. Never one it has another code for: two funds can have one name.
   */
  private shareOn(h: HoldingsSnapshot['holdings'][number]): { key: string; unnamed: boolean } {
    const { shares } = this.r;
    const codes = { isin: h.isin, sedol: h.sedol, symbol: h.ticker, name: h.name };
    const { key } = shares.of(codes);
    if (this.known.has(key)) return { key, unnamed: false };
    const i = matchInstrument(h, this.store.instruments);
    const near = [...(i ? [shares.of({ isin: i.isin, sedol: i.sedol, symbol: i.ticker, name: i.name }).key].filter((k) => this.known.has(k)) : [])];
    if (!near.length) near.push(...[...this.known].filter((k) => sameFundName(shares.name(k), h.name)));
    const same = near.filter((k) => !shares.differ(codes, k));
    return same.length === 1 ? { key: same[0]!, unnamed: false } : { key, unnamed: !(h.isin ?? h.sedol ?? h.ticker) };
  }

  // ─── Held against traded ───────────────────────────────────────────────────────────────────────

  /** Your records of a share that change what its accounts should hold. */
  private given(key: string): CgtAdjustment[] {
    return this.store.cgtAdjustments.filter((x) => x.kind !== 'prior_loss' && !this.r.onRows.has(x.id) && this.r.shares.ofRecord(x).key === key);
  }

  /** What an account's trades, and the records of yours that are its own, do to the units of a share it holds: your share of them. `a` null: an account that is not here. */
  private steps(a: Account | null, key: string, given: readonly CgtAdjustment[]): Step[] {
    const steps: Step[] = (this.r.histories.get(key)?.splits ?? []).map((x) => ({ date: x.date, at: 0, units: 0n, split: { to: x.to, from: x.from } }));
    for (const e of this.r.reorganisations) {
      if (e.to === key) {
        const came = this.cameTo(e, a);
        if (came) steps.push({ date: e.date, at: 0, units: toUnits(came.units), came });
      }
      if (e.from === key) steps.push({ date: e.date, at: e.kind === 'exchange' ? 5 : 2, units: 0n, gives: { id: e.id, all: e.kind === 'exchange' } });
    }
    for (const x of a ? (this.r.moves.get(a.id)?.get(key) ?? []) : []) steps.push({ date: x.date, at: x.units < 0n ? 4 : 3, units: shareOfUnits(x.units, shareOf(a!)) });
    for (const x of given) {
      if (x.kind === 'opening_pool') steps.push({ date: x.asOf, at: x.whole ? 1 : 2, units: toUnits(x.units) });
      else if (x.kind === 'spouse_transfer_in') steps.push({ date: x.date, at: 3, units: toUnits(x.units) });
      else if (x.kind === 'spouse_transfer_out') steps.push({ date: x.date, at: 4, units: -toUnits(x.units) });
      else if (x.kind === 'manual_disposal') steps.push({ date: x.date, at: 4, units: -toUnits(x.units), ...(x.allowableCostGbp !== undefined ? { stated: x.id } : {}) });
      else if (x.kind === 'account_transfer') {
        if (x.toAccountId === a?.id) steps.push({ date: x.date, at: 3, units: toUnits(x.units), move: x.id });
        if (x.fromAccountId === a?.id) steps.push({ date: x.date, at: 4, units: -toUnits(x.units), move: x.id });
      }
    }
    return steps.sort((x, y) => x.date.localeCompare(y.date) || x.at - y.at);
  }

  /**
   * How many of the shares a takeover or a demerger gave are an account's: its part of the ones they were given for.
   * All of them when it alone had those; between several, to within the part of a share each was paid for in money.
   */
  private cameTo(e: CgtReorganisation, a: Account | null): { units: number; unsure: boolean; near: number } | undefined {
    const units = fromUnits(e.units);
    const gave = this.settle(e.from)?.gave.get(e.id);
    const had = [...(gave ?? [])].filter(([, n]) => n === null || n > 0);
    const id = a?.id ?? '';
    if (!had.length) {
      // Nothing says who held them: the one account there is, or not known.
      const accounts = this.within.get(e.to) ?? [];
      if (!a) return undefined;
      return accounts.length === 1 ? { units, unsure: false, near: 0 } : { units: 0, unsure: true, near: 0 };
    }
    const mine = had.find(([x]) => x === id);
    if (!mine) return undefined;
    if (had.length === 1) return { units, unsure: false, near: 0 };
    if (had.some(([, n]) => n === null)) return { units: 0, unsure: true, near: 0 };
    return { units: (units * mine[1]!) / sum(had.map(([, n]) => n!)), unsure: false, near: 1 };
  }

  /** What each list, or your own word for a day, says an account held of a share, given the units there should be. */
  private points(a: Account, key: string, given: readonly CgtAdjustment[]): { date: ISODate; held: (due: number) => Said; list?: Listed }[] {
    const said = new Map(given.flatMap((x) => (x.kind === 'confirmed_holding' && x.accountId === a.id ? [[x.date, x.units] as const] : [])));
    const lists = this.lists.get(a.id) ?? [];
    // Listed beside it once, a holding with no code is another share, however many units of it there are.
    const beside = new Set(lists.flatMap((l) => (l.units.has(key) ? [...l.unnamed.keys()] : [])));
    return [
      ...lists.filter((l) => !said.has(l.date)).map((l) => ({
        date: l.date,
        list: l,
        held: (due: number): Said => {
          const units = l.units.get(key);
          if (units === null || l.taken.has(key)) return null;
          if (units !== undefined) return { units };
          if (l.partial) return null;
          // With no code, under another way of writing its name, in just the units due: that is it.
          const as = due > 0 ? [...l.unnamed].find(([k, u]) => !beside.has(k) && !l.taken.has(k) && Math.abs(u - due) <= listRounding(u) && likeFundName(this.r.shares.name(k), this.r.shares.name(key))) : undefined;
          return as ? { units: as[1], as: as[0] } : { units: 0 };
        },
      })),
      ...[...said].map(([date, units]) => ({ date, held: (): Said => ({ units }) })),
      // Nothing is in an account once it is closed, and its records are asked for no day after.
      ...(a.closedOn && !said.has(a.closedOn) ? [{ date: a.closedOn, held: (): Said => ({ units: 0, closed: true }) }] : []),
    ].sort((x, y) => x.date.localeCompare(y.date));
  }

  /**
   * An account's records of a share, day by day, with each list of its holdings in turn: what a list shows that the
   * records since the one before do not explain is a change, and the units go on from there. No account holds fewer
   * than none: a sale of more than it had is a purchase or a move in that is missing, and a move of more brings
   * shares nothing says the cost of. A sale with a cost of its own is of as many as there were.
   *
   * A whole holding you gave starts again from what you said, and takes nothing back of what was missing before it.
   * It says no account, so with more than one (`alone` false) what each held is not known until its next list, or
   * is what `starts` says.
   */
  private walk(a: Account | null, key: string, given: readonly CgtAdjustment[], alone: boolean, starts: readonly (number | null)[] = []): Walk {
    const steps = this.steps(a, key, given);
    const share = a ? shareOf(a) : 1;
    const walk: Walk = { changes: [], taken: [], ends: [], bases: [], lacking: [], stated: new Map(), gave: new Map() };
    let units: Units = 0n;
    /** What is there over what the records come to, by the lists and by what was sold or moved: and how exact that is. */
    let [apart, loose, known] = [0, 0, true];
    let [from, first, last] = [undefined as ISODate | undefined, undefined as ISODate | undefined, undefined as Change['before']];
    /** The list `from` is the day after: something can have gone that same day, once it was taken. */
    let after: ISODate | undefined;
    /** Other ways of reading the lists so far: with `change` missing already, on some day since `since`. */
    let readings: Reading[] = [];
    /** The first day a change can have been on: that of the first reading with as much of it, or less, missing. */
    const sinceWhen = (change: number): Since => readings.find((x) => within(x.change, change, TWO_LISTS + loose))?.since ?? { ...(from ? { from } : {}), ...(after ? { after } : {}) };
    const have = () => fromUnits(units) + apart;
    const end = () => {
      const since = (readings[0]?.since ?? { from }).from ?? first;
      walk.ends.push({ units: known ? have() : null, ...(since ? { since } : {}) });
    };
    const take = (s: Step) => {
      if (s.split) {
        const ratio = Number(s.split.to) / Number(s.split.from);
        [units, apart, loose] = [(units * s.split.to) / s.split.from, apart * ratio, loose * ratio];
        readings = readings.map((x) => ({ ...x, change: x.change * ratio }));
        return;
      }
      if (s.gives) {
        walk.gave.set(s.gives.id, known ? Math.max(0, have()) : null);
        if (s.gives.all) [units, apart, loose, known, readings] = [0n, 0, 0, true, []];
        return;
      }
      if (s.came) {
        units += s.units;
        loose += s.came.near;
        if (s.came.unsure) known = false;
        first ??= s.date;
        return;
      }
      if (s.at === 1) {
        end();
        const start = alone ? fromUnits(s.units) : (starts[walk.bases.length] ?? null);
        walk.bases.push(undefined);
        [units, apart, loose, known, from, first, last] = [start === null ? 0n : toUnits(start), 0, 0, start !== null, s.date, s.date, undefined];
        [after, readings] = [undefined, []];
        return;
      }
      const need = fromUnits(-s.units);
      const there = known ? Math.max(0, have()) : need;
      if (s.units < 0n && need - there > listRounding(need) + loose) {
        if (s.stated) {
          walk.stated.set(s.stated, toUnits(there));
          units -= toUnits(there);
          return;
        }
        if (s.move) walk.lacking.push({ date: s.date, units: need - there, there, move: s.move });
        else walk.changes.push({ account: a, ...sinceWhen(need - there), to: s.date, change: need - there, held: there, traded: there, sale: need });
        apart += need - there;
      } else if (s.stated) walk.stated.set(s.stated, -s.units);
      units += s.units;
      // Shares sold later were there: a reading that has fewer than none left of them is not so.
      readings = readings.filter((x) => have() + x.change >= -(TWO_LISTS + loose));
      first ??= s.date;
    };
    let next = 0;
    const until = (date: ISODate) => {
      for (; next < steps.length && steps[next]!.date <= date; next++) take(steps[next]!);
    };
    const points = a ? this.points(a, key, given) : [];
    for (const date of new Set(points.map((p) => p.date))) {
      until(addDays(date, -1));
      const start = known ? have() : null;
      const [at, found] = [next, walk.changes.length + walk.lacking.length];
      until(date);
      const said = points.flatMap((p) => {
        const held = p.date === date ? p.held(known ? have() / share : 0) : null;
        if (held?.as && p.list) walk.taken.push({ list: p.list, as: held.as });
        return held ? [{ ...held, held: held.units * share, near: listRounding(held.units) }] : [];
      });
      if (!said.length) continue;
      const fits = (n: number, l: (typeof said)[number]) => Math.abs(n) <= l.near + loose;
      const own = steps.slice(at, next);
      // The day's trades can have been in any order, with its lists anywhere among them; a split, or what is not all there, only before or after.
      const whole = own.every((x) => !x.split && x.at !== 1 && !x.stated && !x.gives && !x.came) && walk.changes.length + walk.lacking.length === found;
      const trades = start === null ? [] : whole ? own.map((x) => fromUnits(x.units)) : [have() - start];
      const missing = known ? missingBefore(start ?? have(), trades, said.map((l) => ({ held: l.held, near: l.near + loose }))) : [];
      const others = missing.filter((n) => n !== 0);
      if (others.length < missing.length) {
        const mine = sinceWhen(0);
        readings = [
          ...readings.flatMap((x) => {
            const more = others.filter((n) => within(x.change, n, TWO_LISTS + loose)).sort((m, n) => Math.abs(m) - Math.abs(n))[0];
            return more === undefined ? [] : [{ since: x.since, change: more }];
          }),
          ...others.map((change) => ({ since: mine, change })),
        ];
        [from, after] = said.every((l) => fits(l.held - have(), l)) ? [addDays(date, 1), date] : [date, undefined];
      } else {
        // Said once for the day, whatever its lists are: a change before them all that explains them, else one during it.
        const change = dayChange(have(), start ?? have(), trades, said, missing);
        const shown = said.find((l) => fits(l.held - have() - change, l)) ?? said.at(-1)!;
        if (!known) {
          if (walk.bases.length) walk.bases[walk.bases.length - 1] ??= { date, units: change };
        }
        else {
          const largest = missing.filter((n) => n * change > 0).reduce((m, n) => (Math.abs(n) > Math.abs(m) ? n : m), change);
          const since = sinceWhen(largest);
          walk.changes.push({ account: a, ...(since.from ?? change >= 0 ? since : { ...since, ...(first ? { from: first } : {}) }), to: date, change, held: shown.units, traded: fromUnits(units) / share, ...(shown.closed ? { closed: true } : last && !fits(apart, shown) ? { before: last } : {}) });
          // Read another way, the lists since would be that much apart from this.
          readings = others.filter((n) => !fits(n - change, shown)).map((n) => ({ since: sinceWhen(n), change: n - change }));
        }
        [apart, loose, known, from, after] = [apart + change, shown.near, true, addDays(date, 1), date];
      }
      last = { date, held: said.at(-1)!.units, traded: fromUnits(units) / share };
    }
    until('9999-12-31');
    end();
    return walk;
  }

  /**
   * A share's records and lists over all its accounts. A holding or a sale you gave says no account: it goes where it
   * leaves the least that nothing explains, an account that is not here among them (a sale with a cost of its own,
   * and what was held before it was moved here, or sold, can be of none).
   */
  private settle(key: string): Settled | null {
    const had = this.done.get(key);
    if (had !== undefined) return had;
    if (!this.within.get(key)?.length) return null;
    // Shares given for others that were given for these: who had how many is then not known.
    this.done.set(key, null);
    const settled = this.settleShare(key, this.within.get(key) ?? []);
    this.done.set(key, settled);
    return settled;
  }

  private settleShare(key: string, accounts: readonly Account[]): Settled {
    const given = this.given(key);
    const loose = given.filter((x) => (bringsIn(x) && !('whole' in x && x.whole)) || takesOut(x)).sort((x, y) => dayOf(x).localeCompare(dayOf(y)));
    const wholes = given.flatMap((x) => (x.kind === 'opening_pool' && x.whole ? [x] : [])).sort((x, y) => x.asOf.localeCompare(y.asOf));
    const fixed = given.filter((x) => !loose.includes(x));
    const moves = new Map(given.flatMap((x) => (x.kind === 'account_transfer' ? [[x.id, x] as const] : [])));
    const [cameIn, wentOut] = [[...moves.values()].filter((x) => !x.fromAccountId), [...moves.values()].filter((x) => !x.toAccountId)];
    const alone = accounts.length === 1 && !cameIn.length && !wentOut.length;
    const options = (x: CgtAdjustment) => [...accounts.keys(), ...((bringsIn(x) ? cameIn.length || loose.some(takesOut) : (x.kind === 'manual_disposal' && x.allowableCostGbp !== undefined) || loose.some(bringsIn)) ? [ELSEWHERE] : [])];
    const seen = new Map<string, Walk>();
    const at = (a: Account, own: readonly CgtAdjustment[]) => {
      const id = `${a.id}|${own.map((x) => x.id).join()}`;
      return seen.get(id) ?? seen.set(id, this.walk(a, key, [...fixed, ...own], alone)).get(id)!;
    };
    /** Whether something happened to the holding before a whole one you gave that no units follow from: it is why you gave it. */
    const unclear = wholes.map((w, j) => (this.r.histories.get(key)?.doubts ?? []).some((d) => d.date <= w.asOf && (!j || d.date > wholes[j - 1]!.asOf)));
    const tolerance = 0.005 * (accounts.length + 1);
    const way = (where: readonly number[]) => {
      const walks = accounts.map((a, i) => at(a, loose.filter((_, k) => where[k] === i)));
      // At the start of each whole holding, by each account's next list; with none, as many as its records had.
      const bases = wholes.map((_, j) => walks.map((w) => w.bases[j]?.units ?? (unclear[j] ? null : w.ends[j]!.units)));
      const elsewhere = [...fixed.filter((x) => x.kind !== 'confirmed_holding'), ...loose.filter((_, k) => where[k] === ELSEWHERE)];
      // What is left of a whole holding is not here, as far as shares came from there or went there.
      const before = this.walk(null, key, elsewhere, false);
      const starts = wholes.map((w, j) => {
        if (bases[j]!.includes(null)) return null;
        const came = sum(cameIn.filter((x) => x.date >= w.asOf && !(wholes[j + 1] && x.date >= wholes[j + 1]!.asOf)).map((x) => x.units));
        return Math.min(Math.max(0, w.units - sum(bases[j]!.map(Number))), Math.max(came, j ? 0 : (before.ends[0]!.units ?? 0)));
      });
      const away = wholes.length ? this.walk(null, key, elsewhere, false, starts) : before;
      const all = [...walks, away];
      const totals = wholes.flatMap((w, j): Total[] => {
        const had = all.map((x) => x.ends[j]!.units);
        const were = had.includes(null) ? null : sum(had.map(Number));
        const since = all.map((x) => x.ends[j]!.since).filter((d) => d !== undefined).sort()[0];
        const out: Total[] = [];
        if (were !== null && since && !unclear[j] && Math.abs(were - w.units) > tolerance) out.push({ asOf: w.asOf, given: w.units, units: were, before: true, days: { ...(were > w.units ? { from: since } : {}), to: addDays(w.asOf, -1) } });
        const lists = walks.flatMap((x) => x.bases[j]?.date ?? []).sort();
        if (starts[j] === null || starts[j] === undefined || !lists.length) return out;
        const come = sum(bases[j]!.map(Number)) + starts[j];
        if (Math.abs(come - w.units) > tolerance) out.push({ asOf: w.asOf, given: w.units, units: come, before: false, days: { from: w.asOf, to: lists.at(-1)! } });
        return out;
      });
      const stated = new Map(all.flatMap((x) => [...x.stated]));
      // A holding you gave of an account that is not here is of no use to anything until it comes here, or is sold.
      const idle = Math.max(0, sum(loose.flatMap((x, k) => (bringsIn(x) && where[k] === ELSEWHERE ? [x.units] : []))) - sum(cameIn.map((x) => x.units)) - sum(loose.flatMap((x, k) => (takesOut(x) && where[k] === ELSEWHERE ? [stated.has(x.id) ? fromUnits(stated.get(x.id)!) : x.units] : []))));
      const apart = sum(loose.flatMap((x) => (x.kind === 'manual_disposal' && x.allowableCostGbp !== undefined ? [x.units - fromUnits(stated.get(x.id) ?? 0n)] : [])));
      const cost = sum(all.flatMap((x) => [...x.changes.map((c) => Math.abs(c.change)), ...x.lacking.map((l) => l.units)])) + sum(totals.map((t) => Math.abs(t.units - t.given))) + idle + apart / 1e4;
      return { cost, all, totals, stated, idle };
    };
    let best = loose.map(() => 0);
    if (loose.reduce((n, x) => n * options(x).length, 1) <= MAX_WAYS) {
      const ways = loose.reduce<number[][]>((list, x) => list.flatMap((w) => options(x).map((o) => [...w, o])), [[]]);
      best = ways.map((w) => ({ w, cost: way(w).cost })).reduce((x, y) => (y.cost < x.cost - 1e-6 ? y : x)).w;
    } else {
      let cost = way(best).cost;
      const better = (w: number[]) => {
        const c = way(w).cost;
        if (c >= cost - 1e-6) return false;
        [best, cost] = [w, c];
        return true;
      };
      const put = (w: readonly number[], k: number, o: number) => w.map((b, i) => (i === k ? o : b));
      // One at a time, and two at once where none does better alone: a holding and the sale of it go together.
      const one = () => loose.reduce((found, x, k) => options(x).reduce((f, o) => (o !== best[k] && better(put(best, k, o))) || f, found), false);
      const two = () => loose.some((x, k) => loose.some((y, j) => j > k && options(x).some((o) => options(y).some((q) => o !== best[k] && q !== best[j] && better(put(put(best, k, o), j, q))))));
      for (let round = 0; round < MAX_ROUNDS && (one() || (cost > 0.01 && two())); round++);
    }
    const { all, totals, stated, idle } = way(best);
    // One holding with no code is one share of yours, not every one short of its units.
    for (const t of all.flatMap((w) => w.taken)) t.list.taken.add(t.as);
    const name = this.r.shares.name(key);
    const idleSince = loose.flatMap((x, k) => (bringsIn(x) && best[k] === ELSEWHERE ? [dayOf(x)] : [])).sort()[0];
    const lost: HoldingGap[] =
      idle > tolerance
        ? [
            {
              key,
              sold: { ...(idleSince ? { from: idleSince } : {}), to: '9999-12-31' },
              problem: {
                code: 'missing-disposal',
                effect: 'check',
                text: `${count(idle)} of ${name} from an opening holding are in none of your accounts here${idleSince ? ` since ${day(idleSince)}` : ''}. Record any missing sale or move, or check the holdings lists.`,
                about: { units: unitsOf(idle) },
              },
            },
          ]
        : [];
    const arrivals = all.flatMap((w) => w.lacking).map((l) => ({ date: l.date, units: toUnits(l.units), problem: this.arrivalProblem(l, moves.get(l.move)!, name) }));
    const ends = all.map((w) => w.ends.at(-1)!.units);
    const gave = new Map<string, Map<string, number | null>>();
    for (const [i, w] of all.entries()) for (const [id, n] of w.gave) (gave.get(id) ?? gave.set(id, new Map()).get(id)!).set(accounts[i]?.id ?? '', n);
    return { gave, gaps: [...this.gapsOf(key, all.flatMap((w) => w.changes)), ...lost, ...totals.map((t) => totalGap(key, t, name)), ...this.awayGaps(key, wentOut, cameIn)], arrivals, stated, units: ends.includes(null) ? null : sum(ends.map(Number)) };
  }

  private arrivalProblem(l: Walk['lacking'][number], move: MoveRecord, name: string): CgtProblem {
    const [from, to] = [move.fromAccountId, move.toAccountId].map((id) => (id ? (this.store.account(id)?.name ?? id) : undefined));
    const where = from ? `from ${from}, whose records had ${l.there ? count(l.there) : 'none'} to move` : 'from an account that is not here';
    return { code: 'missing-cost', effect: 'unknown', text: `${count(l.units)} of ${name} came${to ? ` to ${to}` : ''} on ${day(l.date)} ${where}, so what they cost is not known, nor what any sold with them did. Add them as an opening holding from before that day, with what they cost, or import the statements they were bought on.`, about: { units: unitsOf(l.units), date: l.date } };
  }

  /** Shares you moved to an account that is not here, while they are there: a sale of them would be in no record. */
  private awayGaps(key: string, wentOut: readonly MoveRecord[], cameIn: readonly MoveRecord[]): HoldingGap[] {
    const back = cameIn.map((x) => ({ date: x.date, units: x.units })).sort((x, y) => x.date.localeCompare(y.date));
    return [...wentOut].sort((x, y) => x.date.localeCompare(y.date)).flatMap((x): HoldingGap[] => {
      let [left, until] = [x.units, undefined as ISODate | undefined];
      for (const b of back) {
        if (left <= 0.005 || b.date < x.date) continue;
        const part = Math.min(left, b.units);
        [left, b.units, until] = [left - part, b.units - part, b.date];
      }
      const from = this.store.account(x.fromAccountId!)?.name ?? x.fromAccountId!;
      return [{ key, sold: { from: x.date, to: left > 0.005 ? '9999-12-31' : until! }, problem: { code: 'not-covered', effect: 'check', text: `${count(x.units)} of ${this.r.shares.name(key)} left ${from} on ${day(x.date)} for an account that is not here, so a sale of them since would be in no figure here. Add that account, with its statements, and give the move again with it named. If you gave them away, that counts as a sale: add it.`, about: { units: unitsOf(x.units) } } }];
    });
  }

  private gapsOf(key: string, changes: readonly Change[]): HoldingGap[] {
    const name = this.r.shares.name(key);
    const left = [...changes];
    const out: HoldingGap[] = [];
    const days = ({ from, to }: Days): Days => ({ ...(from ? { from } : {}), to });
    // Fewer at one account and as many more at another, about when they could have moved: yours to say.
    for (const down of changes.filter((c) => c.change < 0)) {
      const up = left.find((c) => c.change > 0 && c.account?.id !== down.account?.id && Math.abs(c.change + down.change) <= 0.01 && (c.from ?? '') <= addDays(down.to, MOVE_DAYS) && c.to >= (down.from ?? ''));
      if (!up) continue;
      for (const c of [up, down]) left.splice(left.indexOf(c), 1);
      out.push({ key, sold: days(down), bought: days(up), problem: { code: 'possible-move', effect: 'check', text: `${count(-down.change)} of ${name} left ${nameOf(down.account)} by ${day(down.to)}, and as many came to ${nameOf(up.account)} by ${day(up.to)}, with nothing recorded of either. If you moved them, add the move: nothing was sold. If you sold them at one and bought them at the other, both are missing, and the gain with them.`, about: { units: unitsOf(-down.change) } } });
    }
    for (const c of left) out.push({ key, [c.change < 0 ? 'sold' : 'bought']: days(c), ...(c.sale ? { minor: true } : {}), problem: changeProblem(c, name) });
    return out;
  }

  /** Every share, with what its lists show that its records do not explain. */
  settled(): Map<string, Settled> {
    const keys = this.within;
    for (const a of this.accounts) {
      const own = new Set([...(this.r.moves.get(a.id)?.keys() ?? []), ...(this.lists.get(a.id) ?? []).flatMap((l) => [...l.units.keys()]), ...this.store.cgtAdjustments.flatMap((x) => ((x.kind === 'account_transfer' && [x.fromAccountId, x.toAccountId].includes(a.id)) || (x.kind === 'confirmed_holding' && x.accountId === a.id) ? [this.r.shares.ofRecord(x).key] : []))]);
      // Where shares were, those that came in their place are, though no list has them yet.
      for (let size = -1; size !== own.size; ) {
        size = own.size;
        for (const e of this.r.reorganisations) if (own.has(e.from)) own.add(e.to);
      }
      for (const key of own) keys.set(key, [...(keys.get(key) ?? []), a]);
    }
    // Those your records name first: a holding with no code can be one of them before it is a share of its own.
    const inTurn = [...keys].sort(([x], [y]) => Number(this.known.has(y)) - Number(this.known.has(x)));
    return new Map(inTurn.map(([key]) => [key, this.settle(key)!]));
  }

  // ─── The days the records show ─────────────────────────────────────────────────────────────────

  private coverage(a: Account): Interval[] {
    return this.covered.get(a.id) ?? this.covered.set(a.id, coveredIntervals(this.store, a)).get(a.id)!;
  }

  /**
   * The days of a tax year so far that a taxable account's records do not show, by the one rule the interest on a
   * return goes by (`missingDays`, docs/FORMULAS.md §3): a sale then is in no figure. A closed account needs none
   * after its closing day; with none given, it may have been open, so it is taken to be.
   */
  yearGaps(ty: TaxYear, now: ISODate): CgtProblem[] {
    const until = minDate(ty.end, addDays(now, -1))!;
    if (until < ty.start) return [];
    return this.accounts.flatMap((a): CgtProblem[] => {
      const stretches = missingDays(this.store, a, ty.start, until, this.coverage(a));
      if (!stretches.length) return [];
      return [{ code: 'not-covered', effect: 'check', text: `Records for ${a.name} do not cover ${stretches.map((s) => formatSpan(s.from, s.to)).join(', ')}: a sale then would be in no figure here. Import what is missing, or confirm in Settings → Data health that nothing is.${stretches.some((s) => s.openingUnknown) ? ' If it opened later, set its opening date.' : ''}${closedWhen(a)}` }];
    });
  }

  /**
   * The taxable accounts whose records do not show the 30 days after a sale: shares can be bought back in any of
   * them. A later list with the same units is no answer: they can have been bought and sold again between.
   */
  windowGaps(from: ISODate, to: ISODate): CgtProblem[] {
    return this.accounts.flatMap((a): CgtProblem[] => {
      const [start, end] = [a.openedOn && a.openedOn > from ? a.openedOn : from, a.closedOn && a.closedOn < to ? a.closedOn : to];
      const gap = start <= end ? complement(this.coverage(a), start, end)[0] : undefined;
      return gap ? [{ code: 'window-open', effect: 'check', text: `Records for ${a.name} do not yet cover the ${THIRTY_DAYS} days after each sale: nothing is recorded from ${day(gap.from)}. Shares bought back in that time are matched with the sale, and change its gain. Import what came after, or confirm in Settings → Data health that nothing is missing.${closedWhen(a)}` }] : [];
    });
  }
}

const closedWhen = (a: Account) => (a.status === 'closed' && !a.closedOn ? ' If it had closed by then, set its closing date.' : '');

type MoveRecord = Extract<CgtAdjustment, { kind: 'account_transfer' }>;
const nameOf = (a: Account | null) => a?.name ?? 'an account that is not here';
const dayOf = (x: CgtAdjustment): ISODate => (x.kind === 'opening_pool' ? x.asOf : x.kind === 'prior_loss' ? '' : x.date);

/** A whole holding you gave that is not what your records come to by then (`before`), or your accounts' next lists. */
interface Total {
  asOf: ISODate;
  given: number;
  units: number;
  before: boolean;
  days: Days;
}

function totalGap(key: string, t: Total, name: string): HoldingGap {
  // Fewer than the records had, or on the lists after: gone. More than either: come from somewhere.
  const gone = t.before ? t.units > t.given : t.units < t.given;
  const problem: CgtProblem = t.before
    ? { code: gone ? 'missing-disposal' : 'units-mismatch', effect: 'check', text: `Your records come to ${count(t.units)} of ${name} by ${day(t.asOf)}, and you gave the whole holding that day as ${count(t.given)}: ${gone ? 'a sale, or a move out, before it is missing, so its gain or loss is in no figure here. Import those statements, or add the sale' : 'a purchase, or a move in, before it is missing, so what any sold before it cost may be wrong. Import those statements, or add what you held'}.`, about: { units: unitsOf(Math.abs(t.units - t.given)) } }
    : { code: gone ? 'missing-disposal' : 'units-mismatch', effect: 'check', text: `You gave the whole holding of ${name} on ${day(t.asOf)}, and your accounts’ next lists come to ${count(Math.abs(t.units - t.given))} ${gone ? 'fewer' : 'more'}: check it, or add what is missing.`, about: { units: unitsOf(Math.abs(t.units - t.given)) } };
  return { key, [gone ? 'sold' : 'bought']: t.days, ...(t.before && !gone ? { minor: true } : {}), problem };
}

function changeProblem(c: Change, name: string): CgtProblem {
  /** How many are not explained, and the day of the list that shows it. */
  const about = { units: unitsOf(Math.abs(c.change)), date: c.to };
  if (c.sale) return { code: 'units-mismatch', effect: 'check', text: `${count(c.sale)} of ${name} were sold from ${nameOf(c.account)} on ${day(c.to)}, and its records had ${c.held ? count(c.held) : 'none'} by then. If the rest were moved there from another of your accounts, add the move. If they were bought there, what they cost is not in this gain: import those statements, or add them as an opening holding.`, about };
  if (c.closed && c.change < 0) return { code: 'missing-disposal', effect: 'check', text: `${nameOf(c.account)} closed on ${day(c.to)}, and its records leave ${count(-c.change)} of ${name} there: a sale of it, or a move out, is missing from them, so its gain or loss is in no figure here. Import those statements, or add the sale or the move. If it closed later, correct its closing date.`, about: { units: about.units } };
  const said = c.before
    ? `${nameOf(c.account)}’s holdings show ${c.before.held ? count(c.before.held) : 'none'} of ${name} on ${day(c.before.date)} and ${c.held ? count(c.held) : 'none'} on ${day(c.to)}, and your trades between them come to ${count(c.traded - c.before.traded)}`
    : `Your trades on ${nameOf(c.account)} come to ${count(c.traded)} of ${name}, but its holdings on ${day(c.to)} show ${c.held ? count(c.held) : 'none'}`;
  const settle = `If that list was not all it held, confirm what it held that day.`;
  return c.change < 0
    ? { code: 'missing-disposal', effect: 'check', text: `${said}: a sale of it, or a move out, is missing from your records${c.from && (c.after || diffDays(c.from, c.to) > 0) ? ` (${formatSpan(c.from, c.to)})` : ''}${c.after ? `, or went on ${day(c.after)} after that day’s list was taken` : ''}, so its gain or loss is in no figure here. Import those statements, or add the sale or the move. ${settle}`, about }
    : { code: 'units-mismatch', effect: 'check', text: `${said}: a purchase, a move in or a split is missing from your records, so what the rest cost may be wrong, and a share bought within ${THIRTY_DAYS} days of a sale is matched with it. Import those statements, or add the move, or what you held before your records start. ${settle}`, about };
}
