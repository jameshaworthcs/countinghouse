// Capital Gains Tax from your records (docs/FORMULAS.md §24): the trades of your taxable accounts, each
// purchase and each sale in pounds at its own day's rate, your share of a joint account's, and what you gave
// that no trade says (cgt.json), matched and pooled by src/shared/cgt.ts.
//
// One pool for each share or fund, across every taxable account of yours. An ISA's or a pension's holdings are
// held in another capacity (the ISA Regulations 1998 reg. 34, TCGA 1992 s271), so a purchase there is never
// matched with a sale outside it; and a company's accounts are the company's. Neither is read here at all.
//
// What cannot be worked out is said (`problems`), and its gain is null: never a cost of £0.

import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import type { CgtActionView, CgtDisposalView, CgtHeadroomView, CgtLegView, CgtLossView, CgtPoolView, CgtProblemView, CgtRateView, CgtResponse, CgtTradeView, ReturnTrace } from '../../shared/api';
import {
  carryLosses,
  cgtHeadroom,
  cgtRules,
  cgtYearTax,
  distinctProblems,
  fromUnits,
  isGilt,
  lossesUsable,
  lossTotal,
  matchAll,
  partOf,
  shareOfUnits,
  SMALL_CASH,
  splitRatio,
  THIRTY_DAYS,
  toUnits,
  UNIT_DUST,
  unitsText,
  type CgtDisposal,
  type CgtExemptSale,
  type CgtHistory,
  type CgtLeg,
  type CgtLoss,
  type CgtLossYear,
  type CgtMatching,
  type CgtProblem,
  type CgtProblemCode,
  type CgtPurchase,
  type CgtReorganisation,
  type CgtSale,
  type CgtTransfer,
  type Units,
} from '../../shared/cgt';
import { addDays, diffDays, formatDate, formatSpan, today, type ISODate } from '../../shared/dates';
import { CGT_DISCLAIMER, CGT_NOT_ADVICE } from '../../shared/disclaimers';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor, isJoint, shareOf } from '../../shared/ownership';
import type { Account, CgtAdjustment, Figure, Trade, Transaction } from '../../shared/schema';
import { isCgtAccount, splitPart, tradeOf } from '../../shared/trades';
import { parseTaxYear, taxYear as makeTaxYear, taxYearOf, type TaxYear } from '../../shared/uk';
import { archivedSplits } from '../ingest/archived-splits';
import type { Store } from '../store';
import { AccountRecords, type Days, type HoldingGap, type Settled } from './cgt-holdings';
import { atRate, figureAccount, fxBookOf, myFigureGbp, mySumGbp, unconverted, type FxBook } from './fx';
import { brokenFrom, PRICE_RULES, PriceBook } from './prices';
import { matchInstrument } from './research';
import { figureInYear, figuresOnce, repeats } from './sources';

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
/** A ticker without the market some platforms print beside it ("EXA.L", "LSE:EXA"). */
const plainTicker = (s: string) => s.replace(/^[A-Z]+:/, '').replace(/\.[A-Z]{1,3}$/, '');
const plainName = (s: string | undefined) => s?.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() || undefined;
/** The key of a row that gives no code and no name. */
const UNNAMED = 'name:unknown';
/** A key as you would type it: without the kind of code it is. */
const plainKey = (key: string) => key.replace(/^(?:sedol|symbol|name):/i, '');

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
  /** Every key a trade or a taxable account's holding goes by, and which of all of them go by each name. */
  private readonly keys = new Set<string>();
  private readonly codes = new Map<string, { sedols: Set<string>; symbols: Set<string> }>();
  private readonly byName = new Map<string, Set<string>>();

  /**
   * `own`: what your trades and taxable holdings give. `also`: the instruments you keep, which say what codes go
   * together and hold nothing by themselves. `renamed`: the ISIN a share has now, by the one it had (a
   * consolidation gives it a new one).
   */
  constructor(
    own: readonly Codes[],
    also: readonly Codes[],
    private readonly renamed: ReadonlyMap<string, string>,
  ) {
    const add = (map: Map<string, Set<string>>, from: string | undefined, to: string) => from && (map.get(from) ?? map.set(from, new Set()).get(from)!).add(to);
    const records = [...own, ...also];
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
    for (const [i, r] of records.entries()) {
      const { key } = this.of(r);
      if (i < own.length) this.keys.add(key);
      const codes = this.codes.get(key) ?? this.codes.set(key, { sedols: new Set(), symbols: new Set() }).get(key)!;
      const [sedol, symbol] = [upper(r.sedol), upper(r.symbol)];
      if (sedol) codes.sedols.add(sedol);
      if (symbol) codes.symbols.add(plainTicker(symbol));
      if (!r.name) continue;
      this.names.set(key, r.name.trim());
      add(this.byName, plainName(r.name), key);
    }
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
    return { key: UNNAMED };
  }

  /**
   * The share a record of yours is about: by its ISIN alone when it gives one; else by a key as the working
   * gives it, a ticker, a SEDOL or its whole name, the first that one of yours goes by. `known` false: none
   * does, so the record would count for nothing beside your trades.
   */
  ofRecord(a: { instrumentKey: string; isin?: string | undefined; name?: string | undefined }): { key: string; known: boolean; problem?: CgtProblem } {
    const raw = a.instrumentKey.trim();
    const prefixed = /^(sedol|symbol|name):(.+)$/i.exec(raw);
    const isin = [a.isin, raw].find((x) => x && ISIN.test(x.trim().toUpperCase()));
    const tries: Codes[] = isin ? [{ isin }] : prefixed ? [{ [prefixed[1]!.toLowerCase()]: prefixed[2]! }] : [{ symbol: raw }, { sedol: raw }, { name: raw }, ...(a.name ? [{ name: a.name }] : [])];
    const found = tries.map((c) => {
      const names = c.name && !c.isin && !c.sedol && !c.symbol ? this.byName.get(plainName(c.name) ?? '') : undefined;
      const r: { key: string; problem?: CgtProblem } = names?.size === 1 ? { key: [...names][0]! } : this.of(c);
      return { ...r, known: !r.problem && this.keys.has(r.key) };
    });
    return found.find((r) => r.known) ?? found.find((r) => r.problem) ?? found[0]!;
  }

  /** Whether codes are another share's than a key's: by the first kind of code that both have. */
  differ(c: Codes, key: string): boolean {
    const isin = this.isin(c.isin);
    if (isin && ISIN.test(key)) return isin !== key;
    const codes = this.codes.get(key);
    const [sedol, symbol] = [upper(c.sedol), upper(c.symbol)];
    const sedols = new Set([...(codes?.sedols ?? []), ...(key.startsWith('GB00') ? [key.slice(4, 11)] : [])]);
    if (sedol && sedols.size) return !sedols.has(sedol);
    return Boolean(symbol && codes?.symbols.size && !codes.symbols.has(plainTicker(symbol)));
  }

  name(key: string): string {
    return this.names.get(key) ?? plainKey(key);
  }

  /** What you called a share that no trade, holding or instrument of yours names: as you wrote it, not as its key has it. */
  call(key: string, name: string): void {
    if (!this.names.has(key)) this.names.set(key, name);
  }

  /** Every share a trade or a taxable account's holding is of, but for a row that names none. */
  all(): string[] {
    return [...this.keys].filter((key) => key !== UNNAMED);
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
  /** Sold, by what the row says or by money coming in; else bought. */
  sale: boolean;
  /** For a change to a holding that money came with: the share, and what is not known in words. */
  key?: string;
  problem?: CgtProblem;
}

export const madeOn = (t: Transaction): ISODate => t.transactionDate ?? t.date;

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

/**
 * How far units at their price may be over or under the money a sale raised, with no charge given, before it is
 * to check: more than any dealing charge, and more than a price printed short comes to on a small sale.
 */
const PRICE_GAP = { minor: 2_500, share: 0.01 } as const;
/** A published rate stands for a day this many days after its own: a weekend with a bank holiday either side. Older is to check. */
export const RATE_CARRY_DAYS = 4;
/** A platform's own rate for a trade is the one published for its day when they are this close: its margin, and the day's movement. */
const RATE_AGREES = 0.05;
/** A platform's own gain for an account and the one your trades come to differ by more than this: more than rounding. */
const PLATFORM_AGREES_MINOR = 100;
/** Two platforms record one split up to this many days apart. */
const SPLIT_DAYS = 7;
/** How long after a takeover its money can still be coming. */
const MONEY_DAYS = 60;

/** An amount's rate to pounds on its own day (HMRC's CG78310: each purchase and each sale at its own), and what is wrong with it. */
function rateOf(book: FxBook, currency: string, date: ISODate, trade: Pick<Trade, 'priceCurrency' | 'fxRate'>): { rate: number | null; fx: CgtRateView; problem?: CgtProblem } {
  if (currency === 'GBP') {
    // Dealt in another currency and paid for in pounds: the platform's own rate, that day, is in the amount already.
    const abroad = trade.priceCurrency && !['GBP', 'GBX'].includes(trade.priceCurrency);
    return { rate: 1, fx: abroad ? { currency: trade.priceCurrency!, source: 'platform', ...(trade.fxRate ? { rate: trade.fxRate } : {}) } : { currency: 'GBP', source: 'pounds' } };
  }
  const r = book.rateOn(currency, date);
  const about = { date, currency };
  if (!r) return { rate: null, fx: { currency, source: 'none' }, problem: { code: 'missing-rate', effect: 'unknown', text: `There is no exchange rate for ${currency} on ${day(date)}: what was bought or sold that day is not in pounds until there is one.`, about } };
  const fx: CgtRateView = { currency, source: r.source === 'dated' ? 'dated' : 'fallback', rate: r.rate, ...(r.rateDate ? { rateDate: r.rateDate } : {}) };
  if (r.source === 'dated') {
    const apart = diffDays(r.rateDate!, date);
    if (apart <= RATE_CARRY_DAYS) return { rate: r.rate, fx };
    return { rate: r.rate, fx, problem: { code: 'rate-fallback', effect: 'check', text: `${currency} on ${day(date)} was turned into pounds at the published rate for ${day(r.rateDate!)} (${r.rate}), ${apart} days before it. HMRC takes each purchase and each sale at the rate for its own day (CG78310).`, about } };
  }
  const what = r.rateDate ? `the published rate for ${day(r.rateDate)}` : 'the one rate in Settings';
  return { rate: r.rate, fx, problem: { code: 'rate-fallback', effect: 'check', text: `${currency} on ${day(date)} was turned into pounds at ${what} (${r.rate}), as none is published for that day. HMRC takes each purchase and each sale at the rate for its own day (CG78310).`, about } };
}

export interface Read {
  histories: Map<string, { purchases: CgtPurchase[]; sales: CgtSale[]; splits: { date: ISODate; to: bigint; from: bigint }[]; openings: NonNullable<CgtHistory['openings']>[number][]; additions: NonNullable<CgtHistory['additions']>[number][]; returns: NonNullable<CgtHistory['returns']>[number][]; doubts: { date: ISODate; problem: CgtProblem }[] }>;
  trades: Map<string, CgtTradeView>;
  shares: Shares;
  unread: UnreadRow[];
  /** A platform's rows of a change to a holding that no record of yours explains, or whose money none has. */
  actions: { key: string; row: UnreadRow; problem: CgtProblem }[];
  /** Rows whose money records of yours have, which are then to have counted for it. */
  settledBy: { key: string; kin: { share: string; date: ISODate }[]; row: UnreadRow; records: string[]; called: string }[];
  /** Shares that came in the place of others, or beside them, by your records. */
  reorganisations: CgtReorganisation[];
  /** Transfers between you and your partner that a row of an account already shows: each counts by its row, whose id is here. */
  onRows: ReadonlyMap<string, string>;
  /** Your own sales with a cost of their own: their shares leave the pools, and their gains rest on that cost. */
  stated: { key: string; adjustment: Extract<CgtAdjustment, { kind: 'manual_disposal' }> }[];
  /** What each account's own trades did to the units it holds, by share: the whole account's, whoever's share is whose. */
  moves: Map<string, Map<string, { date: ISODate; units: Units }[]>>;
  /** Records of yours about a share that is in no trade, holding or instrument here. */
  unmatched: CgtProblem[];
  /** Splits only an import's own document shows, counted here and not recorded; and documents that cannot be looked in for them. */
  splitsNotRecorded: { key: string; date: ISODate; problem: CgtProblem }[];
  unseen: { accountId: string; problem: CgtProblem }[];
  /** What each row, holding and record of yours calls the share it is of, and what it is priced in. */
  said: { key: string; codes: Codes; currency?: string | undefined }[];
}

/** A share's codes in a trade. */
const codesOf = (t: Trade): Codes => ({ isin: t.isin, sedol: t.sedol, symbol: t.symbol, name: t.name });

/**
 * Each split from the rows a platform prints of it. Trading 212 prints two for every lot held, the units before it
 * and after: a share's lots of a day are one split, so they are added up, in whatever order they are listed. A
 * share with a new ISIN after it is the same one.
 */
