// Regular payments and subscriptions, found from the rhythm of your spending: same payee, similar
// amount, steady interval.

import type { RecurringItem } from '../../shared/api';
import { CategoryIndex } from '../../shared/categories';
import { addDays, addMonths, diffDays, endOfMonth, today } from '../../shared/dates';
import { cleanPayee } from '../../shared/merchants';
import { fromMinor, toMinor } from '../../shared/money';
import type { Store } from '../store';
import { flows, type FlowTx } from './cashflow';

const CADENCES: { id: RecurringItem['cadence']; min: number; max: number; perMonth: number; months?: number }[] = [
  { id: 'weekly', min: 5, max: 9, perMonth: 52 / 12 },
  { id: 'fortnightly', min: 12, max: 16, perMonth: 26 / 12 },
  { id: 'monthly', min: 26, max: 35, perMonth: 1, months: 1 },
  { id: 'quarterly', min: 84, max: 100, perMonth: 1 / 3, months: 3 },
  { id: 'annual', min: 350, max: 380, perMonth: 1 / 12, months: 12 },
];

/** Named thresholds (docs/FORMULAS.md §10). */
export const RECURRING_RULES = {
  /** How far back payments are looked for. */
  lookbackDays: 730,
  /**
   * How far back for yearly payments, the last of them within `lookbackDays`: three are two years apart at
   * least, so 730 days hold them on the day of the third alone. The two intervals, at their longest, before it.
   */
  annualLookbackDays: 730 + 2 * 380,
  /** Fewest payments on distinct days. */
  minPayments: 3,
  /** An interval counts as on time within ±max(minSlackDays, slack × median interval). */
  slack: 0.35,
  minSlackDays: 3,
  /** Share of intervals that must be on time. */
  minOnTime: 0.6,
  /** Amounts are steady when their median spread is at most this share of the median amount (or the last three are equal). */
  maxSpread: 0.25,
  /** A price change needs the first and last amounts this far apart, and the last three equal. */
  priceChange: 0.03,
  /** Still active if the last payment is no older than this many median intervals. */
  activeWithin: 1.6,
  /** Payments moved from one account to another (a new card) join up when the runs overlap by at most this many days. */
  handoverOverlapDays: 7,
} as const;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * What each payment was, in the currency it is charged in, when they are all in one: a card's payment abroad
 * in the currency the merchant charged (`original`), else its account's. Pounds would make a flat $10 a
 * month a new price whenever the exchange rate moved. Undefined when they are not all in one currency.
 */
function charged(store: Store, list: readonly FlowTx[]): number[] | undefined {
  const of = (f: FlowTx, abroad: boolean) => (abroad && f.t.original && !f.t.splits?.length ? { currency: f.t.original.currency, amount: f.t.original.amount } : { currency: store.account(f.t.accountId)?.currency ?? 'GBP', amount: f.t.amount });
  for (const abroad of [true, false]) {
    const all = list.map((f) => of(f, abroad));
    if (all.every((x) => x.currency === all[0]!.currency && x.amount !== 0)) return all.map((x) => Math.abs(toMinor(x.amount)));
  }
  return undefined;
}

/** One payment, as it is priced: what it was in pounds, and in the currency it was charged in. */
interface Priced {
  date: string;
  minor: number;
  charged: number;
}

/**
 * A bill that comes as several payments on one day (two lines on a phone bill, a payment each) is priced by the
 * day's total. It is one when the last three days it was paid on had several, as the middle of the three counts.
 * A day with another number of payments, such as one taken twice, says nothing of its price and is left out.
 */
function billTotals(payments: readonly Priced[]): readonly Priced[] {
  const days = new Map<string, Priced[]>();
  for (const p of payments) (days.get(p.date) ?? days.set(p.date, []).get(p.date)!).push(p);
  const usual = median([...days.values()].slice(-3).map((day) => day.length));
  if (usual < 2) return payments;
  const whole = [...days.values()].filter((day) => day.length === usual);
  if (whole.length < RECURRING_RULES.minPayments) return payments;
  return whole.map((day) => day.reduce((sum, p) => ({ date: p.date, minor: sum.minor + p.minor, charged: sum.charged + p.charged })));
}

