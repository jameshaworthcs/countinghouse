// Which loan to a participator each repayment repays (src/shared/participator-loans.ts, FORMULAS.md §22, "Tax
// on loans to participators"): HMRC's worked examples of repaying and borrowing again (CTM61630, CTM61640)
// first, then properties over any loans and repayments. The tax on them is in corporation-tax.test.ts.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { addDays, type ISODate } from '../src/shared/dates';
import { matchLoans, otherReadings, type LoanMove, type MatchedLoans } from '../src/shared/participator-loans';
import { monthsAfter } from '../src/shared/uk';
import { earliestFirst, everyOrder, type Row } from './participator-loans-statute';

const moves = (...list: [ISODate, number][]): LoanMove[] => list.map(([date, pounds]) => ({ date, amount: pounds * 100 }));
/** What is left owed by `on` of the loans made in a period, in pounds. */
const left = (m: ReturnType<typeof matchLoans>, period: number, on: ISODate): number =>
  m.loans.filter((l) => l.period === period && l.date <= on).reduce((s, l) => s + l.amount - l.repaid.reduce((x, r) => (r.date <= on ? x + r.amount : x), 0), 0) / 100;

describe('HMRC’s examples of the 30-day rule', () => {
  const YEARS = ['2024-01-01', '2025-01-01'];
  it('CTM61630, 1, and 2 of a loan as big as its repayment: repaid two days before the period ends, borrowed again on the third day of the next', () => {
    expect(left(matchLoans(moves(['2024-03-01', 6_000], ['2024-12-29', -6_000], ['2025-01-03', 6_000]), YEARS), 1, '2024-12-31')).toBe(6_000);
    // £10,000 repaid of £12,000: £6,000 of it is of the new loan, and £4,000 of the old.
    const m = matchLoans(moves(['2024-03-01', 12_000], ['2024-12-29', -10_000], ['2025-01-03', 6_000]), YEARS);
    expect([left(m, 1, '2024-12-31'), left(m, 2, '2025-12-31')]).toEqual([8_000, 0]);
  });

  it('CTM61630, 3: loans before and after the repayment, all within 30 days of it', () => {
    const m = matchLoans(moves(['2015-02-01', 2_500_000], ['2016-01-11', 50_000], ['2016-01-27', -2_500_000], ['2016-01-29', 100_000], ['2016-02-25', 150_000]), ['2014-05-01', '2015-05-01']);
    expect([left(m, 1, '2016-01-31'), left(m, 2, '2016-04-30')]).toEqual([300_000, 0]);
    expect(m.repayments[0]!.taken).toEqual([5_000_000, 10_000_000, 15_000_000].map((amount) => ({ period: 1, amount })));
  });

  it('CTM61640: several of each, by the 30-day rule alone', () => {
    const m = matchLoans(moves(['2014-01-01', 50_000], ['2014-11-01', -20_000], ['2014-11-20', 10_000], ['2014-12-15', -10_000], ['2015-01-01', 25_000], ['2015-08-01', -35_000], ['2015-11-01', 55_000]), ['2014-01-01', '2015-01-01']);
    // £40,000 owed for the first period, not the £30,000 in the books; £10,000 of the January loan is repaid.
    expect(left(m, 1, '2014-12-31')).toBe(40_000);
    expect(m.loans.find((l) => l.date === '2015-01-01')!.repaid).toMatchObject([{ amount: 1_000_000, matched: true }]);
    // The August repayment is matched only if the November loan was arranged by then, which the books cannot say.
    expect([left(m, 1, '2015-09-30'), left(m, 2, '2015-12-31')]).toEqual([5_000, 70_000]);
  });

  it('does not apply to repayments before 20 March 2013', () => {
    const at = (day: ISODate) => matchLoans(moves(['2012-06-01', 6_000], [day, -6_000], ['2013-04-02', 6_000]), ['2012-04-01', '2013-04-01']);
    expect([left(at('2013-03-19'), 1, '2013-03-31'), left(at('2013-03-20'), 1, '2013-03-31')]).toEqual([0, 6_000]);
  });
});