function splitsIn(rows: readonly Row[]): { events: { codes: Codes; date: ISODate; ratio?: { to: bigint; from: bigint } }[]; renamed: Map<string, string> } {
  const events: ReturnType<typeof splitsIn>['events'] = [];
  const renamed = new Map<string, string>();
  type Half = { trade: Trade; units: Units };
  const halves = new Map<string, { date: ISODate; before: Map<string, Half>; after: Map<string, Half> }>();
  for (const { t, account, trade, date } of rows) {
    if (trade.side !== 'split') continue;
    const [to, from] = (trade.splitRatio ?? '').split(':').map(Number);
    const part = splitPart(t.raw);
    if (to && from) events.push({ codes: codesOf(trade), date, ratio: { to: toUnits(to), from: toUnits(from) } });
    else if (!part) events.push({ codes: codesOf(trade), date });
    else {
      const at = `${account.id}|${date}`;
      const both = halves.get(at) ?? halves.set(at, { date, before: new Map(), after: new Map() }).get(at)!;
      const share = upper(trade.isin) ?? upper(trade.symbol) ?? plainName(trade.name) ?? '';
      const had = both[part].get(share);
      both[part].set(share, { trade: had?.trade ?? trade, units: (had?.units ?? 0n) + toUnits(trade.units ?? 0) });
    }
  }
  for (const { date, before, after } of halves.values()) {
    const left = [...after.values()];
    const alone: Half[] = [];
    const pair = (b: Half, i: number) => {
      const a = left.splice(i, 1)[0]!;
      const [was, now] = [upper(b.trade.isin), upper(a.trade.isin)];
      if (was && now && was !== now) renamed.set(was, now);
      const ratio = splitRatio(fromUnits(b.units), fromUnits(a.units));
      events.push({ codes: codesOf(a.trade), date, ...(ratio ? { ratio: { to: BigInt(ratio.to), from: BigInt(ratio.from) } } : {}) });
    };
    for (const b of before.values()) {
      const same = (of: (t: Trade) => string | undefined) => left.findIndex((a) => of(a.trade) !== undefined && of(a.trade) === of(b.trade));
      const i = [same((t) => upper(t.isin)), same((t) => upper(t.symbol)), same((t) => plainName(t.name))].find((x) => x >= 0) ?? -1;
      if (i >= 0) pair(b, i);
      else alone.push(b);
    }
    // The only two left that day are one split, under another code and name after it.
    if (alone.length === 1 && left.length === 1) pair(alone.pop()!, 0);
    for (const h of [...alone, ...left]) events.push({ codes: codesOf(h.trade), date });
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
      if ((!trade && t.category === 'trade') || ((said === 'buy' || said === 'sell') && !trade?.units)) unread.push({ t, account, date, sale: said === 'sell' || (said !== 'buy' && t.amount > 0) });
      else if (trade) rows.push({ t, account, trade, date });
    }
  }
  // Splits an import left out, from the document it kept: counted, and said until they are recorded.
  const archive = archivedSplits(store, accounts.map((a) => a.id));
  const fromArchive = archive.missing.flatMap(({ row, fileName }) => {
    const trade = tradeOf(row);
    return trade?.side === 'split' ? [{ t: row, account: store.account(row.accountId)!, trade, date: row.date, fileName }] : [];
  });
  rows.push(...fromArchive);
  const { events, renamed } = splitsIn(rows);
  const shares = new Shares(
    [
      ...accounts.flatMap((a) => store.holdings(a.id).flatMap((s) => s.holdings.map((h): Codes => ({ isin: h.isin, sedol: h.sedol, symbol: h.ticker, name: h.name })))),
      ...rows.map((r) => codesOf(r.trade)),
    ],
    store.instruments.flatMap((i): Codes[] => [...i.aliases.map((name) => ({ isin: i.isin, name })), { isin: i.isin, sedol: i.sedol, symbol: i.ticker, name: i.name }]),
    renamed,
  );

  const said: Read['said'] = [
    ...accounts.flatMap((a) => store.holdings(a.id).flatMap((s) => s.holdings.map((h) => ({ codes: { isin: h.isin, sedol: h.sedol, symbol: h.ticker, name: h.name }, currency: h.currency })))),
    ...[...rows, ...unread].flatMap(({ t }) => {
      const trade = tradeOf(t);
      return trade ? [{ codes: codesOf(trade), currency: trade.priceCurrency ?? t.currency }] : [];
    }),
  ].map((x) => ({ key: shares.of(x.codes).key, ...x }));

  // One only your own records have goes by what you called it: the name you gave, or a whole name in place of a code.
  for (const a of store.cgtAdjustments) {
    if (a.kind === 'prior_loss') continue;
    const called = a.name ?? (/\s/.test(a.instrumentKey.trim()) ? plainKey(a.instrumentKey.trim()) : undefined);
    const { key } = shares.ofRecord(a);
    if (called) shares.call(key, called);
    said.push({ key, codes: { name: called } });
    if (a.kind !== 'share_exchange' && a.kind !== 'demerger') continue;
    const to = newShare(a);
    const { key: other } = shares.ofRecord(to);
    if (to.name) shares.call(other, to.name);
    said.push({ key: other, codes: { name: to.name } });
  }

  const histories: Read['histories'] = new Map();
  const at = (key: string) => histories.get(key) ?? histories.set(key, { purchases: [], sales: [], splits: [], openings: [], additions: [], returns: [], doubts: [] }).get(key)!;
  const trades = new Map<string, CgtTradeView>();
  const yours = new Map(accounts.map((a) => [a.id, new YourShare(a)]));
  const moves: Read['moves'] = new Map();
  const changes = givenChanges(store, shares);
  const { circular, reorganised, partner } = changes;
  const arrived = arrivalsOf(rows, shares, changes.reorganisations, partner, store.cgtAdjustments.filter((a) => a.kind === 'opening_pool'));
  const reorganisations = changes.reorganisations.map((e) => (arrived.unlike.has(e.id) ? { ...e, problems: [arrived.unlike.get(e.id)!] } : e));
  // A record that stands for a row is not counted beside it, in the pool or in what an account should hold.
  const onRows = new Map([...arrived.gifts].map(([id, row]) => [id, row.id]));
  const actions: Read['actions'] = [];
  const settledBy: Read['settledBy'] = [];
  const paidRows = settledMoney(store, shares, rows);
  /** What a share has become by then, or a week after, and what that has: money that comes late is of it. With the day each did. */
  const kinOf = (key: string, date: ISODate) => {
    const kin = new Map<string, ISODate>();
    const from = (k: string) => {
      for (const e of reorganisations) {
        const other = e.from === k ? e.to : e.to === k && Math.abs(diffDays(e.date, date)) <= SPLIT_DAYS ? e.from : undefined;
        if (!other || other === key || kin.has(other) || e.date > addDays(date, SPLIT_DAYS)) continue;
        kin.set(other, e.date);
        from(other);
      }
    };
    from(key);
    return [...kin].map(([share, on]) => ({ share, date: on < date ? on : date }));
  };

  for (const { t, account, trade, date } of rows) {
    const { key, problem: identity } = shares.of(codesOf(trade));
    const name = trade.name ?? shares.name(key);
    if (trade.side === 'corporate_action') {
      // What you said it was stands for it, and for its money only when that has as much.
      const paid = t.amount > 0;
      const by = paidRows.get(t.id);
      if (by) {
        if (paid) settledBy.push({ key, kin: kinOf(key, date), row: { t, account, date, sale: true }, records: by, called: `${name} had a corporate action on ${day(date)} (${t.type ?? t.description})` });
        continue;
      }
      const known = reorganised.some((x) => x.key === key && Math.abs(diffDays(x.date, date)) <= SPLIT_DAYS);
      if (known && !paid) continue;
      const called = `${name} had a corporate action on ${day(date)} (${t.type ?? t.description})`;
      // With no rate of its own day nothing says what it came to in pounds, so no record can be told to be for it.
      const inPounds = paid ? raised(store, { t, account, date }) : null;
      const noRate = paid && !inPounds?.sure;
      const came = `${formatMoney(Math.abs(t.amount), { currency: t.currency })} came with it, and ${noRate ? `there is no published rate for ${t.currency} on that day to hold a record of yours against, so add that rate. Any` : `no record of yours within ${SPLIT_DAYS} days (${MONEY_DAYS} after a takeover) has that much, so any`} gain on it is not worked out.`;
      const problem: CgtProblem = {
        code: 'corporate-action',
        effect: 'unknown',
        text: known ? `${called}. ${came} Give the money on the takeover, or add it as a return of capital or a sale.` : `${called}: what it did to the units, or to what they cost, is not in your records. ${paid ? `${came} Record the sale, takeover or demerger it was.` : 'Record the sale, takeover or demerger it was, or give the whole holding after it, with what it cost, as an opening holding.'}`,
        about: { date, ...(noRate ? { currency: t.currency } : {}) },
      };
      // Money takes some of the cost with it, so what the pool has after it is not known, nor is that of a share these became. A small
      // sum comes off the cost alone (s122), which then may be a little less.
      const small = known && inPounds !== null && inPounds.minor <= SMALL_CASH.minor;
      for (const k of [{ share: key, date }, ...(paid ? kinOf(key, date) : [])]) at(k.share).doubts.push({ date: k.date, problem: small ? { ...problem, effect: 'check' } : problem });
      actions.push({ key, row: { t, account, date, sale: paid }, problem });
      continue;
    }
    if (trade.side !== 'buy' && trade.side !== 'sell') continue;
    if (arrived.same.has(t.id)) continue;
    const share = yours.get(account.id)!;
    const { rate, fx, problem: rateProblem } = rateOf(book, t.currency, date, trade);
    const problems = [identity, rateProblem].filter((p) => p !== undefined);
    const pounds = (part: string, minor: number) => share.minor(`${key}|${trade.side}|${part}`, atRate(minor, rate ?? 0));
    const whole = toUnits(trade.units!);
    const units = share.units(`${key}|${trade.side}`, whole);
    const held = moves.get(account.id) ?? moves.set(account.id, new Map()).get(account.id)!;
    (held.get(key) ?? held.set(key, []).get(key)!).push({ date, units: trade.side === 'buy' ? whole : -whole });
    const cash = Math.abs(toMinor(t.amount));
    // Shares that came or went for no money are the ones you say passed between you and your partner (TCGA 1992 s58).
    const theirs = cash ? undefined : partner.find((a) => !onRows.has(a.id) && (a.kind === 'spouse_transfer_in') === (trade.side === 'buy') && shares.ofRecord(a).key === key && Math.abs(diffDays(a.date, date)) <= SPLIT_DAYS && sameUnits(toUnits(a.units), units));
    if (theirs) {
      onRows.set(theirs.id, t.id);
      const cost = theirs.kind === 'spouse_transfer_in' ? toMinor(theirs.allowableCostGbp) : null;
      trades.set(t.id, { id: t.id, accountId: account.id, accountName: account.name, date, units: fromUnits(units), gross: cost === null ? 0 : fromMinor(cost), fees: 0, stampDuty: 0, fx: { currency: 'GBP', source: 'pounds' } });
      if (cost !== null) at(key).purchases.push({ id: t.id, date, units, costMinor: cost, ...(identity ? { problems: [identity] } : {}) });
      else at(key).sales.push({ id: t.id, date, units, grossMinor: 0, feesMinor: 0, noGain: true, ...(identity ? { problems: [identity] } : {}) });
      continue;
    }
    if (trade.side === 'buy' && !cash) {
      // A share given to you cost what it was worth that day (TCGA 1992 s17): never nothing.
      const said = [...arrived.gifts.values()].find((x) => x.id === t.id);
      const theirs = givenWorth(trade, t.currency, date, book, `${unitsText(units)} of ${name}`);
      const worth: ReturnType<typeof givenWorth> = said ? { minor: said.costMinor, fx: theirs.fx } : theirs;
      const cost = worth.minor === null || said ? worth.minor : share.minor(`${key}|given`, worth.minor);
      trades.set(t.id, { id: t.id, accountId: account.id, accountName: account.name, date, units: fromUnits(units), gross: cost === null ? null : fromMinor(cost), fees: 0, stampDuty: 0, fx: worth.fx });
      at(key).purchases.push({ id: t.id, date, units, costMinor: cost, problems: [identity, worth.problem, arrived.after.get(t.id)].filter((p) => p !== undefined) });
      continue;
    }
    const [fees, duty] = [toMinor(trade.fee ?? 0), toMinor(trade.tax ?? 0)];
    let gross: number | null = null;
    if (trade.side === 'buy') gross = cash - fees - duty;
    else if (!cash) problems.push({ code: 'unread-trade', effect: 'unknown', text: `The sale of ${name} on ${day(date)} shows no money: what it raised is not known.` });
    else {
      // Only a charge the row gives is one: what it raised is never made up from a price.
      gross = cash + fees + duty;
      const gap = saleGap(t, trade, gross, name, date);
      if (gap) problems.push(gap);
    }
    const [paid, feesGbp, dutyGbp] = [gross === null || rate === null ? null : pounds('gross', gross), pounds('fees', fees), pounds('duty', duty)];
    // A charge in a currency with no rate is not known in pounds: never a charge of nothing.
    const charge = (own: number, inPounds: number) => (own && rate === null ? null : fromMinor(inPounds));
    trades.set(t.id, { id: t.id, accountId: account.id, accountName: account.name, date, units: fromUnits(units), gross: paid === null ? null : fromMinor(paid), fees: charge(fees, feesGbp), stampDuty: charge(duty, dutyGbp), fx });
    if (trade.side === 'buy') at(key).purchases.push({ id: t.id, date, units, costMinor: paid === null ? null : paid + feesGbp + dutyGbp, problems });
    else at(key).sales.push({ id: t.id, date, units, grossMinor: paid, feesMinor: feesGbp + dutyGbp, problems });
  }

  // Splits: each once, whichever of your platforms recorded it; one you gave stands for what they say of it.
  const given = store.cgtAdjustments.flatMap((a) => (a.kind === 'stock_split' ? [{ key: shares.ofRecord(a).key, date: a.date, to: toUnits(a.ratioTo), from: toUnits(a.ratioFrom) }] : []));
  for (const s of given) at(s.key).splits.push({ date: s.date, to: s.to, from: s.from });
  for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
    const { key } = shares.of(e.codes);
    if (given.some((s) => s.key === key && Math.abs(diffDays(s.date, e.date)) <= SPLIT_DAYS)) continue;
    const h = at(key);
    const near = h.splits.find((s) => Math.abs(diffDays(s.date, e.date)) <= SPLIT_DAYS);
    const agrees = near && e.ratio && near.to * e.ratio.from === e.ratio.to * near.from;
    if (agrees) continue;
    if (e.ratio && !near) h.splits.push({ date: e.date, ...e.ratio });
    else h.doubts.push({ date: e.date, problem: { code: 'split-ratio', effect: 'unknown', text: `${shares.name(key)} was split or consolidated on ${day(e.date)}, and your records do not say at what ratio: add the split, with the new shares for each old one.`, about: { date: e.date } } });
  }

  const splitsNotRecorded: Read['splitsNotRecorded'] = [];
  for (const { trade, date, fileName } of fromArchive) {
    const { key } = shares.of(codesOf(trade));
    if (given.some((s) => s.key === key && Math.abs(diffDays(s.date, date)) <= SPLIT_DAYS)) continue;
    splitsNotRecorded.push({ key, date, problem: { code: 'split-not-recorded', effect: 'check', text: `${shares.name(key)} was split on ${day(date)}. Only the document “${fileName}” says so: it was imported before splits were kept, and its rows for it are not in your records. They are counted here. Read that document again (Import → History) and add them.`, about: { date } } });
  }

  const stated: Read['stated'] = [];
  for (const a of store.cgtAdjustments) {
    // A move, or what an account held, changes no pool: only what its accounts' lists should show (./cgt-holdings.ts).
    if (a.kind === 'prior_loss' || a.kind === 'stock_split' || a.kind === 'account_transfer' || a.kind === 'confirmed_holding' || onRows.has(a.id)) continue;
    const { key } = shares.ofRecord(a);
    const mine = (record: CgtTradeView['record'], units: number, gross: number) => trades.set(a.id, { id: a.id, yours: true, ...(record ? { record } : {}), date: 'date' in a ? a.date : a.asOf, units, gross, fees: 0, stampDuty: 0, fx: { currency: 'GBP', source: 'pounds' } });
    if (a.kind === 'opening_pool') at(key).openings.push({ date: a.asOf, units: toUnits(a.units), costMinor: toMinor(a.allowableCostGbp), ...(a.whole ? { whole: true } : {}) });
    else if (a.kind === 'manual_disposal') {
      const fees = toMinor(a.feesGbp ?? 0);
      trades.set(a.id, { id: a.id, yours: true, date: a.date, units: a.units, gross: a.proceedsGbp, fees: fromMinor(fees), stampDuty: 0, fx: { currency: 'GBP', source: 'pounds' } });
      if (a.allowableCostGbp !== undefined) {
        stated.push({ key, adjustment: a });
        at(key);
      }
      else at(key).sales.push({ id: a.id, date: a.date, units: toUnits(a.units), grossMinor: toMinor(a.proceedsGbp), feesMinor: fees });
    } else if (a.kind === 'share_exchange' || a.kind === 'demerger') {
      at(key);
      at(shares.ofRecord(newShare(a)).key);
      if (a.kind === 'share_exchange' && a.cashGbp) mine('share_exchange', 0, a.cashGbp);
    } else if (a.kind === 'return_of_capital' || a.kind === 'equalisation') {
      at(key).returns.push({ id: a.id, date: a.date, minor: toMinor(a.amountGbp), ...(a.kind === 'equalisation' ? { equalisation: true } : a.valueAfterGbp === undefined ? {} : { valueAfterMinor: toMinor(a.valueAfterGbp) }) });
      mine('return_of_capital', 0, a.amountGbp);
    } else if (a.kind === 'spouse_transfer_in') {
      at(key).purchases.push({ id: a.id, date: a.date, units: toUnits(a.units), costMinor: toMinor(a.allowableCostGbp) });
      mine('spouse_transfer_in', a.units, a.allowableCostGbp);
    } else if (a.kind === 'spouse_transfer_out') at(key).sales.push({ id: a.id, date: a.date, units: toUnits(a.units), grossMinor: 0, feesMinor: 0, noGain: true });
    else at(key).additions.push({ id: a.id, date: a.date, amountMinor: toMinor(a.amountGbp) });
  }
  const unmatched = store.cgtAdjustments.flatMap((a): CgtProblem[] => {
    if (a.kind === 'prior_loss') return [];
    const { key, known } = shares.ofRecord(a);
    const h = histories.get(key);
    if (circular.has(a.id)) return [{ code: 'unmatched-record', effect: 'check', text: `The ${RECORD_WORDS[a.kind]} you gave for “${a.name ?? plainKey(a.instrumentKey)}” gives shares for themselves that day, by it alone or with another, so it counts for nothing. Take it away, and add it again with the right share or day.` }];
    // About a share only your own records have: a sale of yours, or a holding with a split of it.
    if (known || h?.sales.length || a.kind === 'manual_disposal' || h?.purchases.length || (a.kind !== 'opening_pool' && h?.openings.length)) return [];
    // Or one that another came from, or that came from another.
    if (reorganisations.some((e) => e.to === key || (e.from === key && h?.openings.length))) return [];
    return [{ code: 'unmatched-record', effect: 'check', text: `The ${RECORD_WORDS[a.kind]} you gave for “${a.name ?? plainKey(a.instrumentKey)}” is of no share in your trades or holdings, so it counts for nothing. Take it away, and add it again under the share’s ISIN or ticker.` }];
  });
  const unseen = archive.unseen.map(({ accountId, fileName }) => ({ accountId, problem: { code: 'split-not-recorded', effect: 'check', text: `“${fileName}” was imported to ${store.account(accountId)?.name ?? accountId} before stock splits were kept, and its file is not here to look in. Import an export of the same days again, or add any split of a share it traded.` } satisfies CgtProblem }));
  return { histories, trades, shares, unread, actions, settledBy, stated, moves, unmatched, splitsNotRecorded, unseen, said, reorganisations, onRows };
}

