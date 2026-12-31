// Duplicate detection for incoming transactions against what is already stored for the account.
//
// A row's day is the day it was posted, or the day it was made (`transactionDate`) when its source
// gives both: a card statement posts a payment on the day it was processed, an app lists it on the
// day the card was used. Where a step below says "same date", either day of each side will do.
//
//   1. Same bank transaction id (sourceId) → duplicate. A bank can give a refund its payment's id, so
//      one with the same amount is taken first, and never one whose money went the other way. Equal
//      refunds under one id are matched all together, so that each keeps to its own (`unlikeness`).
//   1b. A trade read from a provider's API as an order, and the same trade in its export: matched by side,
//      fund, units and the moment it was filled, whatever the ids and the money say, and an order's fills
//      together with the row or rows that come to the same units (./split-trades.ts). When the money
//      agrees too → duplicate; when it does not → possible duplicate. Two that are not matched here are
//      two trades, and no step below makes them one.
//   2. Same date, amount and simplified description → duplicate, as a multiset: two identical £3
//      coffees on one day stay two transactions if the new file also has two. Money in is matched all
//      together, as in step 1: one refund's posted day can be the day an equal one was made (`matchMoneyIn`).
//      Money in is never matched here when both show a balance after them and the balances differ. A payment
//      out is, when both post it on one day.
//   2b. Same amount and simplified description, with the same date printed in both ("S Date
//      16/06/26"), up to 10 days apart → duplicate, as a multiset: one source posts a trade on the
//      day it was made, another on the day it settled.
//   3. Same date, amount and balance after it (both known) → duplicate, as a multiset. The running
//      balance places a row in the account's history, whatever each source calls it: Chase's
//      statement says "To Credit Card" where its export says "To Revolving Line Account".
//   3b. Same date, amount and time to the minute (both known) → duplicate, as a multiset. The date
//      and time may be the record's own or the day it was made: an app lists a payment by when the
//      card was used, and a record filled in from it keeps that too (shared/detail.ts).
//   3c. Same date, amount with pence (from £20) and like words, the only row of that day and
//      amount on each side → duplicate: an app's screen and an export of one payment, worded and
//      timed differently.
//   3d. Same date and amount, one description the other's words with more after them ("EXAMPLE GROCER
//      TOWN" and "EXAMPLE GROCER TOWN GOODS": a statement adds the merchant's town or trade), the only
//      row of that day and amount on each side → duplicate, at any amount.
//   4. Same amount within ±3 days → possible duplicate, for you to decide (typical when the same
//      period arrives from two sources, e.g. a CSV and a screenshot), when the descriptions are
//      similar. Described differently, only from £20 (`DIFFERENT_WORDS_FROM`), and then on the same
//      day or for an amount with pence: sources date a payment differently (the day it was made,
//      the day it cleared) and describe it differently, but two £3.50 coffees at different cafés
//      are two coffees. Never when both show a balance after them and the balances differ.
//   5. From a document that is not a list of transactions (a letter, a confirmation), a row that
//      stored rows add up to (two or three, within ±3 days, the same way, from £100) → possible
//      duplicate: a deposit made in two payments, confirmed by letter as one.

import { addDays, diffDays, formatDate } from '../../shared/dates';
import { exchangeTicker, isApiOrder, orderNumberOf, otherOrdersOf } from '../../shared/feeds';
import { likeFundName } from '../../shared/funds';
import { descriptionKey, saysNothing } from '../../shared/merchants';
import { formatMoney, toMinor } from '../../shared/money';
import type { Draft, DraftTransaction, ExtraCopy, Transaction } from '../../shared/schema';
import { tradeOf } from '../../shared/trades';
import { cheapestPairs } from './pairing';
import { matchTrades, sameTrade, toldApart, type TradePart } from './split-trades';
import { inUkTime } from './uk-time';

