// What a debt of yours costs and what you pay on it, from your records (docs/FORMULAS.md §4, "Debts"):
// the rate a projection and the Planning Lab start from, and the payment a month that has been going to it.

import { CategoryIndex } from '../../shared/categories';
import { addMonths, endOfMonth, formatDate, monthKey, type ISODate } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor } from '../../shared/ownership';
import type { Account, TermsRate, Transaction } from '../../shared/schema';
import type { Store } from '../store';
import { classifyFlow, type FlowTx } from './cashflow';
import { myRowGbp, rowGbp } from './fx';
import type { Resolver, Sourced } from './params';

/** The rate a debt's latest document gives that is still running on `on`: a loan's own, or a card's for purchases. */
function rateOnDocument(store: Store, account: Account, on: ISODate): { rate: TermsRate; asOf: ISODate } | undefined {
  const applies = account.type === 'credit_card' ? 'purchases' : 'loan';
  const fits = (r: TermsRate) => r.applies === applies && r.per !== 'month' && (!r.until || r.until >= on);
  const terms = store.terms(account.id).findLast((t) => t.asOf <= on && t.rates.some(fits));
  if (!terms) return undefined;
  return { rate: terms.rates.find(fits)!, asOf: terms.asOf };
}

/**
 * A debt's interest a year, in the order every rate takes: your own assumption, then your document's rate,
 * then the rate on the account, then (a mortgage only) an agent's `mortgage.rate` or its fallback. Undefined
 * for a card or a loan whose rate nothing gives.
 */
export function debtRate(store: Store, r: Pick<Resolver, 'set'>, account: Account, on: ISODate): Sourced | undefined {
  const mortgage = account.type === 'mortgage' ? r.set.resolve('mortgage.rate', { accountId: account.id, accountType: account.type }) : undefined;
  const assumed = (): Sourced | undefined =>
    mortgage && {
      value: mortgage.value,
      range: mortgage.range,
      source: mortgage.source,
      basis: mortgage.source === 'fallback' ? `Fallback: ${mortgage.note ?? 'no record yet'}` : `${mortgage.source === 'owner' ? 'Your' : 'Agent'} assumption for mortgages${mortgage.record?.source ? ` (${mortgage.record.source})` : ''}`,
      recordId: mortgage.record?.id,
      asOf: mortgage.record?.asOf,
      stale: mortgage.stale,
    };
  if (mortgage?.source === 'owner') return assumed();
  const document = rateOnDocument(store, account, on);
  if (document) return { value: document.rate.rate / 100, source: 'statement', basis: `Rate on your document of ${formatDate(document.asOf)}${document.rate.until ? `, until ${formatDate(document.rate.until)}` : ''}`, asOf: document.asOf };
  if (account.interestRate !== undefined) return { value: account.interestRate / 100, source: 'account', basis: 'The rate on the account (Accounts page)' };
  return assumed();
}

/** The day a debt's running rate ends (a fixed rate's), when its document says. */
export const debtRateEnds = (store: Store, account: Account, on: ISODate): ISODate | undefined => rateOnDocument(store, account, on)?.rate.until;

/** Whole months looked back over for what goes to a debt each month. */
const PAYMENT_MONTHS = 3;
const MORTGAGE_PAYMENT = 'mortgage-payment';
/** A payment on a mortgage that does not say which one. */
const paysSomeMortgage = (t: Transaction) => t.category === MORTGAGE_PAYMENT && !t.counterpartyAccountId;

/**
 * What you usually pay on a debt a month, in your share: the middle one of the months with a payment among
 * the last 3 whole ones (the lower of two), so neither a month your data lacks nor a lump sum moves it.
 * From the debt's own rows when it has any then, else from the payments to it on your other accounts:
 * marked as its, or, for your only mortgage, categorised as mortgage payments. Money in on a card under a
 * category of spending or income (a refund, cashback) is not a payment on it.
 *
 * `monthly`: your share of the debt repayment (scaled by the debt's `ownershipShare`, so paying a joint
 * mortgage from a sole account reduces your half of the debt only by your share of the payment, matching
 * docs/FORMULAS.md §2). `outflow`: what leaves your cash each month (scaled by the paying account's share).
 * `inSpending`: those payments count as spending in your cash flow (they are not transfers).
 * Undefined when no payment is known.
 */
