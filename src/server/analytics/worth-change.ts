// Why the total changed between two days (docs/FORMULAS.md §9, "Why the total changed"): the estate's
// change told apart into parts that add up to it to the penny.
//
// It is worked out account by account, from the same balances the estate is (`balanceOn`), and every
// penny an account moved by goes to one part: the rows that moved it, what its investments and exchange
// rates did, and days it was not in the total. A balance that stepped with no row to say why is
// `unexplained`, with the two balances it is between: never folded into another part.

import { ACCOUNT_TYPE_META, balanceModeOf } from '../../shared/accounts';
import type { WorthChangeItem, WorthChangePart, WorthChangePartId, WorthChangeReason, WorthChangeResponse, WorthChangeRow } from '../../shared/api';
import { CategoryIndex } from '../../shared/categories';
import { movesDirectorLoan } from '../../shared/company';
import { addDays, addYears, diffDays, startOfMonth, type ISODate } from '../../shared/dates';
import { cleanPayee } from '../../shared/merchants';
import { fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor, shareOf } from '../../shared/ownership';
import type { Account, Transaction } from '../../shared/schema';
import { taxYearOf } from '../../shared/uk';
import { liveFor, type LiveOverrides } from '../feeds/live';
import type { Store } from '../store';
import { attributeGain } from './attribution';
import type { BalanceEngine, BalancePoint, BalanceStep } from './balances';
import { categoryLines, classifyFlow } from './cashflow';
import { estateKnownOn, estateOn, includedAccounts } from './estate';
import { atRate, fxBookOf, myRowParts } from './fx';

/** Money into your accounts from outside that is neither income nor your own: an employer's pension payment, tax relief, a LISA bonus. */
export const FROM_OUTSIDE: ReadonlySet<string> = new Set(['employer-contribution', 'tax-relief', 'government-bonus']);

/** The two sides of a transfer are at most this many days apart when nothing links them. */
const SIDES_APART_DAYS = 10;
/** A row beside one the same, at most this many days away, may be a copy of it. */
const COPY_DAYS = 3;
/** Rows listed for an item, the largest first; the rest are on the Transactions page. */
const ROWS_LISTED = 5;

export const WORTH_CHANGE_LABELS: Record<WorthChangePartId, string> = {
  saved: 'Left over',
  fromOutside: 'Paid in from outside',
  transfers: 'Transfers that don’t cancel out',
  market: 'Investments and other values',
  currency: 'Exchange rates',
  interest: 'Interest added to loans',
  coverage: 'Accounts joining or leaving the total',
  unexplained: 'Not explained',
};
const ORDER = Object.keys(WORTH_CHANGE_LABELS) as WorthChangePartId[];

/** The periods the Overview gives a change for, and this month: `since` is the day whose close it starts from. */
export function changePeriods(now: ISODate): { id: '30d' | 'month' | 'tax-year' | '1y'; label: string; since: ISODate }[] {
  const ty = taxYearOf(now);
  return [
    { id: '30d', label: 'Past 30 days', since: addDays(now, -30) },
    { id: 'month', label: 'This month', since: addDays(startOfMonth(now), -1) },
    { id: 'tax-year', label: `Since ${ty.label} began`, since: ty.start },
    { id: '1y', label: 'Past year', since: addYears(now, -1) },
  ];
}

/** Rows that name another of your accounts as their other side, by that account. */
export function rowsNaming(store: Pick<Store, 'transactions'>): Map<string, Transaction[]> {
  const out = new Map<string, Transaction[]>();
  for (const t of store.transactions()) if (t.counterpartyAccountId && t.counterpartyAccountId !== t.accountId) (out.get(t.counterpartyAccountId) ?? out.set(t.counterpartyAccountId, []).get(t.counterpartyAccountId)!).push(t);
  return out;
}

/**
 * What your other accounts sent an account, by their rows naming it (`naming`), on days after `after`
 * up to `to`: a transfer, not income or spending, with no row of its own for it here (linked, or the
 * same amount within 10 days). An account valued from screenshots has it in its value alone.
 */
