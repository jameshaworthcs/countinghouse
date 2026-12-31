// The balance engine: what was each account worth on any given day?
//
// Ledger accounts (bank, savings, cards, loans, cash ISAs): known balances are anchors (statement
// or screenshot snapshots, and running balances printed next to transactions). Between anchors the
// balance moves exactly with transactions: balance(D) = anchor + Σ transactions in (anchor, D].
// A row printed on the statement after the close it is dated before counts from after that close
// (ledgerDates).
// Before the first anchor it is rolled back from the next one. With no anchors at all it is the
// running sum of transactions, flagged as estimated.
//
// Market accounts (investments, pensions, property): valuations are anchors, and money moving in or
// out from outside (contributions, withdrawals, bonus, relief) is added to them. Between two
// valuations the growth between them is shared out: as the holdings' published prices moved, when
// there are prices for enough of them (prices.ts), else evenly over the days; either way an
// estimate that meets both valuations exactly. After the last valuation only money moving counts, unless
// its holdings have prices published since: then it is what it held at those prices, an estimate that
// says which snapshot it is from, and never a valuation.
// Before the first valuation, value is estimated: rolled back from it as the prices moved, or, with
// no prices, from contributions plus growth accrued linearly when the data goes back to the
// account's start, else rolled back by the money that arrived since.
//
// An account you confirmed nothing is missing from, from its opening date up to its first data, is
// known from its opening: its balance there is rolled back from its first data with nothing in
// between (`confirmedFromOpening`, docs/FORMULAS.md §9).

import { ACCOUNT_TYPE_META, balanceModeOf } from '../../shared/accounts';
import { EXTERNAL_FLOW_CATEGORIES } from '../../shared/categories';
import { addDays, diffDays, minDate, today, type ISODate } from '../../shared/dates';
import { isApiOrder } from '../../shared/feeds';
import { fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor, isJoint } from '../../shared/ownership';
import { parseTaxYear, taxYearOf } from '../../shared/uk';
import type { BalanceBasis } from '../../shared/api';
import type { Account, BalanceEvidence, BalanceSnapshot, Figure, HoldingsSnapshot, Transaction } from '../../shared/schema';
import type { Store } from '../store';
import { directorLoanRows } from './director-loan';
import { atRate, fxBookOf, type FxBook } from './fx';
import { covers, forwardValue, holdingsPath, indexNear, PriceBook, type ForwardValue, type HoldingsPath, type PriceIndex } from './prices';

/** What the engine reads: a store, or a store as a proposal would leave it; holdings and prices when it has them. */
export type BalanceSource = Pick<Store, 'accounts' | 'transactions' | 'balances' | 'settings'> & Partial<Pick<Store, 'holdings' | 'instruments' | 'research' | 'figures' | 'coverageConfirmations' | 'companies' | 'imports'>>;

/**
 * Whether stretches you confirmed nothing is missing from cover every day from `from` to `to`
 * (together, touching or overlapping).
 */
export function confirmedThrough(stretches: readonly { from: ISODate; to: ISODate }[], from: ISODate, to: ISODate): boolean {
  let cursor = from;
  for (const s of [...stretches].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))) {
    if (s.from > cursor) break;
    if (s.to >= cursor) cursor = addDays(s.to, 1);
    if (cursor > to) return true;
  }
  return cursor > to;
}

interface Anchor {
  date: ISODate;
  minor: number;
  /**
   * Screenshot balances may be taken mid-day, so they are weaker evidence for gap checks. An
   * approximate figure you gave is weaker still: it only stands in for what is newer than your data.
   */
  source: 'snapshot' | 'running' | 'screenshot' | 'approximate';
  /** Wall-clock time (HH:MM:SS) on its day when it was seen; absent for a close or an untimed screenshot. */
  at?: string;
  /** Seen mid-day with rows of its day that may come after it: weak for gap checks. */
  midDay?: boolean;
  /** Interest the provider says it added in the tax year starting `from`, up to this day (`taxYearInterest`). */
  interest?: { from: ISODate; minor: number };
}

/**
 * Which of two anchors of one day stands for it (docs/FORMULAS.md §9): the later, when both say when
 * (a close is the latest); otherwise, or at the same moment, the stronger (a statement's or your own
 * balance, then a screenshot's, then a running balance), the newer of equals.
 */
const STRENGTH: Record<Anchor['source'], number> = { approximate: 0, running: 1, screenshot: 2, snapshot: 3 };
const momentOf = (a: Anchor): string | undefined => a.at ?? (a.source === 'screenshot' ? undefined : '24:00:00');
function outranks(next: Anchor, current: Anchor): boolean {
  const [m, n] = [momentOf(next), momentOf(current)];
  if (m !== undefined && n !== undefined && m !== n) return m > n;
  return STRENGTH[next.source] >= STRENGTH[current.source];
}

/** A balance's time on its own day (HH:MM:SS), when it has one for that day. */
export function timeOnDay(b: { date: ISODate; at?: string | undefined }): string | undefined {
  return b.at && b.at.slice(0, 10) === b.date ? b.at.slice(11, 19) : undefined;
}

/**
 * When an imported balance with no time of its own was seen at the latest, when it is no close
 * (docs/FORMULAS.md §9): it was recorded on its own day, and a row of that day came from another
 * document. The day was not over when it was recorded, and a statement downloaded during the day ends
 * at its last row so far: a row it does not have may have come after it. When it has every row of
 * its day it stays the day's close. A screenshot keeps its own rules.
 */
export function recordedOnItsDay(
  b: { date: ISODate; kind: string; createdAt?: string | undefined; source: { importId?: string | undefined } },
  day: readonly { source: { importId?: string | undefined } }[],
): string | undefined {
  if (b.kind === 'screenshot' || !b.source.importId || b.createdAt?.slice(0, 10) !== b.date) return undefined;
  return day.some((t) => t.source.importId !== b.source.importId) ? b.createdAt.slice(11, 19) : undefined;
}

interface Series {
  dates: ISODate[];
  prefix: number[]; // prefix[i] = Σ minor of items 0..i
}

interface AccountData {
  account: Account;
  mode: 'ledger' | 'market';
  tx: Series;
  flows: Series;
  /** The money moving in or out from outside, one by one (market accounts). */
  flowList: { date: ISODate; minor: number }[];
  /** Every row, for the holdings path (market accounts). */
  rows: Transaction[];
  anchors: Anchor[];
  firstDate: ISODate | null;
  lastDate: ISODate | null;
  lastSnapshot: ISODate | null;
  lastTransaction: ISODate | null;
  /** Market accounts: the external flows go back to the account's start (flowsFromStart). */
  fromStart: boolean;
  /** Market accounts: the external flows, each dated from when the value holds it (`insideValuations`). */
  flowRows: { id: string; date: ISODate; amount: number }[];
  /** Every row that moves the balance, dated from when it counts: all of a ledger account's, a market account's external flows. */
  counted: CountedRow[];
}

/** A row that moves an account's balance, with the day it counts from (`ledgerDates`, `insideValuations`). */
export interface CountedRow {
  t: Transaction;
  on: ISODate;
}

