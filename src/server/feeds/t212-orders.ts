// Trading 212's filled orders as an import that waits for your review (docs/ARCHITECTURE.md, "Live
// feeds"). Nothing here writes to data/: the orders not recorded yet become one CSV file in the layout
// of Trading 212's own export, with each order whole beside its columns, and that goes through the same
// pipeline as a file you upload (ingest/service.ts). What you commit is read as any trade is (`tradeOf`).
//
//   OrdersBook      the orders read so far, in the work area (feeds/trading-212/orders.json): all of them
//                   once, then only what is new.
//   syncOrders      which are not recorded, nor waiting in another import, and the import made of them.
//   parseOrdersCsv  that file read back, for the import and whenever it is read again.
//
// Trading 212 documents neither the sign of a sale's units nor which way round its exchange rate is. The
// side it names says which way the units went, and `tradeOf` finds the rate that makes them come to the
// money. A row where nothing does is marked for you to check, never put right by a guess.

import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import Papa from 'papaparse';
import { diffDays, formatDate, ukDateTimeOfUtc } from '../../shared/dates';
import { API_ORDER_ATTRIBUTE, exchangeTicker, isApiOrder, isPartFilled, orderNumberOf, OTHER_ORDERS_ATTRIBUTE, PART_FILLED_ATTRIBUTE, type FeedOrdersSyncResponse } from '../../shared/feeds';
import { formatMoney, roundMoney, toMinor } from '../../shared/money';
import type { DraftTransaction, ExtractedTransaction, Extraction, ImportRecord, Trade, Transaction } from '../../shared/schema';
import { tradeOf } from '../../shared/trades';
import { atomicWrite, nowISO } from '../fsutil';
import { findProfile, normHeader, parseWithProfile, readCsvRows } from '../ingest/csv';
import { tradePartOf } from '../ingest/dedup';
import { matchTrades, type TradePart } from '../ingest/split-trades';
import { FeedError, type FeedOrder, type FeedOrderLeftOut, type FeedOrdersRead, type FeedReadContext } from './driver';
import type { ImportSummary } from '../store';
import { ORDERS_PATH, readHistoricalOrder, type T212HistoricalOrder } from './trading212';

/** `t212-orders-1` had no orders called off part way; `-2` not the numbers of other orders. */
const ORDERS_CSV_NAME = 't212-orders-';
export const ORDERS_CSV_VERSION = `${ORDERS_CSV_NAME}3`;

/** The rules, named. */
export const ORDER_RULES = {
  /** Between two pages: the API allows 20 a minute. */
  pageGapMs: 3_100,
  /** The most pages one request reads (2,000 orders, about two minutes); the next goes on from there. */
  maxPages: 40,
  /** The longest it waits for a rate limit to reset, and how many times, before it stops with what it has. */
  maxWaitMs: 65_000,
  maxWaits: 3,
  /** Other orders of a fund are told apart from one within this many days of it. */
  sameTradeDays: 1,
  /** How long to wait for the import to be read, so that it is ready to review when the answer comes. */
  settleMs: 10_000,
} as const;

// ─── What an order is ────────────────────────────────────────────────────────────────────────────

const key = (o: T212HistoricalOrder): string => `${o.order.id}/${o.fill?.id ?? ''}`;

/**
 * One item of the list as a filled order, or why it is not one. The order's number tells it apart; one
 * filled in several parts, an item for each, has the part's number after it.
 */
