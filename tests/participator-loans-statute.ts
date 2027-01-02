// CTA 2010 s464ZA(1), (2), (4), (5) and (6) worked out from its words, apart from the app's own matcher: every
// order its operations can be taken in. Slow, and only for the tests that hold `matchLoans` against it.
//
//   (1) Where, within any period of 30 days, the qualifying amount of repayments of some chargeable payments is
//       £5,000 or more, and the available amount of relevant chargeable payments made in an accounting period after
//       those is £5,000 or more, the first, so far as not exceeding the second, repays the second.
//   (2) A payment is relevant to the extent that it is not repaid within the 30 days.
//   (4) An amount of a payment is available to the extent that no previous operation has treated it as repaid.
//   (5) An amount of a repayment qualifies to the extent that no previous operation has used it.
//   (6) A repayment that is itself the participator's income is left out.
//
// What the section does not say, and HMRC's manual does (CTM61600): a repayment pays the earliest debt first. One the
// rule has moved leaves that debt owed, so the next repayment after those 30 days goes to it.

/** A day as a number, and pence: positive lent, negative repaid. */
export interface Row {
  day: number;
  pence: number;
  income?: boolean;
}

interface Lent {
  day: number;
  pence: number;
  period: number;
}
interface Repaid {
  day: number;
  pence: number;
  income: boolean;
}
/** So much of a repayment, on a loan: by the rule, or as the earliest debt. */
interface Piece {
  repayment: number;
  loan: number;
  pence: number;
  byRule: boolean;
}
interface State {
  /** Settled: what the rule moved, and every other repayment to the end of the 30 days it was in. */
  fixed: Piece[];
  upTo: number;
}

const LIMIT = 500_000;
const DAYS = 30;
const add = (list: readonly { pence: number }[]) => list.reduce((s, x) => s + x.pence, 0);

export function books(rows: readonly Row[], periodStarts: readonly number[]): { lent: Lent[]; repaid: Repaid[] } {
  const lent: Lent[] = [];
  const repaid: Repaid[] = [];
  let balance = 0;
  for (const r of rows) {
    const was = Math.max(0, balance);
    balance += r.pence;
    const by = Math.max(0, balance) - was;
    if (by > 0) lent.push({ day: r.day, pence: by, period: periodStarts.filter((p) => p <= r.day).length });
    if (by < 0) repaid.push({ day: r.day, pence: -by, income: r.income ?? false });
  }
  return { lent, repaid };
}

function pieces(lent: readonly Lent[], repaid: readonly Repaid[], state: State): Piece[] {
  const all = state.fixed.map((p) => ({ ...p }));
  repaid.forEach((r, repayment) => {
    // All of it, or what the rule has taken off the loan it was settled on.
    let rest = r.pence - add(state.fixed.filter((p) => p.repayment === repayment));
    lent.forEach((l, loan) => {
      const owed = l.pence - add(all.filter((p) => p.loan === loan));
      const pence = Math.min(rest, owed);
      if (pence <= 0) return;
      all.push({ repayment, loan, pence, byRule: false });
      rest -= pence;
    });
  });
  return all;
}

/** Every 30 days whose contents differ, by the first day each can begin on. */
export function periodsOf30(lent: readonly Lent[], repaid: readonly Repaid[]): number[] {
  const days = [...lent, ...repaid].map((x) => x.day);
  return [...new Set(days.flatMap((d) => [d - DAYS + 1, d + 1]))].sort((a, b) => a - b);
}

