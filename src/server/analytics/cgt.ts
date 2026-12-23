// Capital Gains Tax from your records (docs/FORMULAS.md §23): the trades of your taxable accounts, each
// purchase and each sale in pounds at its own day's rate, your share of a joint account's, and what you gave
// that no trade says (cgt.json), matched and pooled by src/shared/cgt.ts.
//
// One pool for each share or fund, across every taxable account of yours. An ISA's or a pension's holdings are
// held in another capacity (the ISA Regulations 1998 reg. 34, TCGA 1992 s271), so a purchase there is never
// matched with a sale outside it; and a company's accounts are the company's. Neither is read here at all.
//
// What cannot be worked out is said (`problems`), and its gain is null: never a cost of £0.

import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import type { CgtDisposalView, CgtHeadroomView, CgtLegView, CgtLossView, CgtPoolView, CgtProblemView, CgtRateView, CgtResponse, CgtTradeView, ReturnTrace } from '../../shared/api';
import {
  carryLosses,
  cgtHeadroom,
  cgtRules,
  cgtYearTax,
  distinctProblems,
  fromUnits,
  lossesUsable,
  lossTotal,
  matchShares,
  partOf,
  shareOfUnits,
  splitRatio,
  THIRTY_DAYS,
  toUnits,
  UNIT_DUST,
  unitsText,
  type CgtDisposal,
  type CgtHistory,
  type CgtLoss,
  type CgtLossYear,
  type CgtMatching,
  type CgtProblem,
  type CgtPurchase,
  type CgtSale,
  type Units,
} from '../../shared/cgt';
import { addDays, diffDays, formatDate, today, type ISODate } from '../../shared/dates';
import { CGT_DISCLAIMER, CGT_NOT_ADVICE } from '../../shared/disclaimers';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor, isJoint, shareOf } from '../../shared/ownership';
import type { Account, CgtAdjustment, Figure, Trade, Transaction } from '../../shared/schema';
import { holdsInvestments, splitPart, tradeOf } from '../../shared/trades';
import { parseTaxYear, taxYear as makeTaxYear, taxYearOf, type TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { atRate, figureAccount, fxBookOf, myFigureGbp, mySumGbp, type FxBook } from './fx';
import { PriceBook } from './prices';
import { matchInstrument } from './research';

/**
 * An account whose gains are taxed: one that holds investments and is no ISA, no pension and not a company's.
 * Crypto is pooled the same way but goes on a section of the return of its own, and is not worked out here.
 */
export function isCgtAccount(a: Account): boolean {
  const meta = ACCOUNT_TYPE_META[a.type];
  return !a.companyId && a.type !== 'crypto' && !meta.isa && !meta.pension && !meta.liability && holdsInvestments(a);
}

const day = (d: ISODate) => formatDate(d, { year: true });
const inYear = (d: ISODate, ty: TaxYear) => d >= ty.start && d <= ty.end;

// ─── Which share a row is of ─────────────────────────────────────────────────────────────────────

interface Codes {
  isin?: string | undefined;
  sedol?: string | undefined;
  symbol?: string | undefined;
  name?: string | undefined;
}
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const upper = (s: string | undefined) => s?.trim().toUpperCase() || undefined;
const plainName = (s: string | undefined) => s?.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() || undefined;

/**
 * The one key each share goes by in every account: its ISIN, else its SEDOL, its ticker or its name. Platforms
 * print different codes for one share (an ISIN here, a SEDOL and a ticker there), so a code that some record
 * gives beside an ISIN stands for it; one that goes with two is nobody's, and is said.
 */
class Shares {
  private readonly isins = { sedol: new Map<string, Set<string>>(), symbol: new Map<string, Set<string>>(), name: new Map<string, Set<string>>() };
  private readonly sedolOf = new Map<string, Set<string>>();
  private readonly known = new Set<string>();
  private readonly names = new Map<string, string>();

  /** `renamed`: the ISIN a share has now, by the one it had (a consolidation gives it a new one). */
  constructor(
    records: readonly Codes[],
    private readonly renamed: ReadonlyMap<string, string>,
  ) {
    const add = (map: Map<string, Set<string>>, from: string | undefined, to: string) => from && (map.get(from) ?? map.set(from, new Set()).get(from)!).add(to);
    for (const r of records) {
      const isin = this.isin(r.isin);
      const [sedol, symbol, name] = [upper(r.sedol), upper(r.symbol), plainName(r.name)];
      if (!isin) {
        if (sedol) add(this.sedolOf, symbol, sedol);
        continue;
      }
      this.known.add(isin);
      add(this.isins.sedol, sedol, isin);
      add(this.isins.symbol, symbol, isin);
      add(this.isins.name, name, isin);
    }
    for (const r of records) if (r.name) this.names.set(this.of(r).key, r.name.trim());
  }

  private isin(raw: string | undefined): string | undefined {
    let isin = upper(raw);
    if (!isin || !ISIN.test(isin)) return undefined;
    for (let i = 0; i < 20 && this.renamed.has(isin); i++) isin = this.renamed.get(isin)!;
    return isin;
  }

  of(c: Codes): { key: string; problem?: CgtProblem } {
    const isin = this.isin(c.isin);
    if (isin) return { key: isin };
    // A code given as an ISIN that is not one is still what the platform calls it.
    const [sedol, symbol, name] = [upper(c.sedol), upper(c.symbol ?? c.isin), plainName(c.name)];
    if (sedol) {
      // A UK share's ISIN is its SEDOL between "GB00" and a check digit.
      const uk = [...this.known].filter((k) => k.startsWith('GB00') && k.slice(4, 11) === sedol);
      const found = new Set([...(this.isins.sedol.get(sedol) ?? []), ...uk]);
      if (found.size === 1) return { key: [...found][0]! };
      if (!found.size) return { key: `sedol:${sedol}` };
    }
    for (const [kind, code] of [['symbol', symbol], ['name', name]] as const) {
      if (!code) continue;
      const found = this.isins[kind].get(code);
      const said = kind === 'symbol' ? code : c.name!;
      if (found && found.size > 1) return { key: `${kind}:${code}`, problem: { code: 'identity', effect: 'unknown', text: `“${said}” is ${found.size} different shares in your records (${[...found].join(', ')}), so which of them a trade that gives no ISIN is of is not known.` } };
      if (found) return { key: [...found][0]! };
      const sedols = kind === 'symbol' ? this.sedolOf.get(code) : undefined;
      if (sedols?.size === 1) return { key: `sedol:${[...sedols][0]!}` };
      return { key: `${kind}:${code}` };
    }
    return { key: 'name:unknown' };
  }

  /** A record of yours names a share by its ISIN, a key as the working gives it, or a ticker. */
  ofRecord(a: { instrumentKey: string; isin?: string | undefined; name?: string | undefined }): string {
    const raw = a.instrumentKey.trim();
    const prefixed = /^(sedol|symbol|name):(.+)$/i.exec(raw);
    const codes: Codes = prefixed ? { [prefixed[1]!.toLowerCase()]: prefixed[2]! } : ISIN.test(raw.toUpperCase()) ? { isin: raw } : { symbol: raw };
    return this.of({ ...codes, ...(a.isin ? { isin: a.isin } : {}) }).key;
  }

  name(key: string): string {
    return this.names.get(key) ?? key.replace(/^(?:sedol|symbol|name):/, '');
  }
}

// ─── Reading the trades ──────────────────────────────────────────────────────────────────────────

interface Row {
  t: Transaction;
  account: Account;
  trade: Trade;
  /** The day it was made: what tax goes by, not the day it was posted or settled (TCGA 1992 s28). */
  date: ISODate;
}

/** A row filed as a trade that does not say what of, or how many. */
interface UnreadRow {
  t: Transaction;
  account: Account;
  date: ISODate;
}

const madeOn = (t: Transaction): ISODate => t.transactionDate ?? t.date;

/** Parts of an account's amounts and units that add up to your share of them: rounded on their running total, as `sharesOf` in ./fx.ts. */
class YourShare {
  private readonly totals = new Map<string, { minor: number; units: Units }>();
  constructor(private readonly account: Account) {}
  private at(key: string) {
    return this.totals.get(key) ?? this.totals.set(key, { minor: 0, units: 0n }).get(key)!;
  }
  minor(key: string, minor: number): number {
    if (!isJoint(this.account)) return minor;
    const t = this.at(key);
    const before = applyShareMinor(t.minor, this.account);
    t.minor += minor;
    return applyShareMinor(t.minor, this.account) - before;
  }
  units(key: string, units: Units): Units {
    if (!isJoint(this.account)) return units;
    const t = this.at(key);
    const before = shareOfUnits(t.units, shareOf(this.account));
    t.units += units;
    return shareOfUnits(t.units, shareOf(this.account)) - before;
  }
}

/** How close units at their price come to the money that moved for the price to say what was raised before fees. */
const PRICE_FITS = 0.1;
/** Two platforms record one split up to this many days apart. */
const SPLIT_DAYS = 7;

/** An amount's rate to pounds on its own day (HMRC's CG78310: each purchase and each sale at its own), and what is wrong with it. */
function rateOf(book: FxBook, currency: string, date: ISODate, trade: Pick<Trade, 'priceCurrency' | 'fxRate'>): { rate: number | null; fx: CgtRateView; problem?: CgtProblem } {
  if (currency === 'GBP') {
    // Dealt in another currency and paid for in pounds: the platform's own rate, that day, is in the amount already.
    const abroad = trade.priceCurrency && !['GBP', 'GBX'].includes(trade.priceCurrency);
    return { rate: 1, fx: abroad ? { currency: trade.priceCurrency!, source: 'platform', ...(trade.fxRate ? { rate: trade.fxRate } : {}) } : { currency: 'GBP', source: 'pounds' } };
  }
  const r = book.rateOn(currency, date);
  if (!r) return { rate: null, fx: { currency, source: 'none' }, problem: { code: 'missing-rate', effect: 'unknown', text: `There is no exchange rate for ${currency} on ${day(date)}: what was bought or sold that day is not in pounds until there is one.` } };
  const fx: CgtRateView = { currency, source: r.source === 'dated' ? 'dated' : 'fallback', rate: r.rate, ...(r.rateDate ? { rateDate: r.rateDate } : {}) };
  if (r.source === 'dated') return { rate: r.rate, fx };
  const what = r.rateDate ? `the published rate for ${day(r.rateDate)}` : 'the one rate in Settings';
  return { rate: r.rate, fx, problem: { code: 'rate-fallback', effect: 'check', text: `${currency} on ${day(date)} was turned into pounds at ${what} (${r.rate}), as none is published for that day. HMRC takes each purchase and each sale at the rate for its own day (CG78310).` } };
}

interface Read {
  histories: Map<string, { purchases: CgtPurchase[]; sales: CgtSale[]; splits: { date: ISODate; to: bigint; from: bigint }[]; openings: NonNullable<CgtHistory['openings']>[number][]; additions: NonNullable<CgtHistory['additions']>[number][]; doubts: { date: ISODate; problem: CgtProblem }[] }>;
  trades: Map<string, CgtTradeView>;
  shares: Shares;
  unread: UnreadRow[];
  /** Your own sales with a cost of their own: they stand apart from the pools. */
  stated: { key: string; adjustment: Extract<CgtAdjustment, { kind: 'manual_disposal' }> }[];
}

/** A share's codes in a trade. */
const codesOf = (t: Trade): Codes => ({ isin: t.isin, sedol: t.sedol, symbol: t.symbol, name: t.name });

/** Trading 212's two rows of each split, put together. A share with a new ISIN after it is the same one. */
function splitsIn(rows: readonly Row[]): { events: { codes: Codes; date: ISODate; ratio?: { to: bigint; from: bigint }; row: Row }[]; renamed: Map<string, string> } {
  const events: ReturnType<typeof splitsIn>['events'] = [];
  const renamed = new Map<string, string>();
  const halves = new Map<string, { before: Row[]; after: Row[] }>();
  for (const r of rows) {
    if (r.trade.side !== 'split') continue;
    const [to, from] = (r.trade.splitRatio ?? '').split(':').map(Number);
    const part = splitPart(r.t.raw);
    if (to && from) events.push({ codes: codesOf(r.trade), date: r.date, ratio: { to: toUnits(to), from: toUnits(from) }, row: r });
    else if (!part) events.push({ codes: codesOf(r.trade), date: r.date, row: r });
    else {
      const at = `${r.account.id}|${r.date}`;
      (halves.get(at) ?? halves.set(at, { before: [], after: [] }).get(at)!)[part].push(r);
    }
  }
  for (const { before, after } of halves.values()) {
    const left = [...after];
    const alone: Row[] = [];
    const pair = (b: Row, i: number) => {
      const a = left.splice(i, 1)[0]!;
      const [was, now] = [upper(b.trade.isin), upper(a.trade.isin)];
      if (was && now && was !== now) renamed.set(was, now);
      const ratio = splitRatio(b.trade.units ?? 0, a.trade.units ?? 0);
      events.push({ codes: codesOf(a.trade), date: a.date, ...(ratio ? { ratio: { to: BigInt(ratio.to), from: BigInt(ratio.from) } } : {}), row: a });
    };
    for (const b of before) {
      const same = (of: (t: Trade) => string | undefined) => left.findIndex((a) => of(a.trade) !== undefined && of(a.trade) === of(b.trade));
      const i = [same((t) => upper(t.isin)), same((t) => upper(t.symbol)), same((t) => plainName(t.name))].find((x) => x >= 0) ?? -1;
      if (i >= 0) pair(b, i);
      else alone.push(b);
    }
    // The only two left that day are one split, under another code and name after it.
    if (alone.length === 1 && left.length === 1) pair(alone.pop()!, 0);
    for (const r of [...alone, ...left]) events.push({ codes: codesOf(r.trade), date: r.date, row: r });
  }
  return { events, renamed };
}

function read(store: Store): Read {
  const accounts = store.accounts.filter(isCgtAccount);
  const book = fxBookOf(store);
  const rows: Row[] = [];
  const unread: UnreadRow[] = [];
  for (const account of accounts) {
    for (const t of store.transactions(account.id)) {
      const trade = tradeOf(t);
      const date = madeOn(t);
      const said = trade?.side;
      if (said === 'dividend' || said === 'fee') continue;
      if ((!trade && t.category === 'trade') || ((said === 'buy' || said === 'sell') && !trade?.units)) unread.push({ t, account, date });
      else if (trade) rows.push({ t, account, trade, date });
    }
  }
  const { events, renamed } = splitsIn(rows);
  const shares = new Shares(
    [
      ...accounts.flatMap((a) => store.holdings(a.id).flatMap((s) => s.holdings.map((h): Codes => ({ isin: h.isin, sedol: h.sedol, symbol: h.ticker, name: h.name })))),
      ...rows.map((r) => codesOf(r.trade)),
      ...store.instruments.flatMap((i): Codes[] => [...i.aliases.map((name) => ({ isin: i.isin, name })), { isin: i.isin, sedol: i.sedol, symbol: i.ticker, name: i.name }]),
    ],
    renamed,
  );

  const histories: Read['histories'] = new Map();
  const at = (key: string) => histories.get(key) ?? histories.set(key, { purchases: [], sales: [], splits: [], openings: [], additions: [], doubts: [] }).get(key)!;
  const trades = new Map<string, CgtTradeView>();
  const yours = new Map(accounts.map((a) => [a.id, new YourShare(a)]));

  for (const { t, account, trade, date } of rows) {
    const { key, problem: identity } = shares.of(codesOf(trade));
    const name = trade.name ?? shares.name(key);
    if (trade.side === 'corporate_action') {
      at(key).doubts.push({ date, problem: { code: 'corporate-action', effect: 'unknown', text: `${name} had a corporate action on ${day(date)} (${t.type ?? t.description}): what it did to the units, or to what they cost, is not worked out here. Give the whole holding after it, with what it cost, as an opening holding.` } });
      continue;
    }
    if (trade.side !== 'buy' && trade.side !== 'sell') continue;
    const share = yours.get(account.id)!;
    const { rate, fx, problem: rateProblem } = rateOf(book, t.currency, date, trade);
    const problems = [identity, rateProblem].filter((p) => p !== undefined);
    const pounds = (part: string, minor: number) => share.minor(`${key}|${trade.side}|${part}`, atRate(minor, rate ?? 0));
    const units = share.units(`${key}|${trade.side}`, toUnits(trade.units!));
    const cash = Math.abs(toMinor(t.amount));
    let [fees, duty] = [toMinor(trade.fee ?? 0), toMinor(trade.tax ?? 0)];
    let gross: number | null = null;
    if (trade.side === 'buy') {
      gross = cash - fees - duty;
      if (!cash) {
        // A share given to you cost what it was worth that day (TCGA 1992 s17): never nothing.
        const worth = worthOf(trade, t.currency, book, date);
        gross = worth === undefined ? null : worth;
        if (gross === null) problems.push({ code: 'unknown-cost', effect: 'unknown', text: `${unitsText(units)} of ${name} came on ${day(date)} for no money, and nothing says what they were worth that day: that is what they cost for tax.` });
      }
    } else if (!cash) problems.push({ code: 'unread-trade', effect: 'unknown', text: `The sale of ${name} on ${day(date)} shows no money: what it raised is not known.` });
    else {
      gross = cash + fees + duty;
      // With no fees given, units at their price say what it raised before them.
      const worth = !fees && !duty && trade.grossAmount === undefined ? worthOf(trade, t.currency) : undefined;
      if (worth !== undefined && worth > cash && worth - cash <= cash * PRICE_FITS) [gross, fees, duty] = [worth, worth - cash, 0];
    }
    const [paid, feesGbp, dutyGbp] = [gross === null || rate === null ? null : pounds('gross', gross), pounds('fees', fees), pounds('duty', duty)];
    trades.set(t.id, { id: t.id, accountId: account.id, accountName: account.name, date, units: fromUnits(units), gross: paid === null ? null : fromMinor(paid), fees: fromMinor(feesGbp), stampDuty: fromMinor(dutyGbp), fx });
    if (trade.side === 'buy') at(key).purchases.push({ id: t.id, date, units, costMinor: paid === null ? null : paid + feesGbp + dutyGbp, problems });
    else at(key).sales.push({ id: t.id, date, units, grossMinor: paid, feesMinor: feesGbp + dutyGbp, problems });
  }

  // Splits: each once, whichever of your platforms recorded it; one you gave stands for what they say of it.
  const given = store.cgtAdjustments.flatMap((a) => (a.kind === 'stock_split' ? [{ key: shares.ofRecord(a), date: a.date, to: toUnits(a.ratioTo), from: toUnits(a.ratioFrom) }] : []));
  for (const s of given) at(s.key).splits.push({ date: s.date, to: s.to, from: s.from });
  for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
    const { key } = shares.of(e.codes);
    if (given.some((s) => s.key === key && Math.abs(diffDays(s.date, e.date)) <= SPLIT_DAYS)) continue;
    const h = at(key);
    const near = h.splits.find((s) => Math.abs(diffDays(s.date, e.date)) <= SPLIT_DAYS);
    const agrees = near && e.ratio && near.to * e.ratio.from === e.ratio.to * near.from;
    if (agrees) continue;
    if (e.ratio && !near) h.splits.push({ date: e.date, ...e.ratio });
    else h.doubts.push({ date: e.date, problem: { code: 'split-ratio', effect: 'unknown', text: `${shares.name(key)} was split or consolidated on ${day(e.date)}, and your records do not say at what ratio: add the split, with the new shares for each old one.` } });
  }

  const stated: Read['stated'] = [];
  for (const a of store.cgtAdjustments) {
    if (a.kind === 'prior_loss' || a.kind === 'stock_split') continue;
    const key = shares.ofRecord(a);
    if (a.kind === 'opening_pool') at(key).openings.push({ date: a.asOf, units: toUnits(a.units), costMinor: toMinor(a.allowableCostGbp), ...(a.whole ? { whole: true } : {}) });
    else if (a.kind === 'manual_disposal') {
      const fees = toMinor(a.feesGbp ?? 0);
      trades.set(a.id, { id: a.id, yours: true, date: a.date, units: a.units, gross: a.proceedsGbp, fees: fromMinor(fees), stampDuty: 0, fx: { currency: 'GBP', source: 'pounds' } });
      if (a.allowableCostGbp !== undefined) stated.push({ key, adjustment: a });
      else at(key).sales.push({ id: a.id, date: a.date, units: toUnits(a.units), grossMinor: toMinor(a.proceedsGbp), feesMinor: fees });
    } else at(key).additions.push({ id: a.id, date: a.date, amountMinor: toMinor(a.amountGbp) });
  }
  return { histories, trades, shares, unread, stated };
}

