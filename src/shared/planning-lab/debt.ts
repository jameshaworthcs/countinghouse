// Planning Lab, debts and runway (docs/FORMULAS.md §23, "Debts" and "Runway"): how long each debt takes to
// clear and what it costs, paying as you do now, or with more a month put on the dearest first, on the
// smallest first, or into an ISA instead; and how long your cash lasts if income stops or falls.
//
// Pure, month by month in whole pence. A debt is given as what you owe, a positive amount.

import { addMonths, type ISODate } from '../dates';
import { medianGrowth, monthly } from '../growth';
import { fromMinor, toMinor } from '../money';
import { taxYearOf, taxYearParams } from '../uk';

export const DEBT_KINDS = ['mortgage', 'credit-card', 'loan'] as const;
export type DebtKind = (typeof DEBT_KINDS)[number];

export interface Debt {
  name: string;
  kind: DebtKind;
  balance: number;
  /** Interest a year, as a decimal: a mortgage's is charged monthly at a twelfth; a card's or a loan's is an APR. */
  rate: number;
  /** What you pay a month; null when nothing says, which is not the same as paying nothing. */
  payment: number | null;
  /** Early repayment charge on what is paid over the free allowance, as a decimal; 0 for none. */
  ercRate: number;
  /** Overpayment free of the charge each year, as a share of the balance at the start of it. */
  ercFree: number;
  /** The last day the charge applies (a fixed rate's end). Absent: as long as the debt lasts. */
  ercUntil?: ISODate | undefined;
}

export const DEBT_STRATEGIES = ['as-now', 'avalanche', 'snowball'] as const;
export type DebtStrategy = (typeof DEBT_STRATEGIES)[number];

export interface DebtInputs {
  debts: Debt[];
  /** More a month than you pay now. */
  extra: number;
  /** An ISA's mean return a year before charges, its plausible range, volatility and charges. */
  isaReturn: number;
  isaLow: number;
  isaHigh: number;
  isaVolatility: number;
  isaFee: number;
  /** Money you could spend at once: current accounts and easy-access savings, less cards. */
  cash: number;
  /** Take-home income, all spending and what of it you could not cut, a month. */
  income: number;
  spending: number;
  essential: number;
  /** The stress test: how much of income stops, and how far interest on debts rises. */
  incomeDrop: number;
  rateRise: number;
}

/** Is what you pay a month on it known? A debt whose payment is not cannot be said to clear, nor never to. */
export const paymentKnown = (d: Pick<Debt, 'balance' | 'payment'>) => d.payment !== null || !(d.balance > 0);

/** No plan is followed further than this: a debt still owed then is said not to clear. */
export const MAX_MONTHS = 50 * 12;

/** The interest a month on a debt at a yearly rate. */
export const monthlyRate = (kind: DebtKind, rate: number) => (kind === 'mortgage' ? rate / 12 : monthly(rate) - 1);

/** The level payment that clears a balance in a number of months, to the penny up. */
export function levelPayment(balance: number, rate: number, kind: DebtKind, months: number): number {
  if (months <= 0) return balance;
  const r = monthlyRate(kind, rate);
  const due = r === 0 ? toMinor(balance) / months : (toMinor(balance) * r) / (1 - Math.pow(1 + r, -months));
  return fromMinor(Math.ceil(due - 1e-9));
}

export interface DebtPayoff {
  /** Months until it is cleared; null when it never is at these payments. */
  months: number | null;
  clearOn: ISODate | null;
  interest: number;
  charges: number;
}

export interface PayoffPlan {
  strategy: DebtStrategy;
  months: number | null;
  clearOn: ISODate | null;
  interest: number;
  /** Early repayment charges. */
  charges: number;
  paid: number;
  debts: DebtPayoff[];
  /** What is owed altogether at the start and after each month. */
  owed: number[];
}

/**
 * Month by month: interest is added, each debt gets its own payment, then (but as you pay now) what
 * is over, with the payments of debts already cleared, goes on one debt at a time in the strategy's order.
 */
