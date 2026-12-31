// Which loans to a participator (you, as the company's director and shareholder) each repayment repays, with
// the rule on repaying and borrowing again (CTA 2010 s464ZA(1); docs/FORMULAS.md §22, "Tax on loans to
// participators"). Pure: integer pence and ISO dates in, and what each loan was repaid with out. The tax on
// it is analytics/corporation-tax.ts's.

import { addDays, type ISODate } from './dates';
import { S455_REBORROWING } from './uk';

/** Money on the director's loan: positive when the company paid you, negative when it was paid (or credited) back. */
export interface LoanMove {
  date: ISODate;
  amount: number;
  /** A credit that is itself income of yours for income tax (a dividend or salary put to the loan): s464ZA(6) leaves it out of the rule. */
  taxed?: boolean;
}

/** One repayment's part of a loan. */
export interface LoanRepaid {
  /** Its place in `repayments`. */
  by: number;
  amount: number;
  /** When it counts for the loan: the repayment's day, or the loan's when that is later (repaid first, and borrowed again). */
  date: ISODate;
  /** Whether s464ZA(1) set it against this loan, and not an earlier one. */
  matched: boolean;
}

/** What you were lent on one day in one row: only what took you into debt, or further into it. */
export interface Loan {
  date: ISODate;
  amount: number;
  /** The accounting period it was made in: 0 before the first, then 1, 2… */
  period: number;
  repaid: LoanRepaid[];
}

export interface LoanRepayment {
  date: ISODate;
  /** What it paid off: what is over what you owed is money the company owes you. */
  amount: number;
  taxed: boolean;
  /** What you owed just before it. */
  owedBefore: number;
  /** What s464ZA(1) took from the loans of each period, to set against new borrowing. */
  taken: { period: number; amount: number }[];
}

/** The last day a period of 30 days beginning on `date` has: both of its ends count. */
export const thirtyDaysFrom = (date: ISODate): ISODate => addDays(date, S455_REBORROWING.days - 1);

const total = (list: readonly { amount: number }[]): number => list.reduce((s, x) => s + x.amount, 0);

/**
 * Each loan with what repaid it. `moves` are in the order they happened; `periods` are the first days of the
 * company's accounting periods.
 *
 * A repayment pays off the oldest loan first. But where, in 30 days, repayments of loans made in one period come
 * to £5,000 or more and so do loans made in a later one, the repayments are of the later loans, up to the lesser
 * of the two (s464ZA(1)), whichever came first. "Any period of 30 days" will do, so each that ends or begins on
 * the day of a loan or a repayment is tried, the earliest first (CTM61630): no other holds more. In it the
 * oldest loans' repayments go first, the earliest of them first, to the earliest of the new loans. New loans
 * count only as far as they are not themselves paid back in the same 30 days (s464ZA(2)).
 *
 * Which 30 days come first must not settle the tax, nor £1 lent between two other loans. So the £5,000 is of all
 * that was repaid, and lent, in the 30 days, whatever of it others that overlap them have matched; only what is
 * left is then matched, so no amount is twice (s464ZA(4) and (5)). For each period, that is with all lent since.
 * A repayment matched with one period's loan can go on to a later period's, as one of that loan could. And what
 * else was repaid in any 30 days with a repayment matched stays on the loans it paid; what is repaid after goes
 * to the oldest loan then owed.
 */