/**
 * Units at their price, in pence of the row's currency: at its own rate when it is priced in another, or, for
 * a share given to you (`book`), that day's published one. Undefined when the row does not say.
 */
function worthOf(trade: Trade, currency: string, book?: FxBook, date?: ISODate): number | undefined {
  const { units, unitPrice, priceCurrency, fxRate } = trade;
  if (!units || !unitPrice || !priceCurrency) return undefined;
  const own = priceCurrency === currency ? 1 : priceCurrency === 'GBX' && currency === 'GBP' ? 0.01 : fxRate;
  const published = () => {
    const [from, to] = [priceCurrency, currency].map((c) => book?.rateOn(c, date!));
    return from && to && from.source !== 'fallback' && to.source !== 'fallback' ? from.rate / to.rate : undefined;
  };
  const rate = own ?? published();
  return rate === undefined ? undefined : toMinor(units * unitPrice * rate);
}

// ─── The book: every disposal and every pool ─────────────────────────────────────────────────────

interface BookDisposal {
  key: string;
  d: CgtDisposal;
  /** A sale you gave with a cost of its own. */
  stated: boolean;
  /** The accounts it was sold from. */
  accountIds: string[];
}

interface Book {
  disposals: BookDisposal[];
  pools: { key: string; pool: CgtMatching['pool'] }[];
  read: Read;
  /** Costs you gave for a holding there was none of that day. */
  unapplied: { key: string; problem: CgtProblem }[];
}

