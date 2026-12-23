// Amounts in pounds. An account keeps its rows in its own currency, so a figure that adds up more than
// one account's rows adds up their value in pounds: each row at its account's rate in Settings
// (docs/FORMULAS.md §2, "Accounts in another currency"). A card payment abroad from an account in pounds
// is already in pounds (`amount`), whatever its `original` says, and is left as it is.

import { fromMinor, toMinor } from '../../shared/money';
import type { NotCounted, WithNotCounted } from '../../shared/not-counted';
import type { Account, Figure, Settings } from '../../shared/schema';

/** Pounds for one unit of a currency: 1 for GBP, the rate in Settings for another, null with none. */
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

/** What an amount is in: the account that holds the row, or the figure itself. */
export type InCurrency = Pick<Account, 'currency'>;
type Rates = Pick<Settings, 'fx'>;

/**
 * A row's amount in integer pence, from its account's currency. Null when Settings has no rate for it:
 * the row then counts for nothing in a figure in pounds, as its account's balance counts for nothing in
 * net worth, rather than as if it were pounds.
 */
export function gbpMinor(row: { amount: number }, account: InCurrency | undefined, fx: Rates): number | null {
  const rate = account ? fxRate(account.currency, fx) : null;
  return rate === null ? null : atRate(toMinor(row.amount), rate);
}

/**
 * The parts of one row (its split lines) in pence, rounded so that they add up to the whole row's
 * `gbpMinor` exactly. Null when there is no rate.
 */
export function gbpParts(parts: readonly { amount: number }[], account: InCurrency | undefined, fx: Rates): number[] | null {
  const rate = account ? fxRate(account.currency, fx) : null;
  if (rate === null) return null;
  let own = 0;
  let before = 0;
  return parts.map((p) => {
    own += toMinor(p.amount);
    const upTo = atRate(own, rate);
    const part = upTo - before;
    before = upTo;
    return part;
  });
}

/** An amount in an account's currency, in pounds; null when there is no rate. */
export function toGbp(amount: number, account: InCurrency, fx: Rates): number | null {
  const minor = gbpMinor({ amount }, account, fx);
  return minor === null ? null : fromMinor(minor);
}

/** The store, as adding up rows across its accounts needs it. */
interface RowSource {
  account(id: string): (InCurrency & Pick<Account, 'name'>) | undefined;
  settings: Rates;
}

/** Pence for any row of a store: by the account it is on, 0 when its currency has no rate. */
export const rowGbp = (store: RowSource, t: { amount: number; accountId: string }): number => gbpMinor(t, store.account(t.accountId), store.settings) ?? 0;

/** The same in pounds. */
export const rowPounds = (store: RowSource, t: { amount: number; accountId: string }): number => fromMinor(rowGbp(store, t));

/** The total of rows on any of a store's accounts, in pence. */
export const sumGbp = (store: RowSource, rows: readonly { amount: number; accountId: string }[]): number => rows.reduce((s, t) => s + rowGbp(store, t), 0);

/** What a document's figure comes to in pence, from its own currency; 0 when that has no rate (`unconverted` says so). */
export const figureGbp = (store: Pick<RowSource, 'settings'>, f: Pick<Figure, 'amount' | 'currency'>): number => gbpMinor(f, f, store.settings) ?? 0;

/** The total of documents' figures, in pence. */
export const sumFiguresGbp = (store: Pick<RowSource, 'settings'>, figures: readonly Pick<Figure, 'amount' | 'currency'>[]): number => figures.reduce((s, f) => s + figureGbp(store, f), 0);

/** The rows and figures a figure in pounds leaves out, by currency: those Settings has no exchange rate for. */
export function unconverted(store: RowSource, rows: readonly { amount: number; accountId: string }[], figures: readonly Pick<Figure, 'amount' | 'currency' | 'payer' | 'label'>[] = []): NotCounted[] {
  const by = new Map<string, { count: number; in: number; out: number; where: Set<string> }>();
  const add = (currency: string, amount: number, where: string) => {
    if (fxRate(currency, store.settings) !== null) return;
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

/** The other currencies rows and figures are in that do have a rate: turned into pounds at that one rate, whatever their day. */
export function ratesUsed(store: RowSource, rows: readonly { accountId: string }[], figures: readonly Pick<Figure, 'currency'>[] = []): { currency: string; rate: number }[] {
  const currencies = new Set([...rows.map((t) => store.account(t.accountId)?.currency ?? 'GBP'), ...figures.map((f) => f.currency)]);
  return [...currencies].sort().flatMap((currency) => {
    const rate = currency === 'GBP' ? null : fxRate(currency, store.settings);
    return rate === null ? [] : [{ currency, rate }];
  });
}