export interface DedupCandidate {
  date: string;
  amount: number;
  description: string;
  sourceId?: string | undefined;
  balanceAfter?: number | undefined;
  /** HH:MM[:SS], of `date`. */
  time?: string | undefined;
  /** The day the payment was made, when its source posts it on another (`date`). */
  transactionDate?: string | undefined;
  /** Its id is the provider's API's number for an order (shared/feeds.ts, `isApiOrder`). */
  apiOrder?: boolean | undefined;
  /** The trade it is, when its source gives one with its units. */
  trade?: TradePart | undefined;
  /** What the bank or the payer calls the payment, to tell equal ones under one bank id apart. */
  reference?: string | undefined;
}

/** What a row's source says of the trade it is, to match it by; none for any other row. */
export function tradePartOf(t: Pick<Transaction, 'date' | 'amount' | 'description'> & Partial<Pick<Transaction, 'currency' | 'trade'>> & { time?: string | null | undefined; sourceId?: string | null | undefined; raw?: Transaction['raw'] | null; attributes?: Transaction['attributes'] | null }): TradePart | undefined {
  if (!t.trade && !t.raw && !t.attributes) return undefined;
  const trade = tradeOf({ amount: t.amount, currency: t.currency ?? 'GBP', description: t.description, ...(t.trade ? { trade: t.trade } : {}), ...(t.raw ? { raw: t.raw } : {}), ...(t.attributes ? { attributes: t.attributes } : {}) });
  if (!trade?.units || (trade.side !== 'buy' && trade.side !== 'sell')) return undefined;
  const not = otherOrdersOf(t.attributes);
  const at = inUkTime(t);
  return {
    side: trade.side,
    units: trade.units,
    isin: trade.isin,
    symbol: trade.symbol && exchangeTicker(trade.symbol).ticker,
    date: at.row.date,
    time: at.row.time ?? undefined,
    // Its source gives the time's zone, so it is the UK's here (ingest/uk-time.ts); any other is as it was printed.
    ukTime: at.known || Object.keys(t.raw ?? {}).some((k) => /^time \(utc\)$/i.test(k.trim())),
    minor: Math.abs(toMinor(t.amount)),
    id: t.sourceId ?? undefined,
    ...(not.length ? { not } : {}),
  };
}

/** A draft row as dedup sees it: its bank id and time are in its detail. */
export function candidateOf(t: Pick<DraftTransaction, 'date' | 'amount' | 'description' | 'balanceAfter' | 'detail'>): DedupCandidate {
  // A draft made before a stamp was put in the UK's time is read as one made now.
  const { date, time } = inUkTime({ date: t.date, time: t.detail?.time, raw: t.detail?.raw }).row;
  return {
    date,
    amount: t.amount,
    description: t.description,
    sourceId: t.detail?.sourceId,
    balanceAfter: t.balanceAfter,
    time,
    transactionDate: t.detail?.transactionDate,
    reference: t.detail?.reference,
    apiOrder: isApiOrder(t.detail?.attributes),
    trade: tradePartOf({ date: t.date, amount: t.amount, description: t.description, time: t.detail?.time, sourceId: t.detail?.sourceId, raw: t.detail?.raw, attributes: t.detail?.attributes }),
  };
}

/** The days a row can be placed on: the day it was posted, and the day it was made when known. */
const daysOf = (x: { date: string; transactionDate?: string | undefined }): string[] => (x.transactionDate && x.transactionDate !== x.date ? [x.date, x.transactionDate] : [x.date]);
/** Do two rows share a day, of either kind? */
export const shareDay = (a: { date: string; transactionDate?: string | undefined }, b: { date: string; transactionDate?: string | undefined }): boolean => daysOf(a).some((d) => daysOf(b).includes(d));

/**
 * One description is the other's words with more after them, whole words only ("EXAMPLE GROCER 0123" and
 * "EXAMPLE GROCER 0123 EXAMPLE TOWN"): a source that adds the merchant's town or trade to the name
 * another prints. The shorter must say something (`saysNothing` names no one, so matches anything).
 */
export function extendsWords(a: string, b: string): boolean {
  const ka = descriptionKey(a);
  const kb = descriptionKey(b);
  if (!ka || !kb || saysNothing(a) || saysNothing(b)) return false;
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  return long === short || long.startsWith(`${short} `);
}