describe('s464ZA(1) by its own words, worked out apart (participator-loans-statute.ts)', () => {
  const ZERO = '2025-01-01';
  const STARTS = [-366, 0, 365];
  const date = (day: number): ISODate => addDays(ZERO, day);
  /** The ends of the 9 months, a day among the repayments, and long after. */
  const DAYS = [273, 638, 10, 374, 900];
  const owed = (m: MatchedLoans): string => JSON.stringify(DAYS.map((d) => [0, 1, 2, 3].map((p) => m.loans.filter((l) => l.period === p && l.date <= date(d)).reduce((s, l) => s + l.amount - l.repaid.reduce((x, r) => (m.repayments[r.by]!.date <= date(d) ? x + r.amount : x), 0), 0))));
  // Lent in 2024, often in 2025 too, then lent and repaid around a year end. In £500s, so that sums are often just £5,000.
  const row = fc.record({ day: fc.integer({ min: -50, max: 50 }), amount: fc.oneof(fc.integer({ min: 1, max: 40 }).map((x) => x * 50_000), fc.constantFrom(499_999, 500_000, 500_001)), back: fc.boolean(), income: fc.integer({ min: 0, max: 9 }).map((x) => x === 0) });
  const history = fc
    .tuple(fc.integer({ min: 5, max: 30 }), fc.option(fc.integer({ min: 5, max: 30 }), { nil: null }), fc.boolean(), fc.array(row, { minLength: 3, maxLength: 7 }))
    .map(([first, second, late, rows]): Row[] =>
      [{ day: -214, pence: first * 100_000 }, ...(second && late ? [{ day: 200, pence: second * 100_000 }] : []), ...rows.map((r) => ({ day: (late ? 364 : 0) + r.day, pence: r.back ? -r.amount : r.amount, ...(r.back && r.income ? { income: true } : {}) }))].sort((a, b) => a.day - b.day || b.pence - a.pence),
    );
  const asMoves = (rows: readonly Row[]): LoanMove[] => rows.map((r) => ({ date: date(r.day), amount: r.pence, ...(r.income ? { taxed: true } : {}) }));
  const PERIODS = STARTS.map(date);

  it('over any history, is HMRC’s order, and every other reading is found', () => {
    let [ruled, open, whole] = [0, 0, 0];
    fc.assert(
      fc.property(history, (rows) => {
        const m = matchLoans(asMoves(rows), PERIODS);
        expect(owed(m)).toBe(earliestFirst(rows, STARTS, DAYS));
        if (!m.repayments.some((r) => r.taken.length)) return;
        ruled++;
        const others = otherReadings(asMoves(rows), PERIODS);
        const orders = everyOrder(rows, STARTS, DAYS, 1_500);
        const byRepayment = everyOrder(rows, STARTS, DAYS, 1_500, () => true);
        const apart = [{ repaid: true }, { lent: true }, { repaid: true, lent: true }].map((alone) => everyOrder(rows, STARTS, DAYS, 1_500, undefined, alone));
        if (!orders || !byRepayment || apart.some((x) => !x)) return;
        const byPeriod = new Set(apart.flatMap((x) => [...x!]));
        expect(orders.has(owed(m))).toBe(true);
        // Where it says that it did not try them all, what it found is still lawful.
        if (!others.all) {
          for (const x of others.orders) expect(orders.has(owed(x))).toBe(true);
          return;
        }
        whole++;
        expect(new Set(others.orders.map(owed))).toEqual(orders);
        expect(new Set(others.byRepayment.map(owed))).toEqual(byRepayment);
        expect(new Set(others.byPeriod.map(owed))).toEqual(byPeriod);
        // By every reading, no loan is repaid more than it was, and no repayment pays more or less than it was.
        for (const x of [m, ...others.shared, ...others.byPeriod, ...others.orders, ...others.byRepayment]) {
          for (const l of x.loans) expect(l.repaid.reduce((s, r) => s + r.amount, 0)).toBeLessThanOrEqual(l.amount);
          expect(x.repayments.map((r, by) => x.loans.flatMap((l) => l.repaid).filter((p) => p.by === by).reduce((s, p) => s + p.amount, 0))).toEqual(x.repayments.map((r) => r.amount));
        }
        // Any other answer, and it says that something is open.
        if (new Set([...orders, ...byPeriod]).size > 1) expect(others.open).toBe(true);
        if (orders.size > 1) open++;
      }),
      { numRuns: 500 },
    );
    expect(Math.min(ruled, open, whole)).toBeGreaterThan(40);
  }, 60_000);

  it('takes what is settled apart from what is still open, where the same repayments are on the same loans', () => {
    const rows: Row[] = [{ day: -214, pence: 700_000 }, { day: 200, pence: 600_000 }, { day: 363, pence: 600_000 }, { day: 363, pence: -1_800_000 }, { day: 364, pence: -100_000, income: true }, { day: 365, pence: 1_000_000 }, { day: 366, pence: -500_000, income: true }];
    const others = otherReadings(asMoves(rows), PERIODS);
    expect(others.all).toBe(true);
    expect(new Set(others.orders.map(owed))).toEqual(everyOrder(rows, STARTS, DAYS)!);
  });

  it('gives up on the other orders, and says so, when there are too many', () => {
    const rows = Array.from({ length: 400 }, (_, i): LoanMove => ({ date: addDays('2025-10-01', Math.floor(i / 2)), amount: i % 2 ? -600_000 : 610_000 }));
    expect(otherReadings([{ date: '2024-06-01', amount: 90_000_000 }, ...rows], PERIODS).all).toBe(false);
    // With nothing for the rule to match, there is one reading.
    expect(otherReadings([{ date: '2024-06-01', amount: 2_000_000 }, { date: '2025-06-01', amount: -2_000_000 }], PERIODS)).toMatchObject({ all: true, open: false, orders: [{}], byRepayment: [{}] });
  });
});