/** The share a takeover or a demerger gave, as a record names one. */
export const newShare = (a: Extract<CgtAdjustment, { kind: 'share_exchange' | 'demerger' }>): { instrumentKey: string; isin?: string | undefined; name?: string | undefined } => ({ instrumentKey: a.newInstrumentKey, isin: a.newIsin, name: a.newName });

/** Two counts of the same shares: apart by no more than the last place either was rounded at. */
const sameUnits = (a: Units, b: Units): boolean => (a > b ? a - b : b - a) <= UNIT_DUST;

/** What your records say became of shares other than by a trade: into others, by whom a platform's own row is explained, and between you and your partner. */
function givenChanges(store: Store, shares: Shares) {
  const reorganisations: CgtReorganisation[] = [];
  const circular = new Set<string>();
  const reorganised: { key: string; date: ISODate }[] = [];
  const partner: Extract<CgtAdjustment, { kind: 'spouse_transfer_in' | 'spouse_transfer_out' }>[] = [];
  for (const a of store.cgtAdjustments) {
    if (a.kind === 'spouse_transfer_in' || a.kind === 'spouse_transfer_out') partner.push(a);
    // Bonus shares are a split, whatever a platform calls them.
    if (a.kind === 'stock_split') reorganised.push({ key: shares.ofRecord(a).key, date: a.date });
    if (a.kind !== 'share_exchange' && a.kind !== 'demerger') continue;
    const [from, to] = [shares.ofRecord(a).key, shares.ofRecord(newShare(a)).key];
    reorganised.push({ key: from, date: a.date }, { key: to, date: a.date });
    const money = a.kind === 'demerger' ? { newValueMinor: toMinor(a.newValueGbp), keptValueMinor: toMinor(a.keptValueGbp) } : { ...(a.newValueGbp === undefined ? {} : { newValueMinor: toMinor(a.newValueGbp) }), ...(a.cashGbp === undefined ? {} : { cashMinor: toMinor(a.cashGbp) }) };
    // Given for itself, or in a ring on one day, it is nobody's cost: said, and in no pool.
    const reaches = (key: string): boolean => key === from || reorganisations.some((e) => e.date === a.date && e.from === key && reaches(e.to));
    if (reaches(to)) circular.add(a.id);
    else reorganisations.push({ id: a.id, date: a.date, kind: a.kind === 'demerger' ? 'demerger' : 'exchange', from, to, units: toUnits(a.units), ...money });
  }
  return { reorganisations, circular, reorganised, partner };
}

/** Your share of what a row's money came to in pounds, at its own currency's rate for the day; null with no rate. `sure` only at the rate published for it. */
function raised(store: Store, { t, account, date }: Pick<UnreadRow, 't' | 'account' | 'date'>): { minor: number; sure: boolean } | null {
  const { rate, problem } = rateOf(fxBookOf(store), t.currency, date, {});
  return rate === null ? null : { minor: applyShareMinor(atRate(toMinor(t.amount), rate), account), sure: !problem };
}

/**
 * The most that sales not worked out can have gained: what each raised, as a cost is never below nothing. Null, for no
 * limit, when one does not say what it raised, or that is in pounds only at a rate of another day.
 */
function mostGained(store: Store, sales: readonly Pick<UnreadRow, 't' | 'account' | 'date'>[]): number | null {
  const each = sales.map((u) => (u.t.amount > 0 ? raised(store, u) : null));
  return each.every((x) => x?.sure) ? each.reduce((n, x) => n + x!.minor, 0) : null;
}

/** Some of a list, the fewest first, that come to an amount to within what `by` gives for them; undefined when none do. Of up to 12: past that it is not one sale in parts. */
function making<T>(list: readonly T[], of: (x: T) => number, amount: number, by: (some: readonly T[]) => number): T[] | undefined {
  if (list.length > 12) return undefined;
  const some = Array.from({ length: 2 ** list.length - 1 }, (_, i) => list.filter((_, j) => ((i + 1) >> j) & 1)).sort((a, b) => a.length - b.length);
  return some.find((x) => Math.abs(x.reduce((n, y) => n + of(y), 0) - amount) <= by(x));
}

/**
 * A platform's rows of a change to a holding whose money a record of yours has: your own sale, capital paid back, or what came with
 * a takeover, within 7 days (the money of a takeover can be 60 behind it) and for as much, to the pound. One record can be a few rows' (a fund redeemed from two
 * accounts), and a few records one row's, but each row and each record is used once. A row of no money is a sale of yours
 * for nothing, or the units of one redemption whose money is in the same account's row. Any other is still not worked out.
 * By the row, the records that have its money.
 */
function settledMoney(store: Store, shares: Shares, rows: readonly Row[]): ReadonlyMap<string, string[]> {
  const settled = new Map<string, string[]>();
  const all = rows.flatMap((r) => {
    if (r.trade.side !== 'corporate_action' || r.t.amount < 0) return [];
    // With no rate it is no known amount in pounds, and is no record's.
    const money = raised(store, r);
    return money === null ? [] : [{ id: r.t.id, accountId: r.account.id, key: shares.of(codesOf(r.trade)).key, date: r.date, minor: money.minor, by: Math.max(PLATFORM_AGREES_MINOR, r.t.currency === 'GBP' ? 0 : money.minor * 0.02) }];
  });
  const records = store.cgtAdjustments.flatMap((a) => {
    const key = a.kind === 'prior_loss' ? '' : shares.ofRecord(a).key;
    const record = (keys: string[], date: ISODate, takesUnits: boolean, minor: number, feesMinor = 0, within = SPLIT_DAYS) => [{ id: a.id, keys, date, takesUnits, minor, net: minor - feesMinor, within }];
    if (a.kind === 'manual_disposal') return record([key], a.date, true, toMinor(a.proceedsGbp), toMinor(a.feesGbp ?? 0));
    if (a.kind === 'return_of_capital' || a.kind === 'equalisation') return record([key], a.date, false, toMinor(a.amountGbp));
    return a.kind === 'share_exchange' && a.cashGbp !== undefined ? record([key, shares.ofRecord(newShare(a)).key], a.date, true, toMinor(a.cashGbp), 0, MONEY_DAYS) : [];
  });
  type Money = (typeof all)[number];
  type Given = (typeof records)[number];
  const used = new Set<string>();
  const near = (x: Money, r: Given) => r.keys.includes(x.key) && diffDays(r.date, x.date) >= -SPLIT_DAYS && diffDays(r.date, x.date) <= r.within;
  /** The rows whose money went for the units, each of which one row of units alone can be beside. */
  const gone: Money[] = [];
  const settle = (from: readonly Money[], by: readonly Given[]) => {
    for (const x of from) {
      settled.set(x.id, by.map((r) => r.id));
      if (x.minor && by.every((r) => r.takesUnits)) gone.push(x);
    }
    for (const r of by) used.add(r.id);
  };
  const closest = <T extends { date: ISODate }>(list: readonly T[], date: ISODate) => [...list].sort((a, b) => Math.abs(diffDays(a.date, date)) - Math.abs(diffDays(b.date, date)));
  // Before the costs of selling, or after them: whichever the platform gives.
  const SIDES = [(r: Given) => r.minor, (r: Given) => r.net];
  // One for one first, so that no part of a sale is taken for the whole of another.
  for (const r of records) {
    const [one] = closest(all.filter((x) => !settled.has(x.id) && near(x, r) && (x.minor ? SIDES.some((of) => Math.abs(of(r) - x.minor) <= x.by) : r.minor === 0)), r.date);
    if (one) settle([one], [r]);
  }
  for (const r of records) {
    if (used.has(r.id) || !r.minor) continue;
    const theirs = closest(all.filter((x) => !settled.has(x.id) && x.minor && near(x, r)), r.date);
    const some = SIDES.map((of) => making(theirs, (x) => x.minor, of(r), (some) => Math.max(...some.map((x) => x.by)))).find((x) => x);
    if (some) settle(some, [r]);
  }
  for (const x of all) {
    if (settled.has(x.id) || !x.minor) continue;
    const yours = closest(records.filter((r) => !used.has(r.id) && r.minor && near(x, r)), x.date);
    const some = SIDES.map((of) => making(yours, of, x.minor, () => x.by)).find((y) => y);
    if (some) settle([x], some);
  }
  for (const g of gone) {
    const [units] = closest(all.filter((x) => !settled.has(x.id) && !x.minor && x.accountId === g.accountId && x.key === g.key && Math.abs(diffDays(x.date, g.date)) <= SPLIT_DAYS), g.date);
    if (units) settled.set(units.id, []);
  }
  return settled;
}

/** How far from a takeover's day a platform can show its shares arriving. */
const ARRIVE_DAYS = 60;

/** The fewest rows, and of as few the nearest to a day, that come to as many units; undefined when none do. Of more than 12, all of them or none. */
function rowsOf<T extends { units: Units; off: number }>(rows: readonly T[], units: Units): T[] | undefined {
  const sets = rows.length > 12 ? [[...rows]] : Array.from({ length: 2 ** rows.length - 1 }, (_, i) => rows.filter((_, j) => ((i + 1) >> j) & 1));
  const far = (x: readonly T[]) => x.reduce((n, r) => n + r.off, 0);
  return sets.filter((x) => sameUnits(x.reduce((n, r) => n + r.units, 0n), units)).sort((a, b) => a.length - b.length || far(a) - far(b))[0];
}

/**
 * The rows that only show the new shares of a takeover or a demerger you gave arriving: bought for no money within
 * 60 days of it. Your record has those shares already, with their cost, so the rows are not counted beside it. When
 * they come to as many as you gave, with any a platform shows as the change itself, that is them; and anything left is
 * shares given to you besides. When they do not, your record is counted without them, and it says to check. A holding you add
 * of as many as a row says that row is shares given to you apart from it: the row counts, at what you gave, and not your record beside it.
 */