/** Below this, the same amount described differently is taken as another payment (everyday prices repeat). */
export const DIFFERENT_WORDS_FROM = 20;

/** A date printed in a description ("S Date 16/06/26"), and how far apart two sources may post it. */
const PRINTED_DATE = /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/;
const PRINTED_DATE_DAYS = 10;

/** Below this, a row that stored rows add up to is taken as its own payment (small sums coincide). */
export const SUM_FROM = 100;

// A row that names no one (`saysNothing`: Chase's "Outgoing transaction") can be any payment of the
// same amount, so it matches whatever another document calls it (step 4).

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

export interface DedupResult {
  status: 'new' | 'duplicate' | 'possible_duplicate';
  duplicateOf?: string;
  reason?: string;
  /** Matched to several recorded rows adding up to it, or with others to one (steps 1b and 5): `duplicateOf` is only the first. */
  sum?: true;
  /** `reason` is for you to see: an order matched with a trade in other parts or with other money, or not matched with one like it (step 1b). */
  parts?: true;
  /** A possible duplicate on the same amount whose descriptions are alike (or one names no one): close to certain. */
  similar?: true;
}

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

/**
 * Which stored import ids share the incoming document's timestamp clock (both app screenshots, or
 * both CSV exports): two sources on the same clock date payments by the same event, so timestamps
 * more than 3 hours apart mean two distinct payments (unlike a CSV clearing timestamp compared with
 * an app's purchase timestamp).
 */