/**
 * When the next payment is due. Monthly, quarterly and annual payments keep their day of the month, so they
 * step by calendar months. A last payment on a month's last day may have been cut short by the month: the
 * latest day of the last three is the one they keep. Weekly payments step by days, and so do those as often
 * as monthly that mostly come whole weeks apart (every four weeks), give or take a day for a bank holiday.
 * Only those: a calendar quarter is often 91 days, which is 13 weeks.
 */
function nextPayment(dates: readonly string[], usual: number, months: number | undefined): string {
  const last = dates.at(-1)!;
  if (!months) return addDays(last, Math.round(usual));
  const next = addMonths(last, months);
  if (last !== endOfMonth(last)) return next;
  const day = Math.max(...dates.slice(-3).map((d) => Number(d.slice(8))));
  const end = endOfMonth(next);
  return day < Number(end.slice(8)) ? `${next.slice(0, 8)}${String(day).padStart(2, '0')}` : end;
}

/**
 * Whether a bill as often as monthly, mostly whole weeks apart, is paid on a weekday of the month (its first
 * Monday, its last Friday) rather than every four weeks. Those come four weeks apart, or five about one time in
 * three. A four-weekly bill is five apart only when a payment is a week late, and the next is then three after it.
 * A missed one leaves eight, and a bank holiday moves a payment by four days at most.
 */
function onMonthlyWeekday(intervals: readonly number[], usual: number): boolean {
  const about = (days: number) => intervals.filter((iv) => Math.abs(iv - days) <= 1).length;
  const other = usual === 35 ? 28 : 35;
  return about(other) - about(2 * usual - other) > intervals.length / 8;
}

const byDate = (a: FlowTx, b: FlowTx) => (a.t.date < b.t.date ? -1 : a.t.date > b.t.date ? 1 : 0);

/**
 * Groups payments by payee and account. A payee paid from several accounts one after another (a
 * subscription moved to a new card) is one group; paid from several accounts at the same time, it
 * stays one group per account.
 */
function groupPayments(list: FlowTx[]): [string, FlowTx[]][] {
  const byPayee = new Map<string, Map<string, FlowTx[]>>();
  for (const f of list) {
    const payee = (f.t.payee ?? cleanPayee(f.t.description)).trim().toLowerCase();
    const accounts = byPayee.get(payee) ?? byPayee.set(payee, new Map()).get(payee)!;
    (accounts.get(f.t.accountId) ?? accounts.set(f.t.accountId, []).get(f.t.accountId)!).push(f);
  }
  const out: [string, FlowTx[]][] = [];
  for (const [payee, accounts] of byPayee) {
    const runs = [...accounts].map(([accountId, l]) => ({ accountId, list: l.sort(byDate) }));
    runs.sort((a, b) => byDate(a.list[0]!, b.list[0]!));
    const sequential = runs.every((r, i) => i === 0 || diffDays(r.list[0]!.t.date, runs[i - 1]!.list.at(-1)!.t.date) <= RECURRING_RULES.handoverOverlapDays);
    if (runs.length > 1 && sequential) out.push([`${runs.map((r) => r.accountId).join('+')}|${payee}`, runs.flatMap((r) => r.list)]);
    else for (const r of runs) out.push([`${r.accountId}|${payee}`, r.list]);
  }
  return out;
}