export function matchLoans(moves: readonly LoanMove[], periods: readonly ISODate[]): { loans: Loan[]; repayments: LoanRepayment[] } {
  const loans: Loan[] = [];
  const repayments: LoanRepayment[] = [];
  let owed = 0; // Negative: the company owes you.
  for (const m of moves) {
    const before = Math.max(0, owed);
    owed += m.amount;
    const change = Math.max(0, owed) - before;
    if (change > 0) loans.push({ date: m.date, amount: change, period: periods.filter((p) => p <= m.date).length, repaid: [] });
    else if (change < 0) repayments.push({ date: m.date, amount: -change, taxed: Boolean(m.taxed), owedBefore: before, taken: [] });
  }

  interface Part {
    by: number;
    of: number;
    amount: number;
    matched: boolean;
    /** The period of the loan it would have paid: its own loan's, unless the rule matched it with a newer one. */
    from: number;
  }
  /** What is settled of which repayment paid which loan; the rest goes to the oldest loans. */
  const settled = new Set<Part>();
  /** Every part, by the repayment and by the loan it is of. */
  const share = (): { by: Part[][]; of: Part[][] } => {
    const parts = { by: repayments.map((): Part[] => []), of: loans.map((): Part[] => []) };
    const [rest, left] = [repayments.map((r) => r.amount), loans.map((l) => l.amount)];
    const add = (x: Part) => {
      parts.by[x.by]!.push(x);
      parts.of[x.of]!.push(x);
      rest[x.by]! -= x.amount;
      left[x.of]! -= x.amount;
    };
    settled.forEach(add);
    let oldest = 0;
    repayments.forEach((_, by) => {
      while (rest[by]! > 0 && oldest < loans.length) {
        if (left[oldest]! > 0) add({ by, of: oldest, amount: Math.min(rest[by]!, left[oldest]!), matched: false, from: loans[oldest]!.period });
        if (left[oldest]! <= 0) oldest++;
      }
    });
    return parts;
  };

  const threshold = S455_REBORROWING.repaid * 100;
  let parts = share();
  // Every 30 days that ends or begins on a loan or a repayment, the earliest first, with those in it.
  const inDays = (start: ISODate, list: readonly { date: ISODate }[]) => list.flatMap((x, i) => (x.date >= start && x.date <= thirtyDaysFrom(start) ? [i] : []));
  const windows = [...new Set([...loans, ...repayments].flatMap((x) => [addDays(x.date, 1 - S455_REBORROWING.days), x.date]))]
    .sort()
    .map((start) => ({ start, end: thirtyDaysFrom(start), loans: inDays(start, loans), repayments: inDays(start, repayments) }))
    .filter((w) => w.loans.length && w.repayments.length);
  /** One use of the rule in a window; false when it does not apply. */
  const apply = (w: (typeof windows)[number]): boolean => {
    /** What of each new loan is not repaid in the 30 days, nor matched already. */
    const free = new Map(w.loans.map((of) => [of, loans[of]!.amount - total(parts.of[of]!.filter((x) => x.matched || repayments[x.by]!.date <= w.end))]));
    /** And with what is matched already: all that was lent in the 30 days and not repaid in them. */
    const lent = (of: number) => free.get(of)! + total(parts.of[of]!.filter((x) => x.matched));
    // By the period of the loan it paid, the oldest first, and in each the earliest repayment.
    const paid = w.repayments.flatMap((by) => (repayments[by]!.taxed || repayments[by]!.date < S455_REBORROWING.from ? [] : parts.by[by]!)).sort((x, y) => x.from - y.from);
    const before = (period: number) => paid.filter((x) => x.from < period);
    /** Those a loan of the period can still take: the ones on an older loan, if only because the rule put them there. */
    const movable = (period: number) => before(period).filter((x) => loans[x.of]!.period < period);
    const since = (period: number) => w.loans.filter((of) => loans[of]!.period >= period);
    // The £5,000 is of all there is in the 30 days, and what is matched only the rest: nothing left of either, and there is no more to do.
    const met = [...new Set(w.loans.map((of) => loans[of]!.period))].filter(
      (period) => total(before(period)) >= threshold && since(period).reduce((n, of) => n + lent(of), 0) >= threshold && movable(period).length > 0 && since(period).some((of) => free.get(of)! > 0),
    );
    if (!met.length) return false;
    // The rule moves only what it matches: all else repaid by the end of the 30 days paid what it did.
    repayments.forEach((r, by) => {
      if (r.date <= w.end) for (const x of parts.by[by]!) settled.add(x);
    });
    const taking = new Set<number>();
    let held = w.end;
    // The newest first, whose loans can take a repayment of any period before: so each period met gets all it can.
    for (const period of met.sort((a, b) => b - a)) {
      for (const x of movable(period)) {
        for (const of of since(period)) {
          const amount = Math.min(x.amount, free.get(of)!);
          if (!amount) continue;
          settled.add({ by: x.by, of, amount, matched: true, from: x.from });
          // That much of it no longer paid the older loan, which if it was matched with that is free again.
          x.amount -= amount;
          if (x.matched && free.has(x.of)) free.set(x.of, free.get(x.of)! + amount);
          free.set(of, free.get(of)! - amount);
          taking.add(of);
          const last = thirtyDaysFrom(repayments[x.by]!.date);
          if (last > held) held = last;
        }
        if (!x.amount) settled.delete(x);
      }
    }
    // So does what is repaid later in any 30 days with a repayment matched, but for what the matched loans have no room for now.
    repayments.forEach((r, by) => {
      if (r.date <= w.end) return;
      for (const x of parts.by[by]!) {
        if (x.matched) continue;
        if (taking.has(x.of)) settled.delete(x);
        else if (r.date <= held) settled.add(x);
      }
    });
    parts = share();
    return true;
  };
  // A match can leave a loan it took a repayment from available in an earlier window. That loan is within 30 days
  // of the repayment, or the window has the repayment in it: so after each, again from the first that can be.
  for (let i = 0; i < windows.length; ) {
    const w = windows[i]!;
    if (apply(w)) i = windows.findIndex((x) => x.end >= addDays(w.start, 1 - S455_REBORROWING.days));
    else i++;
  }

  parts.of.forEach((list, of) => {
    const loan = loans[of]!;
    for (const x of list) {
      const { date } = repayments[x.by]!;
      if (x.matched) repayments[x.by]!.taken.push({ period: x.from, amount: x.amount });
      loan.repaid.push({ by: x.by, amount: x.amount, date: date > loan.date ? date : loan.date, matched: x.matched });
    }
  });
  return { loans, repayments };
}
