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

/** Each loan with what repaid it, and each repayment with what the rule took of it. */
export interface MatchedLoans {
  loans: Loan[];
  repayments: LoanRepayment[];
}

/** So much of a repayment, on a loan. */
interface Part {
  by: number;
  of: number;
  amount: number;
  matched: boolean;
  /** The period of the loan it paid before the rule moved it. */
  from: number;
}
type Parts = { by: Part[][]; of: Part[][] };
/** 30 days, both ends counted, with the loans and repayments in them. */
interface Window {
  start: ISODate;
  end: ISODate;
  loans: number[];
  repayments: number[];
}
/** What is settled of which repayment paid which loan, by every 30 days used so far, and the last day of any of them. */
interface Settled {
  parts: readonly Part[];
  upTo: ISODate;
}
const NOTHING: Settled = { parts: [], upTo: '' };
/** Whether each period's loans are taken alone: those repaid, the new ones, or both. */
type Alone = 'repaid' | 'new' | 'both';
/** What the rule can match in them: of these parts of repayments, into this much of these loans. */
interface Operation {
  /** The period of the earliest of the loans it is for: with all later ones, against the repayments of all earlier. */
  period: number;
  taking: Part[];
  into: { of: number; free: number }[];
}

const BACK = S455_REBORROWING.days - 1;
const matchable = (op: Operation): number => Math.min(total(op.taking), op.into.reduce((n, l) => n + l.free, 0));
/** The first day each 30 that holds something another does not can begin on: as something comes in at its end, and once something has gone at its start. */
const starts = (book: LoanBook): ISODate[] => [...book.loans, ...book.repayments].flatMap((x) => [addDays(x.date, -BACK), addDays(x.date, 1)]);

/** The loans and repayments there were, and the rule's operations on them one at a time: nothing here says in what order. */
class LoanBook {
  readonly loans: Omit<Loan, 'repaid'>[] = [];
  readonly repayments: Omit<LoanRepayment, 'taken'>[] = [];

  constructor(moves: readonly LoanMove[], periods: readonly ISODate[]) {
    let owed = 0; // Negative: the company owes you.
    for (const m of moves) {
      const before = Math.max(0, owed);
      owed += m.amount;
      const change = Math.max(0, owed) - before;
      if (change > 0) this.loans.push({ date: m.date, amount: change, period: periods.filter((p) => p <= m.date).length });
      else if (change < 0) this.repayments.push({ date: m.date, amount: -change, taxed: Boolean(m.taxed), owedBefore: before });
    }
  }

  windows(starts: readonly ISODate[]): Window[] {
    const inDays = (start: ISODate, end: ISODate, list: readonly { date: ISODate }[]) => list.flatMap((x, i) => (x.date >= start && x.date <= end ? [i] : []));
    return [...new Set(starts)]
      .sort()
      .map((start) => ({ start, end: thirtyDaysFrom(start) }))
      .map(({ start, end }) => ({ start, end, loans: inDays(start, end, this.loans), repayments: inDays(start, end, this.repayments) }))
      .filter((w) => w.loans.length && w.repayments.length);
  }

  /** Every part: those settled, and the rest of each repayment on the oldest loans still owed. */
  share(settled: readonly Part[]): Parts {
    const parts: Parts = { by: this.repayments.map(() => []), of: this.loans.map(() => []) };
    const [rest, left] = [this.repayments.map((r) => r.amount), this.loans.map((l) => l.amount)];
    const add = (x: Part) => {
      parts.by[x.by]!.push(x);
      parts.of[x.of]!.push(x);
      rest[x.by]! -= x.amount;
      left[x.of]! -= x.amount;
    };
    settled.forEach(add);
    let oldest = 0;
    this.repayments.forEach((_, by) => {
      while (rest[by]! > 0 && oldest < this.loans.length) {
        if (left[oldest]! > 0) add({ by, of: oldest, amount: Math.min(rest[by]!, left[oldest]!), matched: false, from: this.loans[oldest]!.period });
        if (left[oldest]! <= 0) oldest++;
      }
    });
    return parts;
  }

