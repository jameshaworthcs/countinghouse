// What a debt of yours costs and what you pay on it, from your records (docs/FORMULAS.md §4, "Debts"):
// the rate a projection and the Planning Lab start from, and the payment a month that has been going to it.

import { CategoryIndex } from '../../shared/categories';
import { addMonths, endOfMonth, formatDate, type ISODate } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import type { Account, TermsRate } from '../../shared/schema';
import type { Store } from '../store';
import { classifyFlow } from './cashflow';
import { myRowGbp } from './fx';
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

/**
 * What has been paid on a debt a month, over the last 3 whole months, in your share. From the debt's own
 * rows when it has any then, else from the payments to it on your other accounts: marked as its, or, for
 * your only mortgage, categorised as mortgage payments. `inSpending`: those payments count as spending in
 * your cash flow (they are not transfers). Undefined when no payment is known.
 */
export function debtPayment(store: Store, account: Account, on: ISODate): { monthly: number; basis: string; inSpending: boolean } | undefined {
  const to = endOfMonth(addMonths(on, -1));
  const from = `${addMonths(to, -(PAYMENT_MONTHS - 1)).slice(0, 7)}-01`;
  const within = (date: ISODate) => date >= from && date <= to;
  const average = (minor: number) => fromMinor(Math.round(minor / PAYMENT_MONTHS));
  const own = store.transactions(account.id).filter((t) => within(t.date) && t.amount > 0);
  const onlyMortgage = account.type === 'mortgage' && store.accounts.filter((a) => a.type === 'mortgage' && a.status === 'open').length === 1;
  const sent = store.transactions().filter((t) => t.accountId !== account.id && within(t.date) && t.amount < 0 && (t.counterpartyAccountId === account.id || (onlyMortgage && t.category === MORTGAGE_PAYMENT && !t.counterpartyAccountId)));
  const cats = new CategoryIndex(store.categories);
  const inSpending = sent.length > 0 && sent.every((t) => classifyFlow(t, cats, store.account(t.accountId), store) === 'spending');
  const total = (rows: typeof own) => rows.reduce((s, t) => s + Math.abs(myRowGbp(store, t)), 0);
  const minor = own.length ? total(own) : total(sent);
  if (minor < toMinor(1)) return undefined;
  return { monthly: average(minor), basis: `The average paid a month over the last ${PAYMENT_MONTHS} whole months`, inSpending };
}
