// Duplicate detection as it was before it was indexed (src/server/ingest/dedup.ts): each step reads every recorded
// row for every incoming one. Too slow to use on thousands of rows, but plain to follow, so tests check that the
// indexed one gives exactly the same answers. A change to the rules in dedup.ts is made here too.

import { diffDays, formatDate } from '../src/shared/dates';
import { isApiOrder, orderNumberOf } from '../src/shared/feeds';
import { descriptionKey, saysNothing } from '../src/shared/merchants';
import { formatMoney, toMinor } from '../src/shared/money';
import type { Transaction } from '../src/shared/schema';
import { DIFFERENT_WORDS_FROM, extendsWords, sameTradeFund, SUM_FROM, tradePartOf, type DedupCandidate, type DedupResult } from '../src/server/ingest/dedup';
import { matchTrades, sameTrade, toldApart, type TradePart } from '../src/server/ingest/split-trades';
import { inUkTime } from '../src/server/ingest/uk-time';

/** The days a row can be placed on: the day it was posted, and the day it was made when known. */
const daysOf = (x: { date: string; transactionDate?: string | undefined }): string[] => (x.transactionDate && x.transactionDate !== x.date ? [x.date, x.transactionDate] : [x.date]);
/** Do two rows share a day, of either kind? */
const shareDay = (a: { date: string; transactionDate?: string | undefined }, b: { date: string; transactionDate?: string | undefined }): boolean => daysOf(a).some((d) => daysOf(b).includes(d));

/** A date printed in a description ("S Date 16/06/26"), and how far apart two sources may post it. */
const PRINTED_DATE = /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/;
const PRINTED_DATE_DAYS = 10;

/** Two or three of `rows` whose amounts add up to `minor` exactly, if any do. */
function rowsAddingUpTo<T extends { amount: number }>(rows: T[], minor: number): T[] | undefined {
  const m = rows.map((r) => toMinor(r.amount));
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (m[i]! + m[j]! === minor) return [rows[i]!, rows[j]!];
      for (let k = j + 1; k < rows.length; k++) if (m[i]! + m[j]! + m[k]! === minor) return [rows[i]!, rows[j]!, rows[k]!];
    }
  }
  return undefined;
}

/** Both show a balance after them, and the balances differ (either sign, as sources differ on a card's): two payments. */
const otherBalance = (a: { balanceAfter?: number | undefined }, b: { balanceAfter?: number | undefined }) =>
  a.balanceAfter !== undefined && b.balanceAfter !== undefined && Math.abs(toMinor(a.balanceAfter)) !== Math.abs(toMinor(b.balanceAfter));

/** A time a row can be placed by: HH:MM, and not a midnight an export puts on every row. */
const minuteOf = (time: string | undefined) => {
  const hm = time?.slice(0, 5);
  return hm && /^\d{2}:\d{2}$/.test(hm) && hm !== '00:00' ? hm : undefined;
};

/** What two rows that share no day add to how unlike they are: more than all else over 1,000 rows. */
const NO_SHARED_DAY = 1e8;

/** 0 when both say the same, 1 when either says nothing, 2 when they differ. */
const apart = <T>(a: T | undefined, b: T | undefined): number => (a === undefined || b === undefined ? 1 : a === b ? 0 : 2);

/** A row's reference, to compare: case and the space around it aside. */
const referenceOf = (x: { reference?: string | undefined }) => x.reference?.trim().toLowerCase() || undefined;

/**
 * How unlike two rows of one amount are, and of one bank id or description, to match equal refunds to their own. First, whether they
 * share a day, of either kind: a refund can be made on the day an equal one was posted, so the posted day alone
 * would take the other's. Then what each says besides (the day it was made, its time, the balance after it, its
 * reference), and last whether they were posted on one day. A day outweighs all the rest over 1,000 rows.
 */
function unlikeness(c: DedupCandidate, t: Transaction): number {
  const posted = c.date === t.date;
  const time = posted ? t.time : c.date === t.transactionDate ? t.transactionTime : undefined;
  const pence = (balance: number | undefined) => (balance === undefined ? undefined : Math.abs(toMinor(balance)));
  const says =
    apart(c.transactionDate, t.transactionDate) +
    apart(minuteOf(c.time), minuteOf(time)) +
    (posted ? apart(pence(c.balanceAfter), pence(t.balanceAfter)) : 1) +
    apart(referenceOf(c), referenceOf(t));
  return (shareDay(c, t) ? 0 : NO_SHARED_DAY) + says * 1e4 + (posted ? 0 : 1);
}

