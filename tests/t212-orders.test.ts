// Trading 212's filled orders as an import that waits for review (src/server/feeds/t212-orders.ts): what
// is an order, the pages and their rate limit, the file made of them, and the sync, which never makes a
// second import of an order and never writes to data/. Every name, code and figure is invented; a fake
// fetch answers, and nothing leaves the test.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { alreadyIn, ORDER_RULES, orderOf, ordersCsv, OrdersBook, parseOrdersCsv } from '../src/server/feeds/t212-orders';
import { ORDERS_PATH, readHistoricalOrder, Trading212Client, type T212Config } from '../src/server/feeds/trading212';
import type { FeedOrder } from '../src/server/feeds/driver';
import { readCsvRows } from '../src/server/ingest/csv';
import { coveredIntervals, importIntervals } from '../src/server/analytics/coverage';
import { matchTrades, TRADE_MATCH_RULES, type TradePart } from '../src/server/ingest/split-trades';
import { addDays, today } from '../src/shared/dates';
import { API_ORDER_ATTRIBUTE, exchangeTicker, type FeedOrdersSyncResponse } from '../src/shared/feeds';
import { AccountSchema, type ImportRecord, type Transaction } from '../src/shared/schema';
import { tradeOf } from '../src/shared/trades';

const CFG: T212Config = { apiKey: 'example-key-0001', apiSecret: 'example-secret-0001', environment: 'live', watchedSeconds: 15, backgroundMinutes: 15, quietMinutes: 180 };
const ACCOUNT_NUMBER = 98765432;

// ─── What Trading 212 answers with ───────────────────────────────────────────────────────────────

interface Given {
  id: number;
  side?: 'BUY' | 'SELL';
  at?: string;
  status?: string;
  units?: number;
  ordered?: number;
  price?: number;
  currency?: string;
  isin?: string;
  ticker?: string;
  name?: string;
  net?: number;
  fx?: number;
  taxes?: { name: string; quantity: number; currency?: string }[];
  type?: string;
  fillType?: string;
  fillId?: number;
  unfilled?: boolean;
}
const item = (g: Given) => ({
  order: {
    id: g.id,
    status: g.status ?? 'FILLED',
    side: g.side ?? 'BUY',
    type: g.type ?? 'MARKET',
    ticker: g.ticker ?? 'EXAl_EQ',
    quantity: g.ordered ?? g.units ?? 10,
    filledQuantity: g.ordered ?? g.units ?? 10,
    createdAt: g.at ?? '2026-07-02T08:59:00.000Z',
    currency: 'GBP',
    instrument: { ticker: g.ticker ?? 'EXAl_EQ', isin: g.isin ?? 'GB00EXAMPLE1', name: g.name ?? 'Example Holdings plc', currency: g.currency ?? 'GBX' },
  },
  ...(g.unfilled
    ? {}
    : { fill: { id: g.fillId ?? g.id + 5000, filledAt: g.at ?? '2026-07-02T09:00:00.000Z', type: g.fillType ?? 'TRADE', price: g.price ?? 500, quantity: g.units ?? 10, tradingMethod: 'TOTV', walletImpact: { currency: 'GBP', fxRate: g.fx ?? 1, netValue: g.net ?? 50.25, realisedProfitLoss: 0, taxes: g.taxes ?? [{ name: 'STAMP_DUTY_RESERVE_TAX', quantity: 0.25, currency: 'GBP', chargedAt: '2026-07-02T09:00:00Z' }] } } }),
});
type Item = ReturnType<typeof item>;

/** 10 Example Holdings at 500p with stamp duty; a dollar purchase with a conversion fee; a fund in pounds sold. */
const PENCE_BUY = item({ id: 101 });
const DOLLAR_BUY = item({ id: 102, at: '2026-07-03T14:30:00.000Z', units: 1, price: 40, currency: 'USD', isin: 'US00EXAMPLE2', ticker: 'EXUS_US_EQ', name: 'Example Widgets Inc', net: 32.05, fx: 1.25, taxes: [{ name: 'CURRENCY_CONVERSION_FEE', quantity: 0.05, currency: 'GBP' }] });
const POUND_SELL = item({ id: 103, side: 'SELL', at: '2026-07-06T10:00:00.000Z', units: -4.1, price: 120, currency: 'GBP', isin: 'IE00EXAMPLE3', ticker: 'EXWl_EQ', name: 'Example World ETF', net: 492, taxes: [], type: 'LIMIT' });
const CANCELLED = item({ id: 104, status: 'CANCELLED', unfilled: true });
const PART_FILLED = item({ id: 105, status: 'CANCELLED', at: '2026-07-07T10:00:00.000Z', units: 2, ordered: 10, net: 10 });
const WORKING = item({ id: 106, status: 'PARTIALLY_FILLED', units: 1, ordered: 5 });
const SPLIT = item({ id: 107, fillType: 'STOCK_SPLIT', price: 1 });
const ALL = [PENCE_BUY, DOLLAR_BUY, POUND_SELL, CANCELLED, PART_FILLED, WORKING, SPLIT];

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A fake Trading 212: its orders newest first, `size` a page, by cursor. */
function fakeT212(orders: () => Item[], o: { size?: number; before?: (n: number) => Response | undefined } = {}) {
  const calls: string[] = [];
  let pages = 0;
  const fetchFn = ((url: string) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    if (u.pathname.endsWith('/summary')) return Promise.resolve(json({ id: ACCOUNT_NUMBER, currency: 'GBP', totalValue: 1000, cash: { availableToTrade: 1000 }, investments: {} }));
    if (u.pathname.endsWith('/positions')) return Promise.resolve(json([]));
    if (u.pathname.endsWith('/transactions')) return Promise.resolve(json({ items: [], nextPagePath: null }));
    const early = o.before?.(++pages);
    if (early) return Promise.resolve(early);
    const list = [...orders()].sort((a, b) => b.order.createdAt.localeCompare(a.order.createdAt) || b.order.id - a.order.id);
    const size = o.size ?? 50;
    const from = Number(u.searchParams.get('cursor') ?? 0);
    const next = from + size < list.length ? `${ORDERS_PATH}?limit=50&cursor=${from + size}` : null;
    return Promise.resolve(json({ items: list.slice(from, from + size), nextPagePath: next }));
  }) as unknown as typeof fetch;
  const asked = () => calls.filter((c) => c.startsWith(ORDERS_PATH));
  return { fetch: fetchFn, calls, asked };
}

const order = (i: Item): FeedOrder => {
  const r = orderOf(readHistoricalOrder(i));
  if (!('order' in r)) throw new Error('not an order');
  return r.order;
};
const readBack = (orders: FeedOrder[]) => parseOrdersCsv(readCsvRows(ordersCsv(orders)).rows)!;

// ─── What is an order ────────────────────────────────────────────────────────────────────────────