const books = new WeakMap<object, { version: number; now: ISODate; book: Book }>();

/** Every disposal and pool your records give, worked out once until they change. */
function bookOf(store: Store, now: ISODate): Book {
  const hit = books.get(store);
  if (hit && hit.version === store.version && hit.now === now) return hit.book;
  const r = read(store);
  const book: Book = { disposals: [], pools: [], read: r, unapplied: [] };
  const uneven = unevenUnits(store, r);
  for (const [key, history] of r.histories) {
    const m = matchShares(history);
    const wrong = uneven.get(key);
    if (wrong) m.pool.problems.push(wrong);
    for (const d of m.disposals) {
      if (wrong && d.legs.some((l) => l.rule === 'section-104')) d.problems.push(wrong);
      const until = addDays(d.date, THIRTY_DAYS);
      if (until >= now && d.legs.reduce((s, l) => (l.rule === 'same-day' ? s - l.units : s), d.units) > 0n) {
        d.problems.push({ code: 'window-open', effect: 'check', text: `${r.shares.name(key)} was sold on ${day(d.date)}: shares of it bought in a taxable account by ${day(until)} are matched with that sale, and change its gain.` });
      }
      book.disposals.push({ key, d, stated: false, accountIds: [...new Set(d.ids.flatMap((id) => r.trades.get(id)?.accountId ?? []))] });
    }
    for (const id of m.unapplied) {
      const a = store.cgtAdjustments.find((x) => x.id === id)!;
      const on = a.kind === 'notional_distribution' || a.kind === 'excess_reportable_income' ? ` of ${formatMoney(a.amountGbp)} on ${day(a.date)}` : '';
      book.unapplied.push({ key, problem: { code: 'cost-with-no-holding', effect: 'check', text: `The income${on} you gave for ${r.shares.name(key)} adds to no cost: none of it was held that day. For shares sold before it, date it the day of the sale.` } });
    }
    book.pools.push({ key, pool: m.pool });
  }
  for (const { key, adjustment: a } of r.stated) {
    const [gross, fees, cost, units] = [toMinor(a.proceedsGbp), toMinor(a.feesGbp ?? 0), toMinor(a.allowableCostGbp!), toUnits(a.units)];
    book.disposals.push({ key, stated: true, accountIds: [], d: { date: a.date, ids: [a.id], units, grossMinor: gross, feesMinor: fees, legs: [{ rule: 'section-104', units, proceedsMinor: gross - fees, costMinor: cost }], missingUnits: 0n, costMinor: cost, gainMinor: gross - fees - cost, problems: [] } });
  }
  book.disposals.sort((a, b) => a.d.date.localeCompare(b.d.date) || a.key.localeCompare(b.key));
  books.set(store, { version: store.version, now, book });
  return book;
}