const OTHER_TIME_MINUTES = 180;
function otherTime(
  a: { date: string; time?: string | undefined; transactionDate?: string | undefined },
  b: { date: string; time?: string | undefined; transactionDate?: string | undefined; transactionTime?: string | undefined },
): boolean {
  const ta = minuteOf(a.time);
  if (!ta || (a.transactionDate && a.transactionDate !== a.date)) return false;
  const bStamps: [string, string][] = [];
  const tb = minuteOf(b.time);
  if (tb && (!b.transactionDate || b.transactionDate === b.date)) bStamps.push([b.date, tb]);
  const tbt = minuteOf(b.transactionTime);
  if (b.transactionDate && tbt) bStamps.push([b.transactionDate, tbt]);
  if (!bStamps.length) return false;
  // diffDays(a, b) = b - a, so diffDays('2000-01-01', d) increases with d.
  const mins = (d: string, hm: string) => diffDays('2000-01-01', d) * 1440 + Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  const am = mins(a.date, ta);
  return bStamps.every(([bd, bt]) => Math.abs(am - mins(bd, bt)) > OTHER_TIME_MINUTES);
}

function tokens(s: string): Set<string> {
  return new Set(descriptionKey(s).split(' ').filter((t) => t.length >= 3));
}

function similarity(a: string, b: string): number {
  const ka = descriptionKey(a);
  const kb = descriptionKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  if (ka.includes(kb) || kb.includes(ka)) return 0.9;
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return ka.slice(0, 6) === kb.slice(0, 6) ? 0.6 : 0;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return (2 * common) / (ta.size + tb.size);
}

