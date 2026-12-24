// An investment account after its last valuation, at prices published since (docs/FORMULAS.md §9, "After
// the last valuation"): what its holdings are worth then, marked an estimate and from which snapshot, and
// the valuation alone when the prices are missing, old or cannot be believed. Invented names and figures.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BalanceEngine, type BalanceSource } from '../src/server/analytics/balances';
import { accountSummary, estateOn } from '../src/server/analytics/estate';
import { investments } from '../src/server/analytics/investments';
import { forwardValue, PRICE_RULES, PriceBook } from '../src/server/analytics/prices';
import { fxBookOf } from '../src/server/analytics/fx';
import { applyRecords } from '../src/server/records';
import { Store } from '../src/server/store';
import { balanceId, holdingsId, transactionId } from '../src/server/ids';
import { addDays, today } from '../src/shared/dates';
import { sumMoney, toMinor } from '../src/shared/money';
import { AccountSchema, HoldingSchema, HoldingsSnapshotSchema, InstrumentSchema, ResearchSchema, TransactionSchema, type Account, type BalanceSnapshot, type HoldingsSnapshot, type Instrument, type Research, type Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const D0 = addDays(today(), -10);
const day = (n: number) => addDays(D0, n);

const account = (a: Partial<Account> = {}): Account => AccountSchema.parse({ id: 'example-invest', name: 'Example Invest', type: 'gia', createdAt: stamp, updatedAt: stamp, ...a });
const instrument = (id: string, i: Partial<Instrument> = {}): Instrument => InstrumentSchema.parse({ id, name: `Example ${id} Fund`, ticker: id.toUpperCase(), aliases: [], createdAt: stamp, updatedAt: stamp, ...i });
let n = 0;
const prices = (instrumentId: string, points: [string, number][], currency = 'GBP'): Research =>
  ResearchSchema.parse({ id: `res_${(++n).toString(16).padStart(16, '0')}`, kind: 'instrument.prices', subject: { instrumentId }, asOf: points.at(-1)![0], data: { currency, points: points.map(([date, price]) => ({ date, price })) }, sources: [{ title: 'Example prices', url: 'https://example.com' }], confidence: 'medium', provenance: { setBy: 'agent', session: 'test' }, createdAt: stamp });
const rates = (base: string, points: [string, number][]): Research =>
  ResearchSchema.parse({ id: `res_${(++n).toString(16).padStart(16, '0')}`, kind: 'fx.rates', subject: { topic: `fx:${base}` }, asOf: points.at(-1)![0], data: { base, quote: 'GBP', points: points.map(([date, rate]) => ({ date, rate })) }, sources: [{ title: 'Example rates', url: 'https://example.com' }], confidence: 'high', provenance: { setBy: 'agent', session: 'test' }, createdAt: stamp });
const holding = (ticker: string, units: number | undefined, value: number) => HoldingSchema.parse({ name: `Example ${ticker} Fund`, ticker: ticker.toUpperCase(), value, currency: 'GBP', ...(units === undefined ? {} : { units }) });
const snapshot = (holdings: ReturnType<typeof holding>[], cash: number | undefined, date = D0, accountId = 'example-invest'): HoldingsSnapshot => {
  const total = sumMoney([...holdings.map((h) => h.value), cash ?? 0]);
  return HoldingsSnapshotSchema.parse({ id: holdingsId(accountId, date, total), accountId, date, holdings, ...(cash === undefined ? {} : { cash }), totalValue: total, source: {}, createdAt: stamp });
};
const valuation = (balance: number, date = D0, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: balanceId('example-invest', date, balance, 'statement'), accountId: 'example-invest', date, balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp, ...extra });
const row = (date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => TransactionSchema.parse({ id: transactionId('example-invest', date, amount, description, ++n), accountId: 'example-invest', date, amount, currency: 'GBP', description, source: {}, createdAt: stamp, ...extra });
const trade = (date: string, side: 'buy' | 'sell', symbol: string, units: number, cash: number) => row(date, side === 'buy' ? -cash : cash, `${side} ${symbol}`, { category: 'trade', trade: { side, symbol: symbol.toUpperCase(), units } });

function engineOf(o: { account?: Partial<Account>; balances: BalanceSnapshot[]; holdings?: HoldingsSnapshot[]; rows?: Transaction[]; instruments?: Instrument[]; research?: Research[]; fx?: Record<string, number> }): BalanceEngine {
  const source = {
    accounts: [account(o.account)],
    transactions: () => [...(o.rows ?? [])].sort((a, b) => a.date.localeCompare(b.date)),
    balances: () => o.balances,
    holdings: () => o.holdings ?? [],
    instruments: o.instruments ?? [instrument('alpha'), instrument('beta')],
    research: o.research ?? [],
    figures: [],
    settings: { fx: o.fx ?? {} },
  } as unknown as BalanceSource;
  return new BalanceEngine(source);
}
const on = (e: BalanceEngine, n: number) => e.balanceOn('example-invest', day(n))!;

describe('after the last valuation', () => {
  const held = [holding('alpha', 10, 1000), holding('beta', 20, 500)];
  const base = { balances: [valuation(1600)], holdings: [snapshot(held, 100)] };

  it('is the units held at the day’s published prices, with the cash, marked an estimate and from which holdings', () => {
    const e = engineOf({ ...base, research: [prices('alpha', [[D0, 100], [day(1), 102], [day(2), 110]]), prices('beta', [[D0, 25], [day(1), 24], [day(2), 26]])] });
    expect(on(e, 0)).toEqual({ value: 1600, gbp: 1600, estimated: false, basis: { date: D0, kind: 'balance' } });
    // 10 × 102 + 20 × 24 + 100, then 10 × 110 + 20 × 26 + 100.
    expect(on(e, 1)).toEqual({ value: 1600, gbp: 1600, estimated: true, estimatedFrom: D0, basis: { date: D0, kind: 'balance', prices: true } });
    expect(on(e, 2)).toMatchObject({ value: 1720, gbp: 1720, estimated: true, estimatedFrom: D0 });
    // Through a weekend at the last price.
    expect(on(e, 4)).toMatchObject({ value: 1720, estimated: true });
    // The valuation is still the newest data there is.
    expect(e.lastDataDate('example-invest')).toBe(D0);
    expect(e.info('example-invest')).toMatchObject({ lastSnapshot: D0, anchors: 1 });
  });

  it('with no prices since, or only old ones, it is the last valuation as it always was', () => {
    const plain = { value: 1600, gbp: 1600, estimated: false, basis: { date: D0, kind: 'balance' } };
    expect(on(engineOf(base), 5)).toEqual(plain);
    expect(on(engineOf({ ...base, research: [prices('alpha', [[day(-1), 99], [D0, 100]])] }), 5)).toEqual(plain);
    const stopped = engineOf({ ...base, research: [prices('alpha', [[D0, 100], [day(1), 110]]), prices('beta', [[D0, 25], [day(1), 25]])] });
    expect(on(stopped, 1 + PRICE_RULES.forwardStaleDays)).toMatchObject({ value: 1700, estimated: true });
    expect(on(stopped, 2 + PRICE_RULES.forwardStaleDays)).toEqual(plain);
    // No holdings, no instruments: nothing to value.
    expect(on(engineOf({ balances: base.balances, research: [prices('alpha', [[day(1), 110]])] }), 2)).toEqual(plain);
  });

  it('a price in another currency counts at the rate published for its day, and not at all without one', () => {
    const usd = prices('alpha', [[D0, 125], [day(1), 131], [day(2), 131]], 'USD');
    const beta = prices('beta', [[D0, 25], [day(1), 25], [day(2), 25]]);
    const e = engineOf({ ...base, research: [usd, beta, rates('USD', [[D0, 0.8], [day(1), 0.8], [day(2), 0.75]])], fx: { USD: 0.5 } });
    // 10 × $131 at 0.8, then at 0.75.
    expect(on(e, 1)).toMatchObject({ value: 1648, estimated: true });
    expect(on(e, 2)).toMatchObject({ value: 1582.5, estimated: true });
    // Settings' one rate is no day's rate: the dollar fund stays as it was valued, and beta alone is too little to go on.
    expect(on(engineOf({ ...base, research: [usd, beta], fx: { USD: 0.5 } }), 1)).toMatchObject({ value: 1600, estimated: false });
  });

  it('an account in dollars moves in its own currency, and is put in pounds at the day’s rate', () => {
    const dollars = (h: ReturnType<typeof holding>) => ({ ...h, currency: 'USD' });
    const e = engineOf({
      account: { currency: 'USD' },
      balances: [valuation(1000, D0, { currency: 'USD' })],
      holdings: [snapshot([dollars(holding('alpha', 10, 1000))], 0)],
      research: [prices('alpha', [[D0, 100], [day(1), 120]], 'USD'), rates('USD', [[D0, 0.8], [day(1), 0.75]])],
    });
    expect(on(e, 1)).toMatchObject({ value: 1200, gbp: 900, estimated: true, estimatedFrom: D0 });
  });

  it('follows what was bought, sold, paid in and paid out since', () => {
    const research = [prices('alpha', [[D0, 100], [day(1), 100], [day(2), 110], [day(4), 120]]), prices('beta', [[D0, 25], [day(1), 25], [day(2), 25], [day(4), 25]])];
    const e = engineOf({
      ...base,
      research,
      rows: [
        row(day(1), 300, 'Deposit', { category: 'contribution' }),
        trade(day(1), 'buy', 'alpha', 3, 300),
        row(day(2), 12, 'Dividend', { category: 'investment-income' }),
        trade(day(4), 'sell', 'beta', 20, 500),
      ],
    });
    // £300 in, and 3 more units bought with it: 13 × 100 + 500 + 100.
    expect(on(e, 1).value).toBe(1900);
    expect(on(e, 2).value).toBe(13 * 110 + 500 + 100 + 12);
    // Beta sold for £500: 13 × 120, and cash of 100 + 12 + 500.
    expect(on(e, 4).value).toBe(13 * 120 + 612);
  });

  it('a trade in a fund it cannot place changes nothing: cash became a holding, at cost', () => {
    const e = engineOf({ ...base, research: [prices('alpha', [[D0, 100], [day(1), 110]]), prices('beta', [[D0, 25], [day(1), 25]])], rows: [trade(day(1), 'buy', 'gamma', 4, 80)] });
    expect(on(e, 1).value).toBe(1700);
  });

  it('a sale that cannot be followed ends the estimate from its day: what was sold is never still counted', () => {
    const research = [prices('alpha', [[D0, 100], [day(1), 100], [day(4), 110]]), prices('beta', [[D0, 25], [day(1), 25], [day(4), 25]])];
    const sold = (r: Transaction) => engineOf({ ...base, research, rows: [r] });
    const whole = { category: 'trade' };
    for (const r of [
      row(day(2), 1000, 'sell alpha', { ...whole, trade: { side: 'sell', symbol: 'ALPHA' } }),
      row(day(2), 1000, 'Sale of units', whole),
      row(day(2), 1000, 'SOLD EXAMPLE FUND'),
      trade(day(2), 'sell', 'gamma', 10, 1000),
      row(day(2), 0, 'Stock split', { ...whole, trade: { side: 'split', symbol: 'ALPHA', units: 20 } }),
      row(day(2), 0, 'Units changed', whole),
    ]) {
      const e = sold(r);
      expect(on(e, 1), r.description).toMatchObject({ value: 1600, estimated: true });
      expect(on(e, 4), r.description).toEqual({ value: 1600, gbp: 1600, estimated: false, basis: { date: D0, kind: 'balance' } });
    }
    // Money paid out since still counts, from the valuation.
    expect(on(engineOf({ ...base, research, rows: [row(day(2), 1000, 'Sale of units', whole), row(day(3), -1000, 'Withdrawal', { category: 'withdrawal' })] }), 4)).toMatchObject({ value: 600, estimated: false });
  });

  it('a sale of more units than are held ends the estimate from its day too, a day’s trades and all counted', () => {
    const research = [prices('alpha', [[D0, 100], [day(1), 100], [day(4), 110]]), prices('beta', [[D0, 25], [day(1), 25], [day(4), 25]])];
    const from = (...rows: Transaction[]) => engineOf({ ...base, research, rows });
    const valued = { value: 1600, gbp: 1600, estimated: false, basis: { date: D0, kind: 'balance' } };
    for (const rows of [
      [trade(day(2), 'sell', 'alpha', 25, 2500)],
      // By the second sale, and with more bought between.
      [trade(day(1), 'sell', 'alpha', 6, 600), trade(day(2), 'sell', 'alpha', 6, 600)],
      [trade(day(1), 'buy', 'alpha', 2, 200), trade(day(2), 'sell', 'alpha', 12.5, 1250)],
      // Of a fund bought since: 1 unit in, 5 out.
      [trade(day(1), 'buy', 'gamma', 1, 100), trade(day(2), 'sell', 'gamma', 5, 500)],
    ]) {
      const e = from(...rows);
      expect(on(e, 1), rows[0]!.description).toMatchObject({ value: 1600, estimated: true });
      expect(on(e, 4), rows[0]!.description).toEqual(valued);
    }
    // All of it, to a rounding, is followed; so is a sale the day more was bought, whichever comes first.
    expect(on(from(trade(day(2), 'sell', 'alpha', 10.000001, 1000)), 4)).toMatchObject({ value: 1600, estimated: true });
    expect(on(from(trade(day(2), 'sell', 'alpha', 12, 1200), trade(day(2), 'buy', 'alpha', 2, 200)), 4)).toMatchObject({ value: 1600, estimated: true });
    expect(on(from(trade(day(2), 'sell', 'gamma', 3, 300), trade(day(2), 'buy', 'gamma', 3, 300)), 4)).toMatchObject({ value: 1700, estimated: true });
  });

  it('a purchase that gives no units is worth what it cost, and selling it again sells nothing of the rest', () => {
    const research = [prices('alpha', [[D0, 100], [day(4), 110]]), prices('beta', [[D0, 25], [day(4), 25]])];
    const from = (...rows: Transaction[]) => on(engineOf({ ...base, research, rows }), 4);
    expect(from(row(day(1), -90, 'Purchase of units', { category: 'trade' }))).toMatchObject({ value: 1700, estimated: true });
    expect(from(trade(day(1), 'buy', 'gamma', 4, 80), trade(day(2), 'sell', 'gamma', 4, 80))).toMatchObject({ value: 1700, estimated: true });
  });

  it('a fund with no prices stays as it was valued, and too little priced is nothing to go on', () => {
    const some = engineOf({ ...base, research: [prices('alpha', [[D0, 100], [day(1), 110]])] });
    expect(on(some, 1)).toMatchObject({ value: 1700, estimated: true });
    const little = engineOf({ ...base, research: [prices('beta', [[D0, 25], [day(1), 30]])] });
    expect(on(little, 1)).toMatchObject({ value: 1600, estimated: false });
  });

  it('pence taken for pounds, or a split, never moves it a hundredfold, or by half', () => {
    for (const wrong of [10_200, 1.02, 50, 205]) {
      const e = engineOf({ ...base, research: [prices('alpha', [[D0, 100], [day(1), wrong]]), prices('beta', [[D0, 25], [day(1), 25]])] });
      expect(on(e, 1).value, String(wrong)).toBe(1600);
      // The same with no price on the snapshot's own day.
      expect(on(engineOf({ ...base, research: [prices('alpha', [[day(1), wrong]]), prices('beta', [[day(1), 25]])] }), 1).value, String(wrong)).toBe(1600);
    }
  });

  it('another share class standing in gives how it moved, not its price', () => {
    const e = engineOf({ balances: [valuation(1000)], holdings: [snapshot([holding('alpha', 10, 1000)], 0)], research: [prices('alpha', [[D0, 250], [day(1), 275]])] });
    expect(on(e, 1).value).toBe(1100);
  });

  it('holdings from another day are used only when they come to the valuation', () => {
    const research = [prices('alpha', [[day(-3), 100], [D0, 104], [day(1), 110]])];
    const from = (value: number) => engineOf({ balances: [valuation(value)], holdings: [snapshot([holding('alpha', 10, 1000)], 0, day(-3))], research });
    expect(on(from(1041), 1)).toMatchObject({ value: 1101, estimated: true, estimatedFrom: day(-3) });
    // More was paid in than the holdings know of: not a base to work from.
    expect(on(from(2000), 1)).toMatchObject({ value: 2000, estimated: false });
  });

  it('a rough figure you gave is left as you gave it', () => {
    const e = engineOf({ balances: [valuation(1600), valuation(1650, day(1), { approximate: true })], holdings: base.holdings, research: [prices('alpha', [[D0, 100], [day(2), 110]]), prices('beta', [[D0, 25], [day(2), 25]])] });
    expect(on(e, 2)).toMatchObject({ value: 1650, estimated: true });
    expect(on(e, 2).estimatedFrom).toBeUndefined();
  });

  it('a later valuation replaces the estimate, and between the two it meets both', () => {
    const research = [prices('alpha', [[D0, 100], [day(1), 110], [day(3), 120]]), prices('beta', [[D0, 25], [day(3), 25]])];
    const e = engineOf({ balances: [valuation(1600), valuation(1795, day(3))], holdings: base.holdings, research });
    expect(on(e, 3)).toEqual({ value: 1795, gbp: 1795, estimated: false, basis: { date: day(3), kind: 'balance' } });
    expect(on(e, 1).estimatedFrom).toBeUndefined();
    expect(on(e, 1).basis).toMatchObject({ date: D0, to: day(3) });
  });

  it('for any prices and units, is their value to the penny, never below nothing', () => {
    const amount = fc.integer({ min: 100, max: 500_000 });
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5000 }), amount, fc.integer({ min: 75, max: 135 }), amount, (units, pence, percent, cash) => {
        const price = pence / 100;
        const now = Math.round(pence * percent) / 10_000;
        const value = Math.round(units * price * 100) / 100;
        const snap = snapshot([holding('alpha', units, value)], cash / 100);
        const book = new PriceBook([prices('alpha', [[D0, price], [day(1), now]])], fxBookOf({ settings: { fx: {} }, research: [] }));
        const f = forwardValue({ valuation: { date: D0, minor: toMinor(snap.totalValue) }, snapshot: snap, cash: cash / 100, rows: [], isExternal: () => false, external: () => 0, instruments: [instrument('alpha')], prices: book })!;
        const got = f.at(day(1));
        expect(got).toBeDefined();
        expect(Math.abs(got! - (units * now * 100 + cash))).toBeLessThanOrEqual(1);
        expect(got).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 300 },
    );
  });
});