/**
 * Shares whose trades do not come to the units a platform says are held: a purchase, a sale or a split is not
 * in your records, so the pool's average is not right. Each account's last holdings snapshot within its
 * rows; at the start or the end of that day, since a snapshot may be from before a trade of its own day. Not
 * for a share you gave an opening holding or a sale of: those are of no one account.
 */
function unevenUnits(store: Store, r: Read): Map<string, CgtProblem> {
  const out = new Map<string, CgtProblem>();
  const given = new Set(store.cgtAdjustments.flatMap((a) => (a.kind === 'opening_pool' || a.kind === 'manual_disposal' ? [r.shares.ofRecord(a)] : [])));
  for (const account of store.accounts.filter(isCgtAccount)) {
    const rows = store.transactions(account.id).flatMap((t) => {
      const trade = tradeOf(t);
      return trade?.units && (trade.side === 'buy' || trade.side === 'sell') ? [{ key: r.shares.of(codesOf(trade)).key, date: madeOn(t), units: toUnits(trade.units) * (trade.side === 'buy' ? 1n : -1n) }] : [];
    });
    const last = store.transactions(account.id).at(-1)?.date;
    const snapshot = store.holdings(account.id).filter((s) => last !== undefined && s.date <= last).at(-1);
    if (!snapshot || !rows.length) continue;
    const held = new Map<string, number>();
    for (const h of snapshot.holdings) {
      const { key } = r.shares.of({ isin: h.isin, sedol: h.sedol, symbol: h.ticker, name: h.name });
      if (h.units !== undefined) held.set(key, (held.get(key) ?? 0) + h.units);
    }
    for (const [key, units] of held) {
      if (given.has(key) || !rows.some((x) => x.key === key)) continue;
      const splits = r.histories.get(key)?.splits ?? [];
      const on = (until: ISODate) => {
        let total = 0n;
        const events = [...rows.filter((x) => x.key === key && x.date <= until).map((x) => ({ date: x.date, units: x.units })), ...splits.filter((s) => s.date <= until)].sort((a, b) => a.date.localeCompare(b.date) || Number('units' in a) - Number('units' in b));
        for (const e of events) total = 'units' in e ? total + e.units : (total * e.to) / e.from;
        return fromUnits(total);
      };
      const near = (n: number) => Math.abs(n - units) <= Math.max(0.005, units * 0.001);
      const traded = on(snapshot.date);
      if (near(traded) || near(on(addDays(snapshot.date, -1)))) continue;
      out.set(key, { code: 'units-mismatch', effect: 'check', text: `Your trades on ${account.name} come to ${Math.round(traded * 1e4) / 1e4} of ${r.shares.name(key)}, but its holdings on ${day(snapshot.date)} show ${units}: a purchase, a sale or a split is missing from your records, so what the rest cost may be wrong.` });
    }
  }
  return out;
}

