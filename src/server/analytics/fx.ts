// Amounts in pounds. An account keeps its rows in its own currency, so a figure that adds up more than
// one account's rows adds up their value in pounds: each row at its currency's rate for its own day
// (docs/FORMULAS.md §2, "Exchange rates"). The rates are the published ones recorded as research
// (`fx.rates`), else the one rate in Settings, whatever the day. A card payment abroad from an account in
// pounds is already in pounds (`amount`), whatever its `original` says, and is left as it is.
//
// Two families: `rowGbp`, `sumGbp`, `figureGbp`… give the whole amount; `myRowGbp`, `mySumGbp`,
// `myFigureGbp`… give your share of it on a joint account (shared/ownership.ts). They are the same on an
// account that is all yours. Figures about you (spending, the tax on interest) take the second; what
// matches a payment, or is yours whoever's account it passed through (pay, a pension contribution), the first.

import { diffDays, minDate, today, type ISODate } from '../../shared/dates';
import { fromMinor, mulDivRound, toMinor } from '../../shared/money';
import type { NotCounted, WithNotCounted } from '../../shared/not-counted';
import { applyShareMinor, isJoint } from '../../shared/ownership';
import type { Account, Figure, Research, Settings } from '../../shared/schema';
import { parseTaxYear } from '../../shared/uk';
import { statementAccountOf, type ProviderSource } from './statement-account';

/** Pounds for one unit of a currency by Settings alone: 1 for GBP, its rate there for another, null with none. */
export function fxRate(currency: string, settings: Pick<Settings, 'fx'>): number | null {
  if (currency === 'GBP') return 1;
  return settings.fx[currency] ?? null;
}

/** Integer minor units at a rate, to the nearest penny, half away from zero as `toMinor` rounds (so a refund is the payment's mirror). */
export function atRate(minor: number, rate: number): number {
  if (rate === 1) return minor;
  const v = Math.round(Math.abs(minor) * rate + 1e-7);
  return minor < 0 && v !== 0 ? -v : v;
}

type Rates = Pick<Settings, 'fx'>;

/** What the rates come from: a store, or a store as a proposal would leave it. */
export interface RateStore {
  settings: Rates;
  research?: readonly Research[] | undefined;
}

/** The rules, named. */
export const FX_RULES = {
  /** A published rate stands for this many days after its own: weekends, holidays, and a series of monthly rates. Longer, and it is not that day's rate. */
  carryDays: 31,
} as const;

export interface RateOnDay {
  /** Pounds for one unit. */
  rate: number;
  /**
   * `gbp`: already pounds. `dated`: published for the day, or for one at most 31 days before it.
   * `fallback`: not known for the day; the rate in Settings, or (with `rateDate`) the nearest
   * published one there is.
   */
  source: 'gbp' | 'dated' | 'fallback';
  /** The day the published rate is for. */
  rateDate?: ISODate;
}

/**
 * Every currency's rates by day (docs/FORMULAS.md §2, "Exchange rates"): published ones, the one you gave
 * winning on a day two give, else the record as of the later day, and Settings' one rate for a day none covers.
 *
 * A day a published rate covers never reads Settings, so its figures are the same whatever you type there
 * today. A day long after the last one does: an old record says nothing of today. A day before the first
 * published one takes that first one, said as a fallback with its date: it is nearer to the day than
 * today's rate is, and does not move.
 */
export class FxBook {
  private readonly series = new Map<string, { date: ISODate; rate: number }[]>();

  constructor(private readonly store: RateStore) {
    const byBase = new Map<string, Map<ISODate, number>>();
    // As of a later day wins, whenever it was written: a late backfill of old rates does not replace newer ones. One
    // you gave wins over any other, as your records do everywhere.
    const yours = (r: Research) => Number(r.provenance.setBy === 'owner');
    const records = (store.research ?? []).flatMap((r) => (r.kind === 'fx.rates' ? [r] : [])).sort((a, b) => yours(a) - yours(b) || a.asOf.localeCompare(b.asOf) || a.createdAt.localeCompare(b.createdAt));
    for (const r of records) {
      const days = byBase.get(r.data.base) ?? byBase.set(r.data.base, new Map()).get(r.data.base)!;
      for (const p of r.data.points) days.set(p.date, p.rate);
    }
    for (const [base, days] of byBase) this.series.set(base, [...days].map(([date, rate]) => ({ date, rate })).sort((a, b) => a.date.localeCompare(b.date)));
  }