export function unrecordedArrivals(store: Store, cats: CategoryIndex, account: Account, own: readonly { id: string; date: ISODate; amount: number }[], naming: readonly Transaction[], after: ISODate, to: ISODate): Transaction[] {
  const between = naming.filter((t) => t.date > after && t.date <= to);
  if (!between.length) return [];
  const rows = store.transactions(account.id);
  const groupOf = new Map(rows.map((t) => [t.id, t.transferGroup]));
  const groups = new Set(rows.flatMap((t) => (t.transferGroup ? [t.transferGroup] : [])));
  const unlinked = own.filter((f) => !groupOf.get(f.id));
  return between.filter(
    (t) =>
      !(t.transferGroup && groups.has(t.transferGroup)) &&
      classifyFlow(t, cats, store.account(t.accountId), store) === 'excluded' &&
      !unlinked.some((f) => toMinor(f.amount) === -toMinor(t.amount) && Math.abs(diffDays(f.date, t.date)) <= SIDES_APART_DAYS),
  );
}

/** One side of a move between accounts, as it moved the total. */
interface Leg {
  /** What its two sides share: the transfer's group, else the row itself. */
  key: string;
  accountId: string;
  t: Transaction;
  minor: number;
}

interface Item extends Omit<WorthChangeItem, 'amount' | 'rows' | 'count'> {
  minor: number;
  rows?: WorthChangeRow[];
}

const rowOf = (t: Transaction, accountId: string, minor: number): WorthChangeRow => ({ id: t.id, accountId, date: t.date, payee: t.payee ?? cleanPayee(t.description), amount: fromMinor(minor) });
const sum = <T>(list: readonly T[], of: (x: T) => number): number => list.reduce((s, x) => s + of(x), 0);

/**
 * Steps less each that the next one takes back to the penny: a balance seen before the day's rows had
 * posted is out by them, and right again at the next. Nothing is missing there.
 */
function settled(steps: readonly BalanceStep[]): BalanceStep[] {
  const out: BalanceStep[] = [];
  for (const s of steps) {
    const last = out.at(-1);
    if (last && last.to === s.from && last.minor === -s.minor && !last.interest && !s.interest) out.pop();
    else out.push(s);
  }
  return out;
}

class Bridge {
  private readonly cats: CategoryIndex;
  private readonly naming: Map<string, Transaction[]>;
  private readonly items = new Map<WorthChangePartId, Item[]>(ORDER.map((id) => [id, []]));
  private readonly legs: Leg[] = [];
  private income = 0;
  private spending = 0;

  constructor(
    private readonly store: Store,
    private readonly engine: BalanceEngine,
    private readonly since: ISODate,
    private readonly to: ISODate,
    private readonly live: LiveOverrides,
  ) {
    this.cats = new CategoryIndex(store.categories);
    this.naming = rowsNaming(store);
  }

  private add(part: WorthChangePartId, reason: WorthChangeReason, a: Account | undefined, minor: number, extra: Partial<Item> = {}): void {
    this.items.get(part)!.push({ reason, ...(a ? { accountId: a.id } : {}), name: a?.name ?? 'Everything together', minor, ...extra });
  }

  run(): Pick<WorthChangeResponse, 'start' | 'end' | 'change' | 'income' | 'spending' | 'complete' | 'estimated' | 'parts'> {
    const { store, engine, since, to } = this;
    const start = estateOn(store, engine, since);
    const end = estateOn(store, engine, to, this.live);
    const change = toMinor(end.total) - toMinor(start.total);
    for (const a of includedAccounts(store)) this.account(a);
    this.transfers();
    // Each account's pence add up by construction. Were they ever not to, it is said, not hidden.
    const rest = change - sum([...this.items.values()].flat(), (i) => i.minor);
    if (rest) this.add('unexplained', 'other', undefined, rest);
    return {
      start: start.total,
      end: end.total,
      change: fromMinor(change),
      income: fromMinor(this.income),
      spending: fromMinor(this.spending),
      complete: estateKnownOn(store, engine, since) && estateKnownOn(store, engine, to),
      estimated: start.estimated || end.estimated,
      parts: ORDER.map((id) => this.part(id)),
    };
  }