/** What one operation in the 30 days from `start` does, for loans of period `later` on and repayments of those before; none when it does not apply. */
export function operate(lent: readonly Lent[], repaid: readonly Repaid[], state: State, start: number, later: number, order: { paid?: readonly number[]; lent?: readonly number[]; madeIn?: number | undefined; lentIn?: number | undefined } = {}): { state: State; pence: number; moved: Piece[]; sides: [number, number] } | undefined {
  const end = start + DAYS - 1;
  const inside = (d: number) => d >= start && d <= end;
  const now = pieces(lent, repaid, state);
  const qualifying = now
    .filter((p) => !p.byRule && inside(repaid[p.repayment]!.day) && !repaid[p.repayment]!.income && lent[p.loan]!.period < later && (order.madeIn === undefined || lent[p.loan]!.period === order.madeIn))
    .sort((a, b) => lent[a.loan]!.period - lent[b.loan]!.period || a.repayment - b.repayment || a.loan - b.loan);
  const relevant = lent.flatMap((l, loan) => {
    if (!inside(l.day) || l.period < later || (order.lentIn !== undefined && l.period !== order.lentIn)) return [];
    const gone = add(now.filter((p) => p.loan === loan && (p.byRule || repaid[p.repayment]!.day <= end)));
    return l.pence > gone ? [{ loan, pence: l.pence - gone }] : [];
  });
  // The loans before those of a period, all of them, against those from it on: a later period with none of its own here is that of the next that has.
  if (!relevant.some((r) => lent[r.loan]!.period === later)) return undefined;
  // Whose repayments, and which of the new loans, go first is not in the section either.
  const inOrder = <T>(list: T[], places?: readonly number[]) => (places ? places.flatMap((i) => (i < list.length ? [list[i]!] : [])) : list);
  const [paying, taking] = [inOrder(qualifying, order.paid), inOrder(relevant, order.lent)];
  if (add(qualifying) < LIMIT || add(relevant) < LIMIT) return undefined;
  const moved: Piece[] = [];
  for (const q of paying) {
    for (const r of taking) {
      const pence = Math.min(q.pence, r.pence);
      if (!pence) continue;
      moved.push({ repayment: q.repayment, loan: r.loan, pence, byRule: true });
      q.pence -= pence;
      r.pence -= pence;
    }
  }
  const upTo = Math.max(state.upTo, end);
  const fixed = [...now.filter((p) => p.pence > 0 && repaid[p.repayment]!.day <= upTo), ...moved];
  // A loan is repaid once. What the rule has now repaid of one, a repayment after these 30 days did not: that pays the earliest debt.
  for (const loan of new Set(moved.map((p) => p.loan))) {
    const later = fixed.filter((p) => p.loan === loan && !p.byRule && repaid[p.repayment]!.day > end).sort((a, b) => b.repayment - a.repayment);
    for (const p of later) p.pence -= Math.min(p.pence, Math.max(0, add(fixed.filter((x) => x.loan === loan)) - lent[loan]!.pence));
  }
  return { state: { fixed: fixed.filter((p) => p.pence > 0), upTo }, pence: add(moved), moved, sides: [qualifying.length, relevant.length] };
}

/** Every order of the first so many numbers. */
function everyPlace(n: number): number[][] {
  let all: number[][] = [[]];
  for (let i = 0; i < n; i++) all = all.flatMap((list) => Array.from({ length: list.length + 1 }, (_, at) => [...list.slice(0, at), i, ...list.slice(at)]));
  return all;
}

/** Whether any loan is repaid more than was lent, or any repayment pays more than it was: never, or the rest means nothing. */
export const overRepaid = (lent: readonly Lent[], repaid: readonly Repaid[], state: State): boolean => {
  const all = pieces(lent, repaid, state);
  return lent.some((l, i) => add(all.filter((p) => p.loan === i)) > l.pence) || repaid.some((r, i) => add(all.filter((p) => p.repayment === i)) !== r.pence);
};

/** What is left owed of each period's loans by `on`, in pence. */
function owedOn(lent: readonly Lent[], repaid: readonly Repaid[], state: State, count: number, on: number): number[] {
  const all = pieces(lent, repaid, state);
  return Array.from({ length: count + 1 }, (_, period) => lent.reduce((s, l, loan) => (l.period === period && l.day <= on ? s + l.pence - add(all.filter((p) => p.loan === loan && repaid[p.repayment]!.day <= on)) : s), 0));
}