// ─── A tax year ──────────────────────────────────────────────────────────────────────────────────

/** Where a year's figures come from: your trades, all of them; your trades with something not known or to check; or a platform's own figures. */
export type CgtBasis = 'trades' | 'part' | 'platform' | 'none';

export interface CgtYear {
  ty: TaxYear;
  basis: CgtBasis;
  disposals: BookDisposal[];
  /** Sales that do not say what of or how many: their money is in `grossMinor`, and their gains are not known. */
  unreadSales: Transaction[];
  /** How many disposals, one for each share and day. */
  count: number;
  grossMinor: number;
  gains: { date: ISODate; minor: number }[];
  gainsMinor: number;
  lossesMinor: number;
  /** What those with a known gain cost, with the costs of buying and selling. */
  costsMinor: number;
  problems: CgtProblemView[];
}

/** The capital gains and losses a platform's documents give for a year. */
export const platformGains = (store: Store, ty: TaxYear): Figure[] =>
  store.figures.filter((f) => (f.kind === 'capital_gain' || f.kind === 'capital_loss') && (f.taxYear === ty.label || (f.periodStart === ty.start && f.periodEnd === ty.end) || (!f.taxYear && inYear(f.periodEnd ?? f.date ?? '', ty))));

const soldOf = (store: Store, figures: readonly Figure[], kind: 'capital_gain' | 'capital_loss') => figures.reduce((s, f) => (f.kind === kind ? s + Math.abs(myFigureGbp(store, f)) : s), 0);

/** A year's disposals, what they gained and lost, and what is not known of them. */
export function cgtYear(store: Store, ty: TaxYear, now: ISODate = today()): CgtYear {
  const book = bookOf(store, now);
  const disposals = book.disposals.filter((x) => inYear(x.d.date, ty));
  const unreadSales = book.read.unread.filter((u) => u.t.amount > 0 && inYear(u.date, ty));
  const problems: CgtProblemView[] = disposals.flatMap(({ key, d }) => d.problems.map((p) => ({ ...p, key })));
  const last = disposals.at(-1)?.d.date;
  if (disposals.length) {
    const keys = new Set(disposals.map((x) => x.key));
    for (const u of book.unapplied) if (keys.has(u.key)) problems.push({ ...u.problem, key: u.key });
    problems.push(...unreadProblems(book.read.unread.filter((u) => u.t.amount <= 0 && u.date <= addDays(last!, THIRTY_DAYS)), 'purchase'));
    // A platform's own figure for an account none of these sales is from: its sales are not among them.
    const from = new Set(disposals.flatMap((x) => x.accountIds));
    const taxed = store.accounts.filter(isCgtAccount);
    for (const f of platformGains(store, ty)) {
      const account = figureAccount(store, f);
      if (account ? from.has(account.id) : taxed.length === 1 && from.size === 1) continue;
      problems.push({ code: 'unread-trade', effect: 'check', text: `${f.payer ?? account?.name ?? 'A platform'} gives a ${f.kind === 'capital_gain' ? 'gain' : 'loss'} of ${formatMoney(f.amount, { currency: f.currency })} for sales that are not among your trades.` });
    }
  }
  problems.push(...unreadProblems(unreadSales, 'sale'));

  const known = disposals.filter((x) => x.d.gainMinor !== null);
  const gains = known.flatMap(({ d }) => (d.gainMinor! > 0 ? [{ date: d.date, minor: d.gainMinor! }] : []));
  const year: CgtYear = {
    ty,
    basis: !disposals.length ? 'none' : problems.length ? 'part' : 'trades',
    disposals,
    unreadSales: unreadSales.map((u) => u.t),
    count: disposals.length + new Set(unreadSales.map((u) => `${u.date}|${u.t.description.replace(/^.*·\s*/, '')}`)).size,
    grossMinor: disposals.reduce((s, x) => s + (x.d.grossMinor ?? 0), 0) + mySumGbp(store, unreadSales.map((u) => u.t)),
    gains,
    gainsMinor: gains.reduce((s, g) => s + g.minor, 0),
    lossesMinor: known.reduce((s, { d }) => s + Math.max(0, -d.gainMinor!), 0),
    costsMinor: known.reduce((s, { d }) => s + d.costMinor! + d.feesMinor, 0),
    problems: distinctBy(problems),
  };
  if (year.basis === 'trades') return year;
  // Something is not known: a platform's figures for the whole year are nearer than part of your trades.
  const figures = platformGains(store, ty);
  if (!figures.length) return year;
  const [gainsMinor, lossesMinor] = [soldOf(store, figures, 'capital_gain'), soldOf(store, figures, 'capital_loss')];
  return { ...year, basis: 'platform', gains: gainsMinor ? [{ date: ty.end, minor: gainsMinor }] : [], gainsMinor, lossesMinor, costsMinor: year.grossMinor - gainsMinor + lossesMinor };
}