describe('one of Trading 212’s orders', () => {
  it('filled, is its number, day, fund, side, units, price, charges and cash, with the whole of it beside', () => {
    expect(order(PENCE_BUY)).toEqual({ id: '101', filledAt: '2026-07-02T09:00:00.000Z', side: 'buy', ticker: 'EXAl_EQ', isin: 'GB00EXAMPLE1', name: 'Example Holdings plc', units: 10, price: 500, priceCurrency: 'GBX', cash: 50.25, currency: 'GBP', fxRate: 1, charges: [{ name: 'STAMP_DUTY_RESERVE_TAX', amount: 0.25, currency: 'GBP' }], raw: PENCE_BUY });
    // A sale's units are positive, whichever sign they are given with, and so is its cash.
    for (const units of [4.1, -4.1]) expect(order(item({ id: 1, side: 'SELL', units, net: -492, currency: 'GBP', price: 120, taxes: [] }))).toMatchObject({ side: 'sell', units: 4.1, cash: 492 });
  });

  it('is left out, and said why, when it was cancelled, part filled, is still working, or is no trade', () => {
    const why = (i: Item) => {
      const r = orderOf(readHistoricalOrder(i));
      return 'left' in r ? r.left : null;
    };
    expect(why(CANCELLED)).toEqual({ id: '104', why: 'not-filled' });
    expect(why(WORKING)).toMatchObject({ why: 'not-filled' });
    expect(why(SPLIT)).toMatchObject({ id: '107', why: 'not-a-trade' });
    // Its part that was filled is a trade like any other, and says how many it was for.
    expect(why(PART_FILLED)).toMatchObject({ id: '105-5105', why: 'part-filled', order: { filledAt: '2026-07-07T10:00:00.000Z', ticker: 'EXAl_EQ', side: 'buy', units: 2, partFilledOf: 10, cash: 10 } });
  });

  it('filled in two parts is two, each with a number of its own, the same however it is read', () => {
    const parts = [item({ id: 200, fillId: 1, units: 4, ordered: 10, net: 20, taxes: [] }), item({ id: 200, fillId: 2, units: 6, ordered: 10, net: 30, taxes: [] })];
    expect(parts.map((p) => order(p).id)).toEqual(['200-1', '200-2']);
  });

  it('knows a ticker by the exchange’s own name for it', () => {
    expect(['AAPL_US_EQ', 'VUSAl_EQ', 'BRK.B_US_EQ', 'EXMd_EQ', 'PLAIN'].map(exchangeTicker)).toEqual([{ ticker: 'AAPL', market: 'US' }, { ticker: 'VUSA', market: 'LSE' }, { ticker: 'BRK.B', market: 'US' }, { ticker: 'EXM', market: 'other' }, { ticker: 'PLAIN' }]);
  });
});

// ─── The file ────────────────────────────────────────────────────────────────────────────────────

describe('the file made of them', () => {
  const { extraction, problems } = readBack([PENCE_BUY, DOLLAR_BUY, POUND_SELL].map(order));
  const rows = extraction.accounts[0]!.transactions;
  const trades = rows.map((t) => tradeOf({ amount: t.amount, currency: t.currency!, description: t.description, raw: t.raw!, attributes: t.attributes! }));

  it('gives rows as the export does, with the order’s number, and trades that share matching reads whole', () => {
    expect(problems).toEqual([]);
    expect(rows.map((t) => [t.date, t.time, t.description, t.amount, t.sourceId])).toEqual([
      ['2026-07-02', '10:00:00', 'Market buy · Example Holdings plc', -50.25, '101'],
      ['2026-07-03', '15:30:00', 'Market buy · Example Widgets Inc', -32.05, '102'],
      ['2026-07-06', '11:00:00', 'Limit sell · Example World ETF', 492, '103'],
    ]);
    expect(trades).toEqual([
      { side: 'buy', isin: 'GB00EXAMPLE1', symbol: 'EXAl_EQ', name: 'Example Holdings plc', units: 10, unitPrice: 500, priceCurrency: 'GBX', grossAmount: 50, tax: 0.25, fxRate: 0.01 },
      { side: 'buy', isin: 'US00EXAMPLE2', symbol: 'EXUS_US_EQ', name: 'Example Widgets Inc', units: 1, unitPrice: 40, priceCurrency: 'USD', grossAmount: 32, fee: 0.05, fxRate: 0.8 },
      { side: 'sell', isin: 'IE00EXAMPLE3', symbol: 'EXWl_EQ', name: 'Example World ETF', units: 4.1, unitPrice: 120, priceCurrency: 'GBP', grossAmount: 492 },
    ]);
    expect(rows.every((t) => t.uncertain === null)).toBe(true);
  });

  it('keeps the order whole in raw, and its parts in attributes, which read as a trade by themselves too', () => {
    expect(JSON.parse(rows[1]!.raw!['Order payload']!)).toEqual(DOLLAR_BUY);
    expect(rows[1]!.attributes).toEqual({ [API_ORDER_ATTRIBUTE]: '102', tradeType: 'buy', symbol: 'EXUS', isin: 'US00EXAMPLE2', units: 1, unitPrice: 40, priceCurrency: 'USD', fxRate: 0.8, fee: 0.05 });
    expect(tradeOf({ amount: -50.25, currency: 'GBP', description: rows[0]!.description, attributes: rows[0]!.attributes! })).toMatchObject({ side: 'buy', symbol: 'EXA', isin: 'GB00EXAMPLE1', units: 10, unitPrice: 500, priceCurrency: 'GBX', tax: 0.25 });
  });

  it('reads the rate whichever way round it is given: the money says which', () => {
    for (const fx of [1.25, 0.8]) expect(tradeOf({ amount: -32.05, currency: 'GBP', description: '', raw: readBack([order(item({ ...{ id: 1, units: 1, price: 40, currency: 'USD', net: 32.05, taxes: [{ name: 'CURRENCY_CONVERSION_FEE', quantity: 0.05 }] }, fx }))]).extraction.accounts[0]!.transactions[0]!.raw! })?.fxRate, String(fx)).toBeCloseTo(0.8, 6);
  });

  it('marks what does not add up for you to check, and never puts it right by a guess', () => {
    const doubt = (g: Partial<Given>) => {
      const read = readBack([order(item({ id: 1, ...g }))]).extraction.accounts[0]!.transactions[0]!;
      return [read.amount, read.uncertain];
    };
    expect(doubt({ net: 75 })).toEqual([-75, 'Its units and price do not come to the cash Trading 212 gives']);
    expect(doubt({ net: 50 })).toEqual([-50, 'The cash given looks to leave out its charges of £0.25']);
    expect(doubt({ currency: 'USD', fx: 7 })[1]).toMatch(/exchange rate do not come to the cash/);
    // Pounds priced as pence, a hundred times out.
    expect(doubt({ currency: 'GBP', taxes: [] })[1]).toMatch(/do not come to the cash/);
  });

  it('is no other file, and Trading 212’s own export is not taken for it', async () => {
    expect(parseOrdersCsv(readCsvRows(await readFile('tests/fixtures/trading212-utc.csv', 'utf8')).rows)).toBeNull();
    expect(parseOrdersCsv([['Date', 'Description', 'Amount']])).toBeNull();
    expect(parseOrdersCsv([])).toBeNull();
  });
});

// ─── The pages ───────────────────────────────────────────────────────────────────────────────────

