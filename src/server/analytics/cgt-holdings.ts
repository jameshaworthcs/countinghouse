// Whether what your records say you bought and sold is all there was (docs/FORMULAS.md §23, "Held against
// traded" and "Days not covered"): each taxable account's trades against every list of what it held, and the
// days its records show. A sale that is in no record is in no figure either, so nothing else would say so.
//
// Every list is taken in turn, for every share the account traded or any list of it names. What a list shows
// that the trades since the one before do not explain is a gap, and stays one whatever a later list says: a
// share sold and bought back was sold. Only a record of yours settles it, or the trades themselves.

import type { CgtProblem, Units } from '../../shared/cgt';
import { fromUnits, shareOfUnits, THIRTY_DAYS, toUnits } from '../../shared/cgt';
import { addDays, diffDays, formatDate, formatSpan, minDate, type ISODate } from '../../shared/dates';
import { sameFundName } from '../../shared/funds';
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
  problem: CgtProblem;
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

interface Change extends Days {
  account: Account;
  change: number;
  held: number;
  traded: number;
  /** The list before, when it was already apart from the trades. */
  before?: { date: ISODate; held: number; traded: number };
}

/** What a list says of one share, given the units there should be: null when it says nothing. `as`: the unnamed holding taken to be it. */
type Said = { units: number; as?: string } | null;

/** One way of reading an account's lists of a share. */
interface Walk {
  changes: Change[];
  base?: { date: ISODate; units: number };
  taken: { list: Listed; as: string }[];
}

/** A step in the units an account should hold, in the order of a day: splits, a holding given at its start, then trades. */
interface Step {
  date: ISODate;
  at: number;
  next: (units: Units) => Units;
}

/** Shares can be this long between two platforms: gone from one's list, and not yet on the other's. */
const MOVE_DAYS = 60;
/** Ways of giving records of yours to accounts that are tried in full; past it, one record at a time. */
const MAX_WAYS = 256;

/** How far a list's units may be from the exact ones: the rounding of the last place it prints, and never a hundredth of a share. */
export function listRounding(units: number): number {
  const places = /\.(\d+)$/.exec(units.toFixed(10).replace(/0+$/, ''))?.[1]?.length ?? 0;
  return Math.min(0.005, Math.max(1e-6, 0.5 / 10 ** places));
}

const day = (d: ISODate) => formatDate(d, { year: true });
const count = (n: number) => String(Math.round(n * 1e4) / 1e4);