const distinctBy = (list: readonly CgtProblemView[]): CgtProblemView[] => {
  const keys = new Map(list.map((p) => [`${p.code}|${p.text}`, p.key]));
  return distinctProblems(list).map((p) => ({ ...p, ...(keys.get(`${p.code}|${p.text}`) ? { key: keys.get(`${p.code}|${p.text}`)! } : {}) }));
};

/** Rows that do not say what was traded, one problem for each account. */
function unreadProblems(rows: readonly UnreadRow[], what: 'sale' | 'purchase'): CgtProblemView[] {
  const by = new Map<string, UnreadRow[]>();
  for (const r of rows) (by.get(r.account.id) ?? by.set(r.account.id, []).get(r.account.id)!).push(r);
  return [...by.values()].map((list) => {
    const n = list.length;
    const [first, last] = [list[0]!.date, list.at(-1)!.date];
    const which = `${n === 1 ? `A ${what}` : `${n} ${what}s`} on ${list[0]!.account.name} (${first === last ? day(first) : `${day(first)} to ${day(last)}`})`;
    const does = n === 1 ? 'does' : 'do';
    return {
      code: 'unread-trade',
      effect: what === 'sale' ? 'unknown' : 'check',
      text:
        what === 'sale'
          ? `${which} ${does} not say what was sold and how many units, so the gain or loss is not worked out. The platform’s own export of its transactions says.`
          : `${which} ${does} not say what was bought and how many units, so what the shares sold cost may be wrong. The platform’s own export of its transactions says.`,
    };
  });
}

/** The losses each year brings and leaves, from your trades (or your own figures on its return) and the losses you gave. */
export function cgtLosses(store: Store, ty: TaxYear, now: ISODate = today()): { year: CgtLossYear; unsure: string[] } {
  const stated = store.cgtAdjustments.flatMap((a) => (a.kind === 'prior_loss' ? [{ startYear: parseTaxYear(a.taxYear)!.startYear, minor: toMinor(a.amountGbp) }] : []));
  const book = bookOf(store, now);
  const starts = new Set([ty.startYear, ...stated.map((s) => s.startYear), ...book.disposals.map((x) => taxYearOf(x.d.date).startYear)]);
  const unsure: string[] = [];
  const years = [...starts].filter((y) => y <= ty.startYear).sort((a, b) => a - b).map((startYear) => {
    const y = cgtYear(store, makeTaxYear(startYear), now);
    const entries = store.taxReturn(y.ty.label)?.entries ?? {};
    const yours = (key: string, minor: number) => (typeof entries[key]?.value === 'number' ? toMinor(entries[key].value) : minor);
    if (startYear < ty.startYear && y.problems.length && entries['SA108:26'] === undefined) unsure.push(y.ty.label);
    return { startYear, netMinor: yours('SA108:26', y.gainsMinor) - yours('SA108:27', y.lossesMinor), exemptAmountMinor: toMinor(cgtRules(y.ty).annualExemptAmount) };
  });
  const year = carryLosses(years, stated.filter((s) => s.startYear < ty.startYear)).find((y) => y.startYear === ty.startYear)!;
  // A year whose gains are not known matters only once there was a loss for it to use, or to make.
  return { year, unsure: lossTotal(year.broughtForward) > 0 ? unsure : [] };
}

/**
 * Losses brought forward and used, and left to carry forward (SA108 boxes 45 and 47), for a year's gains and
 * losses as its return has them; and what is to check of them.
 */
export function cgtLossBoxes(store: Store, ty: TaxYear, gainsMinor: number, lossesMinor: number, now: ISODate = today()): { broughtForwardMinor: number; usedMinor: number; carriedMinor: number; check?: string; sources: ReturnTrace[] } {
  const { year, unsure } = cgtLosses(store, ty, now);
  const available = lossTotal(year.broughtForward);
  const net = gainsMinor - lossesMinor;
  const usedMinor = lossesUsable(net, toMinor(cgtRules(ty).annualExemptAmount), available);
  const only = year.broughtForward.filter((l) => l.basis === 'worked-out');
  const check = [
    ...(only.length ? [`${only.map((l) => `${formatMoney(fromMinor(l.minor))} of losses in ${makeTaxYear(l.startYear).label}`).join(' and ')} are from your trades alone. A loss counts only once HMRC has been told of it, within 4 years of the end of its tax year (TCGA 1992 s16(2A)): if you did, add it as a loss of that year.`] : []),
    ...(unsure.length ? [`The gains of ${unsure.join(' and ')} are not all worked out, so how much of the losses before was used by then is not known.`] : []),
  ].join(' ');
  return { broughtForwardMinor: available, usedMinor, carriedMinor: available - usedMinor + Math.max(0, -net), ...(check ? { check } : {}), sources: year.broughtForward.map((l) => ({ label: `${makeTaxYear(l.startYear).label}: ${l.basis === 'stated' ? 'the loss you gave' : 'from your trades'}`, amount: fromMinor(l.minor) })) };
}

// ─── For the API and the return ──────────────────────────────────────────────────────────────────

const pounds = (minor: number | null): number | null => (minor === null ? null : fromMinor(minor));

function disposalView(store: Store, x: BookDisposal, now: ISODate): CgtDisposalView {
  const { trades, shares } = bookOf(store, now).read;
  const { key, d } = x;
  const views = (ids: readonly string[]) => ids.flatMap((id) => trades.get(id) ?? []);
  return {
    id: `${key}:${d.date}${x.stated ? `:${d.ids[0]}` : ''}`,
    key,
    name: shares.name(key),
    ...(ISIN.test(key) ? { isin: key } : {}),
    date: d.date,
    units: fromUnits(d.units),
    grossProceeds: pounds(d.grossMinor),
    disposalCosts: fromMinor(d.feesMinor),
    allowableCost: pounds(d.costMinor),
    gain: pounds(d.gainMinor),
    legs: d.legs.map((l): CgtLegView => ({
      rule: x.stated ? 'stated' : l.rule,
      units: fromUnits(l.units),
      proceeds: pounds(l.proceedsMinor),
      allowableCost: pounds(l.costMinor),
      gain: l.proceedsMinor === null || l.costMinor === null || d.gainMinor === null ? null : fromMinor(l.proceedsMinor - l.costMinor),
      ...(l.acquired ? { acquiredOn: l.acquired.date, acquiredUnits: fromUnits(l.acquired.units), trades: views(l.acquired.ids) } : {}),
      ...(l.pool ? { pool: { units: fromUnits(l.pool.units), allowableCost: fromMinor(l.pool.costMinor) } } : {}),
    })),
    missingCostUnits: fromUnits(d.missingUnits),
    incomplete: d.gainMinor === null,
    problems: d.problems.map((p) => ({ ...p, key })),
    sales: views(d.ids),
  };
}