describe('reading the history', () => {
  let dir: string;
  let now: number;
  const waits: number[] = [];
  const wait = (ms: number) => {
    waits.push(ms);
    now += ms;
    return Promise.resolve();
  };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-orders-'));
    now = Date.parse('2026-08-01T12:00:00Z');
    waits.length = 0;
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => item({ id: 1000 + from + i, at: new Date(Date.parse('2026-01-01T10:00:00Z') + (from + i) * 86_400_000).toISOString() }));
  const setUp = (t: ReturnType<typeof fakeT212>) => ({ client: new Trading212Client(CFG, { fetch: t.fetch, now: () => now }), book: new OrdersBook(dir, () => now) });

  it('goes through every page once, spaced to the rate limit, then only looks for what is new', async () => {
    let orders = many(7);
    const t = fakeT212(() => orders, { size: 3 });
    const { client, book } = setUp(t);
    const first = await book.read(client, { wait });
    expect(first.filled.map((o) => o.id)).toEqual(['1000', '1001', '1002', '1003', '1004', '1005', '1006']);
    expect(first.more).toBe(false);
    expect(t.asked()).toEqual([`${ORDERS_PATH}?limit=50`, `${ORDERS_PATH}?limit=50&cursor=3`, `${ORDERS_PATH}?limit=50&cursor=6`]);
    expect(waits.every((ms) => ms >= 3000)).toBe(true);
    orders = [...orders, ...many(1, 7)];
    now += 60_000;
    // Kept in the work area: a restart reads only the newest pages again.
    const again = new OrdersBook(dir, () => now);
    await again.load();
    expect(again.status).toMatchObject({ count: 7, complete: true });
    expect((await again.read(client, { wait })).filled).toHaveLength(8);
    expect(t.asked()).toHaveLength(5);
  });

  it('waits for a rate limit to reset and goes on; one that will not is what was read, with more to come', async () => {
    let limited = 1;
    const t = fakeT212(() => many(6), { size: 3, before: (n) => (n === 2 && limited-- > 0 ? json({}, 429, { 'x-ratelimit-reset': String(Math.ceil(now / 1000) + 20) }) : undefined) });
    const { client, book } = setUp(t);
    expect((await book.read(client, { wait })).filled).toHaveLength(6);
    expect(waits.some((ms) => ms >= 20_000 && ms <= 21_500)).toBe(true);

    const stuck = fakeT212(() => many(6), { size: 3, before: (n) => (n > 1 ? json({}, 429, { 'x-ratelimit-reset': String(Math.ceil(now / 1000) + 600) }) : undefined) });
    await rm(dir, { recursive: true, force: true });
    const other = setUp(stuck);
    const part = await other.book.read(other.client, { wait });
    expect([part.filled.length, part.more]).toEqual([3, true]);
    expect(other.book.status).toMatchObject({ count: 3, complete: false });
    // Asked again, it goes on from where it stopped.
    now += 700_000;
    const t2 = fakeT212(() => many(6), { size: 3 });
    const rest = await other.book.read(new Trading212Client(CFG, { fetch: t2.fetch, now: () => now }), { wait });
    expect([rest.filled.length, rest.more]).toEqual([6, false]);
  });

  it('reads a long history a part at a time', async () => {
    const t = fakeT212(() => many(ORDER_RULES.maxPages + 5), { size: 1 });
    const { client, book } = setUp(t);
    const first = await book.read(client, { wait });
    expect([first.filled.length, first.more, t.asked().length]).toEqual([ORDER_RULES.maxPages, true, ORDER_RULES.maxPages]);
    now += 60_000;
    const second = await book.read(client, { wait });
    expect([second.filled.length, second.more]).toEqual([ORDER_RULES.maxPages + 5, false]);
  });

  it('since a day reads no further back than it, and gives nothing before it', async () => {
    const t = fakeT212(() => many(10), { size: 2 });
    const { client, book } = setUp(t);
    const r = await book.read(client, { wait, since: '2026-01-08' });
    expect(r.filled.map((o) => o.id)).toEqual(['1007', '1008', '1009']);
    expect(r.more).toBe(false);
    expect(t.asked()).toHaveLength(3);
    // The rest is still to be read, and is.
    now += 60_000;
    expect((await book.read(client, { wait })).filled).toHaveLength(10);
  });

  it('an old order filled since then is found by asking from its day', async () => {
    const old = item({ id: 999, status: 'NEW', at: '2026-01-01T09:00:00.000Z', unfilled: true });
    let orders = [old, ...many(9, 1)];
    const t = fakeT212(() => orders, { size: 2 });
    const { client, book } = setUp(t);
    await book.read(client, { wait });
    orders = [{ ...item({ id: 999 }), order: { ...item({ id: 999 }).order, createdAt: '2026-01-01T09:00:00.000Z' } }, ...many(9, 1)];
    now += 60_000;
    expect((await book.read(client, { wait, since: '2026-01-01' })).filled.map((o) => o.id)).toContain('999');
  });

  it('never follows a next page to anywhere else, and says when an answer is not a list of orders', async () => {
    const client = (body: unknown) => new Trading212Client(CFG, { now: () => now, fetch: (() => Promise.resolve(json(body))) as unknown as typeof fetch });
    await expect(client({}).orders('https://example.com/api/v0/equity/history/orders?limit=50')).rejects.toThrow(/not one of its order pages/);
    await expect(client({}).orders('/api/v0/equity/orders')).rejects.toThrow(/not one of its order pages/);
    await expect(client([]).orders()).rejects.toThrow(/other than a list of orders/);
    expect((await client({ items: [], nextPagePath: 'limit=50&cursor=9' }).orders()).next).toBe(`${ORDERS_PATH}?limit=50&cursor=9`);
  });
});

// ─── Which are recorded already ──────────────────────────────────────────────────────────────────

describe('an order recorded already', () => {
  const recorded = (i: Item, o: Partial<Transaction> = {}) => {
    const t = readBack([order(i)]).extraction.accounts[0]!.transactions[0]!;
    // As Trading 212's export has it: its own number for it, and nothing of the API's.
    const { 'Order payload': _p, 'Order number': _n, ...raw } = t.raw!;
    return { date: t.date, amount: t.amount, currency: 'GBP', description: t.description, sourceId: `EOF${i.order.id}77`, category: 'trade', raw, ...(t.time ? { time: t.time } : {}), ...o };
  };
  it('is known by its number, or as the same trade under the export’s number', () => {
    const orders = [PENCE_BUY, DOLLAR_BUY, POUND_SELL].map(order);
    expect([...alreadyIn(orders, [{ date: '2026-07-02', amount: -1, currency: 'GBP', description: 'x', sourceId: '101' }])]).toEqual(['101']);
    expect([...alreadyIn(orders, [recorded(DOLLAR_BUY)])]).toEqual(['102']);
    // With no time to go by, its day is enough, or the one before: an older export's is UTC's. Not with other money.
    expect([...alreadyIn(orders, [recorded(DOLLAR_BUY, { date: '2026-07-02', time: undefined })])]).toEqual(['102']);
    expect([...alreadyIn(orders, [recorded(DOLLAR_BUY, { date: '2026-07-02', time: undefined, amount: -33 })])]).toEqual([]);
    expect([...alreadyIn(orders, [recorded(DOLLAR_BUY, { date: '2026-06-30', time: undefined })])]).toEqual([]);
    expect([...alreadyIn(orders, [recorded(DOLLAR_BUY, { date: '2026-07-02' })])]).toEqual([]);
    expect([...alreadyIn(orders, [recorded(item({ id: 1, units: 11, net: 55 }))])]).toEqual([]);
    expect([...alreadyIn(orders, [recorded(item({ id: 1, side: 'SELL' }))])]).toEqual([]);
  });

  it('two alike in a day need two rows, and a row is one order at most', () => {
    const twice = [order(item({ id: 1 })), order(item({ id: 2, at: '2026-07-02T15:00:00.000Z' }))];
    expect([...alreadyIn(twice, [recorded(item({ id: 2, at: '2026-07-02T15:00:00.000Z' }))])]).toEqual(['2']);
    expect(alreadyIn(twice, [recorded(item({ id: 1 })), recorded(item({ id: 2, at: '2026-07-02T15:00:00.000Z' }))]).size).toBe(2);
    expect([...alreadyIn(twice, [recorded(item({ id: 1 })), recorded(item({ id: 2 }))])]).toEqual(['1']);
  });
});