export function debtPayment(store: Store, account: Account, on: ISODate): { monthly: number; outflow: number; basis: string; inSpending: boolean } | undefined {
  const to = endOfMonth(addMonths(on, -1));
  const from = `${addMonths(to, -(PAYMENT_MONTHS - 1)).slice(0, 7)}-01`;
  const within = (date: ISODate) => date >= from && date <= to;
  const cats = new CategoryIndex(store.categories);
  const notRepaid = (t: Transaction) => account.type === 'credit_card' && !t.transferGroup && ['expense', 'income'].includes(cats.kindOf(t.category) ?? '');
  const own = store.transactions(account.id).filter((t) => within(t.date) && t.amount > 0 && !notRepaid(t));
  const onlyMortgage = account.type === 'mortgage' && store.accounts.filter((a) => a.type === 'mortgage' && a.status === 'open').length === 1;
  const out = store.transactions().filter((t) => t.accountId !== account.id && within(t.date) && t.amount < 0);
  const sent = out.filter((t) => t.counterpartyAccountId === account.id || (onlyMortgage && paysSomeMortgage(t)));
  const spent = (t: Transaction) => classifyFlow(t, cats, store.account(t.accountId), store) === 'spending';
  // With its own rows and none sent to it by name, one of several mortgages is paid by the payments that name none.
  const inSpending = sent.length > 0 ? sent.every(spent) : account.type === 'mortgage' && own.length > 0 && out.some((t) => paysSomeMortgage(t) && spent(t));
  const median = (rows: readonly Transaction[], amount: (t: Transaction) => number): { value: number; count: number } | undefined => {
    const months = new Map<string, number>();
    for (const t of rows) months.set(monthKey(t.date), (months.get(monthKey(t.date)) ?? 0) + amount(t));
    const paid = [...months.values()].filter((minor) => minor >= toMinor(1)).sort((a, b) => a - b);
    const usual = paid[Math.floor((paid.length - 1) / 2)];
    return usual === undefined ? undefined : { value: usual, count: paid.length };
  };
  // The debt falls by your share of the whole payment (`account`), whichever account paid it.
  const debtPaid = median(own.length ? own : sent, (t) => applyShareMinor(Math.abs(rowGbp(store, t)), account));
  if (!debtPaid) return undefined;
  // Your cash falls by your share of the paying account when outgoing payments are recorded.
  const cashPaid = sent.length ? median(sent, (t) => Math.abs(myRowGbp(store, t))) : undefined;
  return {
    monthly: fromMinor(debtPaid.value),
    outflow: fromMinor(cashPaid?.value ?? debtPaid.value),
    basis: debtPaid.count === 1 ? `What was paid in the one month of the last ${PAYMENT_MONTHS} with a payment` : `The middle one of the ${debtPaid.count} months with a payment, of the last ${PAYMENT_MONTHS}`,
    inSpending,
  };
}

/**
 * What of a baseline's spending a month went on mortgages whose payment a projection follows on its own
 * (`followed`: what each is paid a month), so that it is not counted twice, nor lost when the two differ (a
 * lump sum, a payment that has changed). Payments that name one of them, or a mortgage since closed, count,
 * and those that name none; with a mortgage that is not followed, only as much of these as the followed ones take.
 */
export function mortgageInSpending(store: Store, flows: readonly FlowTx[], months: number, followed: ReadonlyMap<string, number>): number {
  if (!followed.size || !(months > 0)) return 0;
  const monthly = (pick: (t: Transaction) => boolean) => flows.filter((f) => f.cls === 'spending' && pick(f.t)).reduce((s, f) => s + f.minor, 0) / months;
  const mine = (id: string | undefined) => {
    const a = id ? store.account(id) : undefined;
    return a?.type === 'mortgage' && (followed.has(a.id) || a.status !== 'open');
  };
  const named = monthly((t) => mine(t.counterpartyAccountId));
  const unnamed = monthly(paysSomeMortgage);
  const others = store.accounts.some((a) => a.type === 'mortgage' && a.status === 'open' && !followed.has(a.id));
  const taken = [...followed.values()].reduce((s, v) => s + toMinor(v), 0);
  return fromMinor(Math.round(Math.max(0, named + (others ? Math.min(unnamed, Math.max(0, taken - named)) : unnamed))));
}