  /** Whether a currency can be turned into pounds at all: the same answer on every day. */
  has(currency: string): boolean {
    return currency === 'GBP' || this.series.has(currency) || fxRate(currency, this.store.settings) !== null;
  }

  /** The first and last days with a published rate. */
  span(currency: string): { from: ISODate; to: ISODate } | undefined {
    const s = this.series.get(currency);
    return s ? { from: s[0]!.date, to: s.at(-1)!.date } : undefined;
  }

  /** The rate on a day; null when the currency has none at all. */
  rateOn(currency: string, date: ISODate): RateOnDay | null {
    if (currency === 'GBP') return { rate: 1, source: 'gbp' };
    const s = this.series.get(currency);
    const inSettings = fxRate(currency, this.store.settings);
    if (!s) return inSettings === null ? null : { rate: inSettings, source: 'fallback' };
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
    const p = s[Math.max(0, found)]!;
    if (found >= 0 && diffDays(p.date, date) <= FX_RULES.carryDays) return { rate: p.rate, source: 'dated', rateDate: p.date };
    // Nothing published stands for the day. Long after one: the rate in Settings, else that old one.
    if (found >= 0 && inSettings !== null) return { rate: inSettings, source: 'fallback' };
    return { rate: p.rate, source: 'fallback', rateDate: p.date };
  }
}

const books = new WeakMap<object, { research: readonly Research[] | undefined; count: number; settings: Rates; book: FxBook }>();

/** A store's rates, worked out once until its research or settings change. */
export function fxBookOf(store: RateStore): FxBook {
  const hit = books.get(store);
  const { research, settings } = store;
  if (hit && hit.research === research && hit.count === (research?.length ?? 0) && hit.settings === settings) return hit.book;
  const book = new FxBook(store);
  books.set(store, { research, count: research?.length ?? 0, settings, book });
  return book;
}

/** Where a conversion takes its rates: a book of them, a store, or Settings' alone. */
export type RateSource = FxBook | RateStore | Rates;

/** Pounds for one unit on a day (today with none), or null with no rate. */
function rateFor(currency: string, from: RateSource, date: ISODate | undefined): number | null {
  if (currency === 'GBP') return 1;
  if (!(from instanceof FxBook) && !('settings' in from)) return fxRate(currency, from);
  return (from instanceof FxBook ? from : fxBookOf(from)).rateOn(currency, date ?? today())?.rate ?? null;
}

/** What an amount is in: the account that holds the row, or the figure itself. */
export type InCurrency = Pick<Account, 'currency'>;

/**
 * A row's whole amount in integer pence, from its account's currency at the rate for its day. Null when
 * there is no rate for it: the row then counts for nothing in a figure in pounds, as its account's
 * balance counts for nothing in net worth, rather than as if it were pounds.
 */
export function gbpMinor(row: { amount: number; date?: ISODate | undefined }, account: InCurrency | undefined, from: RateSource): number | null {
  const rate = account ? rateFor(account.currency, from, row.date) : null;
  return rate === null ? null : atRate(toMinor(row.amount), rate);
}

/** Your share of a row's amount in pence (`gbpMinor`, on a joint account your part of it). */
export function myGbpMinor(row: { amount: number; date?: ISODate | undefined }, account: Partial<Account> & InCurrency | undefined, from: RateSource): number | null {
  const minor = gbpMinor(row, account, from);
  return minor === null ? null : applyShareMinor(minor, account);
}

/** The parts of one row in pence, each what it adds to a running total turned into pounds: so they add up to the whole row's exactly. */
function parted(parts: readonly { amount: number }[], inPounds: (minor: number) => number): number[] {
  let own = 0;
  let before = 0;
  return parts.map((p) => {
    own += toMinor(p.amount);
    const upTo = inPounds(own);
    const part = upTo - before;
    before = upTo;
    return part;
  });
}

/**
 * The parts of one row (its split lines) in pence, rounded so that they add up to the whole row's
 * `gbpMinor` exactly. Null when there is no rate.
 */