const RULE_WORDS: Record<CgtLegView['rule'], string> = { 'same-day': 'bought the same day', 'thirty-day': 'bought in the 30 days after', 'section-104': 'from the pool', stated: 'at the cost you gave' };

/** A year's disposals as a box's working: each with the shares it was matched with, and the figure of it the box adds up. */
export function disposalTraces(store: Store, year: CgtYear, amount: (d: CgtDisposalView) => number | null, now: ISODate = today()): ReturnTrace[] {
  return year.disposals.flatMap((x) => {
    const v = disposalView(store, x, now);
    const a = amount(v);
    if (a === 0) return [];
    const how = v.legs.map((l) => `${l.units} ${RULE_WORDS[l.rule]}`).join(', ');
    const sale = v.sales.find((s) => s.accountId);
    return [{ label: `${v.name}: ${v.units} sold${how ? ` (${how})` : ''}`, date: v.date, ...(a === null ? {} : { amount: a }), ...(sale ? { ref: { type: 'transaction' as const, id: sale.id, accountId: sale.accountId! } } : {}), disposal: v }];
  });
}

/** What a platform's own gains leave out. */
export const PLATFORM_GAINS = 'A platform works out gains on its own account only: shares of the same company held elsewhere, and the 30-day rule, change them.';

const lossViews = (list: readonly CgtLoss[]): CgtLossView[] => list.map((l) => ({ taxYear: makeTaxYear(l.startYear).label, amount: fromMinor(l.minor), basis: l.basis }));

/** What is left of the basic rate band for gains, and what that rests on: the caller knows your income, this does not. */
export interface CgtIncome {
  basicBandLeft: number;
  basis: NonNullable<CgtResponse['tax']>['basis'];
}

/** The whole working of a tax year (GET /cgt/:taxYear). */
export function cgtView(store: Store, ty: TaxYear, income: CgtIncome, now: ISODate = today()): CgtResponse {
  const year = cgtYear(store, ty, now);
  const book = bookOf(store, now);
  const rules = cgtRules(ty);
  const { year: carried } = cgtLosses(store, ty, now);
  const boxes45 = cgtLossBoxes(store, ty, year.gainsMinor, year.lossesMinor, now);
  const tax = cgtYearTax({ ty, gains: year.gains, lossesMinor: year.lossesMinor, broughtForwardMinor: boxes45.broughtForwardMinor, basicBandLeftMinor: toMinor(income.basicBandLeft) });
  // With no trade of the year to work from, its figures are a platform's, and always to check.
  const problems: CgtProblemView[] = year.basis === 'platform' && !year.problems.length ? [{ code: 'unread-trade', effect: 'check', text: PLATFORM_GAINS }] : year.problems;
  const check = problems.map((p) => p.text).join(' ') || undefined;
  const box = (no: string, label: string, minor: number | null, note?: string) => ({ box: no, label, value: pounds(minor), ...(note ? { check: note } : {}) });
  const proceeds = problems.some((p) => p.code === 'missing-rate') || year.disposals.some((x) => x.d.grossMinor === null) ? check : undefined;
  return {
    taxYear: { label: ty.label, start: ty.start, end: ty.end, finished: ty.end < now },
    disclaimer: CGT_DISCLAIMER,
    rules: { annualExemptAmount: rules.annualExemptAmount, reportingProceeds: rules.reportingProceeds, badrRate: rules.badrRate, rates: rules.periods },
    complete: !problems.length && !boxes45.check,
    summary: {
      disposals: year.count,
      grossProceeds: fromMinor(year.grossMinor),
      allowableCosts: fromMinor(year.costsMinor),
      gains: fromMinor(year.gainsMinor),
      losses: fromMinor(year.lossesMinor),
      net: fromMinor(tax.netMinor),
      exemptAmountUsed: fromMinor(tax.exemptUsedMinor),
      lossesBroughtForward: fromMinor(boxes45.broughtForwardMinor),
      lossesUsed: fromMinor(boxes45.usedMinor),
      lossesCarriedForward: fromMinor(boxes45.carriedMinor),
      taxable: fromMinor(tax.taxableMinor),
    },
    tax: rules.periods.length
      ? {
          amount: fromMinor(tax.taxMinor),
          basicBandLeft: income.basicBandLeft,
          basis: income.basis,
          periods: tax.periods.map((p) => ({ from: p.from, to: p.to, lower: p.lower, higher: p.higher, gains: fromMinor(p.gainsMinor), deducted: fromMinor(p.deductedMinor), taxable: fromMinor(p.taxableMinor), atLower: fromMinor(p.atLowerMinor), atHigher: fromMinor(p.atHigherMinor), tax: fromMinor(p.taxMinor) })),
          ...(tax.adjustmentMinor === null ? {} : { adjustment: fromMinor(tax.adjustmentMinor) }),
        }
      : null,
    losses: { broughtForward: lossViews(carried.broughtForward), carriedForward: lossViews(carried.carriedForward) },
    reporting: { gainsOverExemptAmount: year.gainsMinor > toMinor(rules.annualExemptAmount), proceedsOverLimit: year.grossMinor > toMinor(rules.reportingProceeds) },
    boxes: [
      { box: '23', label: 'Number of disposals', value: year.count, ...(year.unreadSales.length && check ? { check } : {}) },
      box('24', 'Disposal proceeds', year.grossMinor, proceeds),
      box('25', 'Allowable costs (including purchase price)', year.costsMinor, check),
      box('26', 'Gains in the year, before losses', year.gainsMinor, check),
      box('27', 'Losses in the year', year.lossesMinor, check),
      box('45', 'Losses brought forward and used in-year', boxes45.usedMinor, boxes45.check),
      box('47', 'Losses available to be carried forward', boxes45.carriedMinor, boxes45.check),
      ...(tax.adjustmentMinor ? [box('51', 'Adjustments to Capital Gains Tax', tax.adjustmentMinor, check)] : []),
    ],
    disposals: year.disposals.map((x) => disposalView(store, x, now)),
    pools: poolViews(book),
    problems,
    headroom: headroom(store, now),
  };
}