describe('in the app’s figures', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-forward-'));
    store = await Store.open(path.join(dir, 'data'), { watch: false });
    await store.upsertAccount(account());
    await store.addBalances([valuation(1600)], 'valuation');
    await store.addHoldings([snapshot([holding('alpha', 10, 1000), holding('beta', 20, 500)], 100)], 'holdings');
    await store.setInstruments([instrument('alpha'), instrument('beta')], 'funds');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('the account, the estate and Investments say it is an estimate; nothing recorded changes', async () => {
    const before = estateOn(store, new BalanceEngine(store), today());
    expect(before).toMatchObject({ total: 1600, estimated: false });
    await applyRecords(store, {
      provenance: { setBy: 'agent', session: 'test' },
      records: (['alpha', 'beta'] as const).map((id) => ({ type: 'research', record: { kind: 'instrument.prices', subject: { instrumentId: id }, asOf: day(9), data: { currency: 'GBP', points: [{ date: day(9), price: id === 'alpha' ? 120 : 25 }] }, sources: [{ title: 'Example prices', url: 'https://example.com' }], confidence: 'medium' } })),
    });
    const engine = new BalanceEngine(store);
    expect(estateOn(store, engine, today())).toMatchObject({ total: 1800, estimated: true });
    const summary = accountSummary(store, engine, store.account('example-invest')!);
    expect(summary).toMatchObject({ balance: 1800, estimated: true, estimatedFrom: D0, asOf: D0, lastSnapshot: D0 });
    const inv = investments(store, engine).accounts[0]!;
    expect(inv).toMatchObject({ value: 1800, estimated: true, estimatedFrom: D0, asOf: D0 });
    // Its history and its holdings are the valuations' alone.
    expect(inv.history.map((h) => h.value)).toEqual([1600]);
    expect(store.balances('example-invest')).toHaveLength(1);
    // A live reading stands in front of it, and is no estimate.
    const live = { accountId: 'example-invest', value: 1810, at: `${today()}T12:00:00+00:00`, feed: 'Example' };
    expect(accountSummary(store, engine, store.account('example-invest')!, today(), live)).toMatchObject({ balance: 1810, estimated: false });
    expect(accountSummary(store, engine, store.account('example-invest')!, today(), live).estimatedFrom).toBeUndefined();
  });
});