function arrivalsOf(
  rows: readonly Row[],
  shares: Shares,
  reorganisations: readonly CgtReorganisation[],
  partner: readonly Extract<CgtAdjustment, { kind: 'spouse_transfer_in' | 'spouse_transfer_out' }>[],
  given: readonly Extract<CgtAdjustment, { kind: 'opening_pool' }>[],
) {
  const same = new Set<string>();
  const unlike = new Map<string, CgtProblem>();
  /** Rows after a day you said all you held on. */
  const after = new Map<string, CgtProblem>();
  /** By your record, the row it says is a gift. */
  const gifts = new Map<string, { id: string; costMinor: number }>();
  // Rows that already stand for a recorded transfer from your partner are never takeover arrivals.
  const partnerIn = new Set<string>();
  const usedPartner = new Set<string>();
  for (const r of rows) {
    if (r.trade.side !== 'buy' || toMinor(r.t.amount) || !(r.trade.units! > 0)) continue;
    const { key } = shares.of(codesOf(r.trade));
    const units = shareOfUnits(toUnits(r.trade.units!), shareOf(r.account));
    const hit = partner.find((a) => !usedPartner.has(a.id) && a.kind === 'spouse_transfer_in' && shares.ofRecord(a).key === key && Math.abs(diffDays(a.date, r.date)) <= SPLIT_DAYS && sameUnits(toUnits(a.units), units));
    if (hit) {
      usedPartner.add(hit.id);
      partnerIn.add(r.t.id);
    }
  }
  for (const key of new Set(reorganisations.map((e) => e.to))) {
    let left = rows.flatMap((r) => {
      if (partnerIn.has(r.t.id)) return [];
      const bought = r.trade.side === 'buy' && !toMinor(r.t.amount);
      if (!(bought || r.trade.side === 'corporate_action') || !(r.trade.units! > 0) || shares.of(codesOf(r.trade)).key !== key) return [];
      return [{ id: r.t.id, accountId: r.account.id, date: r.date, bought, units: shareOfUnits(toUnits(r.trade.units!), shareOf(r.account)) }];
    });
    const about = (e: CgtReorganisation) => left.map((r) => ({ ...r, off: Math.abs(diffDays(e.date, r.date)) })).filter((r) => r.off <= ARRIVE_DAYS);
    const claim = (by: readonly { id: string; bought: boolean }[]) => {
      for (const r of by) if (r.bought) same.add(r.id);
      left = left.filter((r) => !by.some((x) => x.id === r.id));
    };
    // One account's change and its buy of as many are the same shares, shown twice.
    for (const change of left.filter((r) => !r.bought)) {
      const again = left.find((r) => r.bought && r.accountId === change.accountId && sameUnits(r.units, change.units) && Math.abs(diffDays(r.date, change.date)) <= ARRIVE_DAYS);
      if (again) claim([again]);
    }
    for (const a of given) {
      if (shares.ofRecord(a).key !== key) continue;
      if (a.whole) continue;
      const row = left.filter((r) => r.bought && sameUnits(r.units, toUnits(a.units)) && reorganisations.some((e) => e.to === key && Math.abs(diffDays(e.date, r.date)) <= ARRIVE_DAYS && Math.abs(diffDays(a.asOf, r.date)) <= (a.asOf >= e.date ? ARRIVE_DAYS : SPLIT_DAYS))).sort((x, y) => Math.abs(diffDays(a.asOf, x.date)) - Math.abs(diffDays(a.asOf, y.date)))[0];
      if (!row) continue;
      gifts.set(a.id, { id: row.id, costMinor: toMinor(a.allowableCostGbp) });
      left = left.filter((r) => r !== row);
    }
    const total = (list: readonly { units: Units }[]) => list.reduce((n, x) => n + x.units, 0n);
    // One platform can show both the change and a buy of the same shares, so the buys are tried alone first.
    const made = (list: ReturnType<typeof about>, units: Units) => rowsOf(list.filter((r) => r.bought), units) ?? rowsOf(list, units);
    // Each record's own rows first, so that one beside them is not taken for them; then records that share a candidate row together.
    const open = reorganisations.filter((e) => {
      if (e.to !== key) return false;
      const own = made(about(e), e.units);
      if (own) claim(own);
      return !own;
    });
    // All you held on a day is what had come by then, so what comes after is more, unless it is late: counted, to check.
    for (const a of given) {
      const e = a.whole && shares.ofRecord(a).key === key ? open.find((x) => x.date <= a.asOf) : undefined;
      if (!e) continue;
      for (const r of about(e)) if (r.bought && r.date >= a.asOf) after.set(r.id, { code: 'corporate-action', effect: 'check', text: `${unitsText(r.units)} of ${shares.name(key)} came on ${day(r.date)} for no money, after ${day(a.asOf)}, when you said you held ${unitsText(toUnits(a.units))} in all, so they are counted as more. If they came in the ${e.kind === 'demerger' ? 'demerger' : 'takeover'} on ${day(e.date)}, and are in that number, change that holding’s day to the one after they came. If they were given to you apart from it, add as many as an opening holding that is not all you held, on their day and with what they were worth.`, about: { date: r.date } });
      left = left.filter((r) => r.date < a.asOf);
    }
    const near = open.map((e) => ({ e, theirs: about(e) })).filter((x) => x.theirs.some((r) => r.bought));
    const seen = new Set<string>();
    for (const start of near) {
      if (seen.has(start.e.id)) continue;
      const group = [start];
      seen.add(start.e.id);
      for (let i = 0; i < group.length; i++) {
        const ids = new Set(group[i]!.theirs.map((r) => r.id));
        for (const other of near) if (!seen.has(other.e.id) && other.theirs.some((r) => ids.has(r.id))) {
          seen.add(other.e.id);
          group.push(other);
        }
      }
      const every = [...new Map(group.flatMap((x) => x.theirs).map((r) => [r.id, r])).values()];
      const all = group.length > 1 ? made(every, total(group.map((x) => x.e))) : undefined;
      claim(all ?? every);
      if (!all) for (const { e, theirs } of group) unlike.set(e.id, { code: 'corporate-action', effect: 'check', text: `You gave ${unitsText(e.units)} of ${shares.name(key)} as what came in the ${e.kind === 'demerger' ? 'demerger' : 'takeover'} on ${day(e.date)}, and your platforms show ${unitsText(total(theirs))} arriving for no money within ${ARRIVE_DAYS} days of it. Yours are counted, and not the platforms’ beside them. Check that your record has all that came in it, on every platform. If a row is of shares given to you apart from it, add as many as it shows (your part of them in a joint account), on its day and with what they were worth, as an opening holding that is not all you held.`, about: { date: e.date } });
    }
  }
  return { same, unlike, gifts, after };
}

/** What each of your records is called, on its own. */
export const RECORD_WORDS: Record<CgtAdjustment['kind'], string> = {
  opening_pool: 'opening holding',
  stock_split: 'split',
  notional_distribution: 'notional distribution',
  excess_reportable_income: 'excess reportable income',
  manual_disposal: 'sale',
  account_transfer: 'move between accounts',
  confirmed_holding: 'holding you confirmed',
  prior_loss: 'loss',
  return_of_capital: 'capital paid back',
  equalisation: 'equalisation',
  share_exchange: 'takeover',
  demerger: 'demerger',
  spouse_transfer_in: 'transfer from your spouse or civil partner',
  spouse_transfer_out: 'transfer to your spouse or civil partner',
};

/**
 * What shares given to you were worth that day in pence, which is what they cost, and at what rate. No money
 * moved, so nothing in the row says which way round a platform printed its rate: the one published for the day is
 * taken, and the platform's only without it, the way round nearest to any other rate known, and to check.
 */
function givenWorth(trade: Trade, currency: string, date: ISODate, book: FxBook, what: string): { minor: number | null; fx: CgtRateView; problem?: CgtProblem } {
  const { units, unitPrice, priceCurrency, fxRate } = trade;
  const none: CgtRateView = { currency: priceCurrency ?? currency, source: 'none' };
  if (!units || !unitPrice || !priceCurrency) return { minor: null, fx: none, problem: { code: 'unknown-cost', effect: 'unknown', text: `${what} came on ${day(date)} for no money, and nothing says what they were worth that day: that is what they cost for tax.`, about: { date } } };
  const worth = units * unitPrice;
  if (priceCurrency === 'GBP' || priceCurrency === 'GBX') return { minor: toMinor(priceCurrency === 'GBX' ? worth / 100 : worth), fx: { currency: 'GBP', source: 'pounds' } };
  const known = rateOf(book, priceCurrency, date, {});
  // The platform's, in pounds: its row's currency first, when that is another.
  const own = currency === 'GBP' ? 1 : (book.rateOn(currency, date)?.rate ?? null);
  const printed = fxRate && own !== null ? [fxRate * own, own / fxRate] : [];
  if (known.fx.source === 'dated') {
    const agrees = !printed.length || printed.some((r) => Math.abs(r / known.rate! - 1) <= RATE_AGREES);
    const differs: CgtProblem = { code: 'rate-unverified', effect: 'check', text: `${what} came on ${day(date)} for no money. They are counted at the published rate for ${priceCurrency} (${known.rate}), and the platform’s own (${fxRate}) is not that, whichever way round it is read: check what they were worth.`, about: { date, currency: priceCurrency } };
    return { minor: toMinor(worth * known.rate!), fx: known.fx, ...(known.problem ? { problem: known.problem } : agrees ? {} : { problem: differs }) };
  }
  if (printed.length) {
    const rate = known.rate === null ? printed[0]! : [...printed].sort((a, b) => Math.abs(Math.log(a / known.rate!)) - Math.abs(Math.log(b / known.rate!)))[0]!;
    return { minor: toMinor(worth * rate), fx: { currency: priceCurrency, source: 'platform', rate }, problem: { code: 'rate-unverified', effect: 'check', text: `${what} came on ${day(date)} for no money, and are counted at the platform’s own rate for ${priceCurrency} (${Number(rate.toPrecision(6))} pounds). Nothing shows which way round it was printed: check what they were worth, or record the published rate for that day.`, about: { date, currency: priceCurrency } } };
  }
  return known.rate === null ? { minor: null, fx: known.fx, ...(known.problem ? { problem: known.problem } : {}) } : { minor: toMinor(worth * known.rate), fx: known.fx, ...(known.problem ? { problem: known.problem } : {}) };
}

/** Why what a sale raised before its costs is to check: units at their price are far from it, or a charge is in money the row gives no rate for. */
function saleGap(t: Transaction, trade: Trade, grossMinor: number, name: string, date: ISODate): CgtProblem | undefined {
  const { units, unitPrice, priceCurrency, fxRate } = trade;
  const currency = { currency: t.currency };
  // Trading 212's columns say what each charge was; with no gross worked out, one could not be put in the row's money.
  if (trade.grossAmount === undefined && t.raw && Object.keys(t.raw).some((k) => /^no\. of shares$/i.test(k.trim()))) {
    return { code: 'price-gap', effect: 'check', text: `A charge on the sale of ${name} on ${day(date)} is in a currency its row gives no rate for, so the ${formatMoney(fromMinor(grossMinor), currency)} received stands for what it raised before that charge. The gain is the same; box 24 is short by it.` };
  }
  if (!units || !unitPrice || !priceCurrency || trade.fee || trade.tax) return undefined;
  const rate = priceCurrency === t.currency ? 1 : priceCurrency === 'GBX' && t.currency === 'GBP' ? 0.01 : fxRate;
  if (rate === undefined) return undefined;
  const worth = toMinor(units * unitPrice * rate);
  const gap = Math.abs(worth - grossMinor);
  if (gap <= PRICE_GAP.minor || gap <= grossMinor * PRICE_GAP.share) return undefined;
  return { code: 'price-gap', effect: 'check', text: `The sale of ${name} on ${day(date)} brought ${formatMoney(fromMinor(grossMinor), currency)}, but ${units} at its price come to ${formatMoney(fromMinor(worth), currency)}, and no charge is given for the difference. What was received is counted: check the contract note.` };
}

// ─── The book: every disposal and every pool ─────────────────────────────────────────────────────

interface BookDisposal {
  key: string;
  d: CgtDisposal;
  /** A sale you gave with a cost of its own. */
  stated: boolean;
  /** The accounts it was sold from. */
  accountIds: string[];
  /** A gilt's: it counts for nothing, so `d` has no money in it. What it raised, in pence, is here to be shown. */
  exempt?: { grossMinor: number | null; units: Units | null; name: string };
}

/** A sale of a gilt: a disposal with no gain, no loss, no proceeds and nothing to settle. */
const exemptSale = (x: BookDisposal, name: string): BookDisposal => ({ ...x, exempt: { grossMinor: x.d.grossMinor, units: x.d.units, name }, d: { ...x.d, grossMinor: 0, feesMinor: 0, costMinor: 0, gainMinor: 0, legs: [], missingUnits: 0n, problems: [] } });

/** One whose row does not say how many units: nothing is worked out from them, so what it raised is all there is to say. */
function exemptUnread(store: Store, { t, date }: UnreadRow, trade: Trade, key: string, name: string): BookDisposal {
  const gross = fromMinor(Math.abs(toMinor(t.amount)) + toMinor(trade.fee ?? 0) + toMinor(trade.tax ?? 0));
  const grossMinor = t.amount ? mySumGbp(store, [{ ...t, amount: gross }]) : null;
  const sale = exemptSale({ key, stated: false, accountIds: [t.accountId], d: { date, ids: [t.id], units: 0n, grossMinor, feesMinor: 0, legs: [], missingUnits: 0n, costMinor: 0, gainMinor: 0, problems: [] } }, name);
  return { ...sale, exempt: { grossMinor, units: null, name } };
}

/** Which shares are gilts, by the instruments you keep and by everything your records say of each. */
function giltsOf(store: Store, { shares, said }: Pick<Read, 'shares' | 'said'>): (key: string) => boolean {
  const by = new Map<string, Read['said']>();
  for (const x of said) (by.get(x.key) ?? by.set(x.key, []).get(x.key)!).push(x);
  const kept = store.instruments.map((i) => {
    const codes = { isin: i.isin, sedol: i.sedol, symbol: i.ticker };
    return { i, codes, key: shares.of({ ...codes, name: i.name }).key, names: new Set([i.name, ...i.aliases].map(plainName)) };
  });
  const answers = new Map<string, boolean>();
  const answer = (key: string): boolean => {
    if (key === UNNAMED) return false;
    const rows = by.get(key) ?? [];
    const names = [...new Set(rows.flatMap(({ codes }) => (codes.name ? [codes.name] : [])))];
    // An instrument is this share by its code, or by any name it has, unless its codes are another's.
    const mine = kept.filter((x) => x.key === key || (names.some((n) => x.names.has(plainName(n))) && !shares.differ(x.codes, key)));
    return isGilt({
      types: mine.map((x) => x.i.type),
      isins: [...(ISIN.test(key) ? [key] : []), ...rows.flatMap(({ codes }) => upper(codes.isin)?.match(/^[A-Z]{2}[A-Z0-9]{6,}$/)?.[0] ?? [])],
      tickers: rows.flatMap(({ codes }) => (codes.symbol ? [plainTicker(upper(codes.symbol) ?? '')] : [])),
      names: [...names, ...mine.flatMap((x) => [x.i.name, ...x.i.aliases])],
      currencies: [...rows.flatMap((x) => x.currency ?? []), ...mine.flatMap((x) => x.i.currency ?? [])],
    });
  };
  return (key) => answers.get(key) ?? answers.set(key, answer(key)).get(key)!;
}

interface Book {
  disposals: BookDisposal[];
  pools: { key: string; pool: CgtMatching['pool'] }[];
  /** Everything worked out of each share, but for a gilt. */
  matched: Map<string, CgtMatching>;
  read: Read;
  /** Costs you gave for a holding there was none of that day. */
  unapplied: { id: string; key: string; problem: CgtProblem }[];
  /** Sales that may not be in your records at all, by what a platform holds, and when they can have been. */
  missing: { key: string; problem: CgtProblem; days: Days }[];
  records: AccountRecords;
  /** Rows that do not say what of, or how many: but for a gilt's, which nothing is worked out from. */
  unread: UnreadRow[];
  /** Changes to a holding with no money on the row, that are to check in the year they were. */
  actions: { key: string; date: ISODate; problem: CgtProblem }[];
  isGilt: (key: string) => boolean;
}

/** A disposal, and not shares given to your partner, which go at what they cost. */
const isSale = (d: CgtDisposal | CgtTransfer): d is CgtDisposal => 'gainMinor' in d;

const books = new WeakMap<object, { version: number; now: ISODate; book: Book }>();