  /**
   * What the rule can match in 30 days, as things stand: for the loans of each period in them and those after it, the
   * repayments of loans made before it, all together; or each period's `alone`. None where either comes to under £5,000.
   */
  operations(w: Window, parts: Parts, alone?: Alone): Operation[] {
    const threshold = S455_REBORROWING.repaid * 100;
    // What of each new loan is not repaid in the 30 days (s464ZA(2)), nor matched already (4).
    const free = w.loans.map((of) => ({ of, free: this.loans[of]!.amount - total(parts.of[of]!.filter((x) => x.matched || this.repayments[x.by]!.date <= w.end)) })).filter((l) => l.free > 0);
    // What of the repayments is not matched already (5), nor your income (6), by the period of the loan it paid: the oldest first.
    const paid = w.repayments.flatMap((by) => (this.repayments[by]!.taxed || this.repayments[by]!.date < S455_REBORROWING.from ? [] : parts.by[by]!.filter((x) => !x.matched))).sort((x, y) => x.from - y.from || x.by - y.by || x.of - y.of);
    return [...new Set(free.map((l) => this.loans[l.of]!.period))]
      .sort((a, b) => a - b)
      .flatMap((period) => {
        const [earlier, into] = [paid.filter((x) => x.from < period), free.filter((l) => this.loans[l.of]!.period >= period)];
        const made = alone === 'repaid' || alone === 'both' ? [...new Set(earlier.map((x) => x.from))].map((from) => earlier.filter((x) => x.from === from)) : [earlier];
        const lent = alone === 'new' || alone === 'both' ? into.filter((l) => this.loans[l.of]!.period === period) : into;
        return made.map((taking) => ({ period, taking, into: lent }));
      })
      .filter((op) => total(op.taking) >= threshold && op.into.reduce((n, l) => n + l.free, 0) >= threshold);
  }

  /**
   * What is settled once it has: what it matched, and all else repaid by the end of the 30 days, which stays on the
   * loans it paid. A later repayment settled already, of a loan it has now repaid, has that much less to pay there, and
   * goes to the oldest loan owed: no loan is ever repaid more than it was.
   */
  settle(w: Window, op: Operation, parts: Parts, settled: Settled, shared = false): Settled {
    const upTo = w.end > settled.upTo ? w.end : settled.upTo;
    const kept = parts.by.flatMap((list, by) => (this.repayments[by]!.date <= upTo ? list : []));
    // Each used as far as it goes, in the order given; or each in proportion, what is left over by rounding a penny at a time.
    const inShares = (list: readonly number[], amount: number): number[] => {
      const all = list.reduce((n, x) => n + x, 0);
      const each = list.map((x) => Number((BigInt(x) * BigInt(amount)) / BigInt(all)));
      let over = amount - each.reduce((n, x) => n + x, 0);
      return each.map((x, i) => (over > 0 && x < list[i]! ? (over--, x + 1) : x));
    };
    const amount = matchable(op);
    const using = shared ? inShares(op.taking.map((x) => x.amount), amount) : op.taking.map((x) => x.amount);
    const filling = shared ? inShares(op.into.map((l) => l.free), amount) : op.into.map((l) => l.free);
    const free = op.into.map((l, i) => ({ of: l.of, free: filling[i]! }));
    const matched: Part[] = [];
    const left = new Map<Part, number>();
    for (const [i, x] of op.taking.entries()) {
      let rest = using[i]!;
      for (const l of free) {
        const part = Math.min(rest, l.free);
        if (!part) continue;
        matched.push({ by: x.by, of: l.of, amount: part, matched: true, from: x.from });
        rest -= part;
        l.free -= part;
      }
      left.set(x, x.amount - using[i]! + rest);
    }
    const others = kept.flatMap((x) => (!left.has(x) || left.get(x) === x.amount ? [x] : left.get(x) ? [{ ...x, amount: left.get(x)! }] : []));
    for (const { of } of op.into) {
      let over = total([...others, ...matched].filter((x) => x.of === of)) - this.loans[of]!.amount;
      for (let i = others.length - 1; i >= 0 && over > 0; i--) {
        const x = others[i]!;
        if (x.of !== of || x.matched || this.repayments[x.by]!.date <= w.end) continue;
        const less = Math.min(over, x.amount);
        others.splice(i, 1, ...(x.amount > less ? [{ ...x, amount: x.amount - less }] : []));
        over -= less;
      }
    }
    return { parts: [...others, ...matched], upTo };
  }

  /** The earliest day of what an operation matches. */
  firstUsed(op: Operation): ISODate {
    let amount = matchable(op);
    const dates = op.taking.flatMap((x, i) => (total(op.taking.slice(0, i)) < amount ? [this.repayments[x.by]!.date] : []));
    for (const l of op.into) {
      if (amount > 0) dates.push(this.loans[l.of]!.date);
      amount -= l.free;
    }
    return dates.sort()[0]!;
  }

  result(parts: Parts): MatchedLoans {
    const repayments = this.repayments.map((r): LoanRepayment => ({ ...r, taken: [] }));
    const loans = this.loans.map((loan, of): Loan => ({
      ...loan,
      repaid: parts.of[of]!.map((x) => {
        const { date } = this.repayments[x.by]!;
        if (x.matched) repayments[x.by]!.taken.push({ period: x.from, amount: x.amount });
        return { by: x.by, amount: x.amount, date: date > loan.date ? date : loan.date, matched: x.matched };
      }),
    }));
    return { loans, repayments };
  }
}