export function gbpParts(parts: readonly { amount: number; date?: ISODate | undefined }[], account: InCurrency | undefined, from: RateSource): number[] | null {
  const rate = account ? rateFor(account.currency, from, parts[0]?.date) : null;
  return rate === null ? null : parted(parts, (minor) => atRate(minor, rate));
}

/** The store, as adding up rows across its accounts needs it. */
interface RowSource extends RateStore {
  account(id: string): (InCurrency & Pick<Account, 'name' | 'ownershipShare' | 'companyId'>) | undefined;
  /** An account's rows, oldest first, where your share of each is worked out from (`sharesOf`). */
  transactions?: ((accountId: string) => readonly ShareRow[]) | undefined;
  version?: number;
}
type Row = { amount: number; accountId: string; date?: ISODate | undefined; id?: string | undefined };
type ShareRow = { id: string; amount: number; date: ISODate; category?: string | undefined; transferGroup?: string | undefined };

interface Shares {
  rows: readonly ShareRow[];
  version: number | undefined;
  account: unknown;
  book: FxBook;
  of: Map<string, { amount: number; minor: number }>;
}
const sharesByStore = new WeakMap<object, Map<string, Shares>>();

/**
 * Your share of each row of a joint account, in whole pence that add up (docs/FORMULAS.md §2, "Joint
 * accounts"). Half of a penny is no amount, and rounding each alone would make 365 pennies of interest
 * £3.65 of yours, or nothing at a third. So within a category, and money in and out apart, the rows are
 * rounded on their running total: a stretch of them added up is your share of it to within a penny. Worked
 * out over all the account's rows, so a row's share is the same in every figure and every period. A transfer
 * between your accounts is rounded alone, so that its two sides are each other's mirror.
 */
function sharesOf(store: RowSource, accountId: string, account: NonNullable<ReturnType<RowSource['account']>>): Shares['of'] | undefined {
  const rows = store.transactions?.(accountId);
  if (!rows) return undefined;
  const book = fxBookOf(store);
  const byAccount = sharesByStore.get(store) ?? sharesByStore.set(store, new Map()).get(store)!;
  const hit = byAccount.get(accountId);
  if (hit && hit.rows === rows && hit.version === store.version && hit.account === account && hit.book === book) return hit.of;
  const of: Shares['of'] = new Map();
  const running = new Map<string, number>();
  for (const t of rows) {
    const whole = gbpMinor(t, account, book);
    if (whole === null) continue;
    if (t.transferGroup) {
      of.set(t.id, { amount: t.amount, minor: applyShareMinor(whole, account) });
      continue;
    }
    const key = `${t.amount < 0 ? '-' : '+'}${t.category ?? ''}`;
    const before = running.get(key) ?? 0;
    running.set(key, before + whole);
    of.set(t.id, { amount: t.amount, minor: applyShareMinor(before + whole, account) - applyShareMinor(before, account) });
  }
  byAccount.set(accountId, { rows, version: store.version, account, book, of });
  return of;
}

/** Your share of a row in pence: null when there is no rate for it. A row changed from the one stored (a part of it, say) is shared by itself. */
function myRowMinor(store: RowSource, t: Row): number | null {
  const account = store.account(t.accountId);
  const whole = gbpMinor(t, account, store);
  if (whole === null || !account || !isJoint(account)) return whole;
  const stored = t.id ? sharesOf(store, t.accountId, account)?.get(t.id) : undefined;
  return stored && stored.amount === t.amount ? stored.minor : applyShareMinor(whole, account);
}

/** Your share of the parts of one row (its split lines), adding up to your share of it (`myRowGbp`) exactly. Null when there is no rate. */
export function myRowParts(store: RowSource, t: Row, parts: readonly { amount: number }[]): number[] | null {
  const account = store.account(t.accountId);
  const rate = account ? rateFor(account.currency, store, t.date) : null;
  const mine = myRowMinor(store, t);
  if (rate === null || mine === null) return null;
  const whole = atRate(toMinor(t.amount), rate);
  return parted(parts, (minor) => (!account || !isJoint(account) ? atRate(minor, rate) : whole === 0 ? applyShareMinor(atRate(minor, rate), account) : mulDivRound(mine, atRate(minor, rate), whole)));
}