export function sameClockImports(imports: readonly { id: string; documentType?: string | undefined }[], documentType: string | undefined): ReadonlySet<string> | undefined {
  if (documentType !== 'transactions_screenshot' && documentType !== 'csv_export') return undefined;
  return new Set(imports.filter((i) => i.documentType === documentType).map((i) => i.id));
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

export function similarity(a: string, b: string): number {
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

/** Strip leading trade verb + unit count ("Purchase 106.473 ", "Sale 2 ") to compare the underlying fund name. */
const TRADE_LEAD = /^\s*(?:purchase|buy|bought|sale|sell|sold)\s+(?:[\d,.]+\s+)?/i;
/** Words indicating a fund or security description rather than an everyday retail merchant. */
const FUND_CUE = /\b(?:fund|index|etf|ucits|trust|accumulation|acc|equity|bond|gilt|tracker|vanguard|ishares|hsbc\s+ftse|l\s*&\s*g|legal\s*&\s*general|fidelity|spdr|invesco|blackrock|lifestrategy)\b/i;
/** Two trade descriptions that name the same fund ("Sale 2 Example Equity Index (UK) D Acc" vs "Example Equity Index Fund (UK) D Acc"). */
export function sameTradeFund(a: string, b: string): boolean {
  if (!(TRADE_LEAD.test(a) || TRADE_LEAD.test(b) || (FUND_CUE.test(a) && FUND_CUE.test(b)))) return false;
  const clean = (s: string) => s.replace(TRADE_LEAD, '').replace(/\bL\s*&\s*G\b/gi, 'Legal & General').trim();
  const [fa, fb] = [clean(a), clean(b)];
  if (!fa || !fb) return false;
  return likeFundName(fa, fb);
}

/** `sums`: the document is not a list of transactions, so a row may restate several (step 5). */
export function classifyDuplicates(incoming: DedupCandidate[], stored: Transaction[], fuzzyDays = 3, opts: { sums?: boolean; sameClock?: boolean | ReadonlySet<string> | undefined } = {}): DedupResult[] {
  // A row recorded on the day its UTC stamp printed is compared on the UK's, as the same row is dated now.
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
    cheapestPairs(rows.length, stored.length, (r, s) => unlikeness(incoming[rows[r]!]!, stored[s]!)).forEach((s, r) => {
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
      const pairs = cheapestPairs(rows.length, stored.length, (r, s) => (may(incoming[rows[r]!]!, stored[s]!) ? unlikeness(incoming[rows[r]!]!, stored[s]!) : NO_SHARED_DAY));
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

interface ListedRow {
  date: string;
  amount: number;
  description: string;
  time?: string | null | undefined;
  balanceAfter?: number | null | undefined;
}

/**
 * Does a run of rows, counted once, take the balance from the row before it in the list to the row after it?
 * Every balance there has to follow from the one beside it, the list oldest first or newest first, the
 * balance held or owed; and one of them by the amount of a row of the run, or it says nothing of that.
 */
function stepsOnce(before: ListedRow | undefined, run: readonly ListedRow[], after: ListedRow | undefined): boolean {
  const list = [...(before ? [before] : []), ...run, ...(after ? [after] : [])];
  return [false, true].some((newestFirst) =>
    [1, -1].some((sense) => {
      let shown = false;
      for (let i = 1; i < list.length; i++) {
        const [earlier, later] = newestFirst ? [list[i]!, list[i - 1]!] : [list[i - 1]!, list[i]!];
        if (earlier.balanceAfter == null || later.balanceAfter == null) continue;
        if (toMinor(earlier.balanceAfter) + sense * toMinor(later.amount) !== toMinor(later.balanceAfter)) return false;
        if (run.includes(later)) shown = true;
      }
      return shown;
    }),
  );
}

/** As many rows as the part two pictures of a long screenshot share can hold. */
const OVERLAP_ROWS = 8;

/**
 * Rows read twice where two parts of a long screenshot overlap (./images.ts, `prepareImage`): a run of
 * rows with the same run straight after it, by day, amount and words (and time, when both have one).
 * `again` are the places of the second run's rows:
 * - `proven`, when each has the balance its twin has, the run moves money, and the balances around it show
 *   that they move with each payment (`stepsOnce`): a payment made twice moves such a balance twice;
 * - else only possible (two coffees on one day read the same), and never when the balances differ. Some
 *   lists print the balance at the end of the day on each of its rows: two coffees have the same one there.
 */
export function overlappingRows(rows: readonly ListedRow[]): { at: number; proven: boolean }[] {
  const out: { at: number; proven: boolean }[] = [];
  const twins = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
    a.date === b.date && toMinor(a.amount) === toMinor(b.amount) && (!a.time || !b.time || a.time.slice(0, 5) === b.time.slice(0, 5)) && (a.description === b.description || similarity(a.description, b.description) >= 0.8) && !(a.balanceAfter != null && b.balanceAfter != null && toMinor(a.balanceAfter) !== toMinor(b.balanceAfter));
  for (let i = 0; i < rows.length; ) {
    let run = 0;
    for (let k = Math.min(OVERLAP_ROWS, Math.floor((rows.length - i) / 2)); k > 0 && !run; k--) if (Array.from({ length: k }, (_, j) => j).every((j) => twins(rows[i + j]!, rows[i + k + j]!))) run = k;
    if (!run) {
      i++;
      continue;
    }
    const pairs = Array.from({ length: run }, (_, j) => [rows[i + j]!, rows[i + run + j]!] as const);
    const moved = pairs.reduce((s, [a]) => s + toMinor(a.amount), 0);
    const proven = moved !== 0 && pairs.every(([a, b]) => a.balanceAfter != null && b.balanceAfter != null) && stepsOnce(rows[i - 1], rows.slice(i, i + run), rows[i + 2 * run]);
    for (let j = 0; j < run; j++) out.push({ at: i + run + j, proven });
    i += 2 * run;
  }
  return out;
}

/**
 * Something of yours is on this transaction, or it is linked to another: a category, payee, note,
 * tag or split you set, a correction, a receipt, details another document filled in when you
 * committed it, a transfer link, a mark of money with a company, a coding in its books you set, or a
 * link of a company row to yours. Such a copy is never taken away.
 */
export function hasYourChanges(t: Transaction, withReceipts: Set<string>): boolean {
  return t.categorisedBy === 'user' || t.payeeSetBy === 'user' || Boolean(t.notes || t.tags?.length || t.splits?.length || t.corrections?.length || t.seenIn?.length || t.transferGroup || t.company || t.companyLink?.setBy === 'user' || t.books?.setBy === 'user') || withReceipts.has(t.id);
}

/** How far from the copy a statement matched another copy of it may be dated (`storedTwice`, nearby). */
export const NEARBY_COPY_DAYS = 7;

/**
 * Payments the account has recorded twice that this document shows once (docs/INGESTION.md,
 * "Recorded twice"). A recorded row the document matches has a second copy when another recorded row
 * has the same date and amount, nothing on the document matches it, another import recorded it (one
 * document listing both means two payments: a spend, its refund and the spend again), and either:
 * - both show the same balance after them: the same payment, for certain (ticked to be taken away);
 * - or the document shows that date and amount fewer times than they are recorded, it shows that
 *   day (inside its period, or its first and last rows), and no balances say otherwise (for you to
 *   judge).
 * The copy offered is one with nothing of yours on it: the one the document did not match, unless
 * only the other is clean. When both have something of yours, nothing is offered.
 *
 * `statement`: the document is a statement of every payment from `from` to `to`, and its rows add up
 * (opening balance to closing, and to its printed totals). Then a copy dated up to
 * `NEARBY_COPY_DAYS` from the one it matched is found too (`nearby`, ticked): the same amount, the
 * same name (one the other's words with more after them), another import's, dated inside the
 * period at least 3 days before it ends (so the statement would show it), with the statement showing
 * that amount fewer times around it than it is recorded. A screenshot whose date heading scrolled out
 * of view dates its rows by the heading above. Only the unmatched copy is offered.
 */
export function storedTwice(
  rows: Pick<DraftTransaction, 'date' | 'amount' | 'status' | 'duplicateOf'>[],
  stored: Transaction[],
  opts: { withReceipts?: Set<string>; fileOf?: (t: Transaction) => string | undefined; statement?: { from: string; to: string } } = {},
): ExtraCopy[] {
  const withReceipts = opts.withReceipts ?? new Set<string>();
  const dayKey = (x: { date: string; amount: number }) => `${x.date}|${toMinor(x.amount)}`;
  const claimed = new Set(rows.flatMap((r) => (r.status !== 'new' && r.duplicateOf ? [r.duplicateOf] : [])));
  const shown = new Map<string, number>();
  for (const r of rows) shown.set(dayKey(r), (shown.get(dayKey(r)) ?? 0) + 1);
  const recorded = new Map<string, Transaction[]>();
  for (const t of stored) (recorded.get(dayKey(t)) ?? recorded.set(dayKey(t), []).get(dayKey(t))!).push(t);
  const byId = new Map(stored.map((t) => [t.id, t]));
  // The days the document shows in full: its period, else from its first row to its last. Showing a
  // day's payment fewer times than it is recorded says something only of a day it shows (a statement
  // row made months before it was posted matches a record on a day the statement does not list).
  const posted = rows.map((r) => r.date).sort();
  const shows = (day: string) => (opts.statement ? day >= opts.statement.from && day <= opts.statement.to : posted.length > 0 && day >= posted[0]! && day <= posted[posted.length - 1]!);
  const offered = new Set<string>();
  const out: ExtraCopy[] = [];
  for (const id of claimed) {
    const matched = byId.get(id);
    if (!matched || offered.has(id)) continue;
    const k = dayKey(matched);
    const same = recorded.get(k) ?? [];
    for (const twin of same) {
      if (twin.id === matched.id || claimed.has(twin.id) || offered.has(twin.id)) continue;
      if (twin.source.importId && twin.source.importId === matched.source.importId) continue;
      const sameBalance = matched.balanceAfter !== undefined && twin.balanceAfter !== undefined && toMinor(matched.balanceAfter) === toMinor(twin.balanceAfter);
      const extra = shows(matched.date) && same.length - out.filter((c) => dayKey(c) === k).length > (shown.get(k) ?? 0);
      if (!sameBalance && (!extra || otherBalance(matched, twin))) continue;
      const [gone, kept] = !hasYourChanges(twin, withReceipts) ? [twin, matched] : !hasYourChanges(matched, withReceipts) ? [matched, twin] : [undefined, undefined];
      if (!gone || !kept) continue;
      offered.add(gone.id);
      offered.add(kept.id);
      const fromFile = opts.fileOf?.(gone);
      out.push({ transactionId: gone.id, keepId: kept.id, accountId: gone.accountId, date: gone.date, amount: gone.amount, description: gone.description, ...(fromFile ? { fromFile } : {}), sameBalance, remove: sameBalance });
      break;
    }
    const period = opts.statement;
    if (!period || offered.has(matched.id)) continue;
    const near = (x: { date: string }, day: string) => Math.abs(diffDays(x.date, day)) <= NEARBY_COPY_DAYS;
    for (const twin of stored) {
      if (twin.id === matched.id || twin.date === matched.date || claimed.has(twin.id) || offered.has(twin.id) || !near(twin, matched.date)) continue;
      if (toMinor(twin.amount) !== toMinor(matched.amount) || twin.date < period.from || twin.date > addDays(period.to, -3)) continue;
      if (!twin.source.importId || twin.source.importId === matched.source.importId || otherBalance(matched, twin) || !extendsWords(twin.description, matched.description)) continue;
      if (hasYourChanges(twin, withReceipts)) continue;
      const amount = toMinor(twin.amount);
      const shownNear = rows.filter((r) => toMinor(r.amount) === amount && near(r, twin.date)).length;
      const recordedNear = stored.filter((t) => toMinor(t.amount) === amount && near(t, twin.date)).length;
      if (shownNear >= recordedNear) continue;
      offered.add(twin.id);
      offered.add(matched.id);
      const fromFile = opts.fileOf?.(twin);
      out.push({ transactionId: twin.id, keepId: matched.id, accountId: twin.accountId, date: twin.date, amount: twin.amount, description: twin.description, ...(fromFile ? { fromFile } : {}), sameBalance: false, nearby: true, remove: true });
      break;
    }
  }
  return out;
}

/**
 * A draft's rows were checked against what was stored when it was made. Before it is committed
 * another import may have added some of them (screenshots of one list, scrolled, overlap by a row),
 * and a section given its account by hand was never checked against that account. So the rows it
 * would add are checked again at commit, against the stored rows the draft has not already matched:
 * - a row now stored exactly (the same bank id, or the same date, amount and description) is left
 *   out;
 * - a row that now looks like a stored one (same amount, similar description, a few days apart) is
 *   marked and left out, and the commit waits for you to check it.
 * Only rows that were new and included are looked at, so your own choices stand.
 */
export function recheckDraft(draft: Draft, stored: (accountId: string) => Transaction[], opts: { sameClock?: boolean | ReadonlySet<string> | undefined } = {}): { draft: Draft; alreadyStored: number; toCheck: string[] } {
  const next: Draft = structuredClone(draft);
  let alreadyStored = 0;
  const toCheck: string[] = [];
  for (const section of next.sections) {
    if (section.target.mode !== 'existing') continue;
    const claimed = new Set(section.transactions.flatMap((t) => (t.status !== 'new' && t.duplicateOf ? [t.duplicateOf] : [])));
    const rows = section.transactions.filter((t) => t.status === 'new' && t.include);
    if (!rows.length) continue;
    const results = classifyDuplicates(rows.map(candidateOf), stored(section.target.accountId).filter((t) => !claimed.has(t.id)), 3, opts);
    rows.forEach((t, i) => {
      const r = results[i]!;
      if (r.status === 'new') return;
      t.status = r.status;
      t.include = false;
      if (r.duplicateOf) t.duplicateOf = r.duplicateOf;
      if (r.parts && r.reason && !next.notes.includes(r.reason)) next.notes.push(r.reason);
      if (r.status === 'duplicate') alreadyStored++;
      else toCheck.push(t.key);
    });
  }
  return { draft: next, alreadyStored, toCheck };
}