function poolViews(book: Book): CgtPoolView[] {
  const { shares, trades } = book.read;
  return book.pools
    .filter((p) => p.pool.changes.length)
    .map(({ key, pool }) => ({
      key,
      name: shares.name(key),
      ...(ISIN.test(key) ? { isin: key } : {}),
      units: pool.units > UNIT_DUST ? fromUnits(pool.units) : 0,
      allowableCost: pool.problems.some((p) => p.effect === 'unknown') ? null : fromMinor(pool.costMinor),
      problems: pool.problems.map((p) => ({ ...p, key })),
      changes: pool.changes.map((c) => ({ date: c.date, kind: c.kind, units: fromUnits(c.units), cost: fromMinor(c.costMinor), unitsAfter: fromUnits(c.after.units), costAfter: fromMinor(c.after.costMinor), ...(c.ids ? { trades: c.ids.flatMap((id) => trades.get(id) ?? []) } : {}) })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The holdings your trades and records know, to name in a record. */
export const cgtHoldings = (store: Store, now: ISODate = today()): { key: string; name: string; isin?: string }[] =>
  poolViews(bookOf(store, now)).map(({ key, name, isin }) => ({ key, name, ...(isin ? { isin } : {}) }));

/** One unit's price in pounds: the later of your last holdings snapshot and the last published price. */
function priceNow(store: Store, shares: Shares, key: string, now: ISODate, prices: PriceBook): { valueOf: (units: Units) => number; date: ISODate; from: 'holdings' | 'prices' } | undefined {
  const fx = fxBookOf(store);
  const found: { pounds: number; per: Units; date: ISODate; from: 'holdings' | 'prices' }[] = [];
  for (const a of store.accounts.filter(isCgtAccount)) {
    for (const s of [...store.holdings(a.id)].reverse()) {
      const h = s.date <= now ? s.holdings.find((x) => x.units && x.value > 0 && shares.of({ isin: x.isin, sedol: x.sedol, symbol: x.ticker, name: x.name }).key === key) : undefined;
      const rate = h ? fx.rateOn(h.currency, s.date)?.rate : undefined;
      if (!h || rate === undefined) continue;
      found.push({ pounds: atRate(toMinor(h.value), rate), per: toUnits(h.units!), date: s.date, from: 'holdings' });
      break;
    }
  }
  const instrument = matchInstrument({ name: shares.name(key), ...(ISIN.test(key) ? { isin: key } : {}), ...(key.startsWith('symbol:') ? { ticker: key.slice(7) } : {}), ...(key.startsWith('sedol:') ? { sedol: key.slice(6) } : {}) }, store.instruments);
  const span = instrument ? prices.span(instrument.id) : undefined;
  if (instrument && span) {
    const date = span.to < now ? span.to : now;
    // A price has more places than a penny: of ten thousand units, so none is lost.
    if (span.from <= now) found.push({ pounds: toMinor(prices.on(instrument.id, date)! * 10_000), per: toUnits(10_000), date, from: 'prices' });
  }
  const best = found.sort((a, b) => b.date.localeCompare(a.date))[0];
  return best ? { valueOf: (units) => partOf(best.pounds, units, best.per), date: best.date, from: best.from } : undefined;
}

/** Each holding against what this tax year has left of its exempt amount: arithmetic on your records, not advice. */
function headroom(store: Store, now: ISODate): CgtResponse['headroom'] {
  const ty = taxYearOf(now);
  const book = bookOf(store, now);
  const year = cgtYear(store, ty, now);
  const { shares } = book.read;
  // A sale in the last 30 days may yet change; one whose gain is not known, or rests on something wrong, says nothing of what is left.
  const known = year.basis === 'none' ? !year.unreadSales.length && !platformGains(store, ty).length : year.problems.every((p) => p.code === 'window-open');
  const netMinor = known ? year.gainsMinor - year.lossesMinor : null;
  const exempt = toMinor(cgtRules(ty).annualExemptAmount);
  const remaining = netMinor === null ? null : Math.max(0, exempt - netMinor);
  const prices = new PriceBook(store.research, fxBookOf(store));
  const holdings: CgtHeadroomView[] = [];
  const left: CgtResponse['headroom']['left'] = [];
  for (const { key, pool } of book.pools) {
    if (pool.units <= UNIT_DUST) continue;
    const name = shares.name(key);
    const price = priceNow(store, shares, key, now, prices);
    if (pool.problems.length || !price) {
      left.push({ key, name, reason: pool.problems[0]?.text ?? 'Nothing says what it is worth now: import its holdings, or turn on published prices.' });
      continue;
    }
    const valueMinor = price.valueOf(pool.units);
    const gainMinor = valueMinor - pool.costMinor;
    const within = gainMinor > 0 && remaining !== null ? cgtHeadroom(pool, valueMinor, remaining) : null;
    const loss = Math.max(0, -gainMinor);
    // What was sold in the last 30 days and not bought back yet.
    const sold = book.disposals.filter((x) => x.key === key && !x.stated && x.d.date <= now && addDays(x.d.date, THIRTY_DAYS) >= now).map((x) => ({ date: x.d.date, units: x.d.legs.reduce((s, l) => (l.rule === 'section-104' ? s : s - l.units), x.d.units) })).filter((x) => x.units > 0n);
    const latest = sold.at(-1);
    holdings.push({
      key,
      name,
      ...(ISIN.test(key) ? { isin: key } : {}),
      units: fromUnits(pool.units),
      allowableCost: fromMinor(pool.costMinor),
      value: fromMinor(valueMinor),
      valuedOn: price.date,
      valueFrom: price.from,
      unrealisedGain: fromMinor(gainMinor),
      withinExemptAmount: { units: within ? fromUnits(within.units) : 0, value: within ? fromMinor(within.valueMinor) : 0, gain: within ? fromMinor(within.realisedMinor) : 0 },
      harvestableLoss: fromMinor(loss),
      usefulLoss: fromMinor(netMinor === null ? 0 : Math.min(loss, Math.max(0, netMinor - exempt))),
      ...(latest ? { repurchaseWindow: { soldOn: latest.date, until: addDays(latest.date, THIRTY_DAYS), units: fromUnits(sold.reduce((s, x) => s + x.units, 0n)) } } : {}),
    });
  }
  // Held, by a platform's last snapshot, with nothing recorded of buying it: said, not left out.
  const pooled = new Set(book.pools.map((p) => p.key));
  for (const a of store.accounts.filter(isCgtAccount)) {
    for (const h of store.holdings(a.id).filter((s) => s.date <= now).at(-1)?.holdings ?? []) {
      const { key } = shares.of({ isin: h.isin, sedol: h.sedol, symbol: h.ticker, name: h.name });
      if (pooled.has(key) || !(h.value > 0)) continue;
      pooled.add(key);
      left.push({ key, name: shares.name(key), reason: 'What it cost is not known: none of your trades are of it. Import the statements it was bought on, or add it as an opening holding.' });
    }
  }
  return { taxYear: ty.label, notAdvice: CGT_NOT_ADVICE, netGains: pounds(netMinor), remaining: pounds(remaining), holdings: holdings.sort((a, b) => a.name.localeCompare(b.name)), left };
}