/** What a ledger account's balance on `to` is beyond the one before it carried by the rows between. */
export interface BalanceStep {
  from: ISODate;
  to: ISODate;
  /** In the account's own currency, in pence. */
  minor: number;
  /** Interest its documents say was added between, which took this much off it (`statedInterest`). */
  interest: number;
}

/** A total paid in that a document states for a day: a valuation's, or a provider's summary. */
export interface StatedPaidIn {
  date: ISODate;
  minor: number;
}

/**
 * A figure of a provider's summary of what was paid in since the start (a contributions export: your
 * or your employer's contributions with no tax year and no start, docs/DATA_FORMAT.md). It belongs
 * to no tax year, whatever its date.
 */
export const isPaidInToDate = (f: Pick<Figure, 'kind' | 'taxYear' | 'periodStart'>): boolean => !f.taxYear && !f.periodStart && (f.kind === 'pension_contribution_employee' || f.kind === 'pension_contribution_employer');

/**
 * A provider's summary of what was paid in since the start (`isPaidInToDate`), one total per import,
 * oldest first (docs/FORMULAS.md §12).
 */
export function providerPaidIn(figures: readonly Figure[], accountId: string): StatedPaidIn[] {
  const byImport = new Map<string, StatedPaidIn>();
  for (const f of figures) {
    if (f.accountId !== accountId || !isPaidInToDate(f)) continue;
    const date = f.periodEnd ?? f.date;
    if (!date) continue;
    const key = f.source.importId ?? date;
    const sum = byImport.get(key) ?? { date, minor: 0 };
    sum.minor += toMinor(f.amount);
    if (date > sum.date) sum.date = date;
    byImport.set(key, sum);
  }
  return [...byImport.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** The totals paid in that a market account's documents state: its valuations' and its provider's summaries. */
export function statedPaidIn(store: Pick<BalanceSource, 'balances' | 'figures'>, accountId: string): StatedPaidIn[] {
  const fromValuations = store
    .balances(accountId)
    .filter((b) => !b.approximate && b.contributions !== undefined)
    .map((b) => ({ date: b.date, minor: toMinor(b.contributions!) }));
  return [...fromValuations, ...providerPaidIn(store.figures ?? [], accountId)].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Flows a valuation already holds (docs/FORMULAS.md §9): a valuation that states what was paid in,
 * more than the flows up to its day, holds the flows just after it that make up the difference to
 * the penny, within 31 days (a contribution taken from pay before a statement's date and invested
 * after it). Those are dated on the valuation's day. Only when the flows go back to the start.
 */
export function insideValuations<T extends { date: ISODate; amount: number }>(flows: readonly T[], stated: readonly StatedPaidIn[], valuations: ReadonlySet<ISODate>): (T & { counted: ISODate })[] {
  const out = flows.map((f) => ({ ...f, counted: f.date }));
  for (const s of stated) {
    if (!valuations.has(s.date)) continue;
    const before = out.filter((f) => f.counted <= s.date).reduce((x, f) => x + toMinor(f.amount), 0);
    if (before >= s.minor) continue;
    let sum = before;
    const held: typeof out = [];
    for (const f of out.filter((x) => x.counted > s.date && x.counted <= addDays(s.date, 31)).sort((a, b) => a.counted.localeCompare(b.counted))) {
      sum += toMinor(f.amount);
      held.push(f);
      if (sum >= s.minor) break;
    }
    if (sum === s.minor) for (const f of held) f.counted = s.date;
  }
  return out.sort((a, b) => a.counted.localeCompare(b.counted));
}

/**
 * Whether a market account's external flows go back to its start, so that summed they are all it
 * was ever paid (docs/FORMULAS.md §12, "Paid in"): every real valuation before the first flow is
 * nothing, and there is one, or the first flow comes within 31 days of the account's opening.
 * Otherwise the data starts part-way through the account's life.
 */
export function flowsFromStart(
  account: Pick<Account, 'openedOn'>,
  valuations: { date: ISODate; balance: number }[],
  firstFlow: ISODate | null,
  proof: { stated: readonly StatedPaidIn[]; flows: readonly { date: ISODate; amount: number }[] } = { stated: [], flows: [] },
): boolean {
  if (firstFlow === null) return false;
  // A total paid in that a document states, which the flows up to its day add up to, to the penny.
  if (proof.stated.some((s) => s.minor > 0 && proof.flows.filter((f) => f.date <= s.date).reduce((x, f) => x + toMinor(f.amount), 0) === s.minor)) return true;
  const before = valuations.filter((b) => b.date < firstFlow);
  return before.every((b) => Math.abs(b.balance) < 1) && (before.length > 0 || (account.openedOn !== undefined && diffDays(account.openedOn, firstFlow) <= 31));
}

export interface BalancePoint {
  /** Balance in the account's own currency: the whole account's, whoever owns it. */
  value: number;
  /** What of it is yours in pounds, at the rate for its day (docs/FORMULAS.md §2): null with no exchange rate. */
  gbp: number | null;
  /** The whole account's in pounds, when only a share of it is yours (`Account.ownershipShare`). */
  wholeGbp?: number | null;
  estimated: boolean;
  /** The balance or valuation it is worked out from; none for a running sum of rows alone, or a closed account. */
  basis?: BalanceBasis;
  /** After its last valuation, at prices published since: the day of the holdings snapshot it is worked out from (always `estimated`). */
  estimatedFrom?: ISODate;
}

const BASIS_KIND: Record<Anchor['source'], BalanceBasis['kind']> = { snapshot: 'balance', running: 'running', screenshot: 'screenshot', approximate: 'approximate' };
const basisOf = (a: Anchor, after = false): BalanceBasis => ({ date: a.date, kind: BASIS_KIND[a.source], ...(after ? { after: true as const } : {}) });

/** How far from a day a cash figure may be to give an investments-alone value its cash. */
const CASH_REFERENCE_DAYS = 31;

/**
 * For each valuation of a valued account that is its investments alone, the cash to add, in pence
 * (§9, "Investments alone"). One is: no cash on it, and its own import recorded a holdings
 * snapshot that day, with no cash either, whose holdings add up to it (within £1): a holdings page
 * whose total is the funds alone. Its cash is the nearest cash figure within 31 days (a balance's
 * `cash`, or a snapshot's), carried to that day by the account's rows between; with none, nothing.
 */
function investmentsOnlyCash(snaps: readonly BalanceSnapshot[], holdings: readonly HoldingsSnapshot[], txs: readonly Transaction[]): (s: BalanceSnapshot) => number {
  const refs = [...snaps.filter((b) => b.cash !== undefined).map((b) => ({ date: b.date, cash: b.cash! })), ...holdings.filter((h) => h.cash !== undefined).map((h) => ({ date: h.date, cash: h.cash! }))];
  const rows = buildSeries(txs);
  return (s) => {
    if (s.cash !== undefined || !s.source.importId) return 0;
    const own = holdings.find((h) => h.source.importId === s.source.importId && h.date === s.date && h.cash === undefined && h.holdings.length);
    if (!own || Math.abs(toMinor(own.holdings.reduce((sum, h) => sum + h.value, 0)) - toMinor(s.balance)) > 100) return 0;
    const ref = refs.filter((r) => Math.abs(diffDays(r.date, s.date)) <= CASH_REFERENCE_DAYS).sort((a, b) => Math.abs(diffDays(a.date, s.date)) - Math.abs(diffDays(b.date, s.date)) || a.date.localeCompare(b.date))[0];
    if (!ref) return 0;
    return toMinor(ref.cash) + sumTo(rows, s.date) - sumTo(rows, ref.date);
  };
}

/** Prices may end this many days before the valuation an estimate is worked towards. */
const PRICES_END_SLACK_DAYS = 7;

/** The steady daily rate, within ±2% a day, at which `miss` is nothing, by bisection; none when no rate there is. */
function solveRate(miss: (rate: number) => number): number | undefined {
  let [lo, hi] = [-0.02, 0.02];
  let [mLo, mHi] = [miss(lo), miss(hi)];
  if (Math.abs(mLo) < 0.5) return lo;
  if (Math.abs(mHi) < 0.5) return hi;
  if (Math.sign(mLo) === Math.sign(mHi)) return undefined;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const m = miss(mid);
    if (Math.abs(m) < 0.5) return mid;
    if (Math.sign(m) === Math.sign(mLo)) [lo, mLo] = [mid, m];
    else [hi, mHi] = [mid, m];
  }
  return (lo + hi) / 2;
}

/** Transactions by day, in date order. */
function daysOf<T extends { date: ISODate }>(txs: T[]): Map<ISODate, T[]> {
  const days = new Map<ISODate, T[]>();
  for (const t of txs) (days.get(t.date) ?? days.set(t.date, []).get(t.date)!).push(t);
  return days;
}

/**
 * A day's closing running balance, in minor units: where its printed balances end. Each row's
 * balance follows the row before it, so the close is the balance no other row of the day starts
 * from. That holds whatever order the rows are stored in, as when two statements that overlap by a
 * day each add some of its rows. When the chain does not show a single end, the day's last row with
 * a balance stands in, as before.
 */
export function dayClose(day: { amount: number; balanceAfter?: number | undefined }[]): number | undefined {
  const printed = day.filter((t): t is typeof t & { balanceAfter: number } => t.balanceAfter !== undefined);
  if (!printed.length) return undefined;
  const starts = new Set(printed.map((t) => toMinor(t.balanceAfter) - toMinor(t.amount)));
  const ends = [...new Set(printed.map((t) => toMinor(t.balanceAfter)).filter((b) => !starts.has(b)))];
  return ends.length === 1 ? ends[0] : toMinor(printed[printed.length - 1]!.balanceAfter);
}

function buildSeries(items: readonly { date: ISODate; amount: number }[]): Series {
  const dates: ISODate[] = [];
  const prefix: number[] = [];
  let acc = 0;
  for (const it of items) {
    acc += toMinor(it.amount);
    dates.push(it.date);
    prefix.push(acc);
  }
  return { dates, prefix };
}

/** Σ of items with date <= d. */
function sumTo(series: Series, d: ISODate): number {
  let lo = 0;
  let hi = series.dates.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series.dates[mid]! <= d) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return idx < 0 ? 0 : series.prefix[idx]!;
}

function lastAnchorOnOrBefore(anchors: Anchor[], d: ISODate): Anchor | undefined {
  let lo = 0;
  let hi = anchors.length - 1;
  let found: Anchor | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (anchors[mid]!.date <= d) {
      found = anchors[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** A statement's, running or your own balance, as a day's close. */
const isStrong = (a: Anchor) => a.source !== 'screenshot' && a.source !== 'approximate' && !a.midDay;

function firstAnchorAfter(anchors: Anchor[], d: ISODate): Anchor | undefined {
  return anchors.find((a) => a.date > d);
}

/**
 * How far before a statement's close a payment printed on the next statement may be dated. Cards
 * print a payment made on (or just before) the closing day on the next statement when it posts
 * late; a document with rows older than this spans more than one statement period.
 */
export const LATE_POSTING_DAYS = 7;

/**
 * Interest the documents say was added between two balances of an account whose interest is not
 * listed as movements (docs/FORMULAS.md §9, "Gaps"), in pence: what the tax year's total grew by
 * when both give it for the same year, or all of the later one's when the earlier balance is
 * before its year began. Nothing otherwise, or when the total went down.
 */
function statedInterest(interestUnrecorded: boolean, a: Pick<Anchor, 'date' | 'interest'>, b: Pick<Anchor, 'interest'>): number {
  if (!interestUnrecorded || !b.interest) return 0;
  if (a.date < b.interest.from) return b.interest.minor;
  if (a.interest?.from !== b.interest.from) return 0;
  return Math.max(0, b.interest.minor - a.interest.minor);
}

/**
 * The day each transaction counts from in a ledger balance (docs/FORMULAS.md §9): its own date,
 * except that a row printed on one statement but dated on or before the previous statement's close
 * counts from the day after that close, since that closing balance did not include it. The same
 * holds for an export or other import without a statement close of its own that continues past a
 * close, when every row it added inside the statement's period is within LATE_POSTING_DAYS of the
 * close and leaving those rows out makes the statement's closing balance add up to the penny. Rows
 * with a printed running balance keep their date: the balance pins them to it.
 */
export function ledgerDates<T extends { date: ISODate; amount: number; balanceAfter?: number | undefined; source: { importId?: string | undefined } }>(
  txs: T[],
  snaps: { date: ISODate; kind: string; approximate?: boolean | undefined; source: { importId?: string | undefined } }[],
  strongAnchors: readonly Pick<Anchor, 'date' | 'minor' | 'interest'>[] = [],
  interestUnrecorded = false,
): (T & { countsFrom: ISODate })[] {
  const closes = new Map<string, ISODate>();
  const statementDates = new Set<ISODate>();
  for (const s of snaps) {
    if (s.kind !== 'statement' || s.approximate) continue;
    statementDates.add(s.date);
    const id = s.source.importId;
    if (!id) continue;
    const had = closes.get(id);
    if (!had || s.date > had) closes.set(id, s.date);
  }
  const sorted = [...new Set(closes.values())].sort();
  const previousClose = (close: ISODate) => sorted.filter((d) => d < close).at(-1);
  // A statement's rows count after the previous close only when every row dated on or before it is
  // within LATE_POSTING_DAYS of it: otherwise the document covers more than one period.
  const floor = new Map<string, ISODate>();
  for (const [id, close] of closes) {
    const prev = previousClose(close);
    if (!prev) continue;
    const early = txs.filter((t) => t.source.importId === id && t.balanceAfter === undefined && t.date <= prev);
    if (early.length && early.every((t) => diffDays(t.date, prev) <= LATE_POSTING_DAYS)) floor.set(id, addDays(prev, 1));
  }
  const out = txs.map((t) => {
    const from = t.source.importId && t.balanceAfter === undefined ? floor.get(t.source.importId) : undefined;
    return { ...t, countsFrom: from && t.date < from ? from : t.date };
  });
  out.sort((a, b) => (a.countsFrom < b.countsFrom ? -1 : a.countsFrom > b.countsFrom ? 1 : 0));

  // A non-statement import (such as a card's activity CSV, which carries transaction dates and no
  // closing balance) imported after a statement closed can add a payment made on or just before
  // that close that posted in the next cycle. When it continues past the close, every row it added
  // inside the statement's period is within LATE_POSTING_DAYS of the close, and leaving those rows
  // out reconciles the statement to the penny, they count from the day after the close.
  if (strongAnchors.length >= 2 && statementDates.size > 0) {
    const latestByImport = new Map<string, ISODate>();
    for (const t of out) {
      const id = t.source.importId;
      if (!id || closes.has(id)) continue;
      const had = latestByImport.get(id);
      if (!had || t.date > had) latestByImport.set(id, t.date);
    }
    const buckets: (T & { countsFrom: ISODate })[][] = Array.from({ length: strongAnchors.length }, () => []);
    let k = 1;
    for (const t of out) {
      while (k < strongAnchors.length && t.countsFrom > strongAnchors[k]!.date) k++;
      if (k < strongAnchors.length && t.countsFrom > strongAnchors[k - 1]!.date) buckets[k]!.push(t);
    }
    let shifted = false;
    for (let i = 1; i < strongAnchors.length; i++) {
      const a = strongAnchors[i - 1]!;
      const b = strongAnchors[i]!;
      if (!statementDates.has(b.date)) continue;
      const inPeriod = buckets[i]!;
      const periodSum = inPeriod.reduce((s, t) => s + toMinor(t.amount), 0);
      const gap = b.minor - (a.minor + periodSum - statedInterest(interestUnrecorded, a, b));
      if (gap === 0) continue;
      const byImport = new Map<string, (T & { countsFrom: ISODate })[]>();
      for (const t of inPeriod) {
        if (t.countsFrom !== t.date) continue;
        const id = t.source.importId;
        if (!id || closes.has(id) || (latestByImport.get(id) ?? '') <= b.date) continue;
        (byImport.get(id) ?? byImport.set(id, []).get(id)!).push(t);
      }
      const eligible: { rows: (T & { countsFrom: ISODate })[]; sum: number }[] = [];
      for (const rows of byImport.values()) {
        if (rows.every((t) => t.balanceAfter === undefined && diffDays(t.date, b.date) <= LATE_POSTING_DAYS)) {
          eligible.push({ rows, sum: rows.reduce((s, t) => s + toMinor(t.amount), 0) });
        }
      }
      if (!eligible.length) continue;
      const single = eligible.filter((c) => -c.sum === gap);
      let move: (T & { countsFrom: ISODate })[] | undefined;
      if (single.length === 1) move = single[0]!.rows;
      else if (single.length === 0 && eligible.length > 1 && -eligible.reduce((s, c) => s + c.sum, 0) === gap) move = eligible.flatMap((c) => c.rows);
      if (move) {
        const nextDay = addDays(b.date, 1);
        for (const t of move) {
          t.countsFrom = nextDay;
          if (i + 1 < strongAnchors.length) buckets[i + 1]!.push(t);
        }
        shifted = true;
      }
    }
    if (shifted) out.sort((a, b) => (a.countsFrom < b.countsFrom ? -1 : a.countsFrom > b.countsFrom ? 1 : 0));
  }
  return out;
}

/**
 * What a State or final-salary pension's documents say it pays a year, the oldest first: on a balance
 * that carries it, or a `pension_income_forecast` figure when there was none to (docs/FORMULAS.md §7).
 * Of one day, what you typed comes last, as it corrects the documents.
 */
export function yearlyIncomes(store: Pick<Store, 'balances' | 'figures'>, accountId: string): { date: ISODate; annualIncome: number; typed: boolean }[] {
  return [
    ...store.balances(accountId).flatMap((b) => (b.annualIncome !== undefined ? [{ date: b.date, annualIncome: b.annualIncome, typed: b.kind === 'manual' || b.enteredBy === 'user' }] : [])),
    ...store.figures.flatMap((f) => (f.kind === 'pension_income_forecast' && f.accountId === accountId && f.date ? [{ date: f.date, annualIncome: f.amount, typed: false }] : [])),
  ].sort((a, b) => a.date.localeCompare(b.date) || Number(a.typed) - Number(b.typed));
}

/**
 * Newest date with any data for an account, for "last updated" and staleness: its balance data, or a
 * State or final-salary pension's forecast, yours or HMRC's, which is a yearly update with no balance
 * (docs/FORMULAS.md §9). A pot's forecast says nothing of what is in it, so its value stays as old as it is.
 */
export function lastUpdated(store: Pick<Store, 'account' | 'balances' | 'figures' | 'hmrc'>, engine: BalanceEngine, accountId: string): ISODate | null {
  let last = engine.lastDataDate(accountId);
  for (const r of store.hmrc) if (r.type === 'state-pension-forecast' && r.accountId === accountId && (!last || r.asOf > last)) last = r.asOf;
  const type = store.account(accountId)?.type;
  const forecast = type === 'db_pension' || type === 'state_pension' ? yearlyIncomes(store, accountId).at(-1)?.date : undefined;
  if (forecast && (!last || forecast > last)) last = forecast;
  return last;
}

export class BalanceEngine {
  private readonly data = new Map<string, AccountData>();
  private readonly usable = new Map<string, Anchor[]>();
  /** Each currency's exchange rates by day. */
  private readonly fx: FxBook;
  /** Published prices by the currency they are wanted in, each built when first needed. */
  private readonly prices = new Map<string, PriceBook | undefined>();
  private readonly indexes = new Map<string, PriceIndex | null>();
  private readonly paths = new Map<string, HoldingsPath | null>();
  private readonly forwards = new Map<string, ForwardValue | null>();

  constructor(private readonly store: BalanceSource) {
    this.fx = fxBookOf(store);
    const confirmedByAccount = new Map<string, { from: ISODate; to: ISODate }[]>();
    for (const c of store.coverageConfirmations ?? []) (confirmedByAccount.get(c.accountId) ?? confirmedByAccount.set(c.accountId, []).get(c.accountId)!).push({ from: c.from, to: c.to });
    const statementsByAccount = new Map<string, { from: ISODate; to: ISODate }[]>();
    // Nothing is recorded from an import dismissed as "nothing new", its days included.
    for (const imp of store.imports ?? []) if (!imp.result?.nothingNew) for (const s of imp.sections) (statementsByAccount.get(s.accountId) ?? statementsByAccount.set(s.accountId, []).get(s.accountId)!).push({ from: s.from, to: s.to });
    for (const account of store.accounts) {
      const mode = balanceModeOf(account);
      // A director's loan has no rows of its own: its movements are the payments you marked as paid
      // for its company or lent to it, worked out (director-loan.ts) and read here as its rows.
      const txs = ACCOUNT_TYPE_META[account.type].derived ? directorLoanRows(store, account) : store.transactions(account.id);
      const snaps = store.balances(account.id);
      const anchors = new Map<ISODate, Anchor>();
      if (mode === 'ledger') {
        // End-of-day running balances (docs/FORMULAS.md §9).
        for (const [date, day] of daysOf(txs)) {
          const close = dayClose(day);
          if (close !== undefined) anchors.set(date, { date, minor: close, source: 'running' });
        }
      }
      // An approximate figure you gave stands in only for what is newer than all of the account's
      // real data (docs/FORMULAS.md §9); it never counts as data for staleness or gap checks.
      const real = snaps.filter((s) => !s.approximate);
      const lastReal = [txs[txs.length - 1]?.date, real[real.length - 1]?.date].filter(Boolean).sort().reverse()[0];
      const placeholders = snaps.filter((s) => s.approximate && (!lastReal || s.date > lastReal));
      // A valued account's figure that is its investments alone (its document showed no cash) is
      // worth that plus the cash it held that day (docs/FORMULAS.md §9, "Investments alone").
      const plusCash = mode === 'market' ? investmentsOnlyCash(snaps, store.holdings?.(account.id) ?? [], txs) : () => 0;
      // One anchor a day: the later one, else the stronger (`outranks`). A screenshot may be taken
      // mid-day, and would hide what a statement's or your own balance says from the gap check; one
      // you typed yourself weighs as your own.
      const byDay = daysOf(txs);
      for (const s of real) {
        const source = s.kind === 'screenshot' && s.enteredBy !== 'user' ? 'screenshot' : 'snapshot';
        // A bank's or card's statement recorded during its day without every row of it is no close;
        // a valuation is never one.
        const at = timeOnDay(s) ?? (mode === 'ledger' ? recordedOnItsDay(s, byDay.get(s.date) ?? []) : undefined);
        const interest = s.taxYearInterest !== undefined ? { interest: { from: (s.taxYear ? parseTaxYear(s.taxYear) : null)?.start ?? taxYearOf(s.date).start, minor: toMinor(s.taxYearInterest) } } : {};
        const next: Anchor = { date: s.date, minor: toMinor(s.balance) + plusCash(s), source, ...(at ? { at } : {}), ...interest };
        const current = anchors.get(s.date);
        if (!current || outranks(next, current)) anchors.set(s.date, next);
      }
      // A balance seen mid-day is not its day's close: rows of that day not known to come before it
      // (no time, or a later one) may follow it, so it cannot show a gap.
      for (const a of anchors.values()) {
        if (a.at && (byDay.get(a.date) ?? []).some((t) => !t.time || t.time.length < 5 || t.time.padEnd(8, ':00').slice(0, 8) > a.at!)) a.midDay = true;
      }
      for (const s of placeholders) if (!anchors.has(s.date)) anchors.set(s.date, { date: s.date, minor: toMinor(s.balance), source: 'approximate' });
      const sortedAnchors = [...anchors.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
      const external = txs.filter((t) => t.category && EXTERNAL_FLOW_CATEGORIES.has(t.category));
      const stated = mode === 'market' ? statedPaidIn(store, account.id) : [];
      const fromStart = flowsFromStart(account, real, external[0]?.date ?? null, { stated, flows: external });
      // Flows a valuation already holds count from its day (insideValuations).
      const flows = fromStart && stated.length ? insideValuations(external, stated, new Set(real.map((b) => b.date))).map((t) => ({ ...t, date: t.counted })) : external;
      const firstTx = txs[0]?.date ?? null;
      const lastTx = txs[txs.length - 1]?.date ?? null;
      const firstAnchor = sortedAnchors[0]?.date ?? null;
      const lastSnapshot = real.length ? real[real.length - 1]!.date : null;
      const firstFlow = flows[0]?.date ?? null;
      const candidatesFirst = mode === 'ledger' ? [firstTx, firstAnchor] : [firstAnchor, firstFlow];
      const firstData = candidatesFirst.filter(Boolean).sort()[0] ?? null;
      // Opened before its data starts, and you confirmed nothing is missing in between (or, for a
      // ledger account, its committed statement periods and confirmations together cover those
      // days): it is known from its opening, as its first data rolled back over days nothing
      // happened on.
      const confirmed = confirmedByAccount.get(account.id) ?? [];
      const statements = mode === 'ledger' ? (statementsByAccount.get(account.id) ?? []) : [];
      const confirmedFromOpening = Boolean(firstData && account.openedOn && account.openedOn < firstData && confirmedThrough([...confirmed, ...statements], account.openedOn, addDays(firstData, -1)));
      const firstDate = confirmedFromOpening ? account.openedOn! : firstData;
      // Orders read from a provider's API are trades alone, with none of the account's other rows and no value:
      // they say nothing of how up to date a valued account is.
      const lastRow = mode === 'market' ? txs.findLast((t) => !isApiOrder(t.attributes))?.date : lastTx;
      const lastDate = [lastRow, lastSnapshot].filter(Boolean).sort().reverse()[0] ?? null;
      const byId = new Map(txs.map((t) => [t.id, t]));
      const dated = mode === 'ledger' ? ledgerDates(txs, snaps, sortedAnchors.filter(isStrong), Boolean(ACCOUNT_TYPE_META[account.type].interestUnrecorded)) : [];
      this.data.set(account.id, {
        account,
        mode,
        tx: buildSeries(mode === 'ledger' ? dated.map((t) => ({ date: t.countsFrom, amount: t.amount })) : txs),
        flows: buildSeries(flows),
        flowList: flows.map((t) => ({ date: t.date, minor: toMinor(t.amount) })),
        rows: mode === 'market' ? txs : [],
        anchors: mode === 'market' ? sortedAnchors.filter((a) => a.source !== 'running') : sortedAnchors,
        firstDate,
        lastDate,
        lastSnapshot,
        lastTransaction: lastTx,
        fromStart,
        flowRows: flows.map((t) => ({ id: t.id, date: t.date, amount: t.amount })),
        counted: mode === 'ledger' ? dated.map((t) => ({ t: byId.get(t.id)!, on: t.countsFrom })) : flows.map((t) => ({ t: byId.get(t.id)!, on: t.date })),
      });
    }
  }

  /** A market account's external flows, each dated from when its value holds it. */
  flowsOf(accountId: string): readonly { id: string; date: ISODate; amount: number }[] {
    return this.data.get(accountId)?.flowRows ?? [];
  }

  /** The rows that move an account's balance on days after `after` up to `to`, dated from when they count. */
  countedRows(accountId: string, after: ISODate, to: ISODate): CountedRow[] {
    return (this.data.get(accountId)?.counted ?? []).filter((r) => r.on > after && r.on <= to);
  }

  /**
   * Where a ledger account's balance stepped with no row to move it, on days after `after` up to `to`:
   * each balance less the one before it carried by the rows between. With the rows of those days they
   * come to the change in `balanceOn` exactly. Every balance counts here, a screenshot's too, as
   * `balanceOn` starts again from each: `gaps` is the check on what is missing.
   */
  steps(accountId: string, after: ISODate, to: ISODate): BalanceStep[] {
    const d = this.data.get(accountId);
    if (!d || d.mode !== 'ledger') return [];
    return d.anchors.flatMap((b, i) => {
      const a = d.anchors[i - 1];
      if (!a || b.date <= after || b.date > to) return [];
      const minor = b.minor - a.minor - (sumTo(d.tx, b.date) - sumTo(d.tx, a.date));
      return minor ? [{ from: a.date, to: b.date, minor, interest: this.statedInterest(d, a, b) }] : [];
    });
  }

  /** Whether a market account's external flows go back to its start (flowsFromStart). */
  fromStart(accountId: string): boolean {
    return this.data.get(accountId)?.fromStart ?? false;
  }

  has(accountId: string): boolean {
    return this.data.has(accountId);
  }

  /** Newest date with any data for the account. */
  lastDataDate(accountId: string): ISODate | null {
    return this.data.get(accountId)?.lastDate ?? null;
  }

  firstDataDate(accountId: string): ISODate | null {
    return this.data.get(accountId)?.firstDate ?? null;
  }

  info(accountId: string): { lastSnapshot: ISODate | null; lastTransaction: ISODate | null; anchors: number; mode: 'ledger' | 'market' } | null {
    const d = this.data.get(accountId);
    if (!d) return null;
    return { lastSnapshot: d.lastSnapshot, lastTransaction: d.lastTransaction, anchors: d.anchors.length, mode: d.mode };
  }

  balanceOn(accountId: string, date: ISODate): BalancePoint | null {
    const d = this.data.get(accountId);
    if (!d || !d.firstDate || date < d.firstDate) return null;
    const { account } = d;
    if (account.closedOn && date > account.closedOn) return { value: 0, gbp: 0, estimated: false };
    let minor: number;
    let estimated = false;
    let basis: BalanceBasis | undefined;
    let estimatedFrom: ISODate | undefined;
    if (d.mode === 'ledger') {
      // Interest its documents do not list (a student loan's) makes any day but a statement's own an estimate.
      const unrecorded = Boolean(ACCOUNT_TYPE_META[account.type].interestUnrecorded);
      const a1 = lastAnchorOnOrBefore(d.anchors, date);
      if (a1) {
        minor = a1.minor + (sumTo(d.tx, date) - sumTo(d.tx, a1.date));
        estimated = a1.source === 'approximate' || (unrecorded && a1.date !== date);
        basis = basisOf(a1);
      } else {
        const a2 = firstAnchorAfter(d.anchors, date);
        if (a2) {
          minor = a2.minor - (sumTo(d.tx, a2.date) - sumTo(d.tx, date));
          estimated = a2.source === 'approximate' || unrecorded;
          basis = basisOf(a2, true);
        } else {
          minor = sumTo(d.tx, date);
          estimated = true;
        }
      }
    } else {
      const a1 = lastAnchorOnOrBefore(d.anchors, date);
      const a2 = firstAnchorAfter(d.anchors, date);
      if (a1 && a2 && a1.date !== date && a2.source !== 'approximate') {
        // Between two valuations: as its holdings were worth at published prices, meeting both;
        // else the growth between them shared out, as the prices moved or by days.
        const path = this.pathFor(d, a1.date, a2.date);
        const index = path ? undefined : this.indexFor(d, a1.date, a2.date);
        if (path) {
          const [r1, r2] = [a1.minor - path.at(a1.date), a2.minor - path.at(a2.date)];
          minor = Math.round(path.at(date) + r1 + (r2 - r1) * (diffDays(a1.date, date) / Math.max(1, diffDays(a1.date, a2.date))));
        } else minor = this.valueBetween(d, a1, a2, date, index);
        estimated = true;
        basis = { ...basisOf(a1), to: a2.date, ...(path || index ? { prices: true as const } : {}) };
      } else if (a1) {
        minor = a1.minor + (sumTo(d.flows, date) - sumTo(d.flows, a1.date));
        estimated = a1.source === 'approximate';
        basis = basisOf(a1);
        // Past its last valuation, as its holdings are worth at the prices published since, while there are any.
        const ahead = date > a1.date ? this.forwardFor(d, a1) : undefined;
        const to = minDate(date, today())!;
        const worth = ahead?.at(to);
        if (ahead && worth !== undefined) {
          minor = worth + (sumTo(d.flows, date) - sumTo(d.flows, to));
          estimated = true;
          estimatedFrom = ahead.snapshot;
          basis = { ...basis, prices: true };
        }
      } else {
        const contributed = sumTo(d.flows, date);
        estimated = true;
        if (a2) basis = basisOf(a2, true);
        const path = a2 ? this.pathFor(d, date, a2.date) : undefined;
        const index = a2 && !path ? this.indexFor(d, date, a2.date) : undefined;
        if (a2 && path) {
          // As its holdings were worth at published prices, less what they were short of the valuation.
          const rolled = Math.round(path.at(date) + a2.minor - path.at(a2.date));
          minor = ACCOUNT_TYPE_META[account.type].liability ? rolled : Math.max(0, rolled);
          basis = { ...basis!, prices: true };
        } else if (a2 && index) {
          // Rolled back from the first valuation as the prices moved, with the money that arrived since.
          const I = (t: ISODate) => index.at(t);
          const since = d.flowList.filter((f) => f.date > date && f.date <= a2.date).reduce((s, f) => s + f.minor * (I(a2.date) / I(f.date)), 0);
          const rolled = Math.round((a2.minor - since) * (I(date) / I(a2.date)));
          minor = ACCOUNT_TYPE_META[account.type].liability ? rolled : Math.max(0, rolled);
          basis = { ...basis!, prices: true };
        } else if (a2 && (diffDays(date, a2.date) <= 45 || !d.fromStart)) {
          // Close to the first valuation, or data that starts part-way through the account's life
          // (it was not empty when the first flow arrived): roll back by the money that arrived
          // since, as if nothing grew. An asset is never worth less than nothing.
          const rolled = a2.minor - (sumTo(d.flows, a2.date) - contributed);
          minor = ACCOUNT_TYPE_META[account.type].liability ? rolled : Math.max(0, rolled);
        } else if (a2 && d.flows.dates.length) {
          // The flows go back to the start: it grew from them to the first valuation.
          const firstFlow = d.flows.dates[0]!;
          const growthAtA2 = a2.minor - sumTo(d.flows, a2.date);
          const span = Math.max(1, diffDays(firstFlow, a2.date));
          const frac = Math.min(1, Math.max(0, diffDays(firstFlow, date) / span));
          // Never below nothing: money taken out (gains included) can come to more than went in.
          const grown = contributed + Math.round(growthAtA2 * frac);
          minor = ACCOUNT_TYPE_META[account.type].liability ? grown : Math.max(0, grown);
        } else if (d.flows.dates.length) {
          minor = ACCOUNT_TYPE_META[account.type].liability ? contributed : Math.max(0, contributed);
        } else return null;
      }
    }
    const value = fromMinor(minor);
    return { value, ...this.inPounds(account, minor, date), estimated, ...(basis ? { basis } : {}), ...(estimatedFrom ? { estimatedFrom } : {}) };
  }

  /** An amount on an account in pounds at a day's rate: your share of it, and the whole when that is not all yours. */
  private inPounds(account: Account, minor: number, date: ISODate): { gbp: number | null; wholeGbp?: number | null } {
    const rate = this.fx.rateOn(account.currency, date);
    const whole = rate ? atRate(minor, rate.rate) : null;
    return { gbp: whole === null ? null : fromMinor(applyShareMinor(whole, account)), ...(isJoint(account) ? { wholeGbp: whole === null ? null : fromMinor(whole) } : {}) };
  }

  /** Published prices in a currency, from the store's research; none without research, holdings and instruments. */
  private pricesIn(currency: string): PriceBook | undefined {
    if (!this.prices.has(currency)) this.prices.set(currency, this.store.research && this.store.instruments && this.store.holdings ? new PriceBook(this.store.research, this.fx, currency) : undefined);
    return this.prices.get(currency);
  }

  /**
   * A market account's holdings path for valuing days from `from` to `to` (prices.ts): from its
   * holdings snapshot nearest the later day that has one good for them all.
   */
  private pathFor(d: AccountData, from: ISODate, to: ISODate): HoldingsPath | undefined {
    // Only for an account in pounds: one in another currency takes its prices' movement alone (`indexFor`).
    const prices = d.account.currency === 'GBP' ? this.pricesIn('GBP') : undefined;
    if (!prices || !this.store.holdings || !this.store.instruments) return undefined;
    const snaps = [...this.store.holdings(d.account.id)].sort((a, b) => Math.abs(diffDays(a.date, to)) - Math.abs(diffDays(b.date, to)) || b.date.localeCompare(a.date));
    for (const snap of snaps) {
      let path = this.paths.get(snap.id);
      if (path === undefined) {
        path = holdingsPath(snap, this.cashOn(d, snap), d.rows, this.store.instruments, prices) ?? null;
        this.paths.set(snap.id, path);
      }
      if (path && path.from <= from && diffDays(path.to, to) <= PRICES_END_SLACK_DAYS) return path;
    }
    return undefined;
  }

  /** A holdings snapshot's cash: as it gives it, else a balance's of that day or the next. */
  private cashOn(d: AccountData, snap: HoldingsSnapshot): number | undefined {
    return snap.cash ?? this.store.balances(d.account.id).find((b) => b.cash !== undefined && (b.date === snap.date || b.date === addDays(snap.date, 1)))?.cash;
  }

  /**
   * What a market account's latest holdings are worth after its last valuation, at published prices
   * (prices.ts, `forwardValue`), in the account's own currency. None for a rough figure you gave.
   */
  private forwardFor(d: AccountData, last: Anchor): ForwardValue | undefined {
    let ahead = this.forwards.get(d.account.id);
    if (ahead === undefined) {
      const prices = last.source === 'approximate' ? undefined : this.pricesIn(d.account.currency);
      const snapshot = prices ? this.store.holdings?.(d.account.id).at(-1) : undefined;
      ahead =
        (prices && snapshot
          ? forwardValue({
              valuation: last,
              snapshot,
              cash: this.cashOn(d, snapshot),
              rows: d.rows,
              isExternal: (r) => r.category !== undefined && EXTERNAL_FLOW_CATEGORIES.has(r.category),
              external: (date) => sumTo(d.flows, date) - sumTo(d.flows, last.date),
              instruments: this.store.instruments!,
              prices,
            })
          : undefined) ?? null;
      this.forwards.set(d.account.id, ahead);
    }
    return ahead ?? undefined;
  }

  /**
   * A market account's price index for valuing days from `from` to `to`: weighted by its holdings
   * nearest the later day, when its prices cover them all (docs/FORMULAS.md §9, "Between valuations").
   * In the account's own currency, so what exchange rates did is counted once, when it is put in pounds.
   */
  private indexFor(d: AccountData, from: ISODate, to: ISODate): PriceIndex | undefined {
    const prices = this.pricesIn(d.account.currency);
    if (!prices || !this.store.holdings || !this.store.instruments) return undefined;
    const key = `${d.account.id}|${to}`;
    let index = this.indexes.get(key);
    if (index === undefined) {
      index = indexNear(this.store.holdings(d.account.id), to, this.store.instruments, prices) ?? null;
      this.indexes.set(key, index);
    }
    return index && covers(index, from, addDays(to, -PRICES_END_SLACK_DAYS)) ? index : undefined;
  }

  /**
   * A value between two valuations (§9, "Between valuations"): the first, and each sum moved in or
   * out since, grown as the index moved (by nothing with no index) and at one steady rate on top,
   * the rate that makes them come to the second valuation on its day. When no rate does (money taken
   * out that the valuations cannot follow), what is left unexplained there is shared out by days.
   */
  private valueBetween(d: AccountData, a1: Anchor, a2: Anchor, date: ISODate, index: PriceIndex | undefined): number {
    const I = (t: ISODate) => (index ? index.at(t) : 1);
    const flows = d.flowList.filter((f) => f.date > a1.date && f.date <= a2.date);
    const model = (t: ISODate, rate: number) => {
      const grown = (from: ISODate) => (I(t) / I(from)) * Math.exp(rate * diffDays(from, t));
      return a1.minor * grown(a1.date) + flows.filter((f) => f.date <= t).reduce((s, f) => s + f.minor * grown(f.date), 0);
    };
    const rate = solveRate((r) => model(a2.date, r) - a2.minor);
    if (rate !== undefined) return Math.round(model(date, rate));
    const rest = a2.minor - model(a2.date, 0);
    return Math.round(model(date, 0) + rest * (diffDays(a1.date, date) / Math.max(1, diffDays(a1.date, a2.date))));
  }

  /**
   * A ledger account's balance at the start of `day`: its close that day less the rows that count
   * on it (`ledgerDates`). In pounds at the rate for the day before, whose close it is. Null for a
   * valued account, or before its data.
   */
  openingOn(accountId: string, day: ISODate): BalancePoint | null {
    const d = this.data.get(accountId);
    if (!d || d.mode !== 'ledger') return null;
    const close = this.balanceOn(accountId, day);
    if (!close) return null;
    const minor = toMinor(close.value) - (sumTo(d.tx, day) - sumTo(d.tx, addDays(day, -1)));
    return { value: fromMinor(minor), ...this.inPounds(d.account, minor, addDays(day, -1)), estimated: close.estimated };
  }

  latest(accountId: string, on: ISODate = today()): (BalancePoint & { asOf: ISODate | null }) | null {
    const p = this.balanceOn(accountId, on);
    if (!p) return null;
    return { ...p, asOf: this.lastDataDate(accountId) };
  }

  /** Balances at each date in pounds, your share of each (null where unknown). */
  series(accountId: string, dates: ISODate[]): (number | null)[] {
    return dates.map((d) => this.balanceOn(accountId, d)?.gbp ?? null);
  }

  /**
   * Gaps between consecutive anchors that transactions don't explain: usually a missing statement.
   * A screenshot or a balance seen mid-day takes part when it adds up exactly (`usableAnchors`).
   */
  gaps(accountId: string): { from: ISODate; to: ISODate; difference: number }[] {
    const usable = this.usableAnchors(accountId);
    const out: { from: ISODate; to: ISODate; difference: number }[] = [];
    for (let i = 1; i < usable.length; i++) {
      const gap = this.unexplained(accountId, usable[i - 1]!, usable[i]!);
      if (gap.difference) out.push(gap);
    }
    return out;
  }

  /**
   * What the balances say about the days from `from` to `to` (docs/FORMULAS.md §3, "Balance
   * evidence"): whether the balance before them, carried by the rows recorded, comes to each balance
   * after, through the first on or after `to` (or the last inside them). With nothing recorded
   * before them, an account that opened on a known day starts from the £0 it opened with.
   */
  evidence(accountId: string, from: ISODate, to: ISODate): BalanceEvidence {
    const d = this.data.get(accountId);
    if (!d || d.mode !== 'ledger') return { status: 'no-balance' };
    let list = this.usableAnchors(accountId);
    const opened = d.account.openedOn ? addDays(d.account.openedOn, -1) : undefined;
    const fromOpening = opened !== undefined && !(list[0] && list[0].date <= opened) && !(d.tx.dates[0] && d.tx.dates[0] <= opened);
    if (fromOpening) list = [{ date: opened, minor: 0, source: 'snapshot' }, ...list];
    const start = list.findLastIndex((a) => a.date < from);
    if (start < 0) return { status: 'no-balance' };
    const after = list.findIndex((a) => a.date >= to);
    const end = after >= 0 ? after : list.findLastIndex((a) => a.date >= from);
    const opening = fromOpening && start === 0 ? { fromOpening: true } : {};
    if (end < 0) return { status: 'no-balance', from: list[start]!.date, ...opening };
    let difference = 0;
    let unexplained = false;
    for (let i = start + 1; i <= end; i++) {
      const pair = this.unexplained(accountId, list[i - 1]!, list[i]!);
      difference += toMinor(pair.difference);
      if (pair.difference) unexplained = true;
    }
    return { status: unexplained ? 'unexplained' : 'adds-up', from: list[start]!.date, to: list[end]!.date, through: after >= 0 ? to : list[end]!.date, difference: fromMinor(difference), ...opening };
  }

  /**
   * A statement balance that settles a day (docs/FORMULAS.md §22, "Bank reconciliation"): one on the
   * day itself, or the first after it when the balance before the day, carried by the rows recorded,
   * comes to it (no gap between). Never a screenshot, a balance seen mid-day or an approximate figure
   * (`usableAnchors` keeps only those that add up). Null when there is none.
   */
  statementFor(accountId: string, date: ISODate): { date: ISODate; on: boolean; balance: number } | null {
    const d = this.data.get(accountId);
    if (!d || d.mode !== 'ledger') return null;
    const list = this.usableAnchors(accountId).filter((a) => a.source === 'snapshot' || a.source === 'running');
    const on = list.find((a) => a.date === date);
    if (on) return { date, on: true, balance: fromMinor(on.minor) };
    const after = list.find((a) => a.date > date);
    const before = list.findLast((a) => a.date < date);
    if (!after || !before || this.unexplained(accountId, before, after).difference !== 0) return null;
    return { date: after.date, on: false, balance: fromMinor(after.minor) };
  }

  /**
   * The strong anchors either side of a day, for a row on it: the last before it and the first on
   * or after it (a row counts in its own day's close), with what the rows between leave unexplained.
   * Null without one on each side.
   */
  between(accountId: string, date: ISODate): { from: { date: ISODate; balance: number }; to: { date: ISODate; balance: number }; difference: number } | null {
    const strong = this.strongAnchors(accountId);
    const i = strong.findIndex((a) => a.date >= date);
    if (i < 1) return null;
    const [a, b] = [strong[i - 1]!, strong[i]!];
    return { from: { date: a.date, balance: fromMinor(a.minor) }, to: { date: b.date, balance: fromMinor(b.minor) }, difference: this.unexplained(accountId, a, b).difference };
  }

  /** Statement, running and your own balances: screenshots and balances seen mid-day may not be the day's close, approximate figures are rough. */
  private strongAnchors(accountId: string): Anchor[] {
    const d = this.data.get(accountId);
    if (!d || d.mode !== 'ledger' || d.tx.dates.length === 0) return [];
    return d.anchors.filter(isStrong);
  }

  /**
   * The strong anchors, with each screenshot or balance seen mid-day that adds up exactly with them
   * (docs/FORMULAS.md §9, "Gaps"): the anchor before it (or, before the first, the one after),
   * carried by the rows recorded, comes to it at its day's close, or at the close of the day before
   * when it was seen before that day's rows. One that does not is left out, as before: it may have
   * been seen before rows that were still to post.
   */
  private usableAnchors(accountId: string): Anchor[] {
    const cached = this.usable.get(accountId);
    if (cached) return cached;
    const d = this.data.get(accountId);
    const out: Anchor[] = [];
    if (d && d.mode === 'ledger' && d.tx.dates.length > 0) {
      const strong = d.anchors.filter(isStrong);
      // The balance at a day's close, carried from an anchor forwards or back by the rows between
      // and the interest the documents say was added between (statedInterest).
      const closeOf = (a: Anchor, day: ISODate, b: Anchor) => a.minor + (sumTo(d.tx, day) - sumTo(d.tx, a.date)) - (a.date < b.date ? this.statedInterest(d, a, b) : -this.statedInterest(d, b, a));
      for (const a of d.anchors) {
        if (a.source === 'approximate') continue;
        if (isStrong(a)) {
          out.push(a);
          continue;
        }
        const ref = out.at(-1) ?? strong.find((s) => s.date > a.date);
        if (!ref) continue;
        const dayBefore = addDays(a.date, -1);
        const kept = { minor: a.minor, source: a.source, ...(a.interest ? { interest: a.interest } : {}) };
        if (closeOf(ref, a.date, a) === a.minor) out.push({ date: a.date, ...kept });
        else if (closeOf(ref, dayBefore, a) === a.minor && out.at(-1)?.date !== dayBefore) out.push({ date: dayBefore, ...kept });
      }
    }
    this.usable.set(accountId, out);
    return out;
  }

  private unexplained(accountId: string, a: Anchor, b: Anchor): { from: ISODate; to: ISODate; difference: number } {
    const d = this.data.get(accountId)!;
    const expected = a.minor + (sumTo(d.tx, b.date) - sumTo(d.tx, a.date)) - this.statedInterest(d, a, b);
    return { from: a.date, to: b.date, difference: fromMinor(b.minor - expected) };
  }

  private statedInterest(d: AccountData, a: Anchor, b: Anchor): number {
    return statedInterest(Boolean(ACCOUNT_TYPE_META[d.account.type].interestUnrecorded), a, b);
  }
}
