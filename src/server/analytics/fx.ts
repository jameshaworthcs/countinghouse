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

import { diffDays, today, type ISODate } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import type { NotCounted, WithNotCounted } from '../../shared/not-counted';
import { applyShareMinor } from '../../shared/ownership';
import type { Account, Figure, Research, Settings } from '../../shared/schema';
import { parseTaxYear } from '../../shared/uk';
import { shortHash } from '../fsutil';
import { statementAccountOf } from './statement-account';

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

export interface RateOnDay {
  /** Pounds for one unit. */
  rate: number;
  /**
   * `gbp`: already pounds. `dated`: published for the day, or the last one before it (weekends and
   * holidays have none). `fallback`: not known for the day; the rate in Settings, or (with `rateDate`)
   * the first published one, from after it.
   */
  source: 'gbp' | 'dated' | 'fallback';
  /** The day the published rate is for. */
  rateDate?: ISODate;
}

/**
 * Every currency's rates by day (docs/FORMULAS.md §2, "Exchange rates"): published ones, newest
 * research winning on a day two give, and Settings' one rate for a currency with none published.
 *
 * Once a currency has any published rate, Settings is not read for it: its past is worked out from the
 * same rates whatever you type there today. A day before the first published one takes that first one,
 * said as a fallback with its date: it is nearer to the day than today's rate is, and does not move.
 */
export class FxBook {
  private readonly series = new Map<string, { date: ISODate; rate: number }[]>();

  constructor(private readonly store: RateStore) {
    const byBase = new Map<string, Map<ISODate, number>>();
    const records = (store.research ?? []).flatMap((r) => (r.kind === 'fx.rates' ? [r] : [])).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
    if (!s) {
      const rate = fxRate(currency, this.store.settings);
      return rate === null ? null : { rate, source: 'fallback' };
    }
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
    return { rate: p.rate, source: found >= 0 ? 'dated' : 'fallback', rateDate: p.date };
  }