export class AccountRecords {
  private readonly covered = new Map<string, Interval[]>();
  private readonly lists = new Map<string, Listed[]>();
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
    return this.store.cgtAdjustments.filter((x) => x.kind !== 'prior_loss' && this.r.shares.ofRecord(x).key === key);
  }

  /** What an account's trades, and the records of yours that are its own, make of the units of a share it holds: your share of them. */
  private steps(a: Account, key: string, given: readonly CgtAdjustment[]): Step[] {
    const mine = (u: Units) => shareOfUnits(u, shareOf(a));
    return [
      ...(this.r.histories.get(key)?.splits ?? []).map((x) => ({ date: x.date, at: 0, next: (u: Units) => (u * x.to) / x.from })),
      ...(this.r.moves.get(a.id)?.get(key) ?? []).map((x) => ({ date: x.date, at: 3, next: (u: Units) => u + mine(x.units) })),
      ...given.flatMap((x): Step[] => {
        if (x.kind === 'opening_pool') return [{ date: x.asOf, at: x.whole ? 1 : 2, next: (u) => (x.whole ? toUnits(x.units) : u + toUnits(x.units)) }];
        if (x.kind === 'manual_disposal') return [{ date: x.date, at: 3, next: (u) => u - toUnits(x.units) }];
        if (x.kind !== 'account_transfer') return [];
        return [...(x.fromAccountId === a.id ? [{ date: x.date, at: 3, next: (u: Units) => u - toUnits(x.units) }] : []), ...(x.toAccountId === a.id ? [{ date: x.date, at: 3, next: (u: Units) => u + toUnits(x.units) }] : [])];
      }),
    ].sort((x, y) => x.date.localeCompare(y.date) || x.at - y.at);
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
          // With no code, under a name no trade gives, in just the units due: that is it.
          const as = due > 0 ? [...l.unnamed].find(([k, u]) => !beside.has(k) && !l.taken.has(k) && Math.abs(u - due) <= listRounding(u)) : undefined;
          return as ? { units: as[1], as: as[0] } : { units: 0 };
        },
      })),
      ...[...said].map(([date, units]) => ({ date, held: (): Said => ({ units }) })),
    ].sort((x, y) => x.date.localeCompare(y.date));
  }

  /**
   * An account's lists of a share in turn, each against the trades since the one before. `fresh`: a day from which
   * what it holds is known only in all, so the first list after says what there was, and is no change by itself.
   */
  private changes(a: Account, key: string, given: readonly CgtAdjustment[], fresh?: ISODate): Walk {
    const steps = this.steps(a, key, given).filter((s) => !fresh || s.date >= fresh);
    const share = shareOf(a);
    // The days come in turn, so each step is taken once.
    let [units, taken]: [Units, number] = [0n, 0];
    const due = (until: ISODate) => {
      for (; taken < steps.length && steps[taken]!.date <= until; taken++) units = steps[taken]!.next(units);
      return fromUnits(units);
    };
    /** The first day there was any: a sale is of shares that were there. */
    const first = steps.find((s) => s.at > 0)?.date;
    const splits = this.r.histories.get(key)?.splits ?? [];
    const walk: Walk = { changes: [], taken: [] };
    let [apart, from, last] = [0, undefined as ISODate | undefined, undefined as Change['before']];
    // How exact `apart` is: a list it came from may have been rounded.
    let loose = 0;
    for (const p of this.points(a, key, given)) {
      if (fresh && p.date < fresh) continue;
      for (const s of splits) if (last && s.date > last.date && s.date <= p.date) apart *= Number(s.to) / Number(s.from);
      // At the end of its day, or the start: a list may be from before a trade of its own day.
      const [start, end] = [due(addDays(p.date, -1)), due(p.date)];
      const said = p.held((end + apart) / share);
      if (!said) continue;
      if (said.as && p.list) walk.taken.push({ list: p.list, as: said.as });
      const held = said.units * share;
      const near = (n: number) => Math.abs(n) <= listRounding(said.units) + loose;
      if (fresh && !walk.base) {
        walk.base = { date: p.date, units: held - end };
        [apart, from, loose] = [held - end, addDays(p.date, 1), listRounding(said.units)];
      } else if (near(held - end - apart)) from = addDays(p.date, 1);
      else if (near(held - start - apart)) from = p.date;
      else {
        const change = held - end - apart;
        const since = from ?? (change < 0 ? first : undefined);
        walk.changes.push({ account: a, ...(since ? { from: since } : {}), to: p.date, change, held: said.units, traded: end / share, ...(last && !near(apart) ? { before: last } : {}) });
        [apart, from, loose] = [held - end, addDays(p.date, 1), listRounding(said.units)];
      }
      last = { date: p.date, held: said.units, traded: end / share };
    }
    return walk;
  }

  /**
   * A holding or a sale you gave says no account. It is taken to be of the one whose lists it explains best; a sale
   * with a cost of its own may be of none here, when none of them shows it.
   */
  private explained(key: string, accounts: readonly Account[]): { changes: Change[]; total?: { from: ISODate; to: ISODate; apart: number } } {
    const given = this.given(key);
    const loose = given.filter((x) => (x.kind === 'opening_pool' && !x.whole) || x.kind === 'manual_disposal');
    const whole = given.flatMap((x) => (x.kind === 'opening_pool' && x.whole ? [x] : [])).sort((x, y) => y.asOf.localeCompare(x.asOf))[0];
    const fixed = given.filter((x) => !loose.includes(x) && !(x.kind === 'opening_pool' && accounts.length > 1));
    const fresh = whole && accounts.length > 1 ? whole.asOf : undefined;
    const seen = new Map<string, Walk>();
    const walk = (a: Account, own: readonly CgtAdjustment[]) => {
      const id = `${a.id}|${own.map((x) => x.id).join()}`;
      return seen.get(id) ?? seen.set(id, this.changes(a, key, [...fixed, ...own], fresh)).get(id)!;
    };
    /** Where each goes: an account, or -1 for none. */
    const walks = (where: readonly number[]) => accounts.map((a, i) => walk(a, loose.filter((_, k) => where[k] === i)));
    const cost = (where: readonly number[]) => walks(where).reduce((s, w) => s + w.changes.reduce((x, c) => x + Math.abs(c.change), 0), 0);
    const options = (x: CgtAdjustment) => [...accounts.keys(), ...(x.kind === 'manual_disposal' && x.allowableCostGbp !== undefined ? [-1] : [])];
    let best: number[] = loose.map(() => 0);
    if (loose.reduce((n, x) => n * options(x).length, 1) <= MAX_WAYS) {
      const ways = loose.reduce<number[][]>((all, x) => all.flatMap((w) => options(x).map((o) => [...w, o])), [[]]);
      best = ways.map((w) => ({ w, cost: cost(w) })).reduce((x, y) => (y.cost < x.cost - 1e-6 ? y : x)).w;
    } else {
      for (const [k, x] of loose.entries()) best = options(x).map((o) => best.map((b, i) => (i === k ? o : b))).map((w) => ({ w, cost: cost(w) })).reduce((p, q) => (q.cost < p.cost - 1e-6 ? q : p)).w;
    }
    const found = walks(best);
    // One holding with no code is one share of yours, not every one short of its units.
    for (const t of found.flatMap((w) => w.taken)) t.list.taken.add(t.as);
    // What you said was the whole holding, against what every account's next list shows of it.
    const bases = found.map((w) => w.base);
    const apart = whole && fresh && bases.every((b) => b !== undefined) ? bases.reduce((s, b) => s + b.units, 0) - whole.units : 0;
    return { changes: found.flatMap((w) => w.changes), ...(Math.abs(apart) > 0.005 * accounts.length ? { total: { from: whole!.asOf, to: bases.map((b) => b!.date).sort().at(-1)!, apart } } : {}) };
  }

  /** Everything the lists show that the trades do not explain. */
  gaps(): HoldingGap[] {
    const keys = new Map<string, Account[]>();
    for (const a of this.accounts) {
      const own = new Set([...(this.r.moves.get(a.id)?.keys() ?? []), ...(this.lists.get(a.id) ?? []).flatMap((l) => [...l.units.keys()]), ...this.store.cgtAdjustments.flatMap((x) => ((x.kind === 'account_transfer' && [x.fromAccountId, x.toAccountId].includes(a.id)) || (x.kind === 'confirmed_holding' && x.accountId === a.id) ? [this.r.shares.ofRecord(x).key] : []))]);
      for (const key of own) keys.set(key, [...(keys.get(key) ?? []), a]);
    }
    // Those your records name first: a holding with no code can be one of them before it is a share of its own.
    const inTurn = [...keys].sort(([x], [y]) => Number(this.known.has(y)) - Number(this.known.has(x)));
    return inTurn.flatMap(([key, accounts]) => {
      const name = this.r.shares.name(key);
      const { changes, total } = this.explained(key, accounts);
      const left = [...changes];
      const out: HoldingGap[] = [];
      const days = ({ from, to }: Days): Days => ({ ...(from ? { from } : {}), to });
      // Fewer at one account and as many more at another, about when they could have moved: yours to say.
      for (const down of changes.filter((c) => c.change < 0)) {
        const up = left.find((c) => c.change > 0 && c.account.id !== down.account.id && Math.abs(c.change + down.change) <= 0.01 && (c.from ?? '') <= addDays(down.to, MOVE_DAYS) && c.to >= (down.from ?? ''));
        if (!up) continue;
        for (const c of [up, down]) left.splice(left.indexOf(c), 1);
        out.push({ key, sold: days(down), bought: days(up), problem: { code: 'possible-move', effect: 'check', text: `${count(-down.change)} of ${name} left ${down.account.name} by ${day(down.to)}, and as many came to ${up.account.name} by ${day(up.to)}, with nothing recorded of either. If you moved them, add the move: nothing was sold. If you sold them at one and bought them at the other, both are missing, and the gain with them.` } });
      }
      for (const c of left) out.push({ key, [c.change < 0 ? 'sold' : 'bought']: days(c), problem: changeProblem(c, name) });
      if (total) out.push({ key, [total.apart < 0 ? 'sold' : 'bought']: { from: total.from, to: total.to }, problem: { code: total.apart < 0 ? 'missing-disposal' : 'units-mismatch', effect: 'check', text: `You gave the whole holding of ${name} on ${day(total.from)}, and your accounts’ next lists come to ${count(Math.abs(total.apart))} ${total.apart < 0 ? 'fewer' : 'more'}: check it, or add what is missing.` } });
      return out;
    });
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

function changeProblem(c: Change, name: string): CgtProblem {
  const said = c.before
    ? `${c.account.name}’s holdings show ${c.before.held ? count(c.before.held) : 'none'} of ${name} on ${day(c.before.date)} and ${c.held ? count(c.held) : 'none'} on ${day(c.to)}, and your trades between them come to ${count(c.traded - c.before.traded)}`
    : `Your trades on ${c.account.name} come to ${count(c.traded)} of ${name}, but its holdings on ${day(c.to)} show ${c.held ? count(c.held) : 'none'}`;
  const settle = `If that list was not all it held, confirm what it held that day.`;
  return c.change < 0
    ? { code: 'missing-disposal', effect: 'check', text: `${said}: a sale of it, or a move out, is missing from your records${c.from && diffDays(c.from, c.to) > 0 ? ` (${formatSpan(c.from, c.to)})` : ''}, so its gain or loss is in no figure here. Import those statements, or add the sale or the move. ${settle}` }
    : { code: 'units-mismatch', effect: 'check', text: `${said}: a purchase, a move in or a split is missing from your records, so what the rest cost may be wrong, and a share bought within ${THIRTY_DAYS} days of a sale is matched with it. Import those statements, or add the move, or what you held before your records start. ${settle}` };
}