/**
 * Each loan with what repaid it. `moves` are in the order they happened; `periods` are the first days of the
 * company's accounting periods.
 *
 * A repayment pays off the oldest loan first (CTM61600). But where, in any 30 days, repayments of loans made in one
 * period come to £5,000 or more, and so do loans made in later ones, the repayments are of the later loans, up to
 * the lesser of the two (s464ZA(1)), whichever came first. The oldest loans' repayments go first, the earliest of
 * them first, to the earliest of the new loans. New loans count only as far as they are not paid back in the same
 * 30 days (s464ZA(2)).
 *
 * Each such match is an operation of the rule, one after another. An amount that one has used, of a repayment or of a
 * loan, is in no later one, nor in its £5,000 (s464ZA(4) and (5)): with £4,000 of a repayment left, there is no more
 * to match. What else was repaid by the end of the 30 days stays on the loans it paid, and what is repaid after them
 * goes to the oldest loan then owed, one whose repayment was matched among them.
 *
 * The Act gives no order to take the 30 days in, and it can settle which year is taxed. This is HMRC's: the earliest
 * first (CTM61630). Many 30 days hold the first repayment and new loan it applies to. Of those, the one that matches
 * the most, that loan among it, is taken, as "any period of 30 days" will do: else one that ends with the first new loan would leave the next,
 * a few days on, short of £5,000. `otherReadings` has the other orders.
 */
export function matchLoans(moves: readonly LoanMove[], periods: readonly ISODate[]): MatchedLoans {
  const book = new LoanBook(moves, periods);
  const windows = book.windows(starts(book));
  let settled = NOTHING;
  let parts = book.share(settled.parts);
  for (let i = 0; i < windows.length; ) {
    const w = windows[i]!;
    const most = (ops: readonly Operation[]) => ops.reduce<Operation | undefined>((best, op) => (best && matchable(best) >= matchable(op) ? best : op), undefined);
    const first = most(book.operations(w, parts));
    if (!first) {
      i++;
      continue;
    }
    // The first day of what it would match, and the last day of these 30: others that hold both may match more.
    const since = book.firstUsed(first);
    let best = { w, op: first, amount: matchable(first) };
    for (let j = i; j < windows.length && windows[j]!.start <= since; j++) {
      if (windows[j]!.end < w.end) continue;
      // One for later loans alone would leave out the loan first matched.
      const op = most(book.operations(windows[j]!, parts).filter((x) => x.period <= first.period));
      if (op && matchable(op) > best.amount) best = { w: windows[j]!, op, amount: matchable(op) };
    }
    settled = book.settle(best.w, best.op, parts, settled);
    parts = book.share(settled.parts);
    // A loan whose own repayment was matched with another is open to the rule again, in 30 days that hold both.
    i = windows.findIndex((x) => x.end >= w.start);
  }
  return book.result(parts);
}

/** How many ways of taking the rule's operations are gone through, and how many loans and repayments looked at in all, before the rest are left: a page waits for it. */
const MOST_STATES = 2_000;
const MOST_LOOKED_AT = 100_000;
/** Up to this many parts, or new loans, in every order; past it, each of them first, and each last. */
const MOST_IN_EVERY_ORDER = 4;

/** The orders to take a list in: what comes first is used up, and what comes last may be left. */
function ordersOf<T>(list: readonly T[]): T[][] {
  if (list.length < 2) return [[...list]];
  if (list.length <= MOST_IN_EVERY_ORDER) return list.flatMap((x, i) => ordersOf(list.filter((_, j) => j !== i)).map((rest) => [x, ...rest]));
  return list.flatMap((x, i) => {
    const rest = list.filter((_, j) => j !== i);
    return [[x, ...rest], [...rest, x]];
  });
}

/** What the loans come to by the other readings of the rule, each once. */
export interface OtherReadings {
  /** The 30 days, the repayments in them and the new loans each taken in any other order: the Act gives none of these. */
  orders: MatchedLoans[];
  /**
   * With only the 30 days that begin or end on a repayment, as HMRC's example in CTM61640 takes them. A new loan repaid within
   * 30 days of the first repayment is then left out by (2). The Act's "any period of 30 days" is against it.
   */
  byRepayment: MatchedLoans[];
  /** The 30 days in any order, with each match made of all the repayments it can be in proportion. */
  shared: MatchedLoans[];
  /** The 30 days in any order, with the £5,000 and the match of one period's loans alone: of those repaid, of the new ones, or of both. The Act speaks of "an" accounting period. */
  byPeriod: MatchedLoans[];
  /** False when there are too many orders to go through, and some are not here. A match can be split in any shares, and those are never all here. */
  all: boolean;
  /** The first day of the earliest 30 that the rule applies in, and the last of the latest; undefined when it applies in none. */
  reach?: { from: ISODate; to: ISODate };
  /** Whether there is, or can be, any other reading than `matchLoans`'s. */
  open: boolean;
}