export function payoff(debts: readonly Debt[], extra: number, strategy: DebtStrategy, on: ISODate): PayoffPlan {
  const state = debts.map((d) => ({ d, r: monthlyRate(d.kind, Math.max(0, d.rate)), owed: Math.max(0, toMinor(d.balance)), pay: Math.max(0, toMinor(d.payment ?? 0)), interest: 0, charges: 0, over: 0, free: 0, cleared: null as number | null, yearAgo: [] as number[] }));
  for (const s of state) if (s.owed === 0) s.cleared = 0;
  const total = () => state.reduce((sum, s) => sum + s.owed, 0);
  const owed = [total()];
  const spare = strategy === 'as-now' ? 0 : Math.max(0, toMinor(extra));
  const order = [...state].sort(strategy === 'snowball' ? (a, b) => a.owed - b.owed || b.d.rate - a.d.rate : (a, b) => b.d.rate - a.d.rate || a.owed - b.owed);
  // The months until the last charge that ends has: rates and payments stay as they are, so nothing else changes later.
  const ends = debts.flatMap((d) => (d.ercRate > 0 && d.ercUntil ? [d.ercUntil] : []));
  let lastCharge = 0;
  while (lastCharge < MAX_MONTHS && ends.some((end) => addMonths(on, lastCharge) <= end)) lastCharge++;
  let paid = 0;
  let month = 0;
  while (total() > 0 && month < MAX_MONTHS) {
    const day = addMonths(on, month);
    let left = spare;
    for (const s of state) {
      if (month % 12 === 0) {
        s.over = 0;
        s.free = Math.round(s.owed * s.d.ercFree);
      }
      const interest = Math.round(s.owed * s.r);
      s.owed += interest;
      s.interest += interest;
      const own = Math.min(s.pay, s.owed);
      s.owed -= own;
      paid += own;
      // What a cleared debt no longer needs goes on the next one.
      if (strategy !== 'as-now') left += s.pay - own;
    }
    for (const s of order) {
      if (left <= 0) break;
      if (s.owed <= 0) continue;
      const charged = s.d.ercRate > 0 && (!s.d.ercUntil || day <= s.d.ercUntil);
      const free = charged ? Math.max(0, s.free - s.over) : Infinity;
      // Over the free allowance, part of the money goes on the charge and the rest off the debt.
      const within = Math.min(left, s.owed, free);
      s.owed -= within;
      s.over += within;
      left -= within;
      paid += within;
      if (charged && left > 0 && s.owed > 0) {
        const off = Math.min(s.owed, Math.floor(left / (1 + s.d.ercRate)));
        const charge = Math.min(left - off, Math.round(off * s.d.ercRate));
        s.owed -= off;
        s.over += off;
        s.charges += charge;
        left -= off + charge;
        paid += off + charge;
      }
    }
    month++;
    for (const s of state) if (s.owed === 0 && s.cleared === null) s.cleared = month;
    owed.push(total());
    // Nothing is coming off, and nothing will: the payments do not cover the interest. While one debt still
    // comes down, its payment will move on to the next, so more owed in all is not the end of it; nor is it
    // until a whole year without a charge that ends, as more of the extra then comes off.
    const stuck = strategy === 'as-now' ? owed[month]! >= owed[month - 12]! : month >= lastCharge + 12 && state.every((s) => s.owed >= s.yearAgo[month % 12]!);
    if (month > 12 && stuck) break;
    for (const s of state) s.yearAgo[month % 12] = s.owed;
  }
  const done = total() === 0;
  const when = (m: number | null) => (m === null ? null : addMonths(on, m));
  return {
    strategy,
    months: done ? month : null,
    clearOn: when(done ? month : null),
    interest: fromMinor(state.reduce((sum, s) => sum + s.interest, 0)),
    charges: fromMinor(state.reduce((sum, s) => sum + s.charges, 0)),
    paid: fromMinor(paid),
    debts: state.map((s) => ({ months: s.cleared, clearOn: when(s.cleared), interest: fromMinor(s.interest), charges: fromMinor(s.charges) })),
    owed: owed.map(fromMinor),
  };
}

export interface ComparedPlan extends PayoffPlan {
  /** Interest saved against paying as now, less any early repayment charges; null when either never clears. */
  saved: number | null;
  monthsSooner: number | null;
}

export function comparePlans(i: DebtInputs, on: ISODate): ComparedPlan[] {
  const now = payoff(i.debts, 0, 'as-now', on);
  return DEBT_STRATEGIES.map((strategy) => {
    const plan = strategy === 'as-now' ? now : payoff(i.debts, i.extra, strategy, on);
    const both = plan.months !== null && now.months !== null;
    return { ...plan, saved: both ? fromMinor(toMinor(now.interest) - toMinor(plan.interest) - toMinor(plan.charges)) : null, monthsSooner: both ? now.months! - plan.months! : null };
  });
}

export interface OverpayOrInvest {
  /** The debt it is about: your first mortgage, else the dearest debt. */
  debt: Debt;
  index: number;
  /** Months it would take as you pay now: how far both ways are followed. */
  horizon: number;
  overpay: { months: number; interestSaved: number; charges: number; pot: number };
  invest: { pot: number; low: number; high: number };
  /** The pot from investing less the pot from overpaying: positive, investing comes out ahead at the assumed return. */
  difference: number;
  /** The yearly return after charges at which the two come out the same. */
  breakEven: number | null;
  /** The central return used, after charges. */
  growth: number;
  /** The most each way pays into the ISA in one tax year: overpaying, the freed payment and the extra once the debt is gone. */
  isaYear: { overpay: number; invest: number };
  /** Either is more than a year's ISA allowance takes. */
  overIsaAllowance: boolean;
}