export function orderOf(o: T212HistoricalOrder): { order: FeedOrder } | { left: FeedOrderLeftOut } {
  const { order, fill } = o;
  const units = Math.abs(fill?.quantity ?? 0);
  const whole = Math.abs(order.filledQuantity ?? order.quantity ?? 0);
  const id = !fill?.id || !units || !whole || Math.abs(whole - units) <= whole * 1e-9 ? order.id : `${order.id}-${fill.id}`;
  const side = (order.side ? order.side.toUpperCase() === 'SELL' : (fill?.quantity ?? order.quantity ?? 0) < 0) ? ('sell' as const) : ('buy' as const);
  const ticker = order.instrument?.ticker ?? order.ticker ?? '';
  const filled = Boolean(fill && units && fill.price && fill.filledAt && Number.isFinite(Date.parse(fill.filledAt)));
  if (fill?.type && fill.type.toUpperCase() !== 'TRADE') return { left: { id, why: 'not-a-trade' } };
  const status = order.status.toUpperCase();
  // One still working can be filled yet: it comes again when it is done.
  const over = status === 'FILLED' || ['CANCELLED', 'REPLACED', 'REJECTED'].includes(status);
  if (!filled || !over) return { left: { id, why: 'not-filled' } };
  const wallet = fill!.walletImpact;
  const priceCurrency = order.instrument?.currency ?? undefined;
  const asked = Math.abs(order.quantity ?? 0);
  const it: FeedOrder = {
    id,
    filledAt: fill!.filledAt!,
    side,
    ticker,
    ...(order.instrument?.isin ? { isin: order.instrument.isin.toUpperCase() } : {}),
    ...(order.instrument?.name ? { name: order.instrument.name } : {}),
    units,
    price: fill!.price!,
    ...(priceCurrency ? { priceCurrency } : {}),
    cash: roundMoney(Math.abs(wallet?.netValue ?? 0)),
    currency: (wallet?.currency ?? order.currency ?? 'GBP').toUpperCase(),
    ...(wallet?.fxRate ? { fxRate: wallet.fxRate } : {}),
    ...(status === 'FILLED' ? {} : { partFilledOf: Math.max(asked, units) }),
    charges: (wallet?.taxes ?? []).filter((t) => t.quantity).map((t) => ({ name: t.name, amount: Math.abs(t.quantity), ...(t.currency ? { currency: t.currency } : {}) })),
    raw: o.raw,
  };
  return status === 'FILLED' ? { order: it } : { left: { id, why: 'part-filled', order: it } };
}

// ─── The orders read so far ──────────────────────────────────────────────────────────────────────

interface OrdersFile {
  /** Every page has been read back to the first order. */
  complete: boolean;
  /** Where the next request goes on from, when it is not. */
  resume?: string;
  readAt: string;
  /** As Trading 212 gave them. */
  items: unknown[];
}

interface OrdersClient {
  orders(next?: string): Promise<{ items: T212HistoricalOrder[]; next: string | null }>;
  readyAt(path: string): number;
}

/** The UK day an item is of: when it was filled, else made. */
const dayOf = (o: T212HistoricalOrder): string => {
  const at = o.fill?.filledAt ?? o.order.createdAt ?? '';
  return ukDateTimeOfUtc(at)?.date ?? at.slice(0, 10);
};

export class OrdersBook {
  private data: OrdersFile | undefined;
  private readonly file: string;