describe('any loans and repayments', () => {
  const START = '2024-10-01';
  const PERIODS = ['2024-01-01', '2025-01-01', '2026-01-01'];
  // Whole hundreds, so that sums are often just £5,000 and repayments often clear what is owed.
  const move = fc.record({ day: fc.integer({ min: 0, max: 520 }), hundreds: fc.integer({ min: 1, max: 200 }), back: fc.boolean(), taxed: fc.integer({ min: 0, max: 5 }).map((x) => x === 0) });
  const sorted = (list: LoanMove[]) => list.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  const history = fc.array(move, { minLength: 1, maxLength: 14 }).map((rows) => rows.map((r): LoanMove => ({ date: addDays(START, r.day), amount: (r.back ? -1 : 1) * r.hundreds * 10_000, ...(r.back && r.taxed ? { taxed: true } : {}) })));

  it('every penny repaid is of one loan, no loan is repaid more than it was, and what is left is what you owe', () => {
    fc.assert(
      fc.property(history, (list) => {
        const m = matchLoans(sorted([...list]), PERIODS);
        // Against the money itself, not only the matcher's own figures.
        expect(m.loans.reduce((s, l) => s + l.amount - l.repaid.reduce((x, r) => x + r.amount, 0), 0)).toBe(Math.max(0, list.reduce((s, x) => s + x.amount, 0)));
        m.repayments.forEach((r, by) => expect(m.loans.flatMap((l) => l.repaid).filter((x) => x.by === by).reduce((s, x) => s + x.amount, 0)).toBe(r.amount));
        for (const l of m.loans) {
          expect(l.repaid.every((r) => r.amount > 0)).toBe(true);
          expect(l.repaid.reduce((s, r) => s + r.amount, 0)).toBeLessThanOrEqual(l.amount);
          // Only the rule sets a repayment against a loan made after it.
          for (const r of l.repaid) if (!r.matched) expect(m.repayments[r.by]!.date >= l.date).toBe(true);
          for (const r of l.repaid) if (r.matched) expect(m.repayments[r.by]!.taxed).toBe(false);
        }
      }),
      { numRuns: 2_000 },
    );
  });

  /** What is left of each loan by `on`, with every repayment to the oldest first and no rule on borrowing again. */
  const oldestFirst = (list: readonly LoanMove[], on: ISODate) => {
    const loans: { date: ISODate; left: number }[] = [];
    let owed = 0;
    for (const m of list.filter((x) => x.date <= on)) {
      const before = Math.max(0, owed);
      owed += m.amount;
      let change = Math.max(0, owed) - before;
      if (change > 0) loans.push({ date: m.date, left: change });
      for (const l of loans) {
        if (change >= 0) break;
        const paid = Math.min(l.left, -change);
        l.left -= paid;
        change += paid;
      }
    }
    return loans;
  };
  it('£1 borrowed besides, on any day, moves what an earlier period owes by no more than £1', () => {
    let [matched, not] = [0, 0];
    fc.assert(
      fc.property(fc.integer({ min: 5_000, max: 30_000 }), fc.integer({ min: 0, max: 330 }), fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 40 }), fc.boolean(), fc.integer({ min: 0, max: 420 }), (pounds, day, gap, next, loanFirst, extra) => {
        // Lent in 2024 and repaid in 2025, with as much borrowed again before or after it, and that repaid too.
        const [a, b, c] = [day, day + gap, day + gap + next].map((d) => addDays('2025-01-01', d)) as [ISODate, ISODate, ISODate];
        const rows = moves(['2024-06-01', pounds], loanFirst ? [a, pounds] : [a, -pounds], loanFirst ? [b, -pounds] : [b, pounds], [c, -pounds]);
        const [without, withIt] = [matchLoans(sorted([...rows]), PERIODS), matchLoans(sorted([...rows, ...moves([addDays('2025-01-01', extra), 1])]), PERIODS)];
        for (const on of ['2024-12-31', '2025-09-30', '2026-12-31']) expect(Math.abs(left(withIt, 1, on) - left(without, 1, on))).toBeLessThanOrEqual(1);
        if (without.loans.some((l) => l.repaid.some((r) => r.matched))) matched++;
        else not++;
      }),
      { numRuns: 3_000 },
    );
    expect(Math.min(matched, not)).toBeGreaterThan(100);
  });

  it('what a repayment paid and the rule did not match stays on the loan it paid', () => {
    const three = (repaid: ISODate, again: ISODate) => matchLoans(moves(['2024-06-01', 20_000], ['2025-11-20', 20_000], [repaid, -40_000], [again, 20_000]), PERIODS);
    const m = three('2025-12-10', '2026-01-05');
    expect(m.loans.map((l) => l.repaid.map((r) => [r.amount, r.matched]))).toEqual([[], [[2_000_000, false]], [[2_000_000, true]]]);
  });

  it('£1 borrowed besides moves no period’s debt by more than £2, unless the order of the 30 days was open and is said', () => {
    // In £300s, so no sum is within £2 of £5,000: there £1 can rightly settle whether the rule is met.
    const amount = fc.integer({ min: 1, max: 80 }).map((x) => x * 300);
    const near = fc.record({ day: fc.integer({ min: -45, max: 45 }), amount, back: fc.boolean() });
    let [several, turned] = [0, 0];
    fc.assert(
      fc.property(amount, amount, fc.array(near, { minLength: 2, maxLength: 8 }), fc.integer({ min: -60, max: 60 }), (first, second, rows, extra) => {
        // The £1 itself, and £1 more of a later loan where it used up money the company owed you.
        // Lent in 2024 and in 2025, then repaid and borrowed again around the end of 2025.
        const day = (d: number) => addDays('2025-12-31', d);
        const list = moves(['2024-06-01', first], ['2025-06-01', second], ...rows.map((r): [ISODate, number] => [day(r.day), r.back ? -r.amount : r.amount]));
        const [without, withIt] = [matchLoans(sorted([...list]), PERIODS), matchLoans(sorted([...list, ...moves([day(extra), 1])]), PERIODS)];
        const moved = Math.max(...[1, 2, 3].flatMap((period) => ['2025-12-31', '2026-09-30', '2026-12-31'].map((on) => Math.abs(left(withIt, period, on) - left(without, period, on)))));
        if (moved > 2) {
          turned++;
          expect(Math.max(...[list, [...list, ...moves([day(extra), 1])]].map((x) => otherReadings(sorted([...x]), PERIODS).orders.length))).toBeGreaterThan(1);
        }
        if (new Set(without.repayments.flatMap((r) => r.taken.map((t) => t.period))).size > 1) several++;
      }),
      { numRuns: 5_000 },
    );
    expect(several).toBeGreaterThan(100);
    // Rare: of 5,000.
    expect(turned).toBeLessThan(100);
  });

  it('matches all it can for each period, when the new loans are of more than one', () => {
    // Both new loans are later than 2024's, and £20,000 together: all of the repayment is of them.
    const m = matchLoans(moves(['2024-06-01', 20_000], ['2025-12-10', -20_000], ['2025-12-15', 4_000], ['2026-01-05', 16_000]), PERIODS);
    expect([1, 2, 3].map((p) => left(m, p, '2026-12-31'))).toEqual([20_000, 0, 0]);
  });

  // Just under £5,000 as often as not, and just on it.
  const awkward = fc.oneof(fc.constantFrom(499_950, 499_950, 500_000, 600_000, 1_000_000), fc.integer({ min: 1, max: 1_500_000 }));

  it('with all of it in one 30 days, and borrowed again in one period, matches just the lesser of what was repaid and lent', () => {
    let matched = 0;
    const day = fc.integer({ min: 0, max: 29 });
    fc.assert(
      fc.property(awkward, fc.array(fc.tuple(day, awkward), { minLength: 1, maxLength: 4 }), fc.array(fc.tuple(day, awkward), { minLength: 1, maxLength: 3 }), (old, lent, repaid) => {
        // Lent in 2024; then, in the first 30 days of 2026, repaid (never more than that) and lent again.
        let room = old;
        const down = repaid.flatMap(([d, x]): LoanMove[] => {
          const amount = Math.min(x, room);
          room -= amount;
          return amount ? [{ date: addDays(PERIODS[2]!, d), amount: -amount }] : [];
        });
        const up = lent.map(([d, amount]): LoanMove => ({ date: addDays(PERIODS[2]!, d), amount }));
        const sum = (list: LoanMove[]) => list.reduce((s, x) => s + Math.abs(x.amount), 0);
        const both = sum(down) >= 500_000 && sum(up) >= 500_000 ? Math.min(sum(down), sum(up)) : 0;
        const m = matchLoans(sorted([{ date: '2024-06-01', amount: old }, ...up, ...down]), PERIODS);
        expect([1, 3].map((p) => Math.round(left(m, p, '2026-12-31') * 100))).toEqual([old - sum(down) + both, sum(up) - both]);
        if (both) matched++;
      }),
      { numRuns: 3_000 },
    );
    expect(matched).toBeGreaterThan(200);
  });

  const cutoffs = PERIODS.slice(1).map((next) => ({ end: addDays(next, -1), cutoff: monthsAfter(addDays(next, -1), 9) }));

  it('the rule never leaves less owed of a period’s loans, and those before, than paying the oldest first alone', () => {
    let more = 0;
    fc.assert(
      fc.property(history, (list) => {
        const all = sorted([...list]);
        const m = matchLoans(all, PERIODS);
        cutoffs.forEach(({ end, cutoff }, i) => {
          const plain = oldestFirst(all, cutoff).filter((l) => l.date <= end).reduce((x, l) => x + l.left, 0) / 100;
          const ruled = PERIODS.slice(0, i + 1).reduce((x, _, k) => x + left(m, k + 1, cutoff), 0);
          expect(ruled).toBeGreaterThanOrEqual(plain);
          if (ruled > plain) more++;
        });
      }),
      { numRuns: 3_000 },
    );
    expect(more).toBeGreaterThan(100);
  });

  it('borrowing again, once or often, within 30 days of a repayment never lowers the tax on any loan made before', () => {
    let more = 0;
    // Borrowed in the first period, and repaid whenever.
    const first = fc.array(move, { minLength: 2, maxLength: 10 }).map((rows) => rows.map((r): LoanMove => ({ date: addDays(START, r.back ? r.day : r.day % 92), amount: (r.back ? -1 : 1) * r.hundreds * 10_000, ...(r.back && r.taxed ? { taxed: true } : {}) })));
    const again = fc.array(fc.record({ pick: fc.nat(), apart: fc.integer({ min: -29, max: 29 }), hundreds: fc.integer({ min: 1, max: 300 }) }), { minLength: 1, maxLength: 3 });
    fc.assert(
      fc.property(first, again, (list, extra) => {
        const repaid = list.filter((x) => x.amount < 0);
        fc.pre(repaid.length > 0);
        const loans = extra.map((e): LoanMove => ({ date: addDays(repaid[e.pick % repaid.length]!.date, e.apart), amount: e.hundreds * 10_000 })).filter((l) => l.date >= PERIODS[1]!);
        fc.pre(loans.length > 0);
        const { cutoff } = cutoffs[0]!;
        const owed = (all: LoanMove[]) => matchLoans(sorted(all), PERIODS).loans.filter((l) => l.period === 1).map((l) => l.amount - l.repaid.reduce((x, r) => (r.date <= cutoff ? x + r.amount : x), 0));
        const [without, withIt] = [owed([...list]), owed([...list, ...loans])];
        // Each of them, so at whatever rate it is taxed.
        without.forEach((x, i) => expect(withIt[i]).toBeGreaterThanOrEqual(x));
        if (withIt.some((x, i) => x > without[i]!)) more++;
      }),
      { numRuns: 3_000 },
    );
    expect(more).toBeGreaterThan(100);
  });
});