/** Every disposal and pool your records give, worked out once until they change. */
function bookOf(store: Store, now: ISODate): Book {
  const hit = books.get(store);
  if (hit && hit.version === store.version && hit.now === now) return hit.book;
  const r = read(store);
  const records = new AccountRecords(store, r, store.accounts.filter(isCgtAccount));
  const settled = records.settled();
  const gilt = giltsOf(store, r);
  // A gilt's sale that is missing would be in no figure either.
  const gaps = [...settled.values()].flatMap((s) => s.gaps).filter((x) => !gilt(x.key));
  const book: Book = { disposals: [], pools: [], matched: new Map(), read: r, unapplied: [], missing: gaps.flatMap(({ key, problem, sold }) => (sold ? [{ key, problem, days: sold }] : [])), records, unread: [], actions: [], isGilt: gilt };
  for (const u of r.unread) {
    const trade = tradeOf(u.t);
    const { key } = trade ? r.shares.of(codesOf(trade)) : { key: UNNAMED };
    if (!trade || !gilt(key)) book.unread.push(u);
    else if (trade.side === 'sell') book.disposals.push(exemptUnread(store, u, trade, key, trade.name ?? r.shares.name(key)));
  }
  for (const { key, row, problem } of r.actions) {
    if (gilt(key)) {
      // Redeemed, it is a sale of no account for tax, as any of its sales is.
      if (row.sale) book.disposals.push(exemptUnread(store, row, tradeOf(row.t)!, key, r.shares.name(key)));
    } else if (row.sale) book.unread.push({ ...row, key, problem });
    // A whole holding given since settles what it did to the units.
    else if (!r.histories.get(key)?.openings.some((o) => o.whole && o.date >= row.date)) book.actions.push({ key, date: row.date, problem: { ...problem, effect: 'check' } });
  }
  const ownCost = new Map<string, CgtProblem>();
  const statedOf = (key: string) => r.stated.filter((x) => x.key === key).map(({ adjustment: a }) => ({ id: a.id, date: a.date, units: toUnits(a.units), cost: toMinor(a.allowableCostGbp!), ...(settled.has(key) ? { from: settled.get(key)!.stated.get(a.id) ?? 0n } : {}) }));
  const matching = () => matchAll(new Map([...r.histories].map(([key, history]) => [key, { ...history, name: r.shares.name(key), stated: statedOf(key), arrivals: settled.get(key)?.arrivals ?? [] }])), r.reorganisations);
  let matched = matching();
  // A record with no holding to come from counted for nothing, so the money it has is still of a sale not worked out, and
  // what the pool has after it is not known.
  const counted = new Set([...r.stated.map((x) => x.adjustment.id), ...[...matched.values()].flatMap((m) => [...m.disposals.flatMap((d) => d.ids), ...m.cash.flatMap((x) => (x.costMinor === null ? [] : [x.id]))])]);
  const idle = r.settledBy.filter(({ key, records: by }) => !gilt(key) && !by.every((id) => counted.has(id)));
  for (const { key, kin, row, called } of idle) {
    const problem: CgtProblem = { code: 'corporate-action', effect: 'unknown', text: `${called}. ${formatMoney(Math.abs(row.t.amount), { currency: row.t.currency })} came with it. The record you gave has that much, but no shares it can be for were in your records by then, or what they cost is not known, so any gain is not worked out. Add what you held before it, with what it cost, as an opening holding.`, about: { date: row.date } };
    book.unread.push({ ...row, key, problem });
    for (const k of [{ share: key, date: row.date }, ...kin]) r.histories.get(k.share)?.doubts.push({ date: k.date, problem });
  }
  if (idle.length) matched = matching();
  /** What is wrong with a share's own records, and with those of any it came from by then: their cost is in this. */
  const wrongWith = (key: string, by?: ISODate, seen: readonly string[] = []): HoldingGap[] => {
    const own = [...gaps.filter((x) => x.key === key), ...unheld(key, r.shares.name(key), matched.get(key)!, settled.get(key), now)];
    const before = r.reorganisations.filter((e) => e.to === key && !seen.includes(e.id) && (!by || e.date <= by)).flatMap((e) => {
      const theirs = [...wrongWith(e.from, e.date, [...seen, e.id]), ...r.splitsNotRecorded.filter((x) => x.key === e.from).map((x): HoldingGap => ({ key, bought: { from: x.date, to: x.date }, problem: x.problem }))];
      return theirs.filter((x) => (x.sold?.from ?? x.bought?.from ?? '') <= e.date).map((x): HoldingGap => ({ key, bought: { from: e.date, to: e.date }, problem: { ...x.problem, about: { ...x.problem.about, share: x.problem.about?.share ?? e.from } } }));
    });
    return [...own, ...before];
  };
  for (const [key, history] of r.histories) {
    const stated = statedOf(key);
    const m = matched.get(key)!;
    if (gilt(key)) {
      for (const d of m.disposals) book.disposals.push(exemptSale({ key, d, stated: false, accountIds: [...new Set(d.ids.flatMap((id) => r.trades.get(id)?.accountId ?? []))] }, r.shares.name(key)));
      continue;
    }
    const name = r.shares.name(key);
    for (const s of m.stated) {
      const over = s.units > 0n && s.missingUnits <= UNIT_DUST && s.costMinor !== null ? stated.find((x) => x.id === s.id)!.cost - s.costMinor : 0;
      if (over > PLATFORM_AGREES_MINOR) ownCost.set(s.id, { code: 'stated-cost', effect: 'check', text: `You gave ${formatMoney(fromMinor(over + s.costMinor!))} as what the ${unitsText(s.units)} of ${name} sold on ${day(s.date)} cost, and your records come to ${formatMoney(fromMinor(s.costMinor!))}: the rest is counted again when the others are sold. Take the cost off that sale for the one your records give, or add what is missing from them.` });
    }
    const wholes = history.openings.filter((o) => o.whole).map((o) => o.date);
    book.matched.set(key, m);
    const wrong = wrongWith(key);
    m.pool.problems.push(...wrong.filter((x) => !wholes.some((w) => w > lastDay(x))).map((x) => x.problem));
    const splits = r.splitsNotRecorded.filter((x) => x.key === key);
    m.pool.problems.push(...splits.map((x) => x.problem));
    const unseen = r.unseen.filter((u) => r.moves.get(u.accountId)?.has(key));
    m.pool.problems.push(...unseen.map((u) => u.problem));
    for (const d of [...m.disposals, ...m.transfers]) {
      // Money that came with nothing sold is of the pool alone: no share bought since is matched with it.
      const paid = isSale(d) && d.cash !== undefined;
      const rest = paid || d.legs.reduce((s, l) => (l.rule === 'same-day' ? s - l.units : s), d.units) > 0n;
      const has = (rule: CgtLeg['rule']) => d.legs.some((l) => l.rule === rule);
      const until = addDays(d.date, THIRTY_DAYS);
      const onDay = ({ from = '', to }: Days) => from <= d.date && to >= d.date;
      const after = ({ from = '', to }: Days) => from <= until && to > d.date;
      // What your records do not have changes a sale's gain when it is of the same day; when shares came before it,
      // and it is from the pool, or in the 30 days after it; and when others were sold before it, or after it to
      // the day it is matched with, since they were matched first.
      const touched = ({ sold, bought }: HoldingGap) =>
        Boolean(sold && (onDay(sold) || (rest && (sold.from ?? '') <= d.date) || (has('thirty-day') && after(sold)))) || Boolean(bought && (onDay(bought) || (has('section-104') && (bought.from ?? '') <= d.date) || (rest && after(bought))));
      // A whole holding you gave since has what was missing before it, and one whose cost is not known is said already.
      const settledBy = (x: HoldingGap) => wholes.some((w) => w > lastDay(x) && w <= d.date) || (x.minor && d.problems.some((p) => p.code === 'missing-cost'));
      d.problems.push(...wrong.filter((x) => touched(x) && !settledBy(x)).map((x) => x.problem));
      // One in the 30 days after it changes what a share bought back is of.
      for (const x of splits) if (x.date <= addDays(d.date, THIRTY_DAYS)) d.problems.push(x.problem);
      d.problems.push(...unseen.map((u) => u.problem));
      if (rest && !paid) {
        if (until >= now) d.problems.push({ code: 'window-open', effect: 'check', text: `${name} was ${isSale(d) ? 'sold' : 'given to your partner'} on ${day(d.date)}: shares of it bought in a taxable account by ${day(until)} are matched with ${isSale(d) ? 'that sale, and change its gain' : 'that, and change what your partner’s cost'}.` });
        else d.problems.push(...records.windowGaps(addDays(d.date, 1), until));
      }
      d.problems = distinctProblems(d.problems);
      if (isSale(d)) book.disposals.push({ key, d, stated: false, accountIds: [...new Set(d.ids.flatMap((id) => r.trades.get(id)?.accountId ?? []))] });
    }
    for (const id of m.unapplied) {
      const a = store.cgtAdjustments.find((x) => x.id === id)!;
      const on = 'amountGbp' in a && 'date' in a ? ` of ${formatMoney(a.amountGbp)} on ${day(a.date)}` : '';
      const text = a.kind === 'return_of_capital' || a.kind === 'equalisation' ? `The ${RECORD_WORDS[a.kind]}${on} you gave for ${name} comes off no cost: none of it was held ${a.kind === 'equalisation' ? 'that day. For units sold before it, date it the day of the sale' : 'at the start of that day. Date it the day the shares were first priced without it'}.` : `The income${on} you gave for ${name} adds to no cost: none of it was held that day. For shares sold before it, date it the day of the sale.`;
      book.unapplied.push({ id, key, problem: { code: 'cost-with-no-holding', effect: 'check', text } });
    }
    book.pools.push({ key, pool: m.pool });
  }
  for (const { key, adjustment: a } of r.stated) {
    const [gross, fees, cost, units] = [toMinor(a.proceedsGbp), toMinor(a.feesGbp ?? 0), toMinor(a.allowableCostGbp!), toUnits(a.units)];
    const sale: BookDisposal = { key, stated: true, accountIds: [], d: { date: a.date, ids: [a.id], units, grossMinor: gross, feesMinor: fees, legs: [{ rule: 'section-104', units, proceedsMinor: gross - fees, costMinor: cost }], missingUnits: 0n, costMinor: cost, gainMinor: gross - fees - cost, problems: [ownCost.get(a.id)].filter((p) => p !== undefined) } };
    book.disposals.push(gilt(key) ? exemptSale(sale, r.shares.name(key)) : sale);
  }
  book.disposals.sort((a, b) => a.d.date.localeCompare(b.d.date) || a.key.localeCompare(b.key));
  books.set(store, { version: store.version, now, book });
  return book;
}

const lastDay = (x: HoldingGap): ISODate => [x.sold?.to, x.bought?.to].filter((d) => d !== undefined).sort().at(-1)!;

/**
 * Every share in a pool is in some account, and none is in an account and not in the pool: whatever else was looked
 * at, units left in one with nowhere to be, or held with no cost, are never passed over.
 */
function unheld(key: string, name: string, m: CgtMatching, own: Settled | undefined, now: ISODate): HoldingGap[] {
  if (!own || own.units === null || own.gaps.length || m.pool.problems.some((p) => p.effect === 'unknown')) return [];
  const [pool, held] = [fromUnits(m.pool.units), own.units];
  if (Math.abs(pool - held) <= Math.max(0.01, held * 1e-6)) return [];
  const units = (n: number) => String(Math.round(n * 1e4) / 1e4);
  return [{ key, sold: { to: now }, bought: { to: now }, problem: { code: 'units-mismatch', effect: 'check', text: `Your records leave ${units(pool)} of ${name} to work out gains from, and your accounts come to ${units(held)}: a record of yours is missing or wrong, so what any of them cost may be too.` } }];
}

// ─── A tax year ──────────────────────────────────────────────────────────────────────────────────

/** Where a year's figures come from: your trades, all of them; your trades with something not known or to check; or a platform's own figures. */
export type CgtBasis = 'trades' | 'part' | 'platform' | 'none';

export interface CgtYear {
  /** Each sale's counted part and the net result of that share's sales on its day, in pence. */
  results: ReadonlyMap<BookDisposal, { part: number; day: number }>;
  ty: TaxYear;
  basis: CgtBasis;
  /** Every sale, a gilt's among them: those count for nothing (`exempt`). */
  disposals: BookDisposal[];
  /** Sales that do not say what of or how many: their money is in `grossMinor`, and their gains are not known. */
  unreadSales: Transaction[];
  /** What the sales raised whose gains are in none of these figures, as they are not worked out and no platform's figure stands for them: the most those gains can be. 0 with none; null when that is not known either. */
  unknownMinor: number | null;
  /** What the sales that can be worked out come to, whether or not a platform's figure is counted for them. */
  read: { gainsMinor: number; lossesMinor: number };
  /** How many disposals, one for each share and day. */
  count: number;
  grossMinor: number;
  gains: { date: ISODate; minor: number }[];
  gainsMinor: number;
  lossesMinor: number;
  /** What those with a known gain cost, with the costs of buying and selling. */
  costsMinor: number;
  problems: CgtProblemView[];
  /** A platform's own figures that are counted: of accounts whose sales are not all worked out, or not here at all. */
  platform: Figure[];
  /** The disposals whose gains those stand for, in place of what is known of them. */
  standsFor: ReadonlySet<BookDisposal>;
}

function taxablePlatformFigure(store: Store, f: Figure): boolean {
  if (f.kind !== 'capital_gain' && f.kind !== 'capital_loss') return false;
  const account = figureAccount(store, f);
  return !(account && (ACCOUNT_TYPE_META[account.type].isa || ACCOUNT_TYPE_META[account.type].pension));
}

/** The capital gains and losses a platform's documents give for a year. */
export const platformGains = (store: Store, ty: TaxYear): Figure[] => {
  // Exclude sheltered accounts before comparing copies, and compare gains and losses separately.
  const taxable = { figures: store.figures.filter((f) => taxablePlatformFigure(store, f)), employments: store.employments };
  return [...figuresOnce(taxable, ty, 'capital_gain'), ...figuresOnce(taxable, ty, 'capital_loss')];
};

/** Those left out of them as copies of another, each said: Tax documents lists them, and nothing else here would. */
function skippedCopies(store: Store, ty: TaxYear): string[] {
  return (['capital_gain', 'capital_loss'] as const).flatMap((kind) => {
    const copies = repeats(store.figures.filter((f) => f.kind === kind && figureInYear(f, ty) && taxablePlatformFigure(store, f)), ty, store.employments);
    return [...copies.keys()].map((f) => {
      const end = f.periodEnd ?? f.date;
      const days = end && formatSpan(f.periodStart ?? end, end);
      return `A ${kind === 'capital_gain' ? 'gain' : 'loss'} of ${formatMoney(f.amount, { currency: f.currency })} (${[f.label, f.payer, days].filter(Boolean).join(', ')}) looks like a copy of another figure here, so it is not counted.`;
    });
  });
}

const soldOf = (store: Store, figures: readonly Figure[], kind: 'capital_gain' | 'capital_loss') => figures.reduce((s, f) => (f.kind === kind ? s + Math.abs(myFigureGbp(store, f)) : s), 0);