  constructor(
    dir: string,
    private readonly now: () => number,
  ) {
    this.file = path.join(dir, 'orders.json');
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as OrdersFile;
      if (!Array.isArray(parsed.items) || typeof parsed.readAt !== 'string') return;
      // One this version cannot read is not kept: the list is read again from the start.
      parsed.items.forEach(readHistoricalOrder);
      this.data = parsed;
    } catch {
      // Not read yet.
    }
  }

  get status(): { count: number; readAt: string; complete: boolean } | undefined {
    return this.data ? { count: this.data.items.length, readAt: this.data.readAt, complete: this.data.complete } : undefined;
  }

  /**
   * Read what is new, then give every order there is (since a day, when one is given). From the newest
   * page back: to the first page that says nothing new, or, given a day, to the first page before it (an
   * old order filled since then is found that way). Then on from where an earlier request stopped.
   */
  async read(client: OrdersClient, ctx: Pick<FeedReadContext, 'wait'> & { since?: string }): Promise<FeedOrdersRead> {
    const known = new Map((this.data?.items ?? []).map((raw) => readHistoricalOrder(raw)).map((o) => [key(o), o] as const));
    let complete = this.data?.complete ?? false;
    let resume = this.data?.resume;
    let pages = 0;
    const page = async (next?: string) => {
      const p = await this.page(client, next, ctx);
      pages++;
      let fresh = 0;
      for (const o of p.items) {
        const had = known.get(key(o));
        if (!had || JSON.stringify(had.raw) !== JSON.stringify(o.raw)) fresh++;
        known.set(key(o), o);
      }
      return { ...p, fresh };
    };
    const beforeSince = (items: T212HistoricalOrder[]) => ctx.since !== undefined && items.length > 0 && items.every((o) => dayOf(o) < ctx.since!);
    const spent = () => pages >= ORDER_RULES.maxPages;
    let stopped: unknown;
    let short = false;
    try {
      const had = known.size > 0;
      let next: string | undefined;
      for (;;) {
        const p = await page(next);
        if (p.next === null) {
          // The whole list, from its first page to its last.
          complete = true;
          resume = undefined;
          break;
        }
        const caughtUp = ctx.since === undefined ? had && p.fresh === 0 : beforeSince(p.items);
        if (caughtUp || spent()) {
          // Short of what was known before (or nothing was): go on from here next time, to the end.
          if (!complete && !resume) resume = p.next;
          if (!caughtUp) [complete, resume, short] = [false, p.next, true];
          break;
        }
        next = p.next;
        await ctx.wait(ORDER_RULES.pageGapMs);
      }
      while (!complete && resume && !spent() && ctx.since === undefined) {
        await ctx.wait(ORDER_RULES.pageGapMs);
        const p = await page(resume);
        resume = p.next ?? undefined;
        complete = p.next === null;
      }
    } catch (err) {
      stopped = err;
    }
    if (pages) {
      const items = [...known.values()].sort((a, b) => dayOf(b).localeCompare(dayOf(a)) || key(b).localeCompare(key(a)));
      this.data = { complete, ...(resume ? { resume } : {}), readAt: nowISO(new Date(this.now())), items: items.map((o) => o.raw) };
      await mkdir(path.dirname(this.file), { recursive: true });
      await atomicWrite(this.file, `${JSON.stringify(this.data)}\n`, 0o600);
    }
    // Stopped by a rate limit part way, what was read is still worth reviewing; anything else is said.
    if (stopped && !(pages && stopped instanceof FeedError && stopped.status === 429)) throw stopped instanceof Error ? stopped : new FeedError('The orders could not be read.');
    const filled: FeedOrder[] = [];
    const leftOut: FeedOrderLeftOut[] = [];
    for (const o of known.values()) {
      if (ctx.since !== undefined && dayOf(o) < ctx.since) continue;
      const r = orderOf(o);
      if ('order' in r) filled.push(r.order);
      else leftOut.push(r.left);
    }
    filled.sort((a, b) => Date.parse(a.filledAt) - Date.parse(b.filledAt) || a.id.localeCompare(b.id));
    return { filled, leftOut, more: Boolean(stopped) || short || (ctx.since === undefined && !complete) };
  }

  /** One page, waiting for the rate limit when it says to. */
  private async page(client: OrdersClient, next: string | undefined, ctx: Pick<FeedReadContext, 'wait'>) {
    for (let waits = 0; ; waits++) {
      try {
        return await client.orders(next);
      } catch (err) {
        const until = err instanceof FeedError && err.status === 429 ? Math.max(err.retryAt ?? 0, client.readyAt(ORDERS_PATH)) : 0;
        const ms = until - this.now();
        if (!until || waits >= ORDER_RULES.maxWaits || ms > ORDER_RULES.maxWaitMs) throw err;
        await ctx.wait(Math.max(ms, 0) + 250);
      }
    }
  }
}

// ─── The file of them ────────────────────────────────────────────────────────────────────────────

/** The API's names for charges, as the columns of Trading 212's own export (src/shared/trades.ts reads those). */
const CHARGE_COLUMNS: Record<string, string> = {
  CURRENCY_CONVERSION_FEE: 'Currency conversion fee',
  TRANSACTION_FEE: 'Transaction fee',
  FINRA_FEE: 'Finra fee',
  PTM_LEVY: 'PTM levy',
  COMMISSION_TURNOVER: 'Charge amount',
  STAMP_DUTY_RESERVE_TAX: 'Stamp duty reserve tax',
  STAMP_DUTY: 'Stamp duty',
  FRENCH_TRANSACTION_TAX: 'French transaction tax',
};
const CHARGES = [...new Set(Object.values(CHARGE_COLUMNS))];
const PAYLOAD = 'Order payload';
const ORDER_NUMBER = 'Order number';
/** On an order called off part way: how many units it was for. */
const PART_FILLED = 'Part filled of';
/** The export's numbers for other orders like it, which it is not. */
const OTHER_ORDERS = 'Other orders';
const COLUMNS = ['Action', 'Time (UTC)', 'ISIN', 'Ticker', 'Name', 'Notes', 'ID', 'No. of shares', 'Price / share', 'Currency (Price / share)', 'Exchange rate', 'Total', 'Currency (Total)', ...CHARGES.flatMap((c) => [c, `Currency (${c})`]), ORDER_NUMBER, PART_FILLED, OTHER_ORDERS, PAYLOAD];