/**
 * What each period's loans still owe on each of `days`, by every order of operations there is, as strings so that they
 * compare: undefined when there are more than `most` states to go through. `only`: with no other 30 days than those.
 */
export function everyOrder(rows: readonly Row[], periodStarts: readonly number[], days: readonly number[], most = 4_000, only?: (start: number, repaid: readonly Repaid[]) => boolean, alone: { repaid?: boolean; lent?: boolean } = {}): Set<string> | undefined {
  // The loans of all earlier periods together and of all later ones, or of each alone: (1)(b) has the new ones made in "an" accounting period after "that" of the others.
  const made = alone.repaid ? periodStarts.map((_, i) => i + 1) : [undefined];
  const { lent, repaid } = books(rows, periodStarts);
  const starts = only ? [...new Set(repaid.flatMap((r) => [r.day - DAYS + 1, r.day]))].filter((s) => only(s, repaid)) : periodsOf30(lent, repaid);
  const seen = new Set<string>();
  const out = new Set<string>();
  const go = (state: State): boolean => {
    const key = JSON.stringify([state.upTo, state.fixed.map((p) => [p.repayment, p.loan, p.pence, p.byRule ? 1 : 0].join()).sort()]);
    if (seen.has(key)) return true;
    seen.add(key);
    if (seen.size > most) return false;
    let more = false;
    for (const start of starts) {
      for (let later = 1; later <= periodStarts.length; later++) {
        for (const madeIn of made) {
          const first = operate(lent, repaid, state, start, later, { madeIn, lentIn: alone.lent ? later : undefined });
          if (!first) continue;
          more = true;
          for (const paid of everyPlace(first.sides[0])) for (const to of everyPlace(first.sides[1])) if (!go(operate(lent, repaid, state, start, later, { paid, lent: to, madeIn, lentIn: alone.lent ? later : undefined })!.state)) return false;
        }
      }
    }
    if (overRepaid(lent, repaid, state)) throw new Error(`Repaid twice: ${JSON.stringify(rows)}`);
    if (!more) out.add(JSON.stringify(days.map((d) => owedOn(lent, repaid, state, periodStarts.length, d))));
    return true;
  };
  return go({ fixed: [], upTo: -Infinity }) ? out : undefined;
}

/**
 * HMRC's order (CTM61630): the earliest 30 days that it applies in first, and from the earliest again after each; the
 * oldest loans' repayments first. Of all the 30 days that hold what that operation would use, to the day it ends, the
 * one that matches the most, the loan it would first match among it.
 */
export function earliestFirst(rows: readonly Row[], periodStarts: readonly number[], days: readonly number[]): string {
  const { lent, repaid } = books(rows, periodStarts);
  const starts = periodsOf30(lent, repaid);
  const laters = periodStarts.map((_, i) => i + 1);
  let state: State = { fixed: [], upTo: -Infinity };
  for (;;) {
    const can = starts.flatMap((start) => laters.flatMap((later) => {
      const done = operate(lent, repaid, state, start, later);
      return done ? [{ start, later, ...done }] : [];
    }));
    const first = can.filter((x) => x.start === can[0]!.start).reduce<(typeof can)[number] | undefined>((best, x) => (best && best.pence >= x.pence ? best : x), undefined);
    if (!first) return JSON.stringify(days.map((d) => owedOn(lent, repaid, state, periodStarts.length, d)));
    const used = first.moved.flatMap((p) => [repaid[p.repayment]!.day, lent[p.loan]!.day]);
    const holding = can.filter((x) => x.start <= Math.min(...used) && x.start >= first.start && x.later <= first.later);
    state = holding.reduce((best, x) => (x.pence > best.pence ? x : best), first).state;
  }
}