/**
 * A year's disposals, what they gained and lost, and what is not known of them, account by account: an account
 * whose sales are all worked out goes by them, whatever a platform says; one with a sale that is not goes by its
 * platform's own figures for the year, when it has any, and so does one whose sales are not here at all.
 */
export function cgtYear(store: Store, ty: TaxYear, now: ISODate = today()): CgtYear {
  const book = bookOf(store, now);
  const { trades } = book.read;
  const disposals = book.disposals.filter((x) => inYear(x.d.date, ty));
  const unreadSales = book.unread.filter((u) => u.sale && inYear(u.date, ty));
  const problems: CgtProblemView[] = disposals.flatMap(({ key, d }) => d.problems.map((p) => ({ ...p, key })));
  for (const m of book.missing) if ((m.days.from ?? '') <= ty.end && m.days.to >= ty.start) problems.push({ ...m.problem, key: m.key });
  for (const a of book.actions) if (inYear(a.date, ty)) problems.push({ ...a.problem, key: a.key });
  problems.push(...book.records.yearGaps(ty, now));
  const last = disposals.at(-1)?.d.date;
  if (disposals.length) {
    const keys = new Set(disposals.map((x) => x.key));
    for (const u of book.unapplied) if (keys.has(u.key)) problems.push({ ...u.problem, key: u.key });
    problems.push(...book.read.unmatched);
    problems.push(...unreadProblems(book.unread.filter((u) => !u.sale && u.date <= addDays(last!, THIRTY_DAYS)), 'purchase'));
  }

  // ── A platform's own figures, by the account they are of.
  const taxed = store.accounts.filter(isCgtAccount);
  const byAccount = new Map<string, Figure[]>();
  const loose: Figure[] = [];
  for (const f of platformGains(store, ty)) {
    const id = (figureAccount(store, f) ?? (taxed.length === 1 ? taxed[0] : undefined))?.id;
    if (id) (byAccount.get(id) ?? byAccount.set(id, []).get(id)!).push(f);
    else loose.push(f);
  }
  const amounts = (list: readonly Figure[]) => ({ gain: soldOf(store, list, 'capital_gain'), loss: soldOf(store, list, 'capital_loss') });
  const saying = (list: readonly Figure[]) => list.map((f) => `a ${f.kind === 'capital_gain' ? 'gain' : 'loss'} of ${formatMoney(f.amount, { currency: f.currency })}`).join(' and ');
  /** How much of a disposal was sold from accounts that pass, by its units: all of a share sold on one day is one disposal, wherever it was. */
  const portion = (x: BookDisposal, pass: (accountId: string | undefined) => boolean) => {
    const units = x.d.ids.reduce((s, id) => (pass(trades.get(id)?.accountId) ? s + toUnits(trades.get(id)?.units ?? 0) : s), 0n);
    return (minor: number) => (x.d.ids.every((id) => pass(trades.get(id)?.accountId)) ? minor : units ? partOf(minor, units, x.d.units) : 0);
  };
  const counted = new Map<string, Figure[]>();
  const platform: Figure[] = [];
  for (const [id, list] of byAccount) {
    const name = list[0]!.payer ?? store.account(id)?.name ?? 'A platform';
    const sold = disposals.filter((x) => x.accountIds.includes(id));
    const unread = unreadSales.some((u) => u.account.id === id);
    if (sold.length && !unread && sold.every((x) => x.d.gainMinor !== null)) {
      const own = sold.reduce((s, x) => s + portion(x, (a) => a === id)(x.d.gainMinor!), 0);
      const { gain, loss } = amounts(list);
      if (Math.abs(own - (gain - loss)) > PLATFORM_AGREES_MINOR) problems.push({ code: 'platform-differs', effect: 'check', text: `${name} gives ${saying(list)} for the year, and your trades there come to ${own < 0 ? 'a loss' : 'a gain'} of ${formatMoney(fromMinor(Math.abs(own)))}. Your trades are counted. ${PLATFORM_GAINS} If that is not why, a trade is missing or wrong.` });
      continue;
    }
    // Gains your trades show stand while the platform's own come to less: its figure leaves some of them out, and
    // the one that is counted decides whether HMRC must hear of the year.
    const known = sold.filter((x) => x.d.gainMinor !== null).reduce((s, x) => s + Math.max(0, portion(x, (a) => a === id)(x.d.gainMinor!)), 0);
    if (known > amounts(list).gain + PLATFORM_AGREES_MINOR) {
      problems.push({ code: 'platform-differs', effect: 'check', text: `${name} gives ${saying(list)} for the year, and the sales there that are worked out come to ${formatMoney(fromMinor(known))} of gains without the rest. The larger is counted, and the rest is not in it. ${PLATFORM_GAINS} If that is not why, the platform’s figure is not of the whole year, or a trade is wrong.` });
      continue;
    }
    counted.set(id, list);
    platform.push(...list);
    if (!sold.length && !unread && disposals.length) problems.push({ code: 'unread-trade', effect: 'check', text: `${name} gives ${saying(list)} for sales that are not among your trades. It is counted, and nothing here says what was sold.` });
  }
  if (loose.length && !disposals.length) platform.push(...loose);
  else if (loose.length) problems.push({ code: 'unread-trade', effect: 'check', text: `${loose[0]!.payer ?? loose[0]!.label} gives ${saying(loose)}, and nothing says which account it is of, so it is not counted: your trades there may be here already.` });
  problems.push(...unreadSales.flatMap((u) => (u.problem ? [{ ...u.problem, ...(u.key ? { key: u.key } : {}) }] : [])), ...unreadProblems(unreadSales.filter((u) => !u.problem), 'sale'));

  // ── Every sale's own gain, but for what those figures stand for.
  const standsFor = new Set(disposals.filter((x) => x.accountIds.length > 0 && x.accountIds.every((id) => counted.has(id))));
  const kept = disposals.filter((x) => !standsFor.has(x) && x.d.gainMinor !== null).map((x) => ({ x, of: portion(x, (a) => !a || !counted.has(a)) }));
  // TCGA 1992 s105: a sale with a cost of its own has separate working, but
  // all sales of the same share that day give one gain or one loss. Money paid
  // with nothing sold is a disposal of its own.
  const byDay = new Map<string, { date: ISODate; minor: number }>();
  const disposalKey = (x: BookDisposal) => `${x.key}|${x.d.date}${x.d.cash ? `|${x.d.ids[0]}` : ''}`;
  for (const { x, of } of kept) {
    const key = disposalKey(x);
    byDay.set(key, { date: x.d.date, minor: (byDay.get(key)?.minor ?? 0) + of(x.d.gainMinor!) });
  }
  const results = new Map(kept.map(({ x, of }) => [x, { part: of(x.d.gainMinor!), day: byDay.get(disposalKey(x))!.minor }]));
  const daily = [...byDay.values()];
  const readByDay = new Map<string, number>();
  for (const x of disposals) if (x.d.gainMinor !== null) readByDay.set(disposalKey(x), (readByDay.get(disposalKey(x)) ?? 0) + x.d.gainMinor);
  const read = [...readByDay.values()];
  const gains = daily.filter((g) => g.minor > 0);
  const theirs = amounts(platform);
  // What an account's sales raised, less its platform's gain and plus its loss, is what they cost.
  const theirGross = disposals.reduce((s, x) => s + portion(x, (a) => Boolean(a && counted.has(a)))(x.d.grossMinor ?? 0), 0) + mySumGbp(store, unreadSales.filter((u) => counted.has(u.account.id)).map((u) => u.t));
  const grossMinor = disposals.reduce((s, x) => s + (x.d.grossMinor ?? 0), 0) + mySumGbp(store, unreadSales.map((u) => u.t));
  const soldHere = amounts([...counted].flatMap(([id, list]) => (disposals.some((x) => x.accountIds.includes(id)) || unreadSales.some((u) => u.account.id === id) ? list : [])));
  return {
    ty,
    basis: !disposals.length ? (platform.length ? 'platform' : 'none') : !problems.length ? 'trades' : platform.length && standsFor.size === disposals.length ? 'platform' : 'part',
    disposals,
    unreadSales: unreadSales.map((u) => u.t),
    unknownMinor: unconverted(store, [], platform).length ? null : [...disposals.filter((x) => x.d.gainMinor === null && !standsFor.has(x)).map((x) => (x.d.problems.some((p) => p.code === 'rate-fallback' || p.code === 'rate-unverified') ? null : x.d.grossMinor)), mostGained(store, unreadSales.filter((u) => !counted.has(u.account.id)))].reduce<number | null>((s, x) => (s === null || x === null ? null : s + x), 0),
    // All of one share sold on one day is one disposal, a sale you gave with its own cost among them (TCGA 1992 s105(1)(a)).
    read: { gainsMinor: read.reduce((s, x) => s + Math.max(0, x), 0), lossesMinor: read.reduce((s, x) => s + Math.max(0, -x), 0) },
    count: new Set(disposals.filter((x) => !x.exempt).map(disposalKey)).size + new Set(unreadSales.map((u) => `${u.date}|${u.t.description.replace(/^.*·\s*/, '')}`)).size,
    grossMinor,
    gains: [...gains, ...(theirs.gain ? [{ date: ty.end, minor: theirs.gain }] : [])],
    gainsMinor: gains.reduce((s, g) => s + g.minor, 0) + theirs.gain,
    lossesMinor: daily.reduce((s, g) => s + Math.max(0, -g.minor), 0) + theirs.loss,
    costsMinor: kept.reduce((s, { x, of }) => s + of(x.d.costMinor! + x.d.feesMinor), 0) + (!disposals.length && platform.length && grossMinor ? grossMinor - theirs.gain + theirs.loss : theirGross ? theirGross - soldHere.gain + soldHere.loss : 0),
    problems: distinctBy(problems),
    platform,
    standsFor,
    results,
  };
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

/** How far apart what you said and what your records come to can be for rounding: each box is in whole pounds. */
const WHOLE_POUNDS = 300;

/** What a year's losses brought forward rest on. */
export interface CgtLossesBefore {
  /** The year, with only what is left whatever the sales not worked out before it come to. */
  year: CgtLossYear;
  /** What each year only your records show a loss in lost, whatever of it is used since: none for one with a sale not worked out. */
  made: ReadonlyMap<number, number>;
  /** What it would bring in if the years not known used none: more than `year` has only while one of them matters. */
  mostMinor: number;
  /** Earlier years with a sale whose gain is not known, and losses it could have used. */
  unknown: string[];
  /** Earlier years whose gains are known but still to check, and losses they could have used. */
  unsure: string[];
  /** Earlier years of which you said other than their own sales come to, in words. */
  apart: { label: string; text: string }[];
}

/** Your sales of crypto in a year, by the day each was made: what they raised can be nothing, or not said. Their gains are not worked out here. */
export const cryptoSales = (store: Store, ty: TaxYear): UnreadRow[] =>
  store.accounts
    .filter((a) => a.type === 'crypto' && !a.companyId)
    .flatMap((account) => store.transactions(account.id).filter((t) => (t.category === 'trade' && t.amount > 0) || tradeOf(t)?.side === 'sell').map((t) => ({ t, account, date: madeOn(t), sale: true })))
    .filter((x) => inYear(x.date, ty));

/**
 * Sold in a year, and in none of its figures here: crypto no platform's figure is counted for, and what you said on
 * its return that you sold besides. They share the exempt amount and the losses with the rest. `mostMinor` is what they
 * raised, and so the most they can have gained: null when that is not known.
 */
export function soldApart(store: Store, y: CgtYear): { problems: CgtProblemView[]; mostMinor: number | null } {
  const counted = new Set(y.platform.map((f) => figureAccount(store, f)?.id));
  const coins = cryptoSales(store, y.ty).filter((x) => !counted.has(x.account.id));
  const other = store.taxReturn(y.ty.label)?.entries['q:capital-gains']?.value === true;
  const apart = (text: string): CgtProblemView => ({ code: 'unread-trade', effect: 'unknown', text: `${text} They share the exempt amount and any losses with the gains here.` });
  return {
    problems: [
      ...(coins.length ? [apart(`You sold crypto in ${y.ty.label} on ${[...new Set(coins.map((x) => x.account.name))].join(' and ')}, and the gains on it are not worked out here.`)] : []),
      ...(other ? [apart(`You said on your ${y.ty.label} return that you sold things that are not in your records, so their gains are not here.`)] : []),
    ],
    mostMinor: other ? null : mostGained(store, coins),
  };
}

/**
 * The losses each year brings and leaves, from trades, statements, returns and the losses you gave. Every year
 * from the first is looked at, one with no sale that can be read among them. What a sale not worked out gained is
 * not known, but it is no more than it raised: so what it can have used is, and that is never taken to be left
 * (docs/FORMULAS.md §24).
 */
export function cgtLosses(store: Store, ty: TaxYear, now: ISODate = today()): CgtLossesBefore {
  const stated = store.cgtAdjustments.flatMap((a) => (a.kind === 'prior_loss' ? [{ startYear: parseTaxYear(a.taxYear)!.startYear, minor: toMinor(a.amountGbp) }] : []));
  const starts = [ty.startYear, ...stated.map((s) => s.startYear), ...bookOf(store, now).disposals.map((x) => taxYearOf(x.d.date).startYear)];
  // A return or a statement alone can use up an earlier loss, or leave a new one.
  for (const { taxYear, entries } of store.returns) {
    const year = parseTaxYear(taxYear);
    if (year && ['26', '27', '45', '47'].some((b) => typeof entries[`SA108:${b}`]?.value === 'number')) starts.push(year.startYear);
  }
  for (const f of store.figures) {
    if (!taxablePlatformFigure(store, f)) continue;
    const date = f.periodEnd ?? f.date;
    const year = f.taxYear ? parseTaxYear(f.taxYear) : date && taxYearOf(date);
    if (year) starts.push(year.startYear);
  }
  const first = Math.min(...starts);
  const years = Array.from({ length: ty.startYear - first + 1 }, (_, i) => {
    const y = cgtYear(store, makeTaxYear(first + i), now);
    const entries = store.taxReturn(y.ty.label)?.entries ?? {};
    // A nil you confirmed is none, whatever the records come to; and a minus, from before the boxes refused one, is no amount.
    const given = (key: string) => (entries[key] === undefined ? undefined : typeof entries[key].value === 'number' ? Math.max(0, toMinor(entries[key].value)) : 0);
    const [gains, losses] = [given('SA108:26'), given('SA108:27')];
    const past = y.ty.startYear < ty.startYear;
    const besides = soldApart(store, y);
    // With a sale not worked out, or that may not be here, or only a platform's figure, what you say of the year may be right and
    // the records not: yours is counted, to check.
    const mixed = y.unknownMinor !== 0 || y.platform.length > 0 || y.problems.length > 0 || besides.problems.length > 0;
    // But its gains are before any loss, so they are never less than those of its sales that can be read, whatever else was sold.
    const [yours, here, read] = [(gains ?? y.gainsMinor) - (losses ?? y.lossesMinor), y.gainsMinor - y.lossesMinor, y.read.gainsMinor - y.read.lossesMinor];
    const short = gains !== undefined && gains < y.read.gainsMinor - WHOLE_POUNDS && yours < read - WHOLE_POUNDS;
    // With no sale of the year here, the records do not show it to be wrong; but a loss it says there was is still none of theirs.
    const none = !y.count && !y.platform.length;
    const less = short || ((gains !== undefined || losses !== undefined) && yours < Math.max(here, read) - WHOLE_POUNDS && !(none && stated.some((x) => x.startYear === y.ty.startYear)));
    const wrong = short || (less && !mixed && !none);
    const netMinor = wrong ? Math.max(here, read) : yours;
    const exemptAmountMinor = toMinor(cgtRules(y.ty).annualExemptAmount);
    // What you say was left at its end (box 47) is that, unless its own sales say otherwise (below). What it used (box 45) is
    // half of it: the loss it made can still be in doubt. Nor is there a question of a year you gave a loss for: one that lost
    // used none from before. But one whose own sales come to a gain, or to less of a loss, is not what you said of it.
    const [usedMinor, saidMinor] = past ? [given('SA108:45'), given('SA108:47')] : [];
    const gave = stated.find((x) => x.startYear === y.ty.startYear)?.minor;
    const lost = gave !== undefined;
    // Both its gains and its losses, as on its return, settle its shares. What is sold apart goes in other boxes.
    const own = gains !== undefined && losses !== undefined && !wrong ? 0 : y.unknownMinor;
    const apart = besides.mostMinor;
    const moreMinor = !past || lost ? 0 : own === null || apart === null ? null : own + apart;
    const sold = y.count > 0 || y.platform.length > 0 || gains !== undefined || losses !== undefined;
    const open = (gains === undefined || losses === undefined) && (y.problems.some((p) => p.effect === 'check') || y.platform.length > 0);
    return {
      startYear: y.ty.startYear,
      label: y.ty.label,
      netMinor,
      exemptAmountMinor,
      usedMinor,
      saidMinor,
      leftMinor: undefined as number | undefined,
      sold,
      /** What you said its gains and losses come to, when its known sales come to more. */
      less: past && less ? { yours: [gains ?? y.gainsMinor, losses ?? y.lossesMinor] as const, here: here >= read ? ([y.gainsMinor, y.lossesMinor] as const) : ([y.read.gainsMinor, y.read.lossesMinor] as const), wrong, none } : undefined,
      mixed,
      /** A loss you gave that its own sales do not come to: all of them known, or those that are with a gain over the exempt amount. */
      against: past && gave !== undefined && sold && (netMinor > exemptAmountMinor || (own === 0 && apart === 0 && (netMinor > 0 || (!y.problems.some((p) => p.effect === 'check') && gave > WHOLE_POUNDS - netMinor)))) ? gave : undefined,
      /** The most its sales not worked out can add to its gains: null when there is no saying. */
      moreMinor,
      // What is not known is in `moreMinor`. This is of what is known, and may be wrong.
      check: past && usedMinor === undefined && !lost && open,
    };
  });
  const before = stated.filter((s) => s.startYear < ty.startYear);
  const carried = (netOf: (y: (typeof years)[number]) => number) => carryLosses(years.map((y) => ({ ...y, netMinor: netOf(y) })), before);
  // Sales not worked out can have used as much as all they raised would, or none: only what both leave is counted.
  const open = (y: (typeof years)[number]) => y.moreMinor !== 0;
  const leastOf = (y: (typeof years)[number]) => (y.moreMinor === null ? Number.MAX_SAFE_INTEGER : y.netMinor + y.moreMinor);
  const mostOf = (y: (typeof years)[number]) => (open(y) ? Math.min(0, y.netMinor) : y.netMinor);
  // What you say of a year is held against what its sales, and those of the years before it, can have left, the earliest first.
  // At the most, that is with sales not worked out come to nothing: that one lost is a loss of the year, for you to give as one. At
  // the least, with all they raised a gain. Beyond either it is to check, and the lower of the two is counted.
  const apartFrom: { label: string; text: string }[] = [];
  const gbp = (minor: number) => formatMoney(fromMinor(minor));
  const between = (low: number, high: number) => (low === high ? gbp(low) : `between ${gbp(low)} and ${gbp(high)}`);
  const ways = [(y: (typeof years)[number]) => y.netMinor, leastOf];
  const range = (of: (x: CgtLossYear) => number, y: (typeof years)[number]) => ways.map((way) => of(carried(way).find((x) => x.startYear === y.startYear)!)).sort((a, b) => a - b) as [number, number];
  /** Whether any year since the last you said was left is mixed: then yours is counted, and not the one that taxes more. */
  let mixed = false;
  const counted = (cautious: string) => (mixed ? 'What you said is counted here, as not all of those years can be worked out' : `${cautious} is counted here`);
  for (const [i, y] of years.entries()) {
    mixed ||= y.mixed || Boolean(y.less?.none);
    // Before any sale or loss is here, a loss is yours to say.
    const heard = years.slice(0, i).some((x) => x.sold || x.saidMinor !== undefined || x.moreMinor !== 0 || stated.some((l) => l.startYear === x.startYear));
    if (y.less && (heard || !y.less.none)) apartFrom.push({ label: y.label, text: `You said ${y.label} had gains of ${gbp(y.less.yours[0])} and losses of ${gbp(y.less.yours[1])}, and your records come to ${gbp(y.less.here[0])} and ${gbp(y.less.here[1])}. ${y.less.wrong ? 'Your records are counted here, as gains are given before any losses (box 26)' : counted('')}. Check its sales, or change what you said.` });
    if (y.usedMinor !== undefined) {
      const said = y.usedMinor;
      y.usedMinor = undefined;
      const [low, high] = range((x) => x.usedMinor, y);
      const under = said < low - WHOLE_POUNDS;
      if (under || said > high + WHOLE_POUNDS) apartFrom.push({ label: y.label, text: `You said ${y.label} used ${gbp(said)} of earlier losses, and your records come to ${between(low, high)}. ${counted('The higher')}. Check its sales and the losses before it, or change what you said.` });
      y.usedMinor = under && !mixed ? high : said;
    }
    if (y.saidMinor === undefined) continue;
    const [low, high] = range((x) => lossTotal(x.carriedForward), y);
    // A loss only your records show may never have been told to HMRC, and is then not left.
    const [told] = range((x) => lossTotal(x.carriedForward.filter((l) => l.basis === 'stated')), y);
    // From before the records begin, with no sale or loss in them yet, all of it is yours to say.
    const unheard = !y.sold && !heard;
    const over = y.saidMinor > high + WHOLE_POUNDS && !unheard;
    if (over || y.saidMinor < told - WHOLE_POUNDS) apartFrom.push({ label: y.label, text: `You said ${gbp(y.saidMinor)} was left in losses at the end of ${y.label}, and your records come to ${between(low, high)}. ${counted('The lower')}. Check its sales and the losses before it${over ? ', add any loss of its own' : ''}, or change what you said.` });
    y.leftMinor = over && !mixed ? Math.min(y.saidMinor, low) : y.saidMinor;
    y.moreMinor = 0;
    y.check = false;
    mixed = false;
  }
  for (const y of years) if (y.against !== undefined) apartFrom.push({ label: y.label, text: `You gave a loss of ${gbp(y.against)} for ${y.label}, and your records come to ${y.netMinor >= 0 ? `a gain of ${gbp(y.netMinor)}` : `a loss of ${gbp(-y.netMinor)}`}. What you gave is counted. Check that year’s sales, or change the loss.` });
  const least = carried(leastOf);
  const most = carried(mostOf);
  const idle = carried((y) => (open(y) || y.check ? Math.min(0, y.netMinor) : y.netMinor));
  const bringing = (list: readonly CgtLossYear[]) => lossTotal(list.find((y) => y.startYear === ty.startYear)!.broughtForward);
  const mostMinor = bringing(most);
  // One matters only when there was a loss for it to use, or it made one you have not given, and some could still be left.
  const touched = (y: (typeof years)[number]) => {
    const it = idle.find((x) => x.startYear === y.startYear)!;
    return lossTotal(it.broughtForward) > 0 || it.carriedForward.some((l) => l.startYear === y.startYear && l.basis === 'worked-out');
  };
  // What was left at a year's end stands for all before it.
  const since = Math.max(-Infinity, ...years.filter((y) => y.leftMinor !== undefined).map((y) => y.startYear));
  const unknown = mostMinor > bringing(least) ? years.filter((y) => open(y) && touched(y) && y.startYear > since).map((y) => y.label) : [];
  const some = bringing(idle) > 0;
  // With no loss of any year, and none that you said there was, what a year's gains were changes nothing.
  const any = before.length > 0 || years.some((y) => y.saidMinor !== undefined || y.netMinor < 0 || (y.less && y.less.yours[0] < y.less.yours[1]));
  return {
    year: least.find((y) => y.startYear === ty.startYear)!,
    made: new Map(least.flatMap((y) => y.carriedForward.flatMap((l) => (l.startYear === y.startYear && l.basis === 'worked-out' && years.some((x) => x.startYear === y.startYear && !open(x)) ? [[y.startYear, l.minor] as const] : [])))),
    mostMinor,
    unknown,
    unsure: some ? years.filter((y) => y.check && !unknown.includes(y.label) && touched(y) && y.startYear > since).map((y) => y.label) : [],
    apart: apartFrom.filter((x) => some || (any && x.text.startsWith('You said '))),
  };
}

export interface CgtLossBoxes {
  /** What is left whatever the years not known come to. */
  broughtForwardMinor: number;
  usedMinor: number;
  carriedMinor: number;
  /** The most that can be used, whatever the years not known come to. */
  mostUsedMinor: number;
  /** The most there can be to bring in. */
  mostMinor: number;
  /** Whether they are the same whatever those years come to: one that is not is never a figure for the return. */
  usedKnown: boolean;
  carriedKnown: boolean;
  /** The earlier years to settle, of which you can say what was left at the end. */
  years: string[];
  check?: string;
  sources: ReturnTrace[];
}

/**
 * Losses brought forward and used, and left to carry forward (SA108 boxes 45 and 47), for a year's gains and
 * losses as its return has them; and what is to check of them.
 */
export function cgtLossBoxes(store: Store, ty: TaxYear, gainsMinor: number, lossesMinor: number, now: ISODate = today()): CgtLossBoxes {
  const { year, made, mostMinor, unknown, unsure, apart } = cgtLosses(store, ty, now);
  const available = lossTotal(year.broughtForward);
  const net = gainsMinor - lossesMinor;
  const usable = (minor: number) => lossesUsable(net, toMinor(cgtRules(ty).annualExemptAmount), minor);
  const usedMinor = usable(available);
  const only = year.broughtForward.filter((l) => l.basis === 'worked-out');
  const gbp = (minor: number) => formatMoney(fromMinor(minor));
  const check = [
    ...(unknown.length ? [`${gbp(mostMinor)} of earlier years’ losses may be left, but the gains or losses of ${unknown.join(' and ')} are not all worked out, so how much of them went then is not known. ${available ? `Only ${gbp(available)} is counted here` : 'None is counted here'}. Settle ${unknown.length === 1 ? 'that year’s' : 'those years’'} sales, or say how much in losses was left at ${unknown.length === 1 ? 'its end' : 'the end of each'} (SA108 box 47).`] : []),
    ...(only.length ? [`${only.map((l) => `${gbp(l.minor)} of losses in ${makeTaxYear(l.startYear).label}`).join(' and ')} are from your records alone. A loss counts only once HMRC has been told of it, within 4 years of the end of its tax year (TCGA 1992 s16(2A)): if you did, add what you told it of: all that year lost, and not only what is left${only.every((l) => made.has(l.startYear)) ? ` (${only.map((l) => `${gbp(made.get(l.startYear)!)} in ${makeTaxYear(l.startYear).label}`).join(' and ')} by your records)` : ''}.`] : []),
    ...apart.map((x) => x.text),
    ...(unsure.length ? [`The gains of ${unsure.join(' and ')} are still to check, so more or less of the losses before may be left.`] : []),
  ].join(' ');
  return {
    broughtForwardMinor: available,
    usedMinor,
    carriedMinor: available - usedMinor + Math.max(0, -net),
    mostUsedMinor: usable(mostMinor),
    mostMinor,
    usedKnown: usable(mostMinor) === usedMinor,
    carriedKnown: mostMinor === available,
    years: [...new Set([...unknown, ...unsure, ...apart.map((x) => x.label)])].sort(),
    ...(check ? { check } : {}),
    sources: year.broughtForward.map((l) => ({ label: `${makeTaxYear(l.startYear).label}: ${l.basis === 'stated' ? 'the loss you gave' : 'from your records'}`, amount: fromMinor(l.minor) })),
  };
}

// ─── For the API and the return ──────────────────────────────────────────────────────────────────

const pounds = (minor: number | null): number | null => (minor === null ? null : fromMinor(minor));

function disposalView(store: Store, x: BookDisposal, now: ISODate): CgtDisposalView {
  const { trades, shares } = bookOf(store, now).read;
  const { key, d } = x;
  const views = (ids: readonly string[]) => ids.flatMap((id) => trades.get(id) ?? []);
  const sales = views(d.ids);
  // While what it cost is not known, no part of it says a cost: one from the pool holds only what is known of that.
  const cost = (minor: number | null) => (d.costMinor === null ? null : pounds(minor));
  return {
    id: `${key}:${d.date}${x.stated || d.cash ? `:${d.ids[0]}` : ''}`,
    key,
    name: shares.name(key),
    ...(ISIN.test(key) ? { isin: key } : {}),
    date: d.date,
    units: fromUnits(d.units),
    grossProceeds: pounds(d.grossMinor),
    disposalCosts: sales.some((t) => t.fees === null || t.stampDuty === null) ? null : fromMinor(d.feesMinor),
    allowableCost: pounds(d.costMinor),
    gain: pounds(d.gainMinor),
    legs: d.legs.map((l): CgtLegView => ({
      rule: x.stated ? 'stated' : l.rule,
      units: fromUnits(l.units),
      proceeds: pounds(l.proceedsMinor),
      allowableCost: cost(l.costMinor),
      gain: l.proceedsMinor === null || l.costMinor === null || d.gainMinor === null ? null : fromMinor(l.proceedsMinor - l.costMinor),
      ...(l.acquired ? { acquiredOn: l.acquired.date, acquiredUnits: fromUnits(l.acquired.units), trades: views(l.acquired.ids) } : {}),
      ...(l.pool ? { pool: { units: fromUnits(l.pool.units), allowableCost: cost(l.pool.costMinor) } } : {}),
    })),
    missingCostUnits: fromUnits(d.missingUnits),
    incomplete: d.gainMinor === null,
    problems: d.problems.map((p) => ({ ...p, key })),
    sales,
    ...(d.cash ? { cash: d.cash } : {}),
  };
}

const RULE_WORDS: Record<CgtLegView['rule'], string> = { 'same-day': 'bought the same day', 'thirty-day': 'bought in the 30 days after', 'section-104': 'from the pool', stated: 'at the cost you gave' };

/** A year's disposals as a box's working: each with the shares it was matched with, and the figure of it the box adds up. */
export function disposalTraces(store: Store, year: CgtYear, amount: (d: CgtDisposalView, result: { part: number; day: number } | undefined) => number | null, now: ISODate = today(), opts: { gains?: boolean } = {}): ReturnTrace[] {
  return year.disposals.flatMap((x) => {
    if (x.exempt) return [];
    const v = disposalView(store, x, now);
    // A platform's figure stands for it: its own gain is in the working, and not in the box.
    const a = opts.gains && year.standsFor.has(x) ? null : amount(v, year.results.get(x));
    if (a === 0) return [];
    const how = v.legs.map((l) => `${l.units} ${RULE_WORDS[l.rule]}`).join(', ');
    const sale = v.sales.find((s) => s.accountId);
    return [{ label: v.cash ? `${v.name}: ${v.cash === 'return' ? 'capital paid back' : 'money paid in a takeover'}` : `${v.name}: ${v.units} sold${how ? ` (${how})` : ''}`, date: v.date, ...(a === null ? {} : { amount: a }), ...(sale ? { ref: { type: 'transaction' as const, id: sale.id, accountId: sale.accountId! } } : {}), disposal: v }];
  });
}

/** What says that a sale may be missing: from every box, the number of them too. */
export const MISSING_SALE_PROBLEMS: ReadonlySet<CgtProblemCode> = new Set(['missing-disposal', 'possible-move', 'not-covered']);
/** What leaves in doubt what the sales raised, and not only what they cost. */
export const PROCEEDS_PROBLEMS: ReadonlySet<CgtProblemCode> = new Set(['missing-rate', 'rate-fallback', 'price-gap', ...MISSING_SALE_PROBLEMS]);

/** What a platform's own gains leave out. */
export const PLATFORM_GAINS = 'A platform works out gains on its own account only: shares of the same company held elsewhere, and the 30-day rule, change them.';

const lossViews = (list: readonly CgtLoss[]): CgtLossView[] => list.map((l) => ({ taxYear: makeTaxYear(l.startYear).label, amount: fromMinor(l.minor), basis: l.basis }));

/** What is left of the basic rate band for gains, and what that rests on: the caller knows your income, this does not. */
export interface CgtIncome {
  basicBandLeft: number;
  basis: NonNullable<CgtResponse['tax']>['basis'];
}

/** The whole working of a tax year (GET /cgt/:taxYear). */
export function cgtView(store: Store, ty: TaxYear, income: CgtIncome, now: ISODate = today()): CgtResponse & { exempt: CgtExemptSale[] } {
  const year = cgtYear(store, ty, now);
  const book = bookOf(store, now);
  const rules = cgtRules(ty);
  const { year: carried } = cgtLosses(store, ty, now);
  const boxes45 = cgtLossBoxes(store, ty, year.gainsMinor, year.lossesMinor, now);
  const tax = cgtYearTax({ ty, gains: year.gains, lossesMinor: year.lossesMinor, broughtForwardMinor: boxes45.broughtForwardMinor, basicBandLeftMinor: toMinor(income.basicBandLeft) });
  // With no trade of the year to work from, its figures are a platform's, and always to check.
  const problems: CgtProblemView[] = year.basis === 'platform' && !year.problems.length ? [{ code: 'unread-trade', effect: 'check', text: PLATFORM_GAINS }] : distinctBy([...year.problems, ...book.read.unmatched, ...soldApart(store, year).problems]);
  const check = problems.map((p) => p.text).join(' ') || undefined;
  const box = (no: string, label: string, minor: number | null, note?: string) => ({ box: no, label, value: pounds(minor), ...(note ? { check: note } : {}) });
  const left = store.taxReturn(ty.label)?.entries['SA108:47'];
  // This year's own doubts reach what it uses of earlier losses, once there are any.
  const lossCheck = [boxes45.check, boxes45.broughtForwardMinor ? check : undefined].filter(Boolean).join(' ') || undefined;
  const proceeds = problems.filter((p) => PROCEEDS_PROBLEMS.has(p.code) || (p.code === 'corporate-action' && year.unreadSales.length)).map((p) => p.text).join(' ') || undefined;
  const counting = problems.filter((p) => MISSING_SALE_PROBLEMS.has(p.code) || ((p.code === 'unread-trade' || p.code === 'corporate-action') && year.unreadSales.length)).map((p) => p.text).join(' ') || undefined;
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
    losses: { broughtForward: lossViews(carried.broughtForward), carriedForward: lossViews(carried.carriedForward), ...(boxes45.check ? { check: boxes45.check } : {}), ...(boxes45.years.length ? { years: boxes45.years } : {}) },
    ...(left ? { lossesLeftGiven: typeof left.value === 'number' ? left.value : 0 } : {}),
    reporting: { gainsOverExemptAmount: year.gainsMinor > toMinor(rules.annualExemptAmount), proceedsOverLimit: year.grossMinor + mySumGbp(store, cryptoSales(store, ty).flatMap((x) => (x.t.amount > 0 ? [x.t] : []))) > toMinor(rules.reportingProceeds) },
    boxes: [
      { box: '23', label: 'Number of disposals', value: year.count, ...(counting ? { check: counting } : {}) },
      box('24', 'Disposal proceeds', year.grossMinor, proceeds),
      box('25', 'Allowable costs (including purchase price)', year.costsMinor, check),
      box('26', 'Gains in the year, before losses', year.gainsMinor, check),
      box('27', 'Losses in the year', year.lossesMinor, check),
      box('45', 'Losses brought forward and used in-year', boxes45.usedKnown ? boxes45.usedMinor : null, lossCheck),
      box('47', 'Losses available to be carried forward', boxes45.carriedKnown ? boxes45.carriedMinor : null, lossCheck ?? (boxes45.carriedMinor ? check : undefined)),
      ...(tax.adjustmentMinor ? [box('51', 'Adjustments to Capital Gains Tax', tax.adjustmentMinor, check)] : []),
    ],
    disposals: year.disposals.filter((x) => !x.exempt).map((x) => disposalView(store, x, now)),
    exempt: year.disposals.flatMap((x) => (x.exempt ? [{ key: x.key, name: x.exempt.name, date: x.d.date, units: x.exempt.units === null ? null : fromUnits(x.exempt.units), proceeds: pounds(x.exempt.grossMinor) }] : [])),
    pools: poolViews(book),
    corporateActions: actionViews(store, book, ty),
    problems,
    skippedCopies: skippedCopies(store, ty),
    headroom: headroom(store, now),
  };
}