describe('one order in different parts', () => {
  const part = (units: number, o: Partial<TradePart> = {}): TradePart => ({ side: 'buy', units, isin: 'GB00EXAMPLE1', date: '2026-07-02', minor: Math.round(units * 500), ...o });
  const parted = fc.array(fc.integer({ min: 1, max: 5000 }), { minLength: 1, maxLength: 5 });
  it('however an order is cut up on either side, its fills and its rows are found to be one', () => {
    fc.assert(
      fc.property(parted, fc.integer({ min: 1, max: 5 }), fc.boolean(), (fills, pieces, sell) => {
        const total = fills.reduce((a, b) => a + b, 0);
        fc.pre(total >= pieces && !(fills.length === 1 && pieces === 1));
        const side = sell ? ('sell' as const) : ('buy' as const);
        const each = Math.floor(total / pieces);
        const rows = Array.from({ length: pieces }, (_, i) => (i ? each : total - each * (pieces - 1)));
        const found = matchTrades(fills.map((u) => ({ ...part(u / 100, { side }), order: '1' })), rows.map((u) => part(u / 100, { side })));
        const sameMultiset = fills.length === rows.length && [...fills].sort((a, b) => a - b).every((u, i) => u === [...rows].sort((a, b) => a - b)[i]);
        // Identical multisets match 1-for-1 (step 2); every other split merges into one group (step 3).
        expect(found).toHaveLength(sameMultiset ? fills.length : 1);
        expect(new Set(found.flatMap((m) => m.fills)).size).toBe(fills.length);
        expect(found.flatMap((m) => m.rows).reduce((s, i) => s + rows[i]!, 0)).toBe(total);
      }),
      { numRuns: 200 },
    );
  });
  it('never across funds, sides or days, nor when the units do not come to the same', () => {
    const fills = [{ ...part(4), order: '1' }, { ...part(6), order: '1' }];
    for (const row of [part(10, { isin: 'IE00EXAMPLE3' }), part(10, { side: 'sell' }), part(10, { date: '2026-07-05' }), part(10.01), part(9)]) expect(matchTrades(fills, [row])).toEqual([]);
    expect(matchTrades(fills, [part(10)])).toEqual([{ fills: [0, 1], rows: [0], certain: true, timed: false }]);
    expect(matchTrades(fills, [part(10, { minor: 9999 })])).toEqual([{ fills: [0, 1], rows: [0], certain: false, timed: false }]);
    // By ticker when one side has no ISIN.
    expect(matchTrades(fills.map((f) => ({ ...f, symbol: 'EXA' })), [part(10, { isin: undefined, symbol: 'exa' })])).toHaveLength(1);
  });

  const at = (time: string, units = 10, o: Partial<TradePart> = {}) => part(units, { time, ukTime: true, ...o });
  const pairs = (fills: TradePart[], rows: TradePart[]) => matchTrades(fills.map((f, i) => ({ ...f, order: f.id ?? `${i}` })), rows).flatMap((m) => m.fills.map((f) => [f, m.rows.join('+')])).sort((a, b) => Number(a[0]) - Number(b[0]));
  it('when both say when they were filled, only the same moment is the same trade', () => {
    expect(pairs([at('10:00:00')], [at('10:01:59')])).toEqual([[0, '0']]);
    for (const time of ['10:03:00', '11:00:00', '15:00:00']) expect(pairs([at('10:00:00')], [at(time)]), time).toEqual([]);
    expect(pairs([at('10:00:00')], [at('10:00:00', 10, { date: '2026-07-03' })])).toEqual([]);
    // Past midnight is a minute later all the same.
    expect(pairs([at('23:59:30')], [at('00:00:30', 10, { date: '2026-07-03' })])).toEqual([[0, '0']]);
    // Rows that only come to an order's units, at other times, are other orders.
    expect(pairs([at('14:00:00')], [at('09:00:00', 4), at('10:00:00', 6)])).toEqual([]);
  });
  it('an older export prints UTC: an hour out in summer, and to the minute in winter', () => {
    const older = (time: string, date = '2026-07-02') => at(time, 10, { ukTime: undefined, date });
    expect(pairs([at('10:00:00')], [older('09:00:30')])).toEqual([[0, '0']]);
    expect(pairs([at('10:00:00')], [older('09:30:00')])).toEqual([]);
    expect(pairs([at('10:00:00', 10, { date: '2026-12-02' })], [older('09:00:00', '2026-12-02')])).toEqual([]);
    // Midnight in the UK is the day before in UTC.
    expect(pairs([at('00:30:00')], [older('23:30:00', '2026-07-01')])).toEqual([[0, '0']]);
    // Two an hour apart are told apart, whichever comes first in the file.
    for (const rows of [[older('09:00:00'), older('10:00:00')], [older('10:00:00'), older('09:00:00')]]) expect(pairs([at('10:00:00'), at('11:00:00')], rows)).toHaveLength(2);
  });
  it('a whole order has its row before one in parts can take it, and each row is one order’s', () => {
    const fills = [at('10:00:00', 4, { id: 'b' }), at('10:00:00', 6, { id: 'b' }), at('10:00:00', 10, { id: 'a' })];
    expect(pairs(fills, [at('10:00:00')])).toEqual([[2, '0']]);
    expect(pairs(fills, [at('10:00:00'), at('10:00:00')])).toHaveLength(3);
    // A row said to be another order's is never taken.
    expect(pairs([at('10:00:00', 10, { not: ['EOF1'] })], [at('10:00:00', 10, { id: 'EOF1' })])).toEqual([]);
  });
  it('up to twelve parts, and an answer in no time however many rows there are', () => {
    const rows = (n: number, units = 1) => Array.from({ length: n }, (_, i) => at('10:00:00', units + (units > 1 ? i / 97 : 0)));
    expect(pairs([at('10:00:00', TRADE_MATCH_RULES.parts)], rows(TRADE_MATCH_RULES.parts))).toHaveLength(1);
    const began = performance.now();
    expect(pairs([at('10:00:00', 61.003)], rows(TRADE_MATCH_RULES.rows, 5))).toEqual([]);
    expect(performance.now() - began).toBeLessThan(1500);
  });
});