/** The words Trading 212's export has for an order: "Market buy", "Stop limit sell". */
function actionOf(o: FeedOrder): string {
  const type = (o.raw as { order?: { type?: unknown } } | null)?.order?.type;
  const words = (typeof type === 'string' && /^(?:MARKET|LIMIT|STOP|STOP_LIMIT)$/i.test(type) ? type : 'MARKET').toLowerCase().replace('_', ' ');
  return `${words[0]!.toUpperCase()}${words.slice(1)} ${o.side}`;
}

/** Orders as one CSV file, oldest first, in the columns of Trading 212's own export, each with the order whole. `others`: the export's numbers for orders like one that are not it. */
export function ordersCsv(orders: readonly FeedOrder[], others: (o: FeedOrder) => readonly string[] = () => []): string {
  const rows = orders.map((o) => {
    const cells: Record<string, string> = {
      Action: actionOf(o),
      'Time (UTC)': `${new Date(o.filledAt).toISOString().slice(0, 19).replace('T', ' ')}+00:00`,
      ISIN: o.isin ?? '',
      Ticker: o.ticker,
      Name: o.name ?? '',
      ID: o.id,
      'No. of shares': String(o.units),
      'Price / share': String(o.price),
      'Currency (Price / share)': o.priceCurrency ?? '',
      'Exchange rate': o.fxRate !== undefined ? String(o.fxRate) : '',
      Total: o.cash.toFixed(2),
      'Currency (Total)': o.currency,
      [ORDER_NUMBER]: o.id,
      [OTHER_ORDERS]: [...new Set(others(o))].join(' '),
      [PART_FILLED]: o.partFilledOf !== undefined ? String(o.partFilledOf) : '',
      [PAYLOAD]: JSON.stringify(o.raw),
    };
    for (const c of o.charges) {
      const name = CHARGE_COLUMNS[c.name.toUpperCase()] ?? 'Charge amount';
      cells[name] = String(Number((Number(cells[name] ?? 0) + c.amount).toFixed(6)));
      cells[`Currency (${name})`] = c.currency ?? o.currency;
    }
    return COLUMNS.map((c) => cells[c] ?? '');
  });
  return `${Papa.unparse({ fields: COLUMNS, data: rows }, { newline: '\n' })}\n`;
}

/** What does not add up on a row, for you to check; null when its units come to its money. */
function doubt(tx: ExtractedTransaction, trade: Trade | undefined): string | null {
  if (!trade?.units || !trade.unitPrice) return 'its units or its price could not be read';
  if (!tx.amount) return 'Trading 212 gave no cash amount for it';
  const cash = Math.abs(tx.amount);
  const own = trade.priceCurrency === undefined || trade.priceCurrency === (tx.currency ?? 'GBP');
  // Pence are a hundredth of a pound, whatever rate is given.
  const rate = own ? 1 : (trade.fxRate ?? (trade.priceCurrency === 'GBX' && (tx.currency ?? 'GBP') === 'GBP' ? 0.01 : undefined));
  if (!rate) return 'its units, price and exchange rate do not come to the cash Trading 212 gives';
  const value = trade.units * trade.unitPrice * rate;
  const charges = (trade.fee ?? 0) + (trade.tax ?? 0);
  const off = (expected: number) => Math.abs(expected - cash);
  // To the penny in pounds or pence; within half a per cent at a rate printed short.
  const near = own || trade.priceCurrency === 'GBX' ? 0.02 + cash * 0.0002 : 0.02 + cash * 0.005;
  const withCharges = off(trade.side === 'sell' ? value - charges : value + charges);
  if (charges && off(value) < withCharges) return `the cash given looks to leave out its charges of ${formatMoney(charges, { currency: tx.currency ?? 'GBP' })}`;
  return withCharges > near ? 'its units and price do not come to the cash Trading 212 gives' : null;
}

/**
 * The file `ordersCsv` makes, read as an import: the export's layout (ingest/csv.ts), with each row's
 * order in `attributes` as well as its columns in `raw`. Null for any other file. It lists trades alone,
 * so it covers no days of the account (`tradesOnly`): it says nothing of a deposit or a dividend.
 */