/** The other share of a takeover or a demerger that changed a pool. */
function otherShare(book: Book, key: string, id: string | undefined): { other?: string } {
  const e = book.read.reorganisations.find((x) => x.id === id);
  return e ? { other: book.read.shares.name(e.from === key ? e.to : e.from) } : {};
}

/** What other than trades changed the pools in a year, each with the pools before and after it, and how it was worked out. */
function actionViews(store: Store, book: Book, ty: TaxYear): CgtActionView[] {
  const { shares, reorganisations, onRows, histories } = book.read;
  const named = (key: string) => ({ key, name: shares.name(key), ...(ISIN.test(key) ? { isin: key } : {}) });
  type Change = CgtMatching['pool']['changes'][number];
  const poolOf = (key: string, is: (c: Change) => boolean): CgtActionView['pools'] =>
    (book.matched.get(key)?.pool.changes ?? []).filter(is).map((c) => ({
      ...named(key),
      unitsBefore: fromUnits(c.after.units - c.units),
      unitsAfter: fromUnits(c.after.units),
      costBefore: c.after.costMinor === null || c.costMinor === null ? null : fromMinor(c.after.costMinor - c.costMinor),
      costAfter: pounds(c.after.costMinor),
    }));
  const problemsOf = (key: string, list: readonly CgtProblem[]) => distinctBy(list.map((p) => ({ ...p, key })));
  const out: CgtActionView[] = [];
  for (const [key, m] of book.matched) {
    for (const c of m.pool.changes) {
      if (c.kind !== 'split' || !inYear(c.date, ty)) continue;
      const mine = store.cgtAdjustments.find((a) => a.kind === 'stock_split' && a.date === c.date && shares.ofRecord(a).key === key);
      const s = histories.get(key)!.splits.find((x) => x.date === c.date)!;
      const ratio = splitRatio(fromUnits(s.from), fromUnits(s.to)) ?? { to: fromUnits(s.to), from: fromUnits(s.from) };
      out.push({ id: mine?.id ?? `${key}:split:${c.date}`, kind: 'stock_split', date: c.date, from: mine ? 'yours' : 'statement', ...named(key), pools: poolOf(key, (x) => x === c), ratio, problems: [] });
    }
  }
  for (const a of store.cgtAdjustments) {
    if (a.kind === 'prior_loss' || a.kind === 'opening_pool' || !inYear(a.date, ty)) continue;
    const { key } = shares.ofRecord(a);
    const m = book.matched.get(key);
    if (!m) continue;
    const base = { id: a.id, date: a.date, from: 'yours' as const, ...named(key) };
    const id = onRows.get(a.id) ?? a.id;
    const its = (c: Change) => c.ids?.includes(id) ?? false;
    const paid = m.cash.find((x) => x.id === a.id);
    const disposal = book.disposals.find((x) => x.d.cash && x.d.ids[0] === a.id)?.d;
    const cash = (amount: number) => (paid ? { cash: { amount, treatment: paid.treatment, cost: pounds(paid.costMinor), gain: disposal ? pounds(disposal.gainMinor) : 0 } } : {});
    if (a.kind === 'return_of_capital' || a.kind === 'equalisation') out.push({ ...base, kind: a.kind, pools: poolOf(key, its), ...cash(a.amountGbp), problems: problemsOf(key, [...(disposal?.problems ?? []), ...(paid ? [] : book.unapplied.filter((u) => u.id === a.id).map((u) => u.problem))]) });
    else if (a.kind === 'share_exchange' || a.kind === 'demerger') {
      const e = reorganisations.find((x) => x.id === a.id);
      const went = m.carried.find((x) => x.id === a.id);
      if (!e || !went) continue;
      out.push({ ...base, kind: a.kind, pools: [...poolOf(key, its), ...poolOf(e.to, its)], units: a.units, ...(a.kind === 'share_exchange' && a.cashGbp ? cash(a.cashGbp) : {}), costCarried: pounds(went.costMinor), problems: problemsOf(key, went.problems) });
    } else if (a.kind === 'spouse_transfer_in') out.push({ ...base, kind: a.kind, pools: poolOf(key, its), units: a.units, costCarried: a.allowableCostGbp, problems: [] });
    else if (a.kind === 'spouse_transfer_out') {
      const t = m.transfers.find((x) => x.ids.includes(id));
      out.push({ ...base, kind: a.kind, pools: poolOf(key, its), units: a.units, costCarried: t && t.costMinor !== null ? fromMinor(partOf(t.costMinor, toUnits(a.units), t.units)) : null, problems: problemsOf(key, t?.problems ?? []) });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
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
      changes: pool.changes.map((c) => ({ date: c.date, kind: c.kind, units: fromUnits(c.units), cost: pounds(c.costMinor), unitsAfter: fromUnits(c.after.units), costAfter: pounds(c.after.costMinor), ...(c.ids ? { trades: c.ids.flatMap((id) => trades.get(id) ?? []) } : {}), ...otherShare(book, key, c.ids?.[0]) })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The shares your trades, your taxable accounts' holdings and your own records know, to name in a record: one sold
 * with no purchase among them, which is in no pool. Not a code of two shares, which a record cannot say which of.
 */
export function cgtHoldings(store: Store, now: ISODate = today()): { key: string; name: string; isin?: string }[] {
  const { shares, histories } = bookOf(store, now).read;
  return [...new Set([...shares.all(), ...histories.keys()])]
    .map((key) => cgtShare(store, { instrumentKey: key }, now))
    .filter((s) => s.known && !s.problem)
    .map(({ key, name, isin }) => ({ key, name, ...(isin ? { isin } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The share a record of yours names, among those your trades, holdings and other records have. */
export function cgtShare(store: Store, a: { instrumentKey: string; isin?: string | undefined; name?: string | undefined }, now: ISODate = today()): { key: string; known: boolean; name: string; isin?: string; problem?: string } {
  const { shares, histories, reorganisations } = bookOf(store, now).read;
  const { key, known, problem } = shares.ofRecord(a);
  const h = histories.get(key);
  // An instrument you keep and never held is named, and not known: nothing here is of it.
  return { key, known: known || Boolean(h?.openings.length || h?.sales.length || h?.purchases.length || reorganisations.some((e) => e.to === key)), name: shares.name(key), ...(ISIN.test(key) ? { isin: key } : {}), ...(problem ? { problem: problem.text } : {}) };
}

/** Why a gilt you hold is in no figure. */
const GILT_HELD = 'It is a gilt, and gains and losses on gilts are exempt from Capital Gains Tax (TCGA 1992 s115(1)(a)): selling it uses none of the exempt amount.';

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
    // As the account itself is valued (prices.ts, `forwardValue`): a series well off what a unit was worth in the
    // last holdings is another share class's, so only how it moved is used; one that jumped since is not used.
    const held = [...found].sort((a, b) => b.date.localeCompare(a.date))[0];
    const own = held ? held.pounds / 100 / fromUnits(held.per) : undefined;
    const then = held ? prices.quote(instrument.id, held.date) : undefined;
    const published = held && then && diffDays(then.date, held.date) <= PRICE_RULES.startSlackDays ? then.price : undefined;
    const scale = own && published && Math.abs(own / published - 1) > PRICE_RULES.standInFrom ? own / published : 1;
    const broken = held && own ? brokenFrom(prices.after(instrument.id, held.date), own / scale) : undefined;
    // A price has more places than a penny: of ten thousand units, so none is lost.
    if (span.from <= now && !(broken && broken <= date)) found.push({ pounds: toMinor(prices.on(instrument.id, date)! * scale * 10_000), per: toUnits(10_000), date, from: 'prices' });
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
  // A sale in the last 30 days may yet change, and records of a year not over reach only so far: both are said beside
  // what is left. A gain that is not known, or rests on something wrong, says nothing of it.
  const soFar = year.problems.filter((p) => p.code === 'window-open' || p.code === 'not-covered');
  const known = !year.unreadSales.length && !year.platform.length && soFar.length === year.problems.length;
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
      left.push({ key, name: shares.name(key), reason: book.isGilt(key) ? GILT_HELD : 'What it cost is not known: none of your trades are of it. Import the statements it was bought on, or add it as an opening holding.' });
    }
  }
  return { taxYear: ty.label, notAdvice: CGT_NOT_ADVICE, netGains: pounds(netMinor), remaining: pounds(remaining), ...(known && soFar.length ? { check: soFar.map((p) => p.text).join(' ') } : {}), holdings: holdings.sort((a, b) => a.name.localeCompare(b.name)), left };
}