export function detectRecurring(store: Store, on: string = today()): RecurringItem[] {
  const R = RECURRING_RULES;
  const cats = new CategoryIndex(store.categories);
  const from = addDays(on, -R.lookbackDays);
  const payments = flows(store, addDays(on, -R.annualLookbackDays), on).filter((f) => f.cls === 'spending' && f.minor > 0 && f.t.category !== 'cash-withdrawal');
  const recent = payments.filter((f) => f.t.date >= from);
  const out: RecurringItem[] = [];
  /** The payments found regular so far: one is never in two items. */
  const found = new Set<string>();
  // The payments of the usual days at any interval, then those further back too, for the yearly ones alone.
  const groups = [...groupPayments(recent).map((g) => [...g, false] as const), ...groupPayments(payments).map((g) => [...g, true] as const)];
  for (const [key, list, yearlyOnly] of groups) {
    if (list.length < R.minPayments) continue;
    list.sort(byDate);
    // Several payments on one day (e.g. split bills) count once for cadence purposes.
    const dates = [...new Set(list.map((f) => f.t.date))];
    if (dates.length < R.minPayments) continue;
    const intervals = dates.slice(1).map((d, i) => diffDays(dates[i]!, d));
    const m = median(intervals);
    const cadence = CADENCES.find((c) => m >= c.min && m <= c.max);
    if (!cadence) continue;
    if (yearlyOnly && (cadence.id !== 'annual' || dates.at(-1)! < from || list.some((f) => found.has(f.t.id)))) continue;
    const onTime = intervals.filter((iv) => Math.abs(iv - m) <= Math.max(R.minSlackDays, m * R.slack)).length / intervals.length;
    if (onTime < R.minOnTime) continue;
    const inOwnCurrency = charged(store, list);
    const bills = billTotals(list.map((f, i) => ({ date: f.t.date, minor: f.minor, charged: inOwnCurrency?.[i] ?? f.minor })));
    const pounds = bills.map((b) => b.minor);
    const typical = median(pounds.slice(-3));
    // Whether it is steady, and whether its price changed, go by what was charged; what it costs, by pounds.
    const amounts = bills.map((b) => b.charged);
    const recent = amounts.slice(-3);
    const spread = median(amounts.map((a) => Math.abs(a - median(amounts)))) / Math.max(1, median(amounts));
    if (spread > R.maxSpread && new Set(recent).size > 1) continue;
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const wholeWeeks = cadence.months === 1 && m % 7 === 0 && intervals.filter((iv) => Math.abs(iv - m) <= 1).length > intervals.length / 2;
    const nextDate = nextPayment(dates, m, wholeWeeks ? undefined : cadence.months);
    const perMonth = wholeWeeks && !onMonthlyWeekday(intervals, m) ? 52 / (m / 7) / 12 : cadence.perMonth;
    const active = diffDays(last.t.date, on) <= m * R.activeWithin;
    const firstAmount = amounts[0]!;
    const lastAmount = amounts[amounts.length - 1]!;
    let priceChange: RecurringItem['priceChange'];
    if (cadence.id !== 'weekly' && Math.abs(lastAmount - firstAmount) / Math.max(1, firstAmount) > R.priceChange && new Set(recent).size === 1) {
      const changedAt = bills.findLast((b) => b.charged !== lastAmount);
      // Both in pounds as the last was: the change in price alone.
      const now = pounds[pounds.length - 1]!;
      priceChange = { from: fromMinor(Math.round((now * firstAmount) / lastAmount)), to: fromMinor(now), date: changedAt ? addDays(changedAt.date, 1) : last.t.date };
    }
    const payee = last.t.payee ?? cleanPayee(last.t.description);
    for (const f of list) found.add(f.t.id);
    out.push({
      key,
      payee,
      categoryName: cats.name(last.t.category),
      cadence: cadence.id,
      typicalAmount: fromMinor(typical),
      monthlyCost: fromMinor(Math.round(typical * perMonth)),
      annualCost: fromMinor(Math.round(typical * perMonth * 12)),
      count: list.length,
      firstDate: first.t.date,
      lastDate: last.t.date,
      nextDate,
      active,
      accountId: last.t.accountId,
      transactionIds: list.map((f) => f.t.id),
      ...(last.t.category ? { category: last.t.category } : {}),
      ...(priceChange ? { priceChange } : {}),
    });
  }
  return out.sort((a, b) => Number(b.active) - Number(a.active) || b.monthlyCost - a.monthlyCost);
}
