// What a tax year's figures hold in other currencies (docs/FORMULAS.md §2 and §20): what is in none of
// them, for want of an exchange rate, and what is in them at Settings' one rate, which a return must not
// rest on unchecked. Read by Self Assessment prep and the return, so neither can show a gap as nothing.

import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import { movesDirectorLoan } from '../../shared/company';
import { notCountedAmounts, type NotCounted } from '../../shared/not-counted';
import type { Figure, Transaction } from '../../shared/schema';
import type { TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { ratesUsed, unconverted } from './fx';

/** Categories of money in that a return asks about. */
const INCOME_ROWS = new Set(['salary', 'bonus', 'side-income', 'dividends', 'interest', 'other-income', 'benefits', 'investment-income']);
/** Figures no tax figure is made from: forecasts, pay not paid yet, and what no box takes. */
const NOT_TAX = new Set<Figure['kind']>(['pension_income_forecast', 'earned_pay', 'other']);

export interface TaxCurrencies {
  /** In none of the year's figures: income (money in and documents' figures), and sales of investments. */
  income: NotCounted[];
  sales: NotCounted[];
  /** Whether any of the income is more than interest, whose tax HMRC usually collects by itself. */
  needsNotice: boolean;
  /** In them at the one rate in Settings. */
  rates: { currency: string; rate: number }[];
}

export function taxCurrencies(store: Store, ty: TaxYear): TaxCurrencies {
  const inYear = (d: string | undefined) => Boolean(d && d >= ty.start && d <= ty.end);
  const taxable = store.accounts.filter((a) => a.currency !== 'GBP' && !ACCOUNT_TYPE_META[a.type].isa && !ACCOUNT_TYPE_META[a.type].pension);
  const rows = taxable.flatMap((a) => store.transactions(a.id)).filter((t) => inYear(t.date) && t.amount > 0 && !t.transferGroup && !movesDirectorLoan(t, store));
  const income = rows.filter((t) => t.category && INCOME_ROWS.has(t.category));
  const sales = rows.filter((t) => t.category === 'trade' && ['gia', 'crypto'].includes(store.account(t.accountId)!.type));
  const figures = store.figures.filter((f) => f.currency !== 'GBP' && !NOT_TAX.has(f.kind) && (f.taxYear === ty.label || (!f.taxYear && inYear(f.periodEnd ?? f.date))));
  const left = new Set(unconverted(store, income, figures).map((n) => n.currency));
  const interestOnly = (t: Transaction) => t.category === 'interest';
  return {
    income: unconverted(store, income, figures),
    sales: unconverted(store, sales),
    needsNotice: income.some((t) => left.has(store.account(t.accountId)!.currency) && !interestOnly(t)) || figures.some((f) => left.has(f.currency) && f.kind !== 'interest_paid' && f.kind !== 'interest_tax_deducted'),
    rates: ratesUsed(store, [...income, ...sales], figures),
  };
}

/** Why something is in no figure, and what to do. */
export const leftOutText = (what: string, n: NotCounted): string => `${what} in ${n.currency} (${notCountedAmounts(n)}) ${n.count === 1 ? 'is' : 'are'} in none of these figures: ${n.currency} has no exchange rate in Settings. Add one, or enter the figures in pounds yourself.`;

/** What one rate for the whole year means for a return. */
export const rateText = (r: { currency: string; rate: number }): string => `Check the exchange rate: amounts in ${r.currency} are turned into pounds at the one rate in Settings (${r.rate}), whatever their day. A return needs the rate for the day each was paid, or HMRC’s average for the year where its notes allow that.`;