export function parseOrdersCsv(rows: string[][]): { extraction: Extraction; problems: string[]; detail: string } | null {
  const header = rows[0]?.map(normHeader) ?? [];
  if (!header.includes(normHeader(PAYLOAD)) || !header.includes(normHeader(ORDER_NUMBER))) return null;
  const match = findProfile(rows);
  if (match?.profile.id !== 'trading-212-utc') return null;
  const { extraction, problems } = parseWithProfile(rows, match);
  let unsure = 0;
  const partFilled: string[] = [];
  const accounts = extraction.accounts.map((a) => ({
    ...a,
    // The days it was made of are not a statement's period.
    periodStart: null,
    periodEnd: null,
    tradesOnly: true,
    transactions: a.transactions.map((t): ExtractedTransaction => {
      const trade = tradeOf({ amount: t.amount, currency: t.currency ?? 'GBP', description: t.description, ...(t.raw ? { raw: t.raw } : {}) });
      const wrong = doubt(t, trade);
      if (wrong) unsure++;
      // One called off part way: its units moved, so it is shown, and left for you to tick (draft.ts).
      const asked = t.raw?.[PART_FILLED];
      const part = asked ? `Only ${trade?.units ?? 'some'} of the ${asked} units ordered were ${trade?.side === 'sell' ? 'sold' : 'bought'} before the order was called off` : undefined;
      if (part) partFilled.push(`${trade?.units ?? 'some'} of ${asked} units ${trade?.side === 'sell' ? 'sold' : 'bought'} on ${formatDate(t.date)} (${t.description})`);
      const says = [part && `${part}. They did move: tick it to record them`, wrong && `${wrong[0]!.toUpperCase()}${wrong.slice(1)}`].filter(Boolean).join('. ');
      const ticker = t.raw?.Ticker ?? '';
      const attributes = {
        [API_ORDER_ATTRIBUTE]: t.raw?.[ORDER_NUMBER],
        tradeType: trade?.side ?? (t.amount < 0 ? 'buy' : 'sell'),
        symbol: exchangeTicker(ticker).ticker || undefined,
        isin: trade?.isin,
        units: trade?.units,
        unitPrice: trade?.unitPrice,
        priceCurrency: trade?.priceCurrency,
        fxRate: trade?.fxRate,
        fee: trade?.fee,
        stampDuty: trade?.tax,
        [PART_FILLED_ATTRIBUTE]: asked ? Number(asked) : undefined,
        [OTHER_ORDERS_ATTRIBUTE]: t.raw?.[OTHER_ORDERS],
      };
      return { ...t, attributes: Object.fromEntries(Object.entries(attributes).filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '')), ...(says ? { uncertain: says } : {}) };
    }),
  }));
  const notes = [
    ...extraction.notes,
    'Filled orders read from Trading 212’s API. They say nothing of deposits, dividends or fees, so no days are counted as covered.',
    ...(partFilled.length ? [`${partFilled.length === 1 ? 'An order was' : `${partFilled.length} orders were`} called off after part of ${partFilled.length === 1 ? 'it' : 'each'} was filled: ${partFilled.join('; ')}. Those units and their money did move, so ${partFilled.length === 1 ? 'it is' : 'they are'} here, unticked: tick ${partFilled.length === 1 ? 'it' : 'each'} to record it.`] : []),
    ...(unsure ? [`${unsure === 1 ? 'An order does' : `${unsure} orders do`} not add up: check ${unsure === 1 ? 'it' : 'them'} against Trading 212.`] : []),
  ];
  return { extraction: { ...extraction, accounts, notes }, problems, detail: 'Trading 212 API orders' };
}

// ─── Which are new ───────────────────────────────────────────────────────────────────────────────

/** What of a row tells a trade: a recorded one, or one waiting in a draft. */
type TradeRow = Pick<Transaction, 'date' | 'amount' | 'currency' | 'description'> & Partial<Pick<Transaction, 'time' | 'sourceId' | 'category' | 'type' | 'payee' | 'raw' | 'attributes' | 'trade'>>;