/** The most of a list of monthly payments, the first from `on`, that falls in one tax year. */
function mostInTaxYear(payments: readonly number[], on: ISODate): number {
  const years = new Map<number, number>();
  for (const [m, p] of payments.entries()) {
    const { startYear } = taxYearOf(addMonths(on, m));
    years.set(startYear, (years.get(startYear) ?? 0) + toMinor(p));
  }
  return fromMinor(Math.max(0, ...years.values()));
}

/** What monthly payments come to, each growing from the month it is paid. */
function potOf(payments: readonly number[], growth: number): number {
  const g = monthly(growth);
  return payments.reduce((pot, p) => (pot + p) * g, 0);
}

/**
 * The extra on one debt, or in an ISA, over the same months and for the same money: overpaying, then
 * the whole payment into the ISA once the debt is gone; or the extra into the ISA all along. Null
 * with no extra, no debt, a payment that is not known, or one that never clears the debt.
 */
export function overpayOrInvest(i: DebtInputs, on: ISODate): OverpayOrInvest | null {
  const index = i.debts.some((d) => d.kind === 'mortgage' && d.balance > 0) ? i.debts.findIndex((d) => d.kind === 'mortgage' && d.balance > 0) : i.debts.reduce((best, d, n) => (d.balance > 0 && (best < 0 || d.rate > i.debts[best]!.rate) ? n : best), -1);
  const debt = i.debts[index];
  if (!debt || debt.payment === null || !(i.extra > 0)) return null;
  const now = payoff([debt], 0, 'as-now', on);
  const over = payoff([debt], i.extra, 'avalanche', on);
  if (now.months === null || over.months === null) return null;
  const horizon = now.months;
  // What each way pays out in all is the same every month: the debt's payment and the extra.
  const own = debt.payment;
  const budget = own + i.extra;
  const lastNow = now.paid - own * (now.months - 1);
  const lastOver = over.paid - budget * (over.months - 1);
  const after = Array.from({ length: horizon }, (_, m) => (m < over.months! - 1 ? 0 : m === over.months! - 1 ? Math.max(0, budget - lastOver) : budget));
  const alongside = Array.from({ length: horizon }, (_, m) => (m === horizon - 1 ? Math.max(0, budget - lastNow) : i.extra));
  const net = (mean: number) => (1 + medianGrowth(mean, i.isaVolatility)) * (1 - i.isaFee) - 1;
  const growth = net(i.isaReturn);
  const isaYear = { overpay: mostInTaxYear(after, on), invest: mostInTaxYear(alongside, on) };
  const gap = (g: number) => potOf(alongside, g) - potOf(after, g);
  let breakEven: number | null = null;
  let [lo, hi] = [-0.5, 1];
  if (gap(lo) < 0 && gap(hi) > 0) {
    for (let n = 0; n < 60; n++) {
      const mid = (lo + hi) / 2;
      if (gap(mid) > 0) hi = mid;
      else lo = mid;
    }
    breakEven = (lo + hi) / 2;
  }
  return {
    debt,
    index,
    horizon,
    overpay: { months: over.months, interestSaved: fromMinor(toMinor(now.interest) - toMinor(over.interest)), charges: over.charges, pot: potOf(after, growth) },
    invest: { pot: potOf(alongside, growth), low: potOf(alongside, net(i.isaLow)), high: potOf(alongside, net(i.isaHigh)) },
    difference: gap(growth),
    breakEven,
    growth,
    isaYear,
    overIsaAllowance: Math.max(isaYear.overpay, isaYear.invest) > taxYearParams(taxYearOf(on)).isaAllowance,
  };
}

export interface Runway {
  /** Income still coming in, and the rise in mortgage payments, a month. */
  income: number;
  mortgageRise: number;
  /** Months the cash lasts at all your spending, and at what you could not cut; null when the income still covers it. */
  months: number | null;
  essentialMonths: number | null;
}

/**
 * Cash ÷ what goes out each month over what still comes in. A rise in rates puts up a mortgage's
 * payment to what clears it over the same time; other debts' payments stay as they are.
 */
export function runway(i: DebtInputs, on: ISODate): Runway {
  const income = Math.max(0, i.income) * (1 - Math.min(1, Math.max(0, i.incomeDrop)));
  const mortgageRise = i.debts
    .filter((d) => d.kind === 'mortgage' && d.balance > 0 && d.payment !== 0)
    .reduce((sum, d) => {
      const months = payoff([d], 0, 'as-now', on).months;
      // One that never clears, or whose payment is not known, pays more interest: the rise on what is owed.
      const rise = months === null ? (d.balance * i.rateRise) / 12 : levelPayment(d.balance, d.rate + i.rateRise, d.kind, months) - levelPayment(d.balance, d.rate, d.kind, months);
      return sum + Math.max(0, rise);
    }, 0);
  const lasts = (out: number) => {
    const gap = Math.max(0, out) + mortgageRise - income;
    return gap <= 0 ? null : Math.max(0, i.cash) / gap;
  };
  return { income, mortgageRise, months: lasts(i.spending), essentialMonths: lasts(Math.min(i.essential, i.spending)) };
}