  /** What names the published rates in force from one day to another: another set of them, another name. */
  setName(currency: string, from: ISODate, to: ISODate): string {
    const s = this.series.get(currency) ?? [];
    const start = s.findLast((p) => p.date <= from)?.date ?? from;
    return shortHash('fx', currency, ...s.filter((p) => p.date >= start && p.date <= to).map((p) => `${p.date}:${p.rate}`)).slice(0, 8);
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

/** Your share of the parts of one row, adding up to your share of it (`myGbpMinor`) exactly. */
export function myGbpParts(parts: readonly { amount: number; date?: ISODate | undefined }[], account: Partial<Account> & InCurrency | undefined, from: RateSource): number[] | null {
  const rate = account ? rateFor(account.currency, from, parts[0]?.date) : null;
  return rate === null ? null : parted(parts, (minor) => applyShareMinor(atRate(minor, rate), account));
}

/** The store, as adding up rows across its accounts needs it. */
interface RowSource extends RateStore {
  account(id: string): (InCurrency & Pick<Account, 'name' | 'ownershipShare' | 'companyId'>) | undefined;
}
type Row = { amount: number; accountId: string; date?: ISODate | undefined };

/** Whether a store can turn a currency into pounds. */
export const hasRate = (store: RateStore, currency: string): boolean => fxBookOf(store).has(currency);

/** Pence for any row of a store: by the account it is on, 0 when its currency has no rate. */
export const rowGbp = (store: RowSource, t: Row): number => gbpMinor(t, store.account(t.accountId), store) ?? 0;
/** Your share of it. */
export const myRowGbp = (store: RowSource, t: Row): number => myGbpMinor(t, store.account(t.accountId), store) ?? 0;

/** The same in pounds. */
export const rowPounds = (store: RowSource, t: Row): number => fromMinor(rowGbp(store, t));
export const myRowPounds = (store: RowSource, t: Row): number => fromMinor(myRowGbp(store, t));

/** The total of rows on any of a store's accounts, in pence. */
export const sumGbp = (store: RowSource, rows: readonly Row[]): number => rows.reduce((s, t) => s + rowGbp(store, t), 0);
export const mySumGbp = (store: RowSource, rows: readonly Row[]): number => rows.reduce((s, t) => s + myRowGbp(store, t), 0);

type FigureAmount = Pick<Figure, 'amount' | 'currency'> & Partial<Pick<Figure, 'date' | 'periodEnd' | 'taxYear'>>;

/** The day a document's figure is turned into pounds on: the last it is for, else the document's own, else its tax year's last. */
export const figureDay = (f: Partial<Pick<Figure, 'date' | 'periodEnd' | 'taxYear'>>): ISODate | undefined => f.periodEnd ?? f.date ?? (f.taxYear ? parseTaxYear(f.taxYear)?.end : undefined);

/** What a document's figure comes to in pence, from its own currency; null when that has no rate. */
export const figureMinor = (store: RateStore, f: FigureAmount): number | null => gbpMinor({ amount: f.amount, date: figureDay(f) }, f, store);

/** The same, 0 with no rate (`unconverted` says so). */
export const figureGbp = (store: RateStore, f: FigureAmount): number => figureMinor(store, f) ?? 0;

/** The total of documents' figures, in pence. */
export const sumFiguresGbp = (store: RateStore, figures: readonly FigureAmount[]): number => figures.reduce((s, f) => s + figureGbp(store, f), 0);

/** Figures an account earns or makes, so shared by who owns it: not your pay, your pension or your reliefs, which are yours alone. */
const ACCOUNT_FIGURES: ReadonlySet<Figure['kind']> = new Set(['interest_paid', 'interest_tax_deducted', 'dividends_paid', 'capital_gain', 'capital_loss']);

/** The joint account a figure is about, when it is one an account earns. */
export function figureAccount<A extends Pick<Account, 'id' | 'type' | 'institutionId' | 'ownershipShare' | 'companyId'>>(store: { accounts: readonly A[] }, f: Pick<Figure, 'kind' | 'accountId' | 'payer'>): A | undefined {
  const id = ACCOUNT_FIGURES.has(f.kind) ? statementAccountOf(store, f) : undefined;
  return id ? store.accounts.find((a) => a.id === id) : undefined;
}

type FigureStore = RateStore & { accounts: readonly Account[] };
/** Your share of what a document's figure comes to in pence: a joint account's statement gives all its interest, and part of it is yours. 0 with no rate. */
export const myFigureGbp = (store: FigureStore, f: Figure): number => applyShareMinor(figureGbp(store, f), figureAccount(store, f));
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

/** What turned amounts in one currency into pounds: one rate that is not known for their days, or published ones for them. */
export type RateUsed =
  | {
      currency: string;
      source: 'fallback';
      rate: number;
      /** The first published rate's day, when it stands for days before it; none for the rate in Settings. */
      rateDate?: ISODate;
    }
  | {
      currency: string;
      source: 'dated';
      /** The lowest and highest used. */
      low: number;
      high: number;
      /** The most days any of them was before the day it stands for. */
      carried: number;
    };

/** The other currencies rows and figures are in that do have a rate, and what it was: each currency's fallback, then its published rates. */
export function ratesUsed(store: RowSource, rows: readonly { accountId: string; date: ISODate }[], figures: readonly FigureAmount[] = []): RateUsed[] {
  const book = fxBookOf(store);
  const uses = [...rows.map((t) => ({ currency: store.account(t.accountId)?.currency ?? 'GBP', date: t.date })), ...figures.map((f) => ({ currency: f.currency, date: figureDay(f) ?? today() }))];
  const by = new Map<string, RateUsed>();
  for (const u of uses) {
    const r = book.rateOn(u.currency, u.date);
    if (!r || r.source === 'gbp') continue;
    const key = `${u.currency}|${r.source === 'dated' ? 'z' : 'a'}`;
    const had = by.get(key);
    if (r.source === 'fallback') by.set(key, had ?? { currency: u.currency, source: 'fallback', rate: r.rate, ...(r.rateDate ? { rateDate: r.rateDate } : {}) });
    else {
      const carried = diffDays(r.rateDate!, u.date);
      by.set(key, had?.source === 'dated' ? { ...had, low: Math.min(had.low, r.rate), high: Math.max(had.high, r.rate), carried: Math.max(had.carried, carried) } : { currency: u.currency, source: 'dated', low: r.rate, high: r.rate, carried });
    }
  }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => r);
}