/** Which of some rows each order is, by its number: their places in the list. */
function placeOrders(orders: readonly FeedOrder[], rows: readonly TradeRow[]): Map<string, number[]> {
  const byId = new Map(rows.flatMap((r, i) => (r.sourceId ? [[r.sourceId, i] as const] : [])));
  const out = new Map<string, number[]>(orders.flatMap((o) => (byId.has(o.id) ? [[o.id, [byId.get(o.id)!]] as const] : [])));
  const fills = orders.filter((o) => !out.has(o.id));
  // A row read from the API is the order it says it is, and never another: only another source's are compared.
  const traded = rows.flatMap((r, i) => {
    const part = isApiOrder(r.attributes, r.sourceId ?? null) ? undefined : tradePartOf(r);
    return part ? [{ i, part }] : [];
  });
  for (const m of matchTrades(fills.map((o) => ({ ...partOf(o), order: orderNumberOf(o.id) })), traded.map((r) => r.part))) {
    // Its units and money are it, in whatever parts, and so are its units at its very moment. Units alone are not
    // enough: the draft marks those to check, so none is left out unseen.
    if (!m.certain && (!m.timed || m.fills.length > 1 || m.rows.length > 1)) continue;
    for (const f of m.fills) out.set(fills[f]!.id, m.rows.map((r) => traded[r]!.i));
  }
  return out;
}

function partOf(o: FeedOrder): TradePart {
  const at = ukDateTimeOfUtc(new Date(o.filledAt).toISOString())!;
  return { side: o.side, units: o.units, isin: o.isin, symbol: exchangeTicker(o.ticker).ticker, date: at.date, time: at.time, ukTime: true, minor: toMinor(o.cash), id: o.id };
}

/**
 * The orders these rows already are, by their numbers: the same number, or else the same trade (side, fund,
 * units, and the moment it was filled), as Trading 212's export numbers a trade in its own way, in as many parts
 * as either gives it (ingest/split-trades.ts). Each row is one order's, so two like orders need two rows.
 */
export const alreadyIn = (orders: readonly FeedOrder[], rows: readonly TradeRow[]): Set<string> => new Set(placeOrders(orders, rows).keys());

/** An import you have filed, as the store lists it. */
export type FiledImport = Pick<ImportSummary, 'id' | 'engineVersion'>;

/** What the sync needs of the imports (`ImportService`). */
export interface OrderDrafts {
  create(input: { fileName: string; bytes: Buffer; origin: 'feed'; hintAccountId: string; force: true }): Promise<{ record?: Pick<ImportRecord, 'id'>; duplicateOf?: { id: string } }>;
  listPending(): ImportRecord[];
  getPending(id: string): Pick<ImportRecord, 'status'> | undefined;
  /** An import waiting or filed, in full. */
  get(id: string): Promise<ImportRecord | undefined>;
  readonly work: { readFile(doc: ImportRecord['document']): Promise<Buffer> };
}

const rowOfDraft = (t: DraftTransaction, currency: string): TradeRow => ({ date: t.date, amount: t.amount, currency, description: t.description, ...(t.category ? { category: t.category } : {}), ...(t.detail ?? {}) });

/** The rows of imports waiting for review that could be this account's trades. One not read yet is read here. */
async function waitingRows(imports: OrderDrafts, accountId: string): Promise<TradeRow[]> {
  const out: TradeRow[] = [];
  for (const r of imports.listPending()) {
    if (r.status === 'discarded' || r.status === 'committed') continue;
    if (r.draft) {
      for (const s of r.draft.sections) if (r.origin === 'feed' || (s.target.mode === 'existing' && s.target.accountId === accountId)) out.push(...s.transactions.map((t) => rowOfDraft(t, s.currency)));
    } else if (r.origin === 'feed') {
      const read = parseOrdersCsv(readCsvRows((await imports.work.readFile(r.document)).toString('utf8')).rows);
      out.push(...(read?.extraction.accounts ?? []).flatMap((a) => a.transactions.map((t) => ({ date: t.date, amount: t.amount, currency: t.currency ?? 'GBP', description: t.description, ...(t.sourceId ? { sourceId: t.sourceId } : {}), ...(t.time ? { time: t.time } : {}), ...(t.raw ? { raw: t.raw } : {}) }))));
    }
  }
  return out;
}