/** Whether a store can turn a currency into pounds. */
export const hasRate = (store: RateStore, currency: string): boolean => fxBookOf(store).has(currency);

/** Pence for any row of a store: by the account it is on, 0 when its currency has no rate. */
export const rowGbp = (store: RowSource, t: Row): number => gbpMinor(t, store.account(t.accountId), store) ?? 0;
/** Your share of it: the same pence for a row wherever it is counted (`sharesOf`). */
export const myRowGbp = (store: RowSource, t: Row): number => myRowMinor(store, t) ?? 0;

/** The same in pounds. */
export const rowPounds = (store: RowSource, t: Row): number => fromMinor(rowGbp(store, t));
export const myRowPounds = (store: RowSource, t: Row): number => fromMinor(myRowGbp(store, t));

/** The total of rows on any of a store's accounts, in pence. */
export const sumGbp = (store: RowSource, rows: readonly Row[]): number => rows.reduce((s, t) => s + rowGbp(store, t), 0);
/** Your share of rows' total: of each account's, once added up, so it is right to the penny however many rows there are. */
export function mySumGbp(store: RowSource, rows: readonly Row[]): number {
  const byAccount = new Map<string, number>();
  for (const t of rows) byAccount.set(t.accountId, (byAccount.get(t.accountId) ?? 0) + rowGbp(store, t));
  return [...byAccount].reduce((s, [id, whole]) => s + applyShareMinor(whole, store.account(id)), 0);
}

export type FigureAmount = Pick<Figure, 'amount' | 'currency'> & Partial<Pick<Figure, 'date' | 'periodEnd' | 'taxYear'>>;

/**
 * The day a document's figure is turned into pounds on: the last it is for, else the document's own, and
 * never after the tax year it is of: a certificate for the year to 5 April, issued in June, is of money
 * paid by 5 April.
 */
export function figureDay(f: Partial<Pick<Figure, 'date' | 'periodEnd' | 'taxYear'>>): ISODate | undefined {
  const end = f.taxYear ? parseTaxYear(f.taxYear)?.end : undefined;
  return minDate(f.periodEnd ?? f.date ?? end, end);
}

/** What a document's figure comes to in pence, from its own currency; null when that has no rate. */
export const figureMinor = (store: RateStore, f: FigureAmount): number | null => gbpMinor({ amount: f.amount, date: figureDay(f) }, f, store);

/** The same, 0 with no rate (`unconverted` says so). */
export const figureGbp = (store: RateStore, f: FigureAmount): number => figureMinor(store, f) ?? 0;

/** The total of documents' figures, in pence. */
export const sumFiguresGbp = (store: RateStore, figures: readonly FigureAmount[]): number => figures.reduce((s, f) => s + figureGbp(store, f), 0);

/** Figures an account earns or makes, so shared by who owns it: not your pay, your pension or your reliefs, which are yours alone. */
const ACCOUNT_FIGURES: ReadonlySet<Figure['kind']> = new Set(['interest_paid', 'interest_tax_deducted', 'dividends_paid', 'capital_gain', 'capital_loss']);

/** The joint account a figure is about, when it is one an account earns. */
export function figureAccount<A extends Pick<Account, 'id' | 'type' | 'institutionId' | 'ownershipShare' | 'companyId'>>(store: Pick<ProviderSource, 'institutions'> & { accounts: readonly A[] }, f: Pick<Figure, 'kind' | 'accountId' | 'payer'>): A | undefined {
  const id = ACCOUNT_FIGURES.has(f.kind) ? statementAccountOf(store, f) : undefined;
  return id ? store.accounts.find((a) => a.id === id) : undefined;
}

/**
 * Whether a document says its figure is your part of a joint account's already ("Your 50% share of
 * interest", "your share of the gain"): it is not shared again. A "share" that a company issued is no part.
 */
export const statesYourShare = (f: Pick<Figure, 'label'> & Partial<Pick<Figure, 'notes'>>): boolean =>
  [f.label, f.notes ?? ''].some((x) => /\b\d{1,2}(?:\.\d+)?\s?%\s+(?:share|of the (?:joint|total))\b|\b(?:your|my)\s+(?:own\s+)?(?:share|half|part|portion)\s+of\b|\bhalf share\b/i.test(x));