/** `sums`: the document is not a list of transactions, so a row may restate several (step 5). */
export function naiveDuplicates(incoming: DedupCandidate[], stored: Transaction[], fuzzyDays = 3, opts: { sums?: boolean; sameClock?: boolean | ReadonlySet<string> | undefined } = {}): DedupResult[] {
  const existing = stored.map((t) => inUkTime(t).row);
  const results: DedupResult[] = incoming.map(() => ({ status: 'new' }));
  const used = new Set<string>();
  const sameClock = (t: Transaction) => opts.sameClock === true || (opts.sameClock instanceof Set && Boolean(t.source.importId && opts.sameClock.has(t.source.importId)));
  const clockDiffers = (c: DedupCandidate, t: Transaction) => sameClock(t) && otherTime(c, t);
  // Two ids say two payments, unless one is an order's number from the provider's API and the other its
  // export's: they number one trade each in their own way. Those were matched as trades (1b), and two that
  // were not are two trades, however alike their day, words and money.
  const parts = new Map<string, TradePart | undefined>();
  const partIn = (t: Transaction) => (parts.has(t.id) ? parts : parts.set(t.id, tradePartOf(t))).get(t.id);
  const conflictingIds = (c: DedupCandidate, t: Transaction) => (Boolean(c.apiOrder) === isApiOrder(t.attributes, t.sourceId ?? null) ? Boolean(c.sourceId && t.sourceId && c.sourceId !== t.sourceId) : toldApart(c.trade, partIn(t)));

  // 1. Bank transaction ids.
  const bySource = new Map<string, Transaction[]>();
  for (const t of existing) if (t.sourceId) (bySource.get(t.sourceId) ?? bySource.set(t.sourceId, []).get(t.sourceId)!).push(t);
  const sameId = (i: number, t: Transaction) => {
    used.add(t.id);
    results[i] = { status: 'duplicate', duplicateOf: t.id, reason: 'Same bank transaction id' };
  };
  // A refund can carry its payment's id, so each row is matched within its own amount first: all of an
  // amount together, as one refund's day can be another's too.
  const byIdAndAmount = new Map<string, number[]>();
  incoming.forEach((c, i) => {
    if (!c.sourceId || !bySource.has(c.sourceId)) return;
    const k = `${toMinor(c.amount)}|${c.sourceId}`;
    (byIdAndAmount.get(k) ?? byIdAndAmount.set(k, []).get(k)!).push(i);
  });
  for (const rows of byIdAndAmount.values()) {
    const { sourceId, amount } = incoming[rows[0]!]!;
    const stored = bySource.get(sourceId!)!.filter((t) => toMinor(t.amount) === toMinor(amount));
    naivePairs(rows.length, stored.length, (r, s) => unlikeness(incoming[rows[r]!]!, stored[s]!)).forEach((s, r) => {
      if (s !== undefined) sameId(rows[r]!, stored[s]!);
    });
  }
  // One whose amount has changed since (it settled for another) still matches, the same way only.
  incoming.forEach((c, i) => {
    if (!c.sourceId || results[i]!.status !== 'new') return;
    const t = bySource.get(c.sourceId)?.find((x) => !used.has(x.id) && c.amount * x.amount >= 0);
    if (t) sameId(i, t);
  });

  // 1b. An order from a provider's API, and the same trade in its export, in as many parts as each gives it.
  matchOrders(incoming, existing, results, used);

  // 2. Exact date + amount + description, as a multiset: on the posted day first, then on either
  // day of each side (a statement's processed day, an app's day the card was used). Equal refunds first,
  // all together; the two passes after find nothing more for them. Money in with another balance after it is
  // another credit, on the posted day too: a payment out posted on that day is matched whatever its balance.
  const otherCredit = (c: DedupCandidate, t: Transaction) => c.amount > 0 && otherBalance(c, t);
  matchMoneyIn(incoming, existing, results, used, (c, t) => !conflictingIds(c, t) && !clockDiffers(c, t) && !otherBalance(c, t) && (c.date === t.date || (descriptionKey(c.description) !== '' && shareDay(c, t))));
  const key = (date: string, amount: number, desc: string) => `${date}|${toMinor(amount)}|${descriptionKey(desc)}`;
  const buckets = new Map<string, Transaction[]>();
  for (const t of existing) {
    if (used.has(t.id)) continue;
    const k = key(t.date, t.amount, t.description);
    (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(t);
  }
  incoming.forEach((c, i) => {
    if (results[i]!.status !== 'new') return;
    const bucket = buckets.get(key(c.date, c.amount, c.description));
    const idx = bucket?.findIndex((t) => !used.has(t.id) && !conflictingIds(c, t) && !otherCredit(c, t) && !clockDiffers(c, t)) ?? -1;
    if (bucket && idx >= 0) {
      const t = bucket.splice(idx, 1)[0]!;
      used.add(t.id);
      results[i] = { status: 'duplicate', duplicateOf: t.id, reason: 'Same date, amount and description' };
    }
  });
  incoming.forEach((c, i) => {
    if (results[i]!.status !== 'new') return;
    const k = descriptionKey(c.description);
    if (!k) return;
    const t = existing.find((x) => !used.has(x.id) && !conflictingIds(c, x) && !otherBalance(c, x) && !clockDiffers(c, x) && toMinor(x.amount) === toMinor(c.amount) && descriptionKey(x.description) === k && shareDay(c, x));
    if (t) {
      used.add(t.id);
      results[i] = { status: 'duplicate', duplicateOf: t.id, reason: 'Same amount and description, on the day it was made' };
    }
  });

  // 2b. The same amount and description with the same date printed in it, as a multiset: one source
  // posts a trade on the day it was made and another on the day it settled ("S Date 16/06/26"), so the
  // balance after it can differ, except where both post money in on one day.
  const printed = (desc: string) => PRINTED_DATE.exec(desc)?.[0];
  incoming.forEach((c, i) => {
    const on = printed(c.description);
    if (results[i]!.status !== 'new' || !on) return;
    const t = existing.find((x) => !used.has(x.id) && !conflictingIds(c, x) && !(x.date === c.date && otherCredit(c, x)) && toMinor(x.amount) === toMinor(c.amount) && printed(x.description) === on && descriptionKey(x.description) === descriptionKey(c.description) && Math.abs(diffDays(x.date, c.date)) <= PRINTED_DATE_DAYS);
    if (t) {
      used.add(t.id);
      results[i] = { status: 'duplicate', duplicateOf: t.id, reason: `Same amount and description, with the same date printed in it (${on})` };
    }
  });

  // 3. Exact date + amount + balance after, as a multiset.
  incoming.forEach((c, i) => {
    if (results[i]!.status !== 'new' || c.balanceAfter === undefined) return;
    const t = existing.find((x) => !used.has(x.id) && !conflictingIds(c, x) && x.date === c.date && toMinor(x.amount) === toMinor(c.amount) && x.balanceAfter !== undefined && toMinor(x.balanceAfter) === toMinor(c.balanceAfter!));
    if (t) {
      used.add(t.id);
      results[i] = { status: 'duplicate', duplicateOf: t.id, reason: 'Same date, amount and balance after it' };
    }
  });

  // 3b. Exact date + amount + time, as a multiset: the record's posting, or when it was made.
  incoming.forEach((c, i) => {
    const minute = minuteOf(c.time);
    if (results[i]!.status !== 'new' || !minute) return;
    const at = (x: Transaction) => (x.date === c.date && minuteOf(x.time) === minute) || (x.transactionDate === c.date && minuteOf(x.transactionTime) === minute);
    const t = existing.find((x) => !used.has(x.id) && !conflictingIds(c, x) && !otherBalance(c, x) && toMinor(x.amount) === toMinor(c.amount) && at(x));
    if (t) {
      used.add(t.id);
      results[i] = { status: 'duplicate', duplicateOf: t.id, reason: 'Same date, amount and time' };
    }
  });

  // 3c. The same day, the same amount with pence and like words, where each side has only that one
  // row of that day and amount: a statement or export and an app's screen of one payment, worded and
  // timed differently ("To Example Lettings" at 01:06, "Example Lettings - REF" at 01:07), or an
  // investment app's trades tab alongside its cash ledger ("Example Equity Index Fund (UK) D Acc"
  // vs "Sale 2 Example Equity Index (UK) D Acc"). Below £20, requires the same fund name so
  const incomingAlike = (c: DedupCandidate) => incoming.filter((x, j) => results[j]!.status === 'new' && toMinor(x.amount) === toMinor(c.amount) && shareDay(x, c)).length;
  const storedAlike = (c: DedupCandidate) => existing.filter((x) => !used.has(x.id) && toMinor(x.amount) === toMinor(c.amount) && shareDay(c, x));
  incoming.forEach((c, i) => {
    if (results[i]!.status !== 'new' || toMinor(c.amount) % 100 === 0) return;
    if (incomingAlike(c) !== 1) return;
    const same = storedAlike(c);
    const t = same.length === 1 ? same[0]! : undefined;
    if (!t || conflictingIds(c, t) || otherBalance(c, t) || clockDiffers(c, t) || saysNothing(t.description) || saysNothing(c.description)) return;
    const sim = similarity(t.description, c.description);
    const large = Math.abs(toMinor(c.amount)) >= DIFFERENT_WORDS_FROM * 100;
    const alike = (large && sim >= 0.4) || sameTradeFund(t.description, c.description);
    if (!alike) return;
    used.add(t.id);
    results[i] = { status: 'duplicate', duplicateOf: t.id, reason: 'Same date and amount, alike in words, and the only one of that day and amount' };
  });

  // 3d. The same day and amount, at any amount, where one description is the other's words with more
  // after them (a statement adds the merchant's town or trade: "EXAMPLE GROCER TOWN GOODS"), and each
  // side has only that one row of that day and amount. Two coffees at one shop on one day would be
  // two rows on at least one side, and are left to step 4.
  incoming.forEach((c, i) => {
    if (results[i]!.status !== 'new' || incomingAlike(c) !== 1) return;
    const same = storedAlike(c);
    const t = same.length === 1 ? same[0]! : undefined;
    if (!t || conflictingIds(c, t) || otherBalance(c, t) || clockDiffers(c, t) || !extendsWords(t.description, c.description)) return;
    used.add(t.id);
    results[i] = { status: 'duplicate', duplicateOf: t.id, reason: 'Same date and amount, the same name with more words, and the only one of that day and amount' };
  });

  // 4. Fuzzy: same amount, nearby date; similar text, the same day, or an amount with pence.
  const byAmount = new Map<number, Transaction[]>();
  for (const t of existing) {
    if (used.has(t.id)) continue;
    const k = toMinor(t.amount);
    (byAmount.get(k) ?? byAmount.set(k, []).get(k)!).push(t);
  }
  incoming.forEach((c, i) => {
    if (results[i]!.status !== 'new') return;
    const pence = toMinor(c.amount) % 100 !== 0;
    const large = Math.abs(toMinor(c.amount)) >= DIFFERENT_WORDS_FROM * 100;
    let best: { t: Transaction; score: number; similar: boolean; days: number } | null = null;
    for (const t of byAmount.get(toMinor(c.amount)) ?? []) {
      if (used.has(t.id) || conflictingIds(c, t) || otherBalance(c, t) || clockDiffers(c, t)) continue;
      // From either of the record's days: when it cleared, or when it was made.
      const days = Math.min(...daysOf(t).flatMap((d) => daysOf(c).map((e) => Math.abs(diffDays(d, e)))));
      if (days > fuzzyDays) continue;
      // A row that names no one is like any description: the same money, named elsewhere.
      const sim = saysNothing(t.description) || saysNothing(c.description) ? 0.5 : similarity(t.description, c.description);
      const similar = sim >= 0.4;
      if (!similar && !(large && (days === 0 || pence))) continue;
      const score = sim - days * 0.05;
      if (!best || score > best.score) best = { t, score, similar, days };
    }
    if (best) {
      used.add(best.t.id);
      const unnamed = saysNothing(best.t.description) || saysNothing(c.description);
      const reason = unnamed
        ? `Same amount ${best.days === 0 ? 'on the same day' : 'within a few days'}, where one of them names no one (“${saysNothing(best.t.description) ? best.t.description : c.description}”)`
        : best.similar
          ? 'Same amount, similar description, within a few days'
          : `Same amount ${best.days === 0 ? 'on the same day' : 'within a few days'}, described differently`;
      results[i] = { status: 'possible_duplicate', duplicateOf: best.t.id, reason, ...(best.similar ? { similar: true as const } : {}) };
    }
  });

  // 5. A letter restating money recorded as several payments.
  if (opts.sums) {
    incoming.forEach((c, i) => {
      if (results[i]!.status !== 'new') return;
      const want = toMinor(c.amount);
      if (Math.abs(want) < SUM_FROM * 100) return;
      const near = existing.filter((t) => !used.has(t.id) && Math.sign(t.amount) === Math.sign(c.amount) && Math.abs(toMinor(t.amount)) < Math.abs(want) && Math.abs(diffDays(t.date, c.date)) <= fuzzyDays);
      const parts = rowsAddingUpTo(near, want);
      if (!parts) return;
      for (const t of parts) used.add(t.id);
      const money = (t: Transaction) => formatMoney(Math.abs(t.amount), { currency: t.currency });
      results[i] = { status: 'possible_duplicate', duplicateOf: parts[0]!.id, reason: `The same money as ${parts.length} payments recorded within a few days: ${parts.map(money).join(' + ')}`, sum: true };
    });
  }
  return results;
}

/**
 * Step 2 of `classifyDuplicates` for money in: rows of one amount and description are matched all together, each to
 * its own as far as they can be told apart (`unlikeness`), and as many as `may` be one with a stored row. Taken in
 * turn, a refund made on the day an equal one was posted would use up the other's record, and the other would be
 * offered again. Marks what it matches in `results`, and takes the stored rows it matched them to.
 */
function matchMoneyIn(incoming: readonly DedupCandidate[], existing: readonly Transaction[], results: DedupResult[], used: Set<string>, may: (c: DedupCandidate, t: Transaction) => boolean): void {
  type Row = Pick<DedupCandidate, 'date' | 'amount' | 'description' | 'transactionDate' | 'reference'>;
  const like = (x: Row) => `${toMinor(x.amount)}|${descriptionKey(x.description)}`;
  const coming = incoming.flatMap((c, i) => (c.amount > 0 && results[i]!.status === 'new' ? [i] : []));
  if (!coming.length) return;
  const wanted = new Set(coming.map((i) => like(incoming[i]!)));
  const kept = existing.filter((t) => t.amount > 0 && !used.has(t.id) && wanted.has(like(t)));

  const match = (groupOf: (x: Row) => string | undefined) => {
    const groups = new Map<string, { rows: number[]; stored: Transaction[] }>();
    for (const i of coming) {
      const k = results[i]!.status === 'new' ? groupOf(incoming[i]!) : undefined;
      if (k !== undefined) (groups.get(k) ?? groups.set(k, { rows: [], stored: [] }).get(k)!).rows.push(i);
    }
    for (const t of kept) {
      const k = used.has(t.id) ? undefined : groupOf(t);
      if (k !== undefined) groups.get(k)?.stored.push(t);
    }
    for (const { rows, stored } of groups.values()) {
      // Two that may not be one cost as much as two that share no day, so as many as can be are matched.
      const pairs = naivePairs(rows.length, stored.length, (r, s) => (may(incoming[rows[r]!]!, stored[s]!) ? unlikeness(incoming[rows[r]!]!, stored[s]!) : NO_SHARED_DAY));
      pairs.forEach((s, r) => {
        const [i, t] = [rows[r]!, s === undefined ? undefined : stored[s]!];
        if (!t || !may(incoming[i]!, t)) return;
        used.add(t.id);
        results[i] = { status: 'duplicate', duplicateOf: t.id, reason: incoming[i]!.date === t.date ? 'Same date, amount and description' : 'Same amount and description, on the day it was made' };
      });
    }
  };

  // Those that give both days alike are one refund, whatever else could share a day with them.
  match((x) => (x.transactionDate ? `${like(x)}|${x.date}|${x.transactionDate}` : undefined));
  // Then two that give one reference, when no other of these gives it on either side: another refund does not take its
  // record. One reference can be on every refund, and says nothing then. Different ones block nothing: sources
  // print different things as the reference (a CSV its note, an OFX file its number).
  const named = (x: Row) => (referenceOf(x) ? `${like(x)}|${referenceOf(x)}` : undefined);
  const givenOnce = (rows: readonly Row[]) => {
    const times = new Map<string, number>();
    for (const k of rows.map(named)) if (k !== undefined) times.set(k, (times.get(k) ?? 0) + 1);
    return (k: string) => times.get(k) === 1;
  };
  const [inFile, onRecord] = [givenOnce(coming.map((i) => incoming[i]!)), givenOnce(kept)];
  match((x) => {
    const k = named(x);
    return k !== undefined && inFile(k) && onRecord(k) ? k : undefined;
  });
  // Then those whose days link them, one to the next: no row can be matched outside its own group.
  const linkedTo = new Map<string, string>();
  const groupOf = (x: Row, date = x.date) => {
    let k = `${like(x)}|${date}`;
    for (let next = linkedTo.get(k); next !== undefined; next = linkedTo.get(k)) k = next;
    return k;
  };
  for (const x of [...coming.filter((i) => results[i]!.status === 'new').map((i) => incoming[i]!), ...kept.filter((t) => !used.has(t.id))]) {
    const [a, b] = [groupOf(x), groupOf(x, x.transactionDate ?? x.date)];
    if (a !== b) linkedTo.set(a, b);
  }
  match((x) => groupOf(x));
}

/** Step 1b of `classifyDuplicates`: marks what it matches in `results`, and takes the stored rows it matched them to. */
function matchOrders(incoming: readonly DedupCandidate[], existing: readonly Transaction[], results: DedupResult[], used: Set<string>): void {
  if (!incoming.some((c) => c.trade) || !(incoming.some((c) => c.apiOrder) || existing.some((t) => isApiOrder(t.attributes, t.sourceId ?? null)))) return;
  interface Side {
    part: TradePart;
    /** Its place among those incoming, or the stored row it is. */
    at?: number;
    stored?: Transaction;
  }
  const coming = (api: boolean) => incoming.flatMap((c, at): Side[] => (c.trade && results[at]!.status === 'new' && Boolean(c.apiOrder) === api ? [{ part: c.trade, at }] : []));
  const kept = (api: boolean) =>
    existing.flatMap((t): Side[] => {
      const part = used.has(t.id) || isApiOrder(t.attributes, t.sourceId ?? null) !== api ? undefined : tradePartOf(t);
      return part ? [{ part, stored: t }] : [];
    });
  const units = (list: readonly Side[]) => Number(list.reduce((n, x) => n + x.part.units, 0).toPrecision(12));
  const told = (list: readonly Side[]) => {
    const { part } = list[0]!;
    return `${units(list)} unit${units(list) === 1 ? '' : 's'} of ${part.symbol ?? part.isin ?? 'it'} ${part.side === 'buy' ? 'bought' : 'sold'} on ${formatDate(part.date)}${part.time ? ` at ${part.time.slice(0, 5)}` : ''}`;
  };
  // The API's fills against the export's rows, whichever of them is coming in.
  for (const apiComes of [true, false]) {
    const [fills, rows] = apiComes ? [coming(true), kept(false)] : [kept(true), coming(false)];
    for (const m of matchTrades(fills.map((x, i) => ({ ...x.part, order: orderNumberOf(x.part.id ?? `#${i}`) })), rows.map((x) => x.part))) {
      const [f, r] = [m.fills.map((i) => fills[i]!), m.rows.map((i) => rows[i]!)];
      const [fresh, stored] = apiComes ? [f, r] : [r, f];
      const several = fresh.length > 1 || stored.length > 1;
      const reason = several
        ? `${fresh.length === 1 ? 'A row' : `${fresh.length} rows`} here and ${stored.length === 1 ? 'one' : stored.length} recorded are one order in different parts: ${told(stored)}${m.certain ? '. Left out, so it is not recorded twice.' : ', but the money differs. Left out: check which is right, so it is not recorded twice.'}`
        : m.certain
          ? 'The same trade, by its units and when it was made'
          : `${told(stored)} ${units(stored) === 1 ? 'is' : 'are'} recorded already, with another amount of money: left out, to check.`;
      for (const x of fresh) results[x.at!] = { status: m.certain ? 'duplicate' : 'possible_duplicate', duplicateOf: stored[0]!.stored!.id, reason, ...(several ? { sum: true as const } : {}), ...(several || !m.certain ? { parts: true as const } : {}) };
      for (const x of stored) used.add(x.stored!.id);
    }
    // One like a trade recorded that day in all but the time, which nothing else here is: taken as another
    // order, as it says, and said, in case the two sources mean different moments by it.
    const [left, alike] = apiComes ? [coming(true), kept(false)] : [coming(false), kept(true)];
    for (const x of left) {
      const other = alike.find((y) => y.part.minor === x.part.minor && y.part.date === x.part.date && sameTrade({ ...x.part, time: undefined }, { ...y.part, time: undefined }));
      if (other) results[x.at!] = { status: 'new', reason: `${told([other])} ${units([other]) === 1 ? 'is' : 'are'} recorded, for the same money. The one here is at ${x.part.time?.slice(0, 5) ?? 'no time given'}, so it is taken as another order: untick it if they are one.`, parts: true };
    }
  }
}

/** The pairing as it was (src/server/ingest/pairing.ts). */
export function naivePairs(rows: number, columns: number, cost: (row: number, column: number) => number): (number | undefined)[] {
  if (rows > columns) {
    const out = Array<number | undefined>(rows).fill(undefined);
    naivePairs(columns, rows, (c, r) => cost(r, c)).forEach((r, c) => (out[r!] = c));
    return out;
  }
  const costs = Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => cost(r, c)));
  // Rows and columns count from 1 here: column 0 holds the row being placed.
  const rowPrice = Array<number>(rows + 1).fill(0);
  const columnPrice = Array<number>(columns + 1).fill(0);
  const rowIn = Array<number>(columns + 1).fill(0);
  for (let row = 1; row <= rows; row++) {
    rowIn[0] = row;
    const least = Array<number>(columns + 1).fill(Infinity);
    const from = Array<number>(columns + 1).fill(0);
    const seen = Array<boolean>(columns + 1).fill(false);
    let at = 0;
    // Moves rows placed already along to other columns, as cheaply as can be, until one is free.
    do {
      seen[at] = true;
      const r = rowIn[at]!;
      let next = 0;
      let step = Infinity;
      for (let c = 1; c <= columns; c++) {
        if (seen[c]) continue;
        const extra = costs[r - 1]![c - 1]! - rowPrice[r]! - columnPrice[c]!;
        if (extra < least[c]!) [least[c], from[c]] = [extra, at];
        if (least[c]! < step) [step, next] = [least[c]!, c];
      }
      for (let c = 0; c <= columns; c++) {
        if (seen[c]) {
          rowPrice[rowIn[c]!]! += step;
          columnPrice[c]! -= step;
        } else least[c]! -= step;
      }
      at = next;
    } while (rowIn[at] !== 0);
    while (at) {
      rowIn[at] = rowIn[from[at]!]!;
      at = from[at]!;
    }
  }
  const out = Array<number | undefined>(rows).fill(undefined);
  for (let c = 1; c <= columns; c++) if (rowIn[c]) out[rowIn[c]! - 1] = c - 1;
  return out;
}