/** Until the import has been read, or long enough has passed (a model may be reading another first). */
async function settled(imports: OrderDrafts, id: string): Promise<void> {
  const until = Date.now() + ORDER_RULES.settleMs;
  while (['queued', 'processing'].includes(imports.getPending(id)?.status ?? '') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
}

/**
 * The orders you left out of imports of orders you have filed, by number: offered ticked, and unticked by you.
 * They are not offered again. One the app itself left out (as a duplicate, or called off part way) is no
 * decision of yours, so it is offered until something records it. (An import you discarded is gone.)
 */
async function leftOutByYou(imports: OrderDrafts, filed: readonly FiledImport[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const { id } of filed.filter((i) => i.engineVersion?.startsWith(ORDERS_CSV_NAME))) {
    const record = await imports.get(id);
    for (const s of record?.draft?.sections ?? []) for (const t of s.transactions) if (t.detail?.sourceId && t.status === 'new' && !t.include && !isPartFilled(t.detail.attributes)) out.add(t.detail.sourceId);
  }
  return out;
}

/**
 * Put the orders that are neither recorded nor waiting in one import for you to review, with those called off
 * part filled beside them, unticked. Asked again it makes no second one of the same orders. Nothing is
 * written to data/.
 */
export async function syncOrders({ read, accountId, rows, imports, filed, today }: { read: FeedOrdersRead; accountId: string; rows: readonly Transaction[]; imports: OrderDrafts; filed: readonly FiledImport[]; today: string }): Promise<FeedOrdersSyncResponse> {
  const called = read.leftOut.flatMap((x) => (x.why === 'part-filled' && x.order ? [x.order] : []));
  const every = [...read.filled, ...called].sort((a, b) => Date.parse(a.filledAt) - Date.parse(b.filledAt) || a.id.localeCompare(b.id));
  const inData = placeOrders(every, rows);
  const recorded = new Set(inData.keys());
  const mine = await leftOutByYou(imports, filed);
  const decided = new Set(every.flatMap((o) => (!recorded.has(o.id) && mine.has(o.id) ? [o.id] : [])));
  const undecided = every.filter((o) => !recorded.has(o.id) && !decided.has(o.id));
  const drafted = await waitingRows(imports, accountId);
  const inDrafts = placeOrders(undecided, drafted);
  const waiting = new Set(inDrafts.keys());
  const fresh = undecided.filter((o) => !waiting.has(o.id));
  // The rows that are other orders', by the export's numbers: the import carries those of the same fund about
  // the same day, so that its own check, now and when it is committed, takes none of them for its orders.
  const taken = [...[...inData.values()].flat().map((i) => rows[i]!), ...[...inDrafts.values()].flat().map((i) => drafted[i]!)].flatMap((r) => {
    const part = r.sourceId && !isApiOrder(r.attributes, r.sourceId) ? tradePartOf(r) : undefined;
    return part ? [part] : [];
  });
  const others = (o: FeedOrder) => {
    const p = partOf(o);
    return taken.flatMap((t) => (t.side === p.side && (t.isin && p.isin ? t.isin === p.isin : t.symbol === p.symbol) && Math.abs(diffDays(t.date, p.date)) <= ORDER_RULES.sameTradeDays ? [t.id!] : []));
  };
  let importId: string | undefined;
  if (fresh.length) {
    // `force`: the very same orders may have been filed before, and left out by the app, not by you.
    const res = await imports.create({ fileName: `trading-212-orders-${today}.csv`, bytes: Buffer.from(ordersCsv(fresh, others), 'utf8'), origin: 'feed', hintAccountId: accountId, force: true });
    if (res.record) {
      importId = res.record.id;
      await settled(imports, importId);
    } else for (const o of fresh) waiting.add(o.id);
  }
  // Counted by what each is, those called off part way among the ones never filled.
  const whole = (ids: ReadonlySet<string>) => read.filled.filter((o) => ids.has(o.id)).length;
  const why = (w: FeedOrderLeftOut['why']) => read.leftOut.filter((x) => x.why === w).length;
  const left = { recorded: whole(recorded), waiting: whole(waiting), leftOutByYou: whole(decided), notFilled: why('not-filled') + why('part-filled'), notTrades: why('not-a-trade') };
  return {
    created: importId ? fresh.filter((o) => o.partFilledOf === undefined).length : 0,
    skipped: left.recorded + left.waiting + left.leftOutByYou + left.notFilled + left.notTrades,
    ...(importId ? { importId } : {}),
    left,
    partFilled: called.filter((o) => !recorded.has(o.id) && !decided.has(o.id)).map((o) => ({ orderId: o.id, date: ukDateTimeOfUtc(new Date(o.filledAt).toISOString())!.date, ticker: o.ticker, side: o.side, units: o.units })),
    more: read.more,
  };
}