// ─── Through the app ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/feeds/trading-212/orders/sync', () => {
  let dir: string;
  let app: App;
  let orders: Item[];
  let writes: string[];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-orders-app-'));
    orders = [...ALL];
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', FINANCE_T212_API_KEY: CFG.apiKey, FINANCE_T212_API_SECRET: CFG.apiSecret });
    config.webDist = path.join(dir, 'no-web');
    // Its own clock runs ahead of its rate limits, so nothing here waits for them.
    let clock = Date.now();
    const client = new Trading212Client(CFG, { fetch: fakeT212(() => orders).fetch, now: () => (clock += 10_000) });
    app = await createApp(config, { version: 'test', env: {}, inbox: false, feed: { client, wait: () => Promise.resolve() } });
    await app.ctx.store.upsertAccount(AccountSchema.parse({ id: 'example-invest', name: 'Example Invest', type: 'gia', institutionId: 'trading-212', last4: '5432', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }));
    writes = [];
    app.ctx.store.on('change', (e: { message: string }) => writes.push(e.message));
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = (method: string, url: string, body?: unknown) => app.app.request(url, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const sync = async (body?: unknown) => {
    const res = await call('POST', '/api/feeds/trading-212/orders/sync', body);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as FeedOrdersSyncResponse;
  };
  const pending = (id: string) => app.ctx.imports.getPending(id)!;
  const rowsOf = (r: ImportRecord) => r.draft!.sections.flatMap((s) => s.transactions);

  it('puts the filled ones in one import that waits for you, and writes nothing to data/', async () => {
    const r = await sync();
    expect(r).toMatchObject({ created: 3, skipped: 4, left: { recorded: 0, waiting: 0, leftOutByYou: 0, notFilled: 3, notTrades: 1 }, more: false, partFilled: [{ orderId: '105-5105', date: '2026-07-07', ticker: 'EXAl_EQ', side: 'buy', units: 2 }] });
    const record = pending(r.importId!);
    expect(record).toMatchObject({ status: 'review', origin: 'feed', hintAccountId: 'example-invest', extraction: { engine: 'csv', detail: 'Trading 212 API orders' } });
    expect(record.draft!.sections.map((s) => s.target)).toEqual([{ mode: 'existing', accountId: 'example-invest' }]);
    expect(rowsOf(record).map((t) => [t.status, t.include, t.category, t.detail?.sourceId])).toEqual([['new', true, 'trade', '101'], ['new', true, 'trade', '102'], ['new', true, 'trade', '103'], ['new', false, 'trade', '105-5105']]);
    expect(rowsOf(record).every((t) => t.detail?.raw?.['Order payload'] && t.detail.attributes?.[API_ORDER_ATTRIBUTE])).toBe(true);
    // Nothing at all is recorded until you commit it.
    expect(writes).toEqual([]);
    expect(app.ctx.store.transactions()).toEqual([]);
    expect(app.ctx.store.balances()).toEqual([]);
    expect(app.ctx.store.imports).toEqual([]);
    expect(app.ctx.feeds.status()).toMatchObject({ orders: { count: 7, complete: true } });
    // The key and the account's number are nowhere in it.
    const text = JSON.stringify(record) + (await app.ctx.imports.work.readFile(record.document)).toString('utf8');
    for (const secret of [CFG.apiKey, CFG.apiSecret, String(ACCOUNT_NUMBER)]) expect(text).not.toContain(secret);
  });

  it('asked again makes no second import, waiting, committed or added to since', async () => {
    const first = await sync();
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 0, waiting: 3 } });
    expect(app.ctx.imports.listPending()).toHaveLength(1);
    // One more is filled: only that one is new.
    orders = [...orders, item({ id: 110, at: '2026-07-10T09:00:00.000Z', units: 3, net: 15, taxes: [] })];
    const second = await sync();
    expect(second).toMatchObject({ created: 1, left: { waiting: 3 } });
    expect(rowsOf(pending(second.importId!)).map((t) => t.detail?.sourceId)).toEqual(['110']);
    // Committed, they are the account's trades, whole, and are never offered again.
    await app.ctx.imports.commit(first.importId!);
    await app.ctx.imports.commit(second.importId!);
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 4, waiting: 0 } });
    const rows = app.ctx.store.transactions('example-invest');
    expect(rows.map((t) => [t.sourceId, t.category, tradeOf(t)?.side, tradeOf(t)?.units])).toEqual([['101', 'trade', 'buy', 10], ['102', 'trade', 'buy', 1], ['103', 'trade', 'sell', 4.1], ['110', 'trade', 'buy', 3]]);
    // A list of trades says nothing of the other days: none is counted as covered.
    expect(importIntervals(app.ctx.store, 'example-invest')).toEqual([]);
  });

  it('two at once are one', async () => {
    const [a, b] = await Promise.all([sync(), sync()]);
    expect([a.importId, a.created]).toEqual([b.importId, b.created]);
    expect(app.ctx.imports.listPending()).toHaveLength(1);
  });

  const EXPORT = [
    'Action,Time (UTC),ISIN,Ticker,Name,Notes,ID,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total,Currency (Total),Stamp duty reserve tax,Currency (Stamp duty reserve tax),Currency conversion fee,Currency (Currency conversion fee)',
    'Market buy,2026-07-02 09:00:00+00:00,GB00EXAMPLE1,EXA,Example Holdings plc,,EOF900,10.0000000000,500.0000000000,GBX,100.00000000,50.25,GBP,0.25,GBP,,',
    'Market buy,2026-07-03 14:30:00+00:00,US00EXAMPLE2,EXUS,Example Widgets Inc,,EOF901,1.0000000000,40.0000000000,USD,1.25000000,32.05,GBP,,,0.05,GBP',
  ].join('\n');
  const upload = async () => {
    const { record } = await app.ctx.imports.create({ fileName: 'export.csv', bytes: Buffer.from(EXPORT), origin: 'upload', hintAccountId: 'example-invest' });
    while (['queued', 'processing'].includes(pending(record!.id).status)) await new Promise((r) => setTimeout(r, 10));
    return record!.id;
  };

  it('trades already in Trading 212’s own export are not offered again, waiting or recorded', async () => {
    const id = await upload();
    expect(await sync()).toMatchObject({ created: 1, left: { waiting: 2, recorded: 0 } });
    await app.ctx.imports.commit(id);
    expect(await sync()).toMatchObject({ created: 0, left: { waiting: 1, recorded: 2 } });
  });

  it('and an export uploaded after them adds none of them twice, though it numbers them otherwise', async () => {
    const { importId } = await sync();
    const id = await upload();
    await app.ctx.imports.commit(importId!);
    await app.ctx.imports.redraftWaiting();
    expect(rowsOf(pending(id)).map((t) => t.status)).toEqual(['duplicate', 'duplicate']);
    // Committed as it was drafted before, the check at the last moment finds them too.
    await app.ctx.imports.commit(id).catch(() => undefined);
    expect(app.ctx.store.transactions('example-invest')).toHaveLength(3);
  });

  // ── One order, in other parts ──
  const PARTS = [item({ id: 200, fillId: 1, units: 4, ordered: 10, net: 20, taxes: [] }), item({ id: 200, fillId: 2, units: 6, ordered: 10, net: 30, taxes: [], at: '2026-07-02T09:01:00.000Z' })];
  const HEAD = EXPORT.split('\n')[0]!;
  const line = (id: string, units: number, cash: number, o: { at?: string; side?: string } = {}) => `Market ${o.side ?? 'buy'},${o.at ?? '2026-07-02 09:00:00'}+00:00,GB00EXAMPLE1,EXA,Example Holdings plc,,${id},${units.toFixed(10)},500.0000000000,GBX,100.00000000,${cash.toFixed(2)},GBP,,,,`;
  const uploadRows = async (...lines: string[]) => {
    const { record } = await app.ctx.imports.create({ fileName: `export-${lines.length}-${lines[0]!.length}-${Math.random()}.csv`, bytes: Buffer.from([HEAD, ...lines].join('\n')), origin: 'upload', hintAccountId: 'example-invest' });
    while (['queued', 'processing'].includes(pending(record!.id).status)) await new Promise((r) => setTimeout(r, 10));
    return record!.id;
  };
  const held = () => app.ctx.store.transactions('example-invest').reduce((n, t) => n + (tradeOf(t)?.units ?? 0), 0);

  it('an order the API gives in two fills is the one row its export has, whichever is recorded first', async () => {
    orders = [...PARTS];
    await app.ctx.imports.commit(await uploadRows(line('EOF900', 10, 50)));
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 2, waiting: 0 } });
    expect(held()).toBe(10);
  });

  it('the export’s one row, uploaded after its fills are recorded, is a duplicate that says so', async () => {
    orders = [...PARTS];
    await app.ctx.imports.commit((await sync()).importId!);
    const id = await uploadRows(line('EOF900', 10, 50), line('EOF901', 3, 15, { at: '2026-07-09 09:00:00' }));
    expect(rowsOf(pending(id)).map((t) => [t.status, t.include])).toEqual([['duplicate', false], ['new', true]]);
    expect(pending(id).draft!.notes.join()).toMatch(/A row here and 2 recorded are one order in different parts: 10 units of EXA bought on 2 Jul/);
    await app.ctx.imports.commit(id);
    expect(held()).toBe(13);
  });

  it('nor is an order of one fill recorded beside the two rows its export has it in, either way round', async () => {
    const one = item({ id: 210, units: 10, net: 50, taxes: [] });
    orders = [one];
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 4, 20), line('EOF2', 6, 30)));
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 1 } });
    orders = [one, item({ id: 212, at: '2026-07-20T09:00:00.000Z', units: 5, net: 25, taxes: [] })];
    // The other way round: 212 is recorded from the API, then its export has it as 2 and 3.
    const r = await sync();
    expect(r).toMatchObject({ created: 1 });
    await app.ctx.imports.commit(r.importId!);
    const id = await uploadRows(line('EOF3', 2, 10, { at: '2026-07-20 09:00:00' }), line('EOF4', 3, 15, { at: '2026-07-20 09:00:00' }));
    expect(rowsOf(pending(id)).map((t) => t.status)).toEqual(['duplicate', 'duplicate']);
    expect(held()).toBe(15);
  });

  it('both waiting, the second committed finds the first has recorded it', async () => {
    orders = [...PARTS];
    const { importId } = await sync();
    const id = await uploadRows(line('EOF900', 10, 50));
    await app.ctx.imports.commit(id);
    const filed = await app.ctx.imports.commit(importId!);
    expect(filed.result).toMatchObject({ transactionsAdded: 0 });
    expect(held()).toBe(10);
  });

  it('when the units agree and the money does not, it is left out for you to check, and commits nothing by itself', async () => {
    orders = [...PARTS];
    await app.ctx.imports.commit(await uploadRows(line('EOF900', 10, 58)));
    const r = await sync();
    expect(r).toMatchObject({ created: 2 });
    const rows = rowsOf(pending(r.importId!));
    expect(rows.map((t) => [t.status, t.include])).toEqual([['possible_duplicate', false], ['possible_duplicate', false]]);
    expect(pending(r.importId!).draft!.notes.join()).toMatch(/2 rows here and one recorded are one order in different parts.*but the money differs/);
    expect(app.ctx.imports.readiness(pending(r.importId!)).ready).toBe(false);
    await app.ctx.imports.commit(r.importId!);
    expect(held()).toBe(10);
  });

  it('one fill under other money is checked too, and a second order alike is still its own', async () => {
    orders = [item({ id: 220, units: 10, net: 50, taxes: [] })];
    await app.ctx.imports.commit((await sync()).importId!);
    // The export has the charges in its total, where the API's left them out.
    const id = await uploadRows(line('EOF1', 10, 50.25), line('EOF2', 10, 50.25, { at: '2026-07-02 15:00:00' }));
    expect(rowsOf(pending(id)).map((t) => t.status).sort()).toEqual(['new', 'possible_duplicate']);
  });

  it('a fill never takes the row of another order of its size', async () => {
    // 5 + 5 for one order and 5 for another; the export has 10, and 5.
    orders = [item({ id: 230, fillId: 1, units: 5, ordered: 10, net: 25, taxes: [] }), item({ id: 230, fillId: 2, units: 5, ordered: 10, net: 25, taxes: [] }), item({ id: 231, units: 5, net: 25, taxes: [] })];
    const export2 = [line('EOF1', 10, 50), line('EOF2', 5, 25)];
    await app.ctx.imports.commit(await uploadRows(...export2));
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 3 } });
    expect(held()).toBe(15);
  });

  it('and the other way round, none of the export’s rows is recorded beside them unseen', async () => {
    orders = [item({ id: 230, fillId: 1, units: 5, ordered: 10, net: 25, taxes: [] }), item({ id: 230, fillId: 2, units: 5, ordered: 10, net: 25, taxes: [] }), item({ id: 231, units: 5, net: 25, taxes: [] })];
    await app.ctx.imports.commit((await sync()).importId!);
    const id = await uploadRows(line('EOF1', 10, 50), line('EOF2', 5, 25));
    expect(rowsOf(pending(id)).every((t) => t.status !== 'new' && !t.include)).toBe(true);
    await app.ctx.imports.commit(id);
    expect(held()).toBe(15);
  });

  // ── A second order like the first ──
  const buy = (id: number, at: string, units: number, net: number, o: Partial<Given> = {}) => item({ id, at, units, ordered: units, net, price: (net / units) * 100, taxes: [], ...o });
  const inParts = (id: number, minute: string, parts: [number, number][]) => parts.map(([units, net], i) => buy(id, `${minute}:0${i}.000Z`, units, net, { fillId: id * 10 + i, ordered: parts.reduce((n, [u]) => n + u, 0) }));
  /** Orders the export does not have are new, ticked, unmentioned, and recorded; asked again, there are none. */
  const offers = async (ids: string[], units: number) => {
    const r = await sync();
    expect(r).toMatchObject({ created: ids.length });
    expect(rowsOf(pending(r.importId!)).map((t) => [t.detail?.sourceId, t.status, t.include])).toEqual(ids.map((id) => [id, 'new', true]));
    expect(pending(r.importId!).draft!.notes.filter((n) => !n.startsWith('Filled orders read'))).toEqual([]);
    await app.ctx.imports.commit(r.importId!);
    expect(held()).toBeCloseTo(units, 6);
    expect(await sync()).toMatchObject({ created: 0, left: { leftOutByYou: 0, recorded: orders.length } });
  };
  const FIRST = buy(201, '2026-07-02T09:00:00.000Z', 10, 50);
  it.each([
    ['at another price', 51],
    ['at the same price', 50],
  ])('later that day, of the same units %s, is offered, and never taken for the first', async (_, net) => {
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 10, 50)));
    orders = [FIRST, buy(202, '2026-07-02T14:00:00.000Z', 10, net)];
    await offers(['202'], 20);
  });
  it('that comes to two others together is offered', async () => {
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 4, 20), line('EOF2', 6, 30, { at: '2026-07-02 10:00:00' })));
    orders = [buy(201, '2026-07-02T09:00:00.000Z', 4, 20), buy(202, '2026-07-02T10:00:00.000Z', 6, 30), buy(203, '2026-07-02T14:00:00.000Z', 10, 50)];
    await offers(['203'], 20);
  });
  it('filled in parts that come to the first is offered', async () => {
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 10, 50)));
    orders = [FIRST, ...inParts(202, '2026-07-02T14:00', [[4, 20], [6, 30]])];
    await offers(['202-2020', '202-2021'], 20);
  });
  it('one each day, with an export that stops short, is offered from where it stops', async () => {
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 1, 5, { at: '2026-07-06 09:00:00' }), line('EOF2', 1, 5.05, { at: '2026-07-07 09:00:00' })));
    orders = [buy(201, '2026-07-06T09:00:00.000Z', 1, 5), buy(202, '2026-07-07T09:00:00.000Z', 1, 5.05), buy(203, '2026-07-08T09:00:00.000Z', 1, 5.12)];
    await offers(['203'], 3);
  });
  it('in an export that has only the later ones is new, not the order recorded', async () => {
    orders = [FIRST];
    await app.ctx.imports.commit((await sync()).importId!);
    const statuses = async (...lines: string[]) => rowsOf(pending(await uploadRows(...lines))).map((t) => [t.detail?.sourceId, t.status, t.include]);
    // The next day's; and later that day, two that come to it.
    expect(await statuses(line('EOF2', 10, 51.2, { at: '2026-07-03 09:00:00' }))).toEqual([['EOF2', 'new', true]]);
    expect(await statuses(line('EOF2', 4, 20, { at: '2026-07-02 11:00:00' }), line('EOF3', 6, 30, { at: '2026-07-02 12:00:00' }))).toEqual([['EOF2', 'new', true], ['EOF3', 'new', true]]);
    expect(await statuses(line('EOF1', 10, 50), line('EOF2', 10, 50, { at: '2026-07-02 14:00:00' }))).toEqual([['EOF1', 'duplicate', false], ['EOF2', 'new', true]]);
    // Alone, and like the one recorded in all but its time, it is new, and the import says what it was taken for.
    const alone = await uploadRows(line('EOF2', 10, 50, { at: '2026-07-02 14:00:00' }));
    expect(rowsOf(pending(alone)).map((t) => [t.status, t.include])).toEqual([['new', true]]);
    expect(pending(alone).draft!.notes.join()).toMatch(/10 units of EXA bought on 2 Jul 2026 at 10:00 are recorded, for the same money\. The one here is at 15:00, so it is taken as another order/);
  });
  it('asked for since its day is offered, whatever is recorded of the day before', async () => {
    orders = [buy(201, '2026-07-06T09:00:00.000Z', 1, 5)];
    await app.ctx.imports.commit((await sync()).importId!);
    orders = [...orders, buy(202, '2026-07-07T09:00:00.000Z', 1, 5.12)];
    const r = await sync({ since: '2026-07-07' });
    expect(r).toMatchObject({ created: 1, left: { recorded: 0 } });
    expect(rowsOf(pending(r.importId!)).map((t) => [t.detail?.sourceId, t.status])).toEqual([['202', 'new']]);
  });
  it('with both waiting is still its own at commit, when the export’s has been recorded meanwhile', async () => {
    const id = await uploadRows(line('EOF1', 10, 50));
    orders = [FIRST, buy(202, '2026-07-02T14:00:00.000Z', 10, 50)];
    const r = await sync();
    expect(r).toMatchObject({ created: 1, left: { waiting: 1 } });
    await app.ctx.imports.commit(id);
    await app.ctx.imports.commit(r.importId!);
    expect(held()).toBe(20);
  });
  it.each(['refreshed', 'read again', 'redrafted'] as const)('never stamps trading212.* onto an export row when a waiting orders import is %s', async (how) => {
    orders = [FIRST, buy(202, '2026-07-20T09:00:00.000Z', 3, 15)];
    const a = await sync();
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 10, 50)));
    if (how === 'refreshed') await app.ctx.imports.refreshDraft(a.importId!);
    else if (how === 'read again') {
      await app.ctx.imports.reprocess(a.importId!);
      while (['queued', 'processing'].includes(pending(a.importId!).status)) await new Promise((r) => setTimeout(r, 10));
    } else await app.ctx.imports.redraftWaiting();
    await app.ctx.imports.commit(a.importId!);
    expect(held()).toBe(13);
    expect(app.ctx.store.transactions('example-invest').find((r) => r.sourceId === 'EOF1')?.attributes?.['trading212.orderId']).toBeUndefined();
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 2 } });
  });
  it('stays recorded across a real app restart when an export committed while orders waited', async () => {
    orders = [FIRST, buy(202, '2026-07-20T09:00:00.000Z', 3, 15)];
    const a = await sync();
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 10, 50)));
    const before = rowsOf(pending(a.importId!)).map((t) => [t.status, t.include]);
    await app.close();
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', FINANCE_T212_API_KEY: CFG.apiKey, FINANCE_T212_API_SECRET: CFG.apiSecret });
    config.webDist = path.join(dir, 'no-web');
    let clock = Date.now();
    app = await createApp(config, { version: 'test', env: {}, inbox: true, feed: { client: new Trading212Client(CFG, { fetch: fakeT212(() => orders).fetch, now: () => (clock += 10_000) }), wait: () => Promise.resolve() } });
    for (let i = 0; i < 100 && JSON.stringify(rowsOf(pending(a.importId!)).map((t) => [t.status, t.include])) === JSON.stringify(before); i++) await new Promise((r) => setTimeout(r, 25));
    await app.ctx.imports.commit(a.importId!);
    expect(held()).toBe(13);
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 2 } });
  }, 30_000);
  it('an order in ten parts is one order, whichever source has it in parts', async () => {
    orders = inParts(240, '2026-07-02T09:00', Array.from({ length: 10 }, () => [1, 5]));
    await app.ctx.imports.commit(await uploadRows(line('EOF1', 10, 50)));
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 10 } });
    orders = [buy(241, '2026-07-09T09:00:00.000Z', 10, 50)];
    await app.ctx.imports.commit(await uploadRows(...Array.from({ length: 10 }, (_, i) => line(`EOF2${i}`, 1, 5, { at: `2026-07-09 09:00:0${i}` }))));
    expect(await sync()).toMatchObject({ created: 0, left: { recorded: 11 } });
    expect(held()).toBe(20);
  });
  it('one the app left out to check is no decision of yours: it is offered until something records it', async () => {
    orders = [...PARTS];
    await app.ctx.imports.commit(await uploadRows(line('EOF900', 10, 58)));
    const first = await sync();
    expect(rowsOf(pending(first.importId!)).map((t) => t.status)).toEqual(['possible_duplicate', 'possible_duplicate']);
    await app.ctx.imports.commit(first.importId!);
    const again = await sync();
    expect(again).toMatchObject({ created: 2, left: { leftOutByYou: 0 } });
    // Ticked by you, they are recorded, and that is the end of it.
    const draft = structuredClone(pending(again.importId!).draft!);
    for (const t of draft.sections[0]!.transactions) t.include = true;
    await app.ctx.imports.commit(again.importId!, draft);
    expect(await sync()).toMatchObject({ created: 0, left: { leftOutByYou: 0, recorded: 2 } });
  });

  // ── Called off part way ──
  it('an order called off part way is in the import, unticked and saying why, even when it is all there is', async () => {
    orders = [PART_FILLED];
    const r = await sync();
    expect(r).toMatchObject({ created: 0, partFilled: [{ orderId: '105-5105', units: 2 }] });
    const record = pending(r.importId!);
    expect(record.draft!.notes.join()).toMatch(/An order was called off after part of it was filled: 2 of 10 units bought on 7 Jul 2026 \(Market buy · Example Holdings plc\)\. Those units and their money did move/);
    expect(rowsOf(record)).toMatchObject([{ include: false, uncertain: expect.stringMatching(/^Only 2 of the 10 units ordered were bought before the order was called off\. They did move: tick it/) as string }]);
    expect(app.ctx.imports.readiness(record)).toMatchObject({ ready: false });
    // Ticked, it is a trade like any other; asked again, it is not offered twice.
    expect(await sync()).toMatchObject({ created: 0, left: { waiting: 0 } });
    expect(app.ctx.imports.listPending()).toHaveLength(1);
    const draft = structuredClone(record.draft!);
    draft.sections[0]!.transactions[0]!.include = true;
    await app.ctx.imports.commit(r.importId!, draft);
    expect(held()).toBe(2);
    expect(await sync()).toMatchObject({ created: 0, partFilled: [] });
  });

  // ── Left out by you ──
  it('an order you left out when you filed the import is not offered again; one you discarded is', async () => {
    orders = [PENCE_BUY, DOLLAR_BUY, PART_FILLED];
    const first = await sync();
    await app.ctx.imports.discard(first.importId!);
    const second = await sync();
    expect(second).toMatchObject({ created: 2, left: { leftOutByYou: 0 } });
    const draft = structuredClone(pending(second.importId!).draft!);
    draft.sections[0]!.transactions[0]!.include = false;
    await app.ctx.imports.commit(second.importId!, draft);
    for (let i = 0; i < 2; i++) expect(await sync()).toMatchObject({ created: 0, skipped: 3, left: { recorded: 1, leftOutByYou: 1, notFilled: 1 } });
    // The one called off part way was unticked by the app, not by you: it is there again to tick, alone, once.
    expect(app.ctx.imports.listPending().map((r) => rowsOf(r).map((t) => [t.detail?.sourceId, t.include]))).toEqual([[['105-5105', false]]]);
    // One filled since is offered alone.
    orders = [...orders, item({ id: 120, at: '2026-07-12T09:00:00.000Z', units: 3, net: 15, taxes: [] })];
    expect(await sync()).toMatchObject({ created: 1, left: { leftOutByYou: 1 } });
  });

  // ── What an account is worth ──
  it('orders say nothing of how up to date the account’s value is, nor of the days between them', async () => {
    const old = addDays(today(), -120);
    await app.ctx.store.addBalances([{ id: 'bal_00000000000000aa', accountId: 'example-invest', date: old, balance: 1000, currency: 'GBP', kind: 'statement', source: {}, createdAt: `${old}T00:00:00Z` }], 'a valuation');
    const look = () => {
      const s = app.ctx.analytics.accountSummaries().find((x) => x.id === 'example-invest')!;
      return { asOf: s.asOf, stale: s.stale, listed: app.ctx.analytics.health().stale.map((x) => x.accountId), due: app.ctx.analytics.monthly().items.find((x) => x.accountId === 'example-invest')?.due };
    };
    const before = look();
    expect(before).toEqual({ asOf: old, stale: true, listed: ['example-invest'], due: true });
    orders = [item({ id: 300, at: `${addDays(today(), -60)}T09:00:00.000Z`, units: 1, net: 5, taxes: [] }), item({ id: 301, at: `${addDays(today(), -2)}T09:00:00.000Z`, units: 1, net: 5, taxes: [] })];
    await app.ctx.imports.commit((await sync()).importId!);
    expect(app.ctx.store.transactions('example-invest')).toHaveLength(2);
    expect(look()).toEqual(before);
    expect(coveredIntervals(app.ctx.store, app.ctx.store.account('example-invest')!)).toEqual([]);
    // A row of any other source still says how far its data goes.
    await app.ctx.imports.commit(await uploadRows(line('EOF9', 7, 35, { at: `${addDays(today(), -1)} 09:00:00` })));
    expect(look()).toMatchObject({ asOf: addDays(today(), -1), stale: false });
  });

  it('takes a day to start from, and refuses anything else', async () => {
    expect(await sync({ since: '2026-07-06' })).toMatchObject({ created: 1, more: false });
    expect((await call('POST', '/api/feeds/trading-212/orders/sync', { since: 'last week' })).status).toBe(400);
    expect((await call('POST', '/api/feeds/trading-212/orders/sync', { since: '2026-07-06', commit: true })).status).toBe(400);
    expect((await call('POST', '/api/feeds/example-other/orders/sync')).status).toBe(404);
  });

  it('says why when the readings are linked to no account here, and makes no import', async () => {
    await app.ctx.store.upsertAccount({ ...app.ctx.store.account('example-invest')!, last4: '0000' });
    const res = await call('POST', '/api/feeds/trading-212/orders/sync');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/ends in 5432/);
    expect(app.ctx.imports.listPending()).toEqual([]);
  });

  it('is the owner’s to ask for: an agent’s token may not', async () => {
    const { token } = await app.ctx.tokens.create({ name: 'Example agent', scopes: ['imports', 'records', 'jobs'], days: 1 });
    for (const url of ['/api/feeds/trading-212/orders/sync', '/api/feeds/market-data/refresh']) {
      const res = await app.app.request(url, { method: 'POST', headers: { host: '127.0.0.1', authorization: `Bearer ${token}` } });
      expect(res.status, url).toBe(403);
    }
    expect(app.ctx.imports.listPending()).toEqual([]);
  });
});