type FigureStore = RateStore & Pick<ProviderSource, 'institutions'> & { accounts: readonly Account[] };
/** Your share of what a document's figure comes to in pence: a joint account's statement gives all its interest, and part of it is yours, unless it says it gives your part. 0 with no rate. */
export const myFigureGbp = (store: FigureStore, f: Figure): number => (statesYourShare(f) ? figureGbp(store, f) : applyShareMinor(figureGbp(store, f), figureAccount(store, f)));
export const mySumFiguresGbp = (store: FigureStore, figures: readonly Figure[]): number => figures.reduce((s, f) => s + myFigureGbp(store, f), 0);

/** The rows and figures a figure in pounds leaves out, by currency: those there is no exchange rate for. */
export function unconverted(store: RowSource, rows: readonly { amount: number; accountId: string }[], figures: readonly Pick<Figure, 'amount' | 'currency' | 'payer' | 'label'>[] = []): NotCounted[] {
  const by = new Map<string, { count: number; in: number; out: number; where: Set<string> }>();
  const book = fxBookOf(store);
  const add = (currency: string, amount: number, where: string) => {
    if (book.has(currency)) return;
    const e = by.get(currency) ?? by.set(currency, { count: 0, in: 0, out: 0, where: new Set() }).get(currency)!;
    e.count++;
    if (amount >= 0) e.in += toMinor(amount);
    else e.out += toMinor(amount);
    e.where.add(where);
  };
  for (const t of rows) {
    const account = store.account(t.accountId);
    if (account) add(account.currency, t.amount, account.name);
  }
  for (const f of figures) add(f.currency, f.amount, f.payer ?? f.label);
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([currency, e]) => ({ currency, count: e.count, in: fromMinor(e.in), out: fromMinor(e.out), where: [...e.where] }));
}

/** For a response: the list when something is left out, nothing at all when not. */
export const withNotCounted = (list: NotCounted[]): WithNotCounted => (list.length ? { notCounted: list } : {});

/** What amounts in one currency were turned into pounds at, of one kind of rate. */
export interface RateUsed {
  currency: string;
  /**
   * `settings`: the one there, whatever the day. `dated`: published for each day (`FX_RULES.carryDays`).
   * `later`: the first published, for days before it. `older`: the last published before a day it is too
   * old for, with no rate in Settings.
   */
  from: 'settings' | 'dated' | 'later' | 'older';
  /** The lowest and highest used. */
  low: number;
  high: number;
  /** The most days any of them is from the day it stands for. */
  apart: number;
  /** Each one used, once: the day it is for (in Settings, the day it stood in for) and the rate. */
  used: string[];
}

/** Several uses of rates as one for each currency and kind, the kinds in the order above. */
export function mergeRates(list: readonly RateUsed[]): RateUsed[] {
  const by = new Map<string, RateUsed>();
  for (const r of list) {
    const key = `${r.currency}|${['settings', 'dated', 'later', 'older'].indexOf(r.from)}`;
    const had = by.get(key);
    by.set(key, had ? { ...had, low: Math.min(had.low, r.low), high: Math.max(had.high, r.high), apart: Math.max(had.apart, r.apart), used: [...new Set([...had.used, ...r.used])].sort() } : r);
  }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => r);
}

/** The other currencies rows and figures are in that do have a rate, and what it was. */
export function ratesUsed(store: RowSource, rows: readonly { accountId: string; date: ISODate }[], figures: readonly FigureAmount[] = []): RateUsed[] {
  const book = fxBookOf(store);
  const uses = [...rows.map((t) => ({ currency: store.account(t.accountId)?.currency ?? 'GBP', date: t.date })), ...figures.map((f) => ({ currency: f.currency, date: figureDay(f) ?? today() }))];
  return mergeRates(
    uses.flatMap(({ currency, date }): RateUsed[] => {
      const r = book.rateOn(currency, date);
      if (!r || r.source === 'gbp') return [];
      const from = r.source === 'dated' ? 'dated' : !r.rateDate ? 'settings' : r.rateDate > date ? 'later' : 'older';
      return [{ currency, from, low: r.rate, high: r.rate, apart: r.rateDate ? Math.abs(diffDays(r.rateDate, date)) : 0, used: [`${r.rateDate ?? date}:${r.rate}`] }];
    }),
  );
}