export function otherReadings(moves: readonly LoanMove[], periods: readonly ISODate[]): OtherReadings {
  const book = new LoanBook(moves, periods);
  const key = (parts: Parts) => parts.by.map((list) => list.map((x) => `${x.of}:${x.amount}:${Number(x.matched)}`).sort().join()).join('|');
  let all = true;
  let open = false;
  let looked = 0;
  let reach: { from: ISODate; to: ISODate } | undefined;
  const go = (windows: readonly Window[], how: 'orders' | 'shared' | Alone = 'orders'): MatchedLoans[] => {
    const found = new Map<string, MatchedLoans>();
    const seen = new Set<string>();
    const size = windows.reduce((n, w) => n + w.loans.length + w.repayments.length, book.loans.length + book.repayments.length);
    const until = looked + MOST_LOOKED_AT / 6;
    const from = (settled: Settled): void => {
      const parts = book.share(settled.parts);
      const at = key(parts);
      // By what is settled, as the rest is open to the next match: the same loans repaid by the same is not the same state.
      const state = settled.upTo + settled.parts.map((x) => `${x.by}:${x.of}:${x.amount}:${Number(x.matched)}`).sort().join();
      if (seen.has(state)) return;
      if (seen.size >= MOST_STATES || looked + size > until) {
        all = false;
        return;
      }
      seen.add(state);
      looked += size;
      let more = false;
      for (const w of windows) {
        for (const op of book.operations(w, parts, how === 'orders' || how === 'shared' ? undefined : how)) {
          more = true;
          reach = { from: reach && reach.from < w.start ? reach.from : w.start, to: reach && reach.to > w.end ? reach.to : w.end };
          const [paid, lent] = [total(op.taking), op.into.reduce((n, l) => n + l.free, 0)];
          // Loans of several periods, repaid or new: added together, or each alone.
          if (new Set(op.taking.map((x) => x.from)).size > 1 || new Set(op.into.map((l) => book.loans[l.of]!.period)).size > 1) open = true;
          // All of one and all of the other leave nothing to choose, and nor does one of each, but for what goes with what.
          if ((op.taking.length > 1 && (op.into.length > 1 || paid > lent)) || (op.into.length > 1 && lent > paid)) open = true;
          if (how === 'shared') {
            looked += book.loans.length + book.repayments.length;
            from(book.settle(w, op, parts, settled, true));
            continue;
          }
          if (Math.max(op.taking.length, op.into.length) > MOST_IN_EVERY_ORDER) all = false;
          // All of one side used, the order only says what goes with what: each way is a state of its own where that matters.
          for (const taking of ordersOf(op.taking)) {
            for (const into of ordersOf(op.into)) {
              if (looked > until) {
                all = false;
                break;
              }
              looked += book.loans.length + book.repayments.length;
              from(book.settle(w, { ...op, taking, into }, parts, settled));
            }
          }
        }
      }
      if (!more) found.set(at, book.result(parts));
    };
    from(NOTHING);
    return [...found.values()];
  };
  // The latest first, so that what is found before too many is what is least like HMRC's order.
  const windows30 = book.windows(starts(book)).reverse();
  // Where the rule cannot begin, however many loans there are, nothing is open: this is the one reading.
  const plain = book.share(NOTHING.parts);
  if (!windows30.some((w) => book.operations(w, plain).length)) {
    const only = [book.result(plain)];
    return { orders: only, byRepayment: only, shared: only, byPeriod: only, all: true, open: false };
  }
  const orders = go(windows30);
  const shared = go(windows30, 'shared');
  const byPeriod = (['repaid', 'new', 'both'] as const).flatMap((alone) => go(windows30, alone));
  const byRepayment = go(book.windows(book.repayments.flatMap((r) => [addDays(r.date, -BACK), r.date])));
  // Matches that have nothing to do with each other can be taken in any order, and come to the same.
  const ends = new Set([...orders, ...shared, ...byPeriod].map((m) => JSON.stringify(m.loans.map((l) => l.repaid.map((r) => [r.by, r.amount, r.matched]).sort()))));
  if (!all) reach = { from: book.loans[0]?.date ?? '', to: '9999-12-31' };
  return { orders, byRepayment, shared, byPeriod, all, open: open || !all || ends.size > 1, ...(reach ? { reach } : {}) };
}