  private part(id: WorthChangePartId): WorthChangePart {
    const items = this.items.get(id)!;
    return {
      id,
      label: WORTH_CHANGE_LABELS[id],
      amount: fromMinor(sum(items, (i) => i.minor)),
      ...(items.some((i) => i.estimated) ? { estimated: true as const } : {}),
      items: [...items]
        .sort((a, b) => Math.abs(b.minor) - Math.abs(a.minor) || a.name.localeCompare(b.name))
        .map(({ minor, rows, ...i }) => ({
          ...i,
          amount: fromMinor(minor),
          ...(rows ? { count: rows.length, rows: [...rows].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || b.date.localeCompare(a.date)).slice(0, ROWS_LISTED) } : {}),
        })),
    };
  }

  /** One account's change in pounds, every penny of it in a part. */
  private account(a: Account): void {
    const { engine, since, to } = this;
    const live = liveFor(this.live, a.id);
    const book = fxBookOf(this.store);
    const share = (minor: number) => applyShareMinor(minor, a);
    const rate = (day: ISODate) => book.rateOn(a.currency, day)!.rate;
    const first = engine.firstDataDate(a.id);
    if (!first || first > to) {
      // Known on neither day. With no data at all it is only ever worth something live.
      if (live) this.add('coverage', 'data-starts', a, share(toMinor(live.value)), { to });
      else if (first && !(a.openedOn && a.openedOn > to)) this.add('coverage', 'no-data', a, 0, { to: first });
      return;
    }
    if (a.closedOn && (a.closedOn < since || a.closedOn < first)) return;
    const last = a.closedOn && a.closedOn < to ? a.closedOn : to;
    // An account with data from part-way through starts from what it held before that day's rows.
    const joins = first > since;
    const day = joins ? first : since;
    const s = engine.balanceOn(a.id, day)!;
    const e: BalancePoint = live ? { value: live.value, gbp: null, estimated: false } : engine.balanceOn(a.id, last)!;
    if (!book.has(a.currency)) {
      if (s.value !== 0 || e.value !== 0) this.add('coverage', 'no-rate', a, 0, { noRate: a.currency });
      return;
    }
    const after = joins ? addDays(first, -1) : since;
    const counted = engine.countedRows(a.id, after, last);
    const opening = { minor: toMinor(s.value) - (joins ? sum(counted.filter((r) => r.on === first), (r) => toMinor(r.t.amount)) : 0), rate: rate(day) };
    const closing = { minor: toMinor(e.value), rate: rate(last) };
    const pounds = (x: { minor: number; rate: number }) => share(atRate(x.minor, x.rate));
    if (a.closedOn && a.closedOn < to && closing.minor) this.add('coverage', 'closed', a, -pounds(closing), { to: a.closedOn, ...this.carriedOn(a) });

    // What its rows moved it by, each at its own day's rate.
    const moved = this.rows(a, counted.map((r) => r.t));
    let rest = pounds(closing) - pounds(opening) - moved;
    const flows = counted.map((r) => ({ minor: toMinor(r.t.amount), rate: rate(r.t.date) }));

    if (joins && opening.minor) {
      // Opened with money another account of yours sent it, to the penny, and no row of its own to say so.
      const sent = this.arrivals(a, a.openedOn ? addDays(a.openedOn, -1) : addDays(first, -SIDES_APART_DAYS), first);
      if (sent.length && -sum(sent, (t) => toMinor(t.amount)) === opening.minor && a.currency === 'GBP') this.arrived(a, sent, pounds(opening));
      else this.add('coverage', a.openedOn && a.openedOn > since ? 'opened' : 'data-starts', a, pounds(opening), { to: first, ...this.carriesOn(a) });
    }

    if (balanceModeOf(a) !== 'market') {
      const steps = engine.steps(a.id, after, last).filter((x) => !joins || x.to > first);
      if (live) {
        const recorded = toMinor(engine.balanceOn(a.id, last)!.value);
        if (closing.minor !== recorded) steps.push({ from: last, to: last, minor: closing.minor - recorded, interest: 0 });
      }
      for (const step of settled(steps)) {
        const minor = pounds({ minor: step.minor, rate: rate(step.to) });
        rest -= minor;
        flows.push({ minor: step.minor, rate: rate(step.to) });
        this.step(a, step, minor);
      }
      if (!rest) return;
      const oneRate = [opening, closing, ...flows].every((x) => x.rate === closing.rate);
      // At one rate, only halves of pennies are left: of a joint account's share, or of each row's pounds.
      if (oneRate) this.add('unexplained', 'rounding', a, rest);
      else this.add('currency', 'rates', a, rest);
      return;
    }

    const gain = attributeGain(opening, closing, flows);
    let market = gain.currency ? share(gain.underlying) : rest;
    if (gain.currency) this.add('currency', 'rates', a, rest - market, s.estimated || e.estimated ? { estimated: true } : {});
    // Sent by your other accounts with no row here: the value moved by it, and it is no growth. A value
    // holds what came by the day it is for (its valuation's); one worked out between two, by its own day.
    const holds = (p: BalancePoint, on: ISODate) => (p.basis && p.basis.to === undefined ? p.basis.date : on);
    const sent = this.arrivals(a, holds(s, day), live ? to : holds(e, last));
    if (sent.length) market -= this.arrived(a, sent);
    const quiet = !joins && !live && e.basis?.date !== undefined && e.basis.to === undefined && !e.basis.prices && e.basis.date <= day;
    if (!market && !(quiet && closing.minor)) return;
    const how: [WorthChangeReason, Partial<Item>] = live
      ? ['live', { to }]
      : quiet
        ? ['not-valued', { from: e.basis!.date }]
        : e.basis?.prices || s.basis?.prices
          ? ['prices', {}]
          : e.basis?.to !== undefined || s.basis?.to !== undefined
            ? ['between-valuations', { from: s.basis?.date ?? day, to: e.basis?.to ?? e.basis?.date ?? last }]
            : s.basis?.after || e.basis?.after
              ? ['before-valuation', { to: (e.basis?.after ? e.basis : s.basis)!.date }]
              : ['valued', { ...(s.basis ? { from: s.basis.date } : {}), ...(e.basis ? { to: e.basis.date } : {}) }];
    this.add('market', how[0], a, market, { ...how[1], ...(s.estimated || e.estimated ? { estimated: true as const } : {}) });
  }

  /** An account's rows, each part of one in the part of the change it belongs to. What they moved the total by. */
  private rows(a: Account, list: readonly Transaction[]): number {
    const { store, cats } = this;
    const market = balanceModeOf(a) === 'market';
    const saved: WorthChangeRow[] = [];
    const outside: WorthChangeRow[] = [];
    let total = 0;
    for (const t of list) {
      const lines = market ? [t] : categoryLines(t, store);
      const minors = myRowParts(store, t, lines)!;
      let left = 0;
      let other = 0;
      let across = 0;
      for (const [i, line] of lines.entries()) {
        const minor = minors[i]!;
        total += minor;
        // A director's loan's rows are the other side of yours, worked out: never income or spending again.
        const cls = store.transaction(t.id) ? classifyFlow(line, cats, a, store) : 'excluded';
        if (cls === 'income') this.income += minor;
        else if (cls === 'spending') this.spending -= minor;
        if (cls !== 'excluded') left += minor;
        else if (!t.transferGroup && !movesDirectorLoan(t, store) && FROM_OUTSIDE.has(line.category ?? '')) other += minor;
        else across += minor;
      }
      if (left) saved.push(rowOf(t, a.id, left));
      if (other) outside.push(rowOf(t, a.id, other));
      if (across) this.legs.push({ key: t.transferGroup ?? t.id.replace(/^dlm_/, 'tx_'), accountId: a.id, t, minor: across });
    }
    if (saved.length) this.add('saved', 'rows', a, sum(saved, (r) => toMinor(r.amount)), { rows: saved });
    if (outside.length) this.add('fromOutside', 'rows', a, sum(outside, (r) => toMinor(r.amount)), { rows: outside });
    return total;
  }

  private arrivals(a: Account, after: ISODate, to: ISODate): Transaction[] {
    const own = balanceModeOf(a) === 'market' ? this.engine.flowsOf(a.id) : this.store.transactions(a.id);
    return unrecordedArrivals(this.store, this.cats, a, own, this.naming.get(a.id) ?? [], after, to);
  }

  /** Rows of your other accounts as this one's other side of them; `whole`, what they come to when it is known. */
  private arrived(a: Account, sent: readonly Transaction[], whole?: number): number {
    const book = fxBookOf(this.store);
    let total = 0;
    for (const [i, t] of sent.entries()) {
      const from = this.store.account(t.accountId);
      const rate = from ? book.rateOn(from.currency, t.date)?.rate : undefined;
      if (rate === undefined) continue;
      const minor = whole !== undefined && i === sent.length - 1 ? whole - total : applyShareMinor(-atRate(toMinor(t.amount), rate), a);
      this.legs.push({ key: t.transferGroup ?? t.id, accountId: a.id, t, minor });
      total += minor;
    }
    return total;
  }

  /** A balance that stepped with no row: interest its documents give, money sent to it to the penny, else not explained. */
  private step(a: Account, step: BalanceStep, minor: number): void {
    const sent = a.currency === 'GBP' ? this.arrivals(a, step.from, step.to) : [];
    if (sent.length && -sum(sent, (t) => toMinor(t.amount)) === step.minor) {
      this.arrived(a, sent, minor);
      return;
    }
    const days = { from: step.from, to: step.to };
    const interest = step.interest ? applyShareMinor(atRate(-step.interest, fxBookOf(this.store).rateOn(a.currency, step.to)!.rate), a) : 0;
    if (interest) this.add('interest', 'stated-interest', a, interest, days);
    if (minor === interest) return;
    // A row beside its double, for just what the balance is out by, may have been imported twice.
    const rows = this.engine.countedRows(a.id, step.from, step.to).map((r) => r.t).filter((t) => toMinor(t.amount) === -step.minor);
    const copy = rows.find((t) => this.store.transactions(a.id).some((x) => x.id !== t.id && x.amount === t.amount && Math.abs(diffDays(x.date, t.date)) <= COPY_DAYS));
    const pair = copy ? this.store.transactions(a.id).filter((x) => x.amount === copy.amount && Math.abs(diffDays(x.date, copy.date)) <= COPY_DAYS) : [];
    this.add('unexplained', pair.length ? 'possible-copy' : 'balance-step', a, minor - interest, { ...days, ...(pair.length ? { rows: pair.map((t) => rowOf(t, a.id, myRowParts(this.store, t, [t])![0]!)) } : {}) });
  }

  /** The account that carries on from a closed one, and the one an account carries on from. */
  private carriedOn(a: Account): Partial<Item> {
    const next = this.store.accounts.find((n) => n.continues?.accountId === a.id);
    return next ? { other: { accountId: next.id, name: next.name } } : {};
  }
  private carriesOn(a: Account): Partial<Item> {
    const old = a.continues ? this.store.account(a.continues.accountId) : undefined;
    return old ? { other: { accountId: old.id, name: old.name } } : {};
  }

  /** The moves between accounts whose sides here do not come to nothing, each with why. */
  private transfers(): void {
    const byKey = new Map<string, Leg[]>();
    for (const l of this.legs) (byKey.get(l.key) ?? byKey.set(l.key, []).get(l.key)!).push(l);
    // Two sides nothing links: one names the other's account, for the same amount, within 10 days. A row
    // marked as money with your company has its other side on a director's loan (its books' own row there).
    const loan = (id: string) => ACCOUNT_TYPE_META[this.store.account(id)!.type].derived;
    const names = (l: Leg, x: Leg) => (l.t.counterpartyAccountId ? x.accountId === l.t.counterpartyAccountId : movesDirectorLoan(l.t, this.store) && loan(x.accountId));
    const alone = [...byKey.values()].filter((g) => g.length === 1 && !g[0]!.t.transferGroup).map((g) => g[0]!);
    const taken = new Set<Leg>();
    for (const l of alone) {
      if (taken.has(l)) continue;
      const pair = alone
        .filter((x) => x !== l && !taken.has(x) && names(l, x) && toMinor(x.t.amount) === -toMinor(l.t.amount) && Math.abs(diffDays(x.t.date, l.t.date)) <= SIDES_APART_DAYS)
        .sort((x, y) => Math.abs(diffDays(x.t.date, l.t.date)) - Math.abs(diffDays(y.t.date, l.t.date)))[0];
      if (!pair) continue;
      taken.add(l).add(pair);
      byKey.get(l.key)!.push(pair);
      byKey.delete(pair.key);
    }
    const groups = new Map<string, Transaction[]>();
    for (const t of this.store.transactions()) if (t.transferGroup && byKey.has(t.transferGroup)) (groups.get(t.transferGroup) ?? groups.set(t.transferGroup, []).get(t.transferGroup)!).push(t);
    // The same thing said of the same two accounts is one line.
    const said = new Map<string, Item & { accountId: string }>();
    for (const [key, legs] of byKey) {
      const net = sum(legs, (l) => l.minor);
      if (!net) continue;
      const l = legs[0]!;
      const why = this.oneSided(legs, groups.get(key) ?? []);
      const id = [why.reason, l.accountId, why.other?.accountId ?? why.other?.name ?? ''].join('|');
      const item = said.get(id) ?? said.set(id, { ...why, accountId: l.accountId, name: this.store.account(l.accountId)!.name, minor: 0, rows: [] }).get(id)!;
      item.minor += net;
      item.rows!.push(rowOf(l.t, l.t.accountId, net));
    }
    this.items.get('transfers')!.push(...said.values());
  }

  private oneSided(legs: readonly Leg[], group: readonly Transaction[]): { reason: WorthChangeReason; other?: { accountId?: string; name: string } } {
    const { store } = this;
    const l = legs[0]!;
    const named = (id: string) => ({ accountId: id, name: store.account(id)?.name ?? id });
    if (legs.length > 1) {
      const [a, b] = [store.account(l.accountId)!, store.account(legs[1]!.accountId)!];
      return { reason: a.currency !== b.currency || a.currency !== 'GBP' ? 'rates-differ' : shareOf(a) !== shareOf(b) ? 'shares-differ' : 'amounts-differ', other: named(b.id) };
    }
    const far = group.find((t) => t.id !== l.t.id) ?? (l.t.counterpartyAccountId ? store.transactions(l.t.counterpartyAccountId).find((t) => !t.transferGroup && toMinor(t.amount) === -toMinor(l.t.amount) && Math.abs(diffDays(t.date, l.t.date)) <= SIDES_APART_DAYS) : undefined);
    const otherId = far?.accountId ?? (l.t.accountId !== l.accountId ? l.t.accountId : l.t.counterpartyAccountId);
    const other = otherId ? store.account(otherId) : undefined;
    if (!other) {
      const company = l.t.company ? store.company(l.t.company.id)?.name : undefined;
      return { reason: 'other-side-missing', other: { name: company ?? l.t.payee ?? cleanPayee(l.t.description) } };
    }
    if (!other.includeInNetWorth || !fxBookOf(store).has(other.currency)) return { reason: 'other-side-not-counted', other: named(other.id) };
    const day = far?.date ?? (l.t.accountId !== l.accountId ? l.t.date : undefined);
    if (day !== undefined && day > this.to) return { reason: 'other-side-later', other: named(other.id) };
    if (day !== undefined && day <= this.since) return { reason: 'other-side-earlier', other: named(other.id) };
    // Named, with no row there: a valued account whose last valuation is from before it does not hold it yet.
    const basis = balanceModeOf(other) === 'market' ? this.engine.balanceOn(other.id, this.to)?.basis : undefined;
    return { reason: basis && basis.date < l.t.date ? 'other-side-not-in-value' : 'other-side-missing', other: named(other.id) };
  }
}

/** Why the total changed from the close of `since` to the close of `to` (today, with `live` readings standing for it). */
export function worthChange(store: Store, engine: BalanceEngine, since: ISODate, to: ISODate, live?: LiveOverrides): Omit<WorthChangeResponse, 'period' | 'periods'> {
  return { since, to, ...new Bridge(store, engine, since, to, live).run() };
}
