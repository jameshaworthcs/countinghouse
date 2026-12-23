// Capital Gains Tax from your records (src/server/analytics/cgt.ts), on the return's SA108 page, in Self
// Assessment prep and over the API (FORMULAS.md §23 and §20). Every name, code and figure is invented.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cgtView, cgtYear } from '../src/server/analytics/cgt';
import { selfAssessment, selfAssessmentAlerts } from '../src/server/analytics/selfassessment';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { FORMAT_VERSION, Store } from '../src/server/store';
import type { CgtAdjustmentsResponse, CgtResponse, ReturnBoxView } from '../src/shared/api';
import { CGT_NOT_ADVICE } from '../src/shared/disclaimers';
import { ResearchSchema, type Account, type CgtAdjustment, type CgtAdjustmentInput, type Figure, type HoldingsSnapshot, type Trade, type Transaction } from '../src/shared/schema';
import { tradeOf } from '../src/shared/trades';
import { parseTaxYear } from '../src/shared/uk';
import { importing } from './importing';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
const ty = parseTaxYear(YEAR)!;
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: ty.start, createdAt: stamp, updatedAt: stamp, ...extra });
const WIDGETS = { isin: 'GB00EXAMPLE1', symbol: 'EXA', name: 'Example Widgets plc' };
const FUND = { isin: 'IE00EXAMPLE3', symbol: 'EXFD', name: 'Example World Fund' };
/** A trade as an importer leaves it: the cash that moved, and its parts. */
const deal = (accountId: string, date: string, side: 'buy' | 'sell', units: number, cash: number, share: Partial<Trade> = WIDGETS, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount: side === 'buy' ? -cash : cash, currency: 'GBP', description: `${side} ${share.name ?? ''}`, category: 'trade', trade: { side, units, ...share }, source: {}, ...extra });
const fig = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'GBP', taxYear: YEAR, source: {}, createdAt: stamp, ...extra });
const usdRates = (points: [string, number][]) => ResearchSchema.parse({ id: `res_${hex()}`, kind: 'fx.rates', subject: { topic: 'fx:USD' }, asOf: '2026-01-01', sources: [{ title: 'Example published series' }], confidence: 'high', data: { base: 'USD', quote: 'GBP', points: points.map(([date, rate]) => ({ date, rate })) }, provenance: { setBy: 'agent' }, createdAt: stamp });
const held = (accountId: string, date: string, holdings: HoldingsSnapshot['holdings']): HoldingsSnapshot => ({ id: `hld_${hex()}`, accountId, date, holdings, totalValue: holdings.reduce((s, h) => s + h.value, 0), source: {}, createdAt: stamp });

let dir: string;
let app: App;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-cgt-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.setAccounts([acct('broker', 'gia', { name: 'Example Broker' })]);
  // Every account's records are whole to the day the tests are on, but where a test takes this away.
  await store.addCoverageConfirmations(['broker', 'second', 'third', 'other', 'joint'].map((accountId, i) => ({ id: `cov_00000000000${i}`, accountId, from: '2016-04-06', to: NOW, confirmedAt: stamp })));
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const headers = { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' };
const call = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) => app.app.request(`http://127.0.0.1/api${url}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const add = async (input: CgtAdjustmentInput): Promise<CgtAdjustment> => {
  const res = await call('POST', '/cgt/adjustments', input);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as CgtAdjustment;
};
const deals = (...rows: Transaction[]) => store.addTransactions(rows, 'test');
const ret = () => taxReturn(store, YEAR, undefined, NOW)!;
const box = (key: string): ReturnBoxView | undefined => ret().pages.flatMap((p) => p.boxes).find((b) => b.key === `SA108:${key}`);
const boxes = (...list: string[]) => list.map((b) => box(b)?.value);
const view = (year = YEAR, now = NOW, basicBandLeft = 0) => cgtView(store, parseTaxYear(year)!, { basicBandLeft, basis: 'documents' }, now);
const put = async (key: string, value: unknown) => expect((await call('PUT', '/self-assessment/entry', { taxYear: YEAR, key, value })).status, key).toBe(200);
/** Every question answered with its first choice, or No; and the year's interest known, so nothing but gains is open. */
const answerAll = async () => {
  await store.addFigures([fig('interest_paid', 5, { accountId: 'broker', periodStart: ty.start, periodEnd: ty.end })], 'test');
  for (let i = 0; i < 40; i++) {
    const q = ret().questions.find((x) => x.state === 'unanswered');
    if (!q) return;
    await put(q.key, q.choices ? q.choices[0]!.value : false);
  }
};
const blockers = () => ret().readiness.blockers.map((b) => b.key);
const prep = () => selfAssessment(store, YEAR);
const reasons = () => prep().mayNeedToFile.map((m) => [m.reason, m.requiresNotice]);

describe('the Capital Gains page from your trades', () => {
  it('is worked out, box by box and disposal by disposal, and holds nothing back', async () => {
    await deals(
      deal('broker', '2024-05-01', 'buy', 1000, 10_050, WIDGETS, { trade: { side: 'buy', units: 1000, ...WIDGETS, grossAmount: 10_000, tax: 50 } }),
      deal('broker', '2025-06-02', 'sell', 400, 7_990, WIDGETS, { trade: { side: 'sell', units: 400, ...WIDGETS, grossAmount: 8_000, fee: 10 } }),
      deal('broker', '2025-06-20', 'buy', 100, 1_900),
      deal('broker', '2024-06-03', 'buy', 50, 5_000, FUND),
      deal('broker', '2025-09-01', 'sell', 50, 4_200, FUND),
      deal('broker', '2025-10-01', 'sell', 300, 6_600),
    );
    await answerAll();
    // Widgets: 100 against £1,900 bought back, 300 at £10.05; then 300 at £10.05. The fund lost £800.
    expect(boxes('23', '24', '25', '26', '27')).toEqual([3, 18_800, 1_900 + 3_015 + 10 + 3_015 + 5_000, 3_075 + 3_585, 800]);
    expect(['23', '24', '25', '26', '27'].map((b) => box(b)!.state)).toEqual(Array(5).fill('records'));
    expect(ret().readiness).toMatchObject({ ready: true, blockers: [] });
    // Every box has the disposals behind it, each with what it was matched with.
    for (const b of ['23', '24', '25']) expect(box(b)!.trace.filter((t) => t.disposal), b).toHaveLength(3);
    expect(box('26')!.trace.map((t) => [t.date, t.amount])).toEqual([['2025-06-02', 3_075], ['2025-10-01', 3_585]]);
    expect(box('27')!.trace.map((t) => [t.date, t.amount])).toEqual([['2025-09-01', 800]]);
    expect(box('26')!.trace[0]).toMatchObject({
      label: 'Example Widgets plc: 400 sold (100 bought in the 30 days after, 300 from the pool)',
      ref: { type: 'transaction', accountId: 'broker' },
      disposal: {
        isin: 'GB00EXAMPLE1',
        units: 400,
        grossProceeds: 8_000,
        disposalCosts: 10,
        allowableCost: 4_915,
        gain: 3_075,
        incomplete: false,
        legs: [
          { rule: 'thirty-day', units: 100, proceeds: 1_997.5, allowableCost: 1_900, gain: 97.5, acquiredOn: '2025-06-20', trades: [{ accountName: 'Example Broker', gross: 1_900, fx: { source: 'pounds' } }] },
          { rule: 'section-104', units: 300, proceeds: 5_992.5, allowableCost: 3_015, gain: 2_977.5, pool: { units: 1000, allowableCost: 10_050 } },
        ],
        sales: [{ gross: 8_000, fees: 10, fx: { currency: 'GBP', source: 'pounds' } }],
      },
    });
    // The tax on it is the calculation's, from the same boxes.
    expect(ret().calculation.capitalGains).toMatchObject({ net: 5_860, taxable: 2_860 });
    const v = view();
    expect(v).toMatchObject({ complete: true, summary: { disposals: 3, grossProceeds: 18_800, gains: 6_660, losses: 800, net: 5_860, taxable: 2_860 }, tax: { amount: 686.4 } });
    expect(v.boxes.map((b) => [b.box, b.value])).toEqual([['23', 3], ['24', 18_800], ['25', 12_940], ['26', 6_660], ['27', 800], ['45', 0], ['47', 0]]);
  });

  it('a share sold and bought in an ISA the next day is not bought back: the pool alone', async () => {
    await store.setAccounts([acct('broker', 'gia'), acct('isa', 'stocks_isa'), acct('sipp', 'sipp'), acct('lisa', 'lisa')]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 100, 5_000), ...['isa', 'sipp', 'lisa'].map((a) => deal(a, '2025-06-03', 'buy', 100, 5_010)));
    expect(view().disposals.map((d) => [d.gain, d.legs.map((l) => l.rule)])).toEqual([[4_000, ['section-104']]]);
    // Nor on the same day; and what an ISA sells is no disposal, nor in the pool.
    await deals(deal('isa', '2025-06-02', 'buy', 100, 5_010), deal('isa', '2025-07-02', 'sell', 100, 9_000));
    expect(view()).toMatchObject({ summary: { disposals: 1, gains: 4_000, grossProceeds: 5_000 }, pools: [{ units: 0, allowableCost: 0 }] });
    // In another taxable account it is.
    await store.setAccounts([...store.accounts, acct('other', 'gia')]);
    await deals(deal('other', '2025-06-03', 'buy', 100, 5_010));
    expect(view().disposals.map((d) => [d.gain, d.legs.map((l) => l.rule)])).toEqual([[-10, ['thirty-day']]]);
  });

  it('one share under each platform’s own codes is one pool; a ticker two shares have is neither’s', async () => {
    await store.setAccounts([acct('broker', 'gia'), acct('second', 'gia')]);
    // One prints the ISIN and a ticker, the other a SEDOL (inside the ISIN) and a ticker.
    const [byIsin, bySedol] = [{ isin: 'GB00B0XMPL17', symbol: 'EXPL', name: 'Example plc' }, { sedol: 'B0XMPL1', symbol: 'EXPL.L', name: 'EXAMPLE PLC ORD' }];
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000, byIsin), deal('second', '2024-06-01', 'buy', 100, 3_000, bySedol), deal('second', '2025-06-02', 'sell', 100, 4_500, bySedol));
    expect(view()).toMatchObject({ disposals: [{ key: 'GB00B0XMPL17', allowableCost: 2_000, gain: 2_500 }], pools: [{ units: 100, allowableCost: 2_000 }] });
    await deals(deal('broker', '2025-01-01', 'buy', 5, 50, { isin: 'US00EXAMPLE5', symbol: 'TWIN' }), deal('broker', '2025-01-01', 'buy', 5, 50, { isin: 'CA00EXAMPLE6', symbol: 'TWIN' }), deal('second', '2025-08-01', 'sell', 5, 90, { symbol: 'TWIN' }));
    expect(view().disposals.at(-1)).toMatchObject({ gain: null, problems: expect.arrayContaining([expect.objectContaining({ code: 'identity', text: expect.stringContaining('“TWIN” is 2 different shares') as string })]) as unknown[] });
  });

  it('a joint account gives your half of the units, the proceeds and the cost', async () => {
    const rows = [deal('broker', '2024-05-01', 'buy', 101, 1_000.01), deal('broker', '2025-06-02', 'sell', 33.3333, 900.03, WIDGETS, { trade: { side: 'sell', units: 33.3333, ...WIDGETS, grossAmount: 910.03, fee: 10 } }), deal('broker', '2025-08-02', 'sell', 67.6667, 2_000)];
    await deals(...rows);
    const mine = view();
    await store.setAccounts([acct('broker', 'gia', { ownershipShare: 0.5 })]);
    const half = view();
    expect(half.disposals.map((d) => [d.units, d.grossProceeds, d.disposalCosts, d.allowableCost])).toEqual([[16.66665, 455.02, 5, 165.02], [33.83335, 1_000, 0, 334.99]]);
    // All of it sold, on both: nothing is left over, and the parts are half of the whole to the penny.
    expect([mine, half].map((v) => v.pools[0]!.units)).toEqual([0, 0]);
    expect(Math.abs(half.summary.net * 2 - mine.summary.net)).toBeLessThanOrEqual(0.02);
    expect(half.problems).toEqual([]);
  });

  it('each purchase at its own day’s rate and each sale at its own (CG78310), never the gain at one', async () => {
    await store.setAccounts([acct('broker', 'gia', { currency: 'USD' })]);
    const usd = { currency: 'USD' };
    await deals(deal('broker', '2024-05-01', 'buy', 100, 10_000, WIDGETS, usd), deal('broker', '2025-06-02', 'sell', 100, 11_000, WIDGETS, usd));
    await store.appendRecords('research', [usdRates([['2024-05-01', 0.8], ['2025-06-02', 0.7]])], 'test');
    // $1,000 up, and £300 down: £7,700 less £8,000, not $1,000 at 0.7.
    const v = view();
    expect(v.disposals[0]).toMatchObject({ grossProceeds: 7_700, allowableCost: 8_000, gain: -300, problems: [], sales: [{ fx: { currency: 'USD', source: 'dated', rate: 0.7, rateDate: '2025-06-02' } }] });
    expect(v.pools[0]!.changes[0]!.trades![0]!.fx).toEqual({ currency: 'USD', source: 'dated', rate: 0.8, rateDate: '2024-05-01' });
    expect(v.complete).toBe(true);
  });

  it('a rate that is not a day’s own is to check, and none at all leaves the gain unknown', async () => {
    await store.setAccounts([acct('broker', 'gia', { currency: 'USD' })]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 10_000, WIDGETS, { currency: 'USD' }), deal('broker', '2025-06-02', 'sell', 100, 20_000, WIDGETS, { currency: 'USD' }));
    await answerAll();
    expect(view()).toMatchObject({ complete: false, disposals: [{ grossProceeds: null, gain: null, incomplete: true }], summary: { gains: 0 } });
    expect(view().problems.map((p) => p.code)).toEqual(['missing-rate', 'missing-rate']);
    expect(ret().readiness.ready).toBe(false);
    // The sale's own day has a published rate; the purchase's has only the one in Settings.
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    await store.appendRecords('research', [usdRates([['2025-06-02', 0.7]])], 'test');
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    const v = view();
    expect(v.disposals[0]).toMatchObject({ gain: 7_000, problems: [{ code: 'rate-fallback', text: expect.stringContaining('the published rate for 2 Jun 2025 (0.7)') as string }] });
    // Even with the question about the rate answered, the page is to check, not ready.
    await answerAll();
    for (const q of ret().questions.filter((x) => x.key.startsWith('q:exchange-rate'))) await put(q.key, true);
    expect(box('26')).toMatchObject({ value: 7_000, state: 'check', check: expect.stringContaining('CG78310') as string });
    // No sale lost anything, whatever the rate: that is known.
    expect(box('27')).toMatchObject({ value: 0, state: 'check' });
    expect(ret().readiness.blockers.map((b) => [b.key, b.kind])).toEqual([['SA108:26', 'check']]);
  });
});

describe('what your records do not have', () => {
  it('shares sold with no purchase hold the page back, until you give the holding from before', async () => {
    await deals(deal('broker', '2025-05-01', 'buy', 100, 1_500), deal('broker', '2025-07-02', 'sell', 400, 9_000));
    await answerAll();
    const why = '300 of the units sold on 2 Jul 2025 have no purchase in your records';
    expect(view()).toMatchObject({ complete: false, summary: { grossProceeds: 9_000, gains: 0 }, disposals: [{ gain: null, allowableCost: null, missingCostUnits: 300, incomplete: true }] });
    // What it raised is known. What it gained is not, and is not £9,000, £7,500 or a nil.
    expect(boxes('23', '24', '25', '26', '27')).toEqual([1, 9_000, null, null, null]);
    for (const b of ['25', '26', '27']) expect(box(b), b).toMatchObject({ state: 'check', check: expect.stringContaining(why) as string });
    expect(ret().readiness.blockers).toEqual([{ key: 'SA108:26', kind: 'missing', text: expect.stringContaining(why) as string }]);
    const record = await add({ kind: 'opening_pool', instrumentKey: 'exa', asOf: '2025-04-06', units: 300, allowableCostGbp: 2_100, note: 'From the old platform' });
    expect(boxes('24', '25', '26')).toEqual([9_000, 3_600, 5_400]);
    expect(ret().readiness.ready).toBe(true);
    expect(view().pools[0]!.changes.map((c) => [c.kind, c.unitsAfter, c.costAfter])).toEqual([['opening', 300, 2_100], ['purchase', 400, 3_600], ['disposal', 0, 0]]);
    expect((await call('DELETE', `/cgt/adjustments/${record.id}`)).status).toBe(200);
    expect(ret().readiness.ready).toBe(false);
  });

  it('your own figures always stand, and settle it', async () => {
    await deals(deal('broker', '2025-07-02', 'sell', 400, 9_000));
    await answerAll();
    expect(blockers()).toEqual(['SA108:26']);
    await put('SA108:26', 1_234);
    expect(box('26')).toMatchObject({ state: 'yours', value: 1_234 });
    expect(ret().readiness.ready).toBe(true);
    // Over the exempt amount, the page is needed: every box is.
    await put('SA108:26', 5_000);
    expect(blockers()).toEqual(['SA108:27', 'SA108:25']);
    await put('SA108:25', 4_000);
    await put('SA108:27', 0);
    expect(ret()).toMatchObject({ readiness: { ready: true }, calculation: { capitalGains: { net: 5_000 } } });
    // And over trades that are all worked out.
    await add({ kind: 'opening_pool', instrumentKey: 'GB00EXAMPLE1', asOf: '2025-04-06', units: 400, allowableCostGbp: 100 });
    expect(box('26')).toMatchObject({ state: 'yours', value: 5_000, fromRecords: 8_900 });
  });

  it('other sales you say you made are yours to add, or to give in the totals', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 100, 9_000));
    await answerAll();
    expect(ret().readiness.ready).toBe(true);
    await put('q:capital-gains', true);
    expect(ret().readiness.blockers).toMatchObject([{ key: 'SA108', kind: 'not-covered', text: expect.stringContaining('You sold other things') as string }]);
    for (const [b, v] of [['23', 2], ['24', 12_000], ['25', 3_000], ['26', 9_000], ['27', 0]] as const) await put(`SA108:${b}`, v);
    expect(ret()).toMatchObject({ readiness: { ready: true }, calculation: { capitalGains: { net: 9_000 } } });
  });

  it('a sale that does not say of what leaves the year open, with the platform’s own figure to check', async () => {
    const unread = (amount: number, date: string): Transaction => ({ ...deal('broker', date, 'sell', 1, Math.abs(amount)), amount, trade: undefined, description: 'Online trade' });
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 50, 9_000), unread(2_000, '2025-07-02'));
    expect(cgtYear(store, ty, NOW)).toMatchObject({ basis: 'part', count: 2, grossMinor: 1_100_000, gainsMinor: 850_000 });
    expect(box('24')).toMatchObject({ value: 11_000 });
    expect(box('26')).toMatchObject({ value: 8_500, state: 'check', check: expect.stringContaining('A sale on Example Broker (2 Jul 2025) does not say what was sold') as string });
    // The platform's figure for the whole year is nearer than part of it.
    await store.addFigures([fig('capital_gain', 9_700, { payer: 'Example Broker', accountId: 'broker' })], 'test');
    expect(box('26')).toMatchObject({ value: 9_700, state: 'check', check: expect.stringContaining('A platform works out gains on its own account only') as string });
    expect(blockers()).toEqual(expect.arrayContaining(['SA108', 'SA108:26']));
    // An unread purchase leaves the pool's average in doubt.
    await store.deleteTransactions([store.transactions('broker').at(-1)!.id], 'test');
    await store.deleteFigure(store.figures.find((f) => f.kind === 'capital_gain')!.id, 'test');
    expect(cgtYear(store, ty, NOW).basis).toBe('trades');
    await deals(unread(-500, '2025-05-02'));
    expect(cgtYear(store, ty, NOW)).toMatchObject({ basis: 'part', gainsMinor: 850_000, problems: [{ code: 'unread-trade', effect: 'check' }] });
  });

  it('a platform’s own figure is only beside sales that are all worked out, and one that is not the same is said', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 100, 9_000));
    await store.addFigures([fig('capital_gain', 8_000.6, { accountId: 'broker' })], 'test');
    // Within a pound is its rounding.
    expect(box('26')).toMatchObject({ value: 8_000, state: 'records', notes: expect.arrayContaining([expect.stringContaining('Your platform’s own figures are £8,000.60 of gains')]) as string[] });
    await store.deleteFigure(store.figures[0]!.id, 'test');
    await store.addFigures([fig('capital_gain', 7_990, { accountId: 'broker', payer: 'Example Broker' })], 'test');
    expect(box('26')).toMatchObject({ value: 8_000, state: 'check', check: expect.stringContaining('Example Broker gives a gain of £7,990.00 for the year, and your trades there come to a gain of £8,000.00. Your trades are counted.') as string });
  });

  it('units a platform shows that the trades do not come to', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 10, 500), deal('broker', '2025-08-02', 'buy', 5, 60));
    await store.addHoldings([held('broker', '2025-07-20', [{ name: 'Example Widgets', ticker: 'EXA', units: 140, value: 6_000, currency: 'GBP' }])], 'test');
    expect(cgtYear(store, ty, NOW).problems).toEqual([{ code: 'units-mismatch', effect: 'check', key: 'GB00EXAMPLE1', text: expect.stringContaining('come to 90 of Example Widgets plc, but its holdings on 20 Jul 2025 show 140') as string }]);
    // They agreed after the sale, so whatever is missing since then is no part of what it cost.
    await store.addHoldings([held('broker', '2025-07-01', [{ name: 'Example Widgets', ticker: 'EXA', units: 90, value: 4_000, currency: 'GBP' }])], 'test');
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
    // One newer than the records reach says nothing of them.
    await store.addHoldings([held('broker', '2026-12-01', [{ name: 'Example Widgets', ticker: 'EXA', units: 500, value: 9_000, currency: 'GBP' }])], 'test', store.holdings('broker').map((h) => h.id));
    expect(cgtYear(store, ty, '2026-12-20').problems).toEqual([]);
  });

  it('a sale is not settled until its 30 days are up', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2026-03-20', 'sell', 100, 1_500));
    expect(cgtYear(store, ty, '2026-04-19').problems).toEqual([{ code: 'window-open', effect: 'check', key: 'GB00EXAMPLE1', text: expect.stringContaining('bought in a taxable account by 19 Apr 2026') as string }]);
    expect(cgtYear(store, ty, '2026-04-20').problems).toEqual([]);
  });

  it('a share given to you cost what it was worth that day, and one with no price is not free', async () => {
    const free = (unitPrice?: number): Transaction => ({ ...deal('broker', '2024-05-01', 'buy', 2, 0), amount: 0, trade: { side: 'buy', units: 2, ...WIDGETS, ...(unitPrice ? { unitPrice, priceCurrency: 'GBX' } : {}) } });
    await deals(free(1_250), deal('broker', '2025-06-02', 'sell', 2, 40));
    expect(view().disposals[0]).toMatchObject({ allowableCost: 25, gain: 15 });
    await store.deleteTransactions(store.transactions('broker').filter((t) => t.amount === 0).map((t) => t.id), 'test');
    await deals(free());
    expect(view().disposals[0]).toMatchObject({ gain: null, problems: [{ code: 'unknown-cost' }] });
  });

  it('a merger is not guessed at, and the whole holding you give after it settles what follows', async () => {
    const merger: Transaction = { ...deal('broker', '2025-05-10', 'buy', 1, 0), amount: 0, trade: { side: 'corporate_action', ...WIDGETS }, type: 'Merger' };
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), merger, deal('broker', '2025-07-02', 'sell', 50, 900));
    expect(view().disposals[0]).toMatchObject({ gain: null, problems: [{ code: 'corporate-action', text: expect.stringContaining('(Merger)') as string }] });
    await add({ kind: 'opening_pool', instrumentKey: 'GB00EXAMPLE1', asOf: '2025-05-11', units: 60, allowableCostGbp: 1_000, whole: true });
    expect(view()).toMatchObject({ complete: true, disposals: [{ allowableCost: 833.33, gain: 66.67 }], pools: [{ units: 10, allowableCost: 166.67 }] });
  });
});

describe('what you give', () => {
  it('income a fund kept adds to its cost, and the return asks whether it is in the income boxes', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000, FUND), deal('broker', '2025-09-01', 'sell', 100, 9_000, FUND));
    await answerAll();
    await add({ kind: 'notional_distribution', instrumentKey: 'IE00EXAMPLE3', date: '2025-05-31', amountGbp: 120 });
    await add({ kind: 'excess_reportable_income', instrumentKey: 'EXFD', date: '2025-06-30', amountGbp: 80 });
    expect(view().disposals[0]).toMatchObject({ allowableCost: 1_200, gain: 7_800 });
    expect(blockers()).toEqual(['q:fund-income']);
    await put('q:fund-income', false);
    expect(ret().readiness.blockers).toMatchObject([{ key: 'q:fund-income', kind: 'missing' }]);
    await put('q:fund-income', true);
    expect(ret().readiness.ready).toBe(true);
    // Dated once none was held, it counts for nothing, and is said.
    await add({ kind: 'excess_reportable_income', instrumentKey: 'IE00EXAMPLE3', date: '2025-12-31', amountGbp: 60 });
    expect(view()).toMatchObject({ complete: false, disposals: [{ gain: 7_800 }], problems: [{ code: 'cost-with-no-holding', text: expect.stringContaining('£60.00 on 31 Dec 2025') as string }] });
  });

  it('a sale of your own: matched like any other, or at the cost you give and apart from the pool', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000));
    await add({ kind: 'manual_disposal', instrumentKey: 'GB00EXAMPLE1', date: '2025-06-02', units: 40, proceedsGbp: 700, feesGbp: 20 });
    expect(view()).toMatchObject({ disposals: [{ grossProceeds: 700, disposalCosts: 20, allowableCost: 400, gain: 280, sales: [{ yours: true }] }], pools: [{ units: 60 }] });
    await add({ kind: 'manual_disposal', instrumentKey: 'Example Private Ltd', date: '2025-07-02', units: 10, proceedsGbp: 5_000, allowableCostGbp: 100 });
    expect(view()).toMatchObject({ complete: true, summary: { disposals: 2, gains: 5_180 }, disposals: [{}, { gain: 4_900, legs: [{ rule: 'stated' }] }], pools: [{ units: 60 }] });
  });

  it('losses of earlier years: down to the exempt amount and no further, and only those HMRC was told of', async () => {
    await deals(deal('broker', '2023-05-01', 'buy', 100, 9_000), deal('broker', '2024-06-01', 'sell', 50, 2_500), deal('broker', '2025-06-02', 'sell', 50, 12_500));
    await answerAll();
    // £2,000 lost in 2024/25; £8,000 gained in 2025/26, which leaves room for £5,000.
    expect(box('45')).toMatchObject({ value: 2_000, state: 'check', check: expect.stringContaining('£2,000.00 of losses in 2024/25 are from your trades alone') as string });
    expect(ret().readiness.ready).toBe(false);
    await add({ kind: 'prior_loss', taxYear: '2024/25', amountGbp: 2_000 });
    await add({ kind: 'prior_loss', taxYear: '2021/22', amountGbp: 7_000, note: 'On that year’s return' });
    expect([box('45'), box('47')].map((b) => [b!.value, b!.state])).toEqual([[5_000, 'records'], [4_000, 'records']]);
    expect(ret()).toMatchObject({ readiness: { ready: true }, calculation: { capitalGains: { broughtForwardUsed: 5_000, taxable: 0, tax: 0 } } });
    expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 9_000, lossesUsed: 5_000, lossesCarriedForward: 4_000, exemptAmountUsed: 3_000 }, losses: { broughtForward: [{ taxYear: '2021/22', amount: 7_000, basis: 'stated' }, { taxYear: '2024/25', amount: 2_000, basis: 'stated' }] } });
    // One loss for each year.
    expect((await call('POST', '/cgt/adjustments', { kind: 'prior_loss', taxYear: '2021/22', amountGbp: 1 })).status).toBe(422);
  });

  it('2024/25: the gains before and after 30 October at their own rates, and box 51 for the difference', async () => {
    await deals(deal('broker', '2023-05-01', 'buy', 200, 2_000), deal('broker', '2024-10-29', 'sell', 100, 11_000), deal('broker', '2024-10-30', 'sell', 100, 11_000));
    const v = view('2024/25');
    expect(v.tax).toMatchObject({ amount: 10_000 * 0.2 + 7_000 * 0.24, adjustment: 280, periods: [{ deducted: 0, tax: 2_000 }, { deducted: 3_000, tax: 1_680 }] });
    expect(v.boxes.find((b) => b.box === '51')).toMatchObject({ value: 280 });
    // Band left goes to the first.
    expect(view('2024/25', NOW, 10_000).tax).toMatchObject({ amount: 1_000 + 1_680 });
  });
});

describe('Self Assessment prep', () => {
  const sold = (units: number, cash: number) => deals(deal('broker', '2024-05-01', 'buy', 1_000, 60_000), deal('broker', '2025-06-02', 'sell', units, cash));

  it('net gains over the exempt amount are for HMRC to hear of', async () => {
    await sold(100, 9_500);
    expect(reasons()).toEqual([['Capital gains over £3,000 annual exempt amount', true]]);
    expect(prep().sections.flatMap((s) => s.items).find((i) => i.id === 'capital-gains')).toMatchObject({ amount: 3_500, status: 'ready', sources: [{ amount: 3_500 }] });
    expect(selfAssessmentAlerts(prep(), '2026-09-25')[0]!.detail).toContain('£3,500.00 of gains');
    // Losses of before bring them within it: no tax, so nothing to tell HMRC of by itself.
    await add({ kind: 'prior_loss', taxYear: '2023/24', amountGbp: 900 });
    expect(reasons()).toEqual([['Capital gains over £3,000 annual exempt amount', false]]);
  });

  it('proceeds over £50,000 go on a return whatever they gained, before the costs of selling', async () => {
    await sold(800, 50_000);
    expect(reasons()).toEqual([]);
    await store.deleteTransactions(store.transactions('broker').map((t) => t.id), 'test');
    await deals(deal('broker', '2024-05-01', 'buy', 1_000, 60_000), deal('broker', '2025-06-02', 'sell', 830, 49_995, WIDGETS, { trade: { side: 'sell', units: 830, ...WIDGETS, grossAmount: 50_005, fee: 10 } }));
    expect(reasons()).toEqual([['Disposal proceeds over £50,000 (must report if registered for Self Assessment)', false]]);
    expect(ret().pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR2:Q7')).toMatchObject({ value: true });
  });

  it('gains over it before losses are for a return, though there is no tax', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 100, 5_000), deal('broker', '2024-05-01', 'buy', 100, 4_000, FUND), deal('broker', '2025-06-03', 'sell', 100, 1_500, FUND));
    expect(reasons()).toEqual([['Capital gains over £3,000 before losses (must report if registered for Self Assessment)', false]]);
    expect(ret().pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR2:Q7')).toMatchObject({ value: true });
  });

  it('a gain not worked out is said, and never shown as the year’s', async () => {
    await deals(deal('broker', '2025-06-02', 'sell', 100, 9_000));
    expect(prep().sections.flatMap((s) => s.items).find((i) => i.id === 'capital-gains')).toMatchObject({ amount: null, status: 'check', notes: expect.arrayContaining([expect.stringContaining('have no purchase in your records')]) as string[] });
  });
});

describe('what is left of this year’s exempt amount', () => {
  it('against each holding at its last price: what could be sold inside it, and losses that would count', async () => {
    const now = '2025-09-15';
    await deals(
      deal('broker', '2024-05-01', 'buy', 100, 1_000),
      deal('broker', '2024-05-01', 'buy', 100, 5_000, FUND),
      deal('broker', '2025-06-02', 'sell', 10, 1_100),
      deal('broker', '2024-05-01', 'buy', 10, 900, { symbol: 'NOPR', name: 'Example Unpriced' }),
    );
    await store.addHoldings([held('broker', '2025-09-01', [{ name: 'Example Widgets', isin: 'GB00EXAMPLE1', units: 90, value: 9_900, currency: 'GBP' }, { name: 'Example World Fund', isin: 'IE00EXAMPLE3', units: 100, value: 3_500, currency: 'GBP' }, { name: 'Example Untraded', units: 3, value: 60, currency: 'GBP' }, { name: 'Example Unpriced', ticker: 'NOPR', units: 10, value: 0, currency: 'GBP' }])], 'test');
    // £1,000 gained so far, so £2,000 is left: £100 a share.
    const h = view(YEAR, now).headroom;
    expect(h).toMatchObject({ taxYear: YEAR, notAdvice: CGT_NOT_ADVICE, netGains: 1_000, remaining: 2_000, left: [{ name: 'Example Unpriced' }, { name: 'Example Untraded', reason: expect.stringContaining('none of your trades are of it') as string }] });
    expect(h.holdings.find((x) => x.key === 'GB00EXAMPLE1')).toMatchObject({ units: 90, allowableCost: 900, value: 9_900, valuedOn: '2025-09-01', valueFrom: 'holdings', unrealisedGain: 9_000, withinExemptAmount: { units: 20, value: 2_200, gain: 2_000 }, harvestableLoss: 0 });
    expect(h.holdings.find((x) => x.key === 'IE00EXAMPLE3')).toMatchObject({ unrealisedGain: -1_500, harvestableLoss: 1_500, usefulLoss: 0, withinExemptAmount: { units: 0 } });
    // Sold in the last 30 days: bought back outside an ISA by then, it is matched with that sale.
    await deals(deal('broker', '2025-09-05', 'sell', 40, 4_400));
    const after = view(YEAR, now).headroom;
    expect(after).toMatchObject({ netGains: 5_000, remaining: 0 });
    expect(after.holdings.find((x) => x.key === 'GB00EXAMPLE1')).toMatchObject({ units: 50, repurchaseWindow: { soldOn: '2025-09-05', until: '2025-10-05', units: 40 }, withinExemptAmount: { units: 0 } });
    expect(after.holdings.find((x) => x.key === 'IE00EXAMPLE3')).toMatchObject({ usefulLoss: 1_500 });
    // With a gain this year not known, nothing is said to be left.
    await deals(deal('broker', '2025-08-05', 'sell', 5, 900, { symbol: 'GONE', name: 'Example Gone' }));
    expect(view(YEAR, now).headroom).toMatchObject({ netGains: null, remaining: null });
  });
});

describe('a Trading 212 split', () => {
  const CSV = `Action,Time (UTC),ISIN,Ticker,Name,Notes,ID,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total)
Deposit,2025-05-01 09:00:00+00:00,,,,Transaction ID: aaaa-1111,dep-1,,,,,,,500.00,GBP
Market buy,2025-05-02 09:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF201,10.0000000000,50.0000000000,USD,1.25000000,,,400.00,GBP
Stock split close,2025-06-10 06:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF201,10.0000000000,60.0000000000,USD,1.25000000,0.00,GBP,480.00,GBP
Stock split open,2025-06-10 06:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF201,40.0000000000,15.0000000000,USD,1.25000000,,,,
Market sell,2025-07-02 15:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF202,20.0000000000,16.0000000000,USD,1.25000000,56.00,GBP,256.00,GBP
`;
  it('is recorded at nothing, once, and the shares sold after it cost a quarter each', async () => {
    const imp = await importing([acct('t212', 'gia', { name: 'Trading 212', institutionId: 'trading-212' })]);
    try {
      const r = await imp.upload('from_2025-05-01_to_2025-08-31.csv', Buffer.from(CSV));
      await imp.svc.commit(r.id);
      const rows = imp.store.transactions('t212');
      expect(rows.map((t) => t.amount)).toEqual([500, -400, 0, 0, 256]);
      const split = rows.filter((t) => t.type?.startsWith('Stock split'));
      expect(split.map((t) => [t.amount, t.category, t.categorisedBy, t.sourceId, t.raw?.Total])).toEqual([[0, 'trade', 'builtin', undefined, '480.00'], [0, 'trade', 'builtin', undefined, undefined]]);
      expect(split.map((t) => tradeOf(t))).toMatchObject([{ side: 'split', isin: 'US00EXAMPLE2', units: 10 }, { side: 'split', units: 40 }]);
      // The cash is what the money rows make it.
      expect(rows.reduce((s, t) => s + t.amount, 0)).toBe(356);
      expect(cgtView(imp.store, ty, { basicBandLeft: 0, basis: 'documents' }, NOW)).toMatchObject({ complete: true, disposals: [{ units: 20, allowableCost: 200, gain: 56, sales: [{ fx: { currency: 'USD', source: 'platform', rate: 0.8 } }] }], pools: [{ units: 20, allowableCost: 200, changes: [{ kind: 'purchase' }, { kind: 'split', units: 30, unitsAfter: 40, costAfter: 400 }, { kind: 'disposal' }] }] });
      // The same rows in a longer export are there already.
      const again = await imp.upload('longer.csv', Buffer.from(`${CSV}Deposit,2025-08-01 09:00:00+00:00,,,,Transaction ID: bbbb-2222,dep-2,,,,,,,10.00,GBP\n`));
      expect(again.draft!.sections[0]!.transactions.map((t) => t.status)).toEqual(['duplicate', 'duplicate', 'duplicate', 'duplicate', 'duplicate', 'new']);
    } finally {
      await imp.close();
    }
  });

  it('one that two platforms record is one split, under the ISIN it has after it; yours stands for theirs', async () => {
    await store.setAccounts([acct('broker', 'gia'), acct('second', 'gia')]);
    const half = (accountId: string, date: string, Action: string, isin: string, units: number): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount: 0, currency: 'GBP', description: `${Action} · Example Widgets plc`, type: Action, category: 'trade', raw: { Action, ISIN: isin, Ticker: 'EXA', Name: 'Example Widgets plc', 'No. of shares': String(units) }, source: {} });
    // A consolidation, 1 for 10, gives the share a new ISIN.
    await deals(
      deal('broker', '2024-05-01', 'buy', 100, 1_000),
      deal('second', '2024-06-01', 'buy', 50, 800),
      half('broker', '2025-06-10', 'Stock split close', 'GB00EXAMPLE1', 100),
      half('broker', '2025-06-10', 'Stock split open', 'GB00EXAMPLE7', 10),
      half('second', '2025-06-11', 'Stock split close', 'GB00EXAMPLE1', 50),
      half('second', '2025-06-11', 'Stock split open', 'GB00EXAMPLE7', 5),
      deal('second', '2025-07-02', 'sell', 5, 1_000, { ...WIDGETS, isin: 'GB00EXAMPLE7' }),
    );
    expect(view()).toMatchObject({ complete: true, disposals: [{ key: 'GB00EXAMPLE7', allowableCost: 600, gain: 400 }], pools: [{ units: 10, allowableCost: 1_200 }] });
    // One half alone says nothing of the ratio.
    await store.deleteTransactions(store.transactions().filter((t) => t.type === 'Stock split close').map((t) => t.id), 'test');
    expect(view().disposals[0]).toMatchObject({ gain: null });
    await add({ kind: 'stock_split', instrumentKey: 'GB00EXAMPLE7', date: '2025-06-10', ratioFrom: 10, ratioTo: 1 });
    // With the old ISIN's rows no longer tied to the new one's, what was bought under it is given.
    await add({ kind: 'opening_pool', instrumentKey: 'GB00EXAMPLE7', asOf: '2025-01-01', units: 150, allowableCostGbp: 1_800 });
    expect(view().disposals[0]).toMatchObject({ allowableCost: 600, gain: 400, problems: [] });
  });
});

// Each of these was found by checking the working against cases of its own, and gave a figure that was wrong or
// said to be whole when it was not.
describe('what must never pass for worked out', () => {
  const T212 = (Action: string, units: number, price: string, rate: string, extra: Record<string, string> = {}): Record<string, string> => ({ Action, ISIN: 'US00EXAMPLE2', Ticker: 'EXUS', Name: 'Example Inc', 'No. of shares': String(units), 'Price / share': price, 'Currency (Price / share)': 'USD', 'Exchange rate': rate, 'Currency (Total)': 'GBP', ...extra });
  const row = (date: string, amount: number, raw: Record<string, string>): Transaction => ({ id: `tx_${hex()}`, accountId: 'broker', date, amount, currency: 'GBP', description: `${raw.Action} · Example Inc`, type: raw.Action!, category: 'trade', raw: { Total: String(amount), ...raw }, source: {} });

  it('shares given to you, at a rate no money shows the way round of', async () => {
    // $50 each, with 0.8 printed: pounds for a dollar, where a trade's is dollars for a pound.
    await deals(row('2025-05-01', 0, T212('Market buy', 100, '50', '0.8')), row('2025-07-01', 4_500, T212('Market sell', 100, '56.25', '1.25')));
    await answerAll();
    // With nothing else to go by, it is said, whichever it is.
    expect(view()).toMatchObject({ complete: false, problems: [{ code: 'rate-unverified', effect: 'check', text: expect.stringContaining('Nothing shows which way round it was printed') as string }] });
    expect(ret().readiness.ready).toBe(false);
    // Any rate known says which way round: £4,000, and a gain of £500, not £6,250 and a loss.
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    expect(view()).toMatchObject({ complete: false, disposals: [{ allowableCost: 4_000, gain: 500, problems: [{ code: 'rate-unverified' }] }] });
    // The one published for the day is taken before a platform's, and settles it.
    await store.appendRecords('research', [usdRates([['2025-05-01', 0.79]])], 'test');
    expect(view()).toMatchObject({ complete: true, disposals: [{ allowableCost: 3_950, gain: 550 }], pools: [{ changes: [{ trades: [{ fx: { currency: 'USD', source: 'dated', rate: 0.79 } }] }, {}] }] });
    // A platform's that is not that rate either way round is said.
    await deals(row('2025-05-01', 0, T212('Market buy', 10, '50', '3.1')));
    expect(view().problems).toMatchObject([{ code: 'rate-unverified', text: expect.stringContaining('is not that, whichever way round it is read') as string }]);
  });

  it('a platform’s figure for one account never takes the place of another’s gains', async () => {
    await store.setAccounts([acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' }), acct('third', 'gia', { name: 'Broker C' })]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 100, 25_500));
    await answerAll();
    expect([box('26')?.value, ret().readiness.ready, reasons()]).toEqual([24_500, true, [['Capital gains over £3,000 annual exempt amount', true]]]);
    // Broker C's £100 is beside them, to check.
    await store.addFigures([fig('capital_gain', 100, { accountId: 'third', payer: 'Broker C' })], 'test');
    expect([box('26')?.value, box('26')?.state, reasons()]).toEqual([24_600, 'check', [['Capital gains over £3,000 annual exempt amount', true]]]);
    expect(box('26')!.check).toContain('Broker C gives a gain of £100.00 for sales that are not among your trades');
    // Broker B's sale has no purchase, so its own figures stand for it, and for nothing else.
    await deals(deal('second', '2025-07-02', 'sell', 10, 6_000, FUND));
    expect(cgtYear(store, ty, NOW)).toMatchObject({ basis: 'part', gainsMinor: 2_460_000 });
    await store.addFigures([fig('capital_gain', 2_000, { accountId: 'second', payer: 'Broker B' }), fig('capital_loss', 300, { accountId: 'second', payer: 'Broker B' })], 'test');
    expect(boxes('23', '24', '25', '26', '27')).toEqual([2, 31_500, 1_000 + 6_000 - 2_000 + 300, 26_600, 300]);
    expect(box('26')!.trace.map((t) => [t.date, t.amount])).toEqual([[undefined, 100], [undefined, 2_000], ['2025-06-02', 24_500], ['2025-07-02', undefined]]);
    // Broker A's own is not added to the trades it is of.
    await store.addFigures([fig('capital_gain', 24_000, { accountId: 'broker', payer: 'Broker A' })], 'test');
    expect(box('26')).toMatchObject({ value: 26_600, check: expect.stringContaining('Broker A gives a gain of £24,000.00 for the year, and your trades there come to a gain of £24,500.00') as string });
    // One that names no account is not counted twice, nor dropped unsaid.
    await store.addFigures([fig('capital_gain', 700, { payer: 'Someone Else' })], 'test');
    expect(box('26')).toMatchObject({ value: 26_600, check: expect.stringContaining('Someone Else gives a gain of £700.00, and nothing says which account it is of') as string });
  });

  it('a share sold on one day from two accounts is shared between them by its units', async () => {
    await store.setAccounts([acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' })]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 30, 3_000), deal('second', '2025-06-02', 'sell', 10, 1_000), deal('second', '2025-07-02', 'sell', 5, 900, FUND));
    // B's other sale has no purchase, so its own figure stands for both of its; A's three quarters of the first stay.
    await store.addFigures([fig('capital_gain', 1_500, { accountId: 'second', payer: 'Broker B' })], 'test');
    expect(cgtYear(store, ty, NOW)).toMatchObject({ gainsMinor: 270_000 + 150_000, grossMinor: 490_000, costsMinor: 30_000 + (190_000 - 150_000) });
  });

  it('a share a platform no longer holds, or holds fewer of, with no sale of it here', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2024-05-01', 'buy', 10, 100, FUND), deal('broker', '2025-06-02', 'sell', 40, 8_000));
    await answerAll();
    const fund = (units: number) => ({ name: 'Example World Fund', isin: 'IE00EXAMPLE3', units, value: units * 20, currency: 'GBP' });
    const widgets = (units: number) => ({ name: 'Example Widgets plc', isin: 'GB00EXAMPLE1', units, value: units * 200, currency: 'GBP' });
    const only = async (...holdings: HoldingsSnapshot['holdings']) => store.addHoldings([held('broker', '2026-02-01', holdings)], 'test', store.holdings('broker').map((h) => h.id));
    await only(fund(10), widgets(60));
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
    // 60 widgets, gone from the list.
    await only(fund(10));
    expect(view().problems).toEqual([{ code: 'missing-disposal', effect: 'check', key: 'GB00EXAMPLE1', text: expect.stringContaining('come to 60 of Example Widgets plc, but its holdings on 1 Feb 2026 show none: a sale of it, or a move out, is missing') as string }]);
    for (const b of ['23', '24', '26']) expect(box(b), b).toMatchObject({ state: 'check' });
    // Four of ten of the fund, which nothing here ever sold.
    await only(fund(4), widgets(60));
    expect(view().problems).toMatchObject([{ code: 'missing-disposal', key: 'IE00EXAMPLE3' }]);
    expect(ret().readiness.ready).toBe(false);
    // The year before had it too, and no sale at all: it is not nothing.
    expect(cgtYear(store, parseTaxYear('2024/25')!, NOW)).toMatchObject({ count: 0, problems: [{ code: 'missing-disposal' }] });
    // Nor is this one, once its own sale is gone.
    await store.deleteTransactions([store.transactions('broker').at(-1)!.id], 'test');
    await only(fund(4), widgets(100));
    expect(ret().readiness).toMatchObject({ ready: false, blockers: [{ key: 'SA108:26', text: expect.stringContaining('come to 10 of Example World Fund') as string }] });
    expect([box('24'), box('26')].map((b) => [b!.state, b!.value])).toEqual([['check', null], ['check', null]]);
    expect(ret().pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR2:Q7')).toMatchObject({ state: 'missing', basis: 'Not known: a sale is missing from your records' });
    await put('SA108:26', 90);
    expect(ret().readiness.ready).toBe(true);
  });

  it('but not a share moved between two accounts of yours, nor one a part of a list leaves out', async () => {
    await store.setAccounts([acct('broker', 'gia'), acct('second', 'gia')]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('second', '2024-05-01', 'buy', 5, 60));
    const widgets = (units: number) => ({ name: 'Example Widgets plc', isin: 'GB00EXAMPLE1', units, value: units * 20, currency: 'GBP' });
    const other = { name: 'Example World Fund', isin: 'IE00EXAMPLE3', units: 1, value: 20, currency: 'GBP' };
    await store.addHoldings([held('broker', '2026-02-01', [widgets(40)]), held('second', '2026-02-02', [widgets(65)])], 'test');
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
    // One fund's screen, of an account worth a hundred times that.
    await store.addHoldings([held('broker', '2026-02-01', [other]), held('second', '2026-02-02', [widgets(5)])], 'test', store.holdings().map((h) => h.id));
    expect(cgtYear(store, ty, NOW).problems).toMatchObject([{ code: 'missing-disposal' }]);
    await store.addBalances([{ id: `bal_${hex()}`, accountId: 'broker', date: '2026-02-01', balance: 2_020, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
  });

  it('nor one a list names another way, with no code', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2024-05-01', 'buy', 12.5, 100, FUND));
    const list = (first: string, second: string, units = 12.5) => store.addHoldings([held('broker', '2026-02-01', [{ name: first, units: 100, value: 2_000, currency: 'GBP' }, { name: second, units, value: 250, currency: 'GBP' }])], 'test', store.holdings('broker').map((h) => h.id));
    // Under its own name, and under one no trade gives, in just the units traded.
    await list('Example Widgets plc', 'World Equity Tracker (Acc)');
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
    // In others, nothing says it is that.
    await list('Example Widgets plc', 'World Equity Tracker (Acc)', 9);
    expect(cgtYear(store, ty, NOW).problems).toMatchObject([{ code: 'missing-disposal', key: 'IE00EXAMPLE3' }]);
    // An instrument of yours that has the name says so.
    await store.setInstruments([{ id: 'world', name: 'Example World Fund', isin: 'IE00EXAMPLE3', aliases: ['World Equity Tracker (Acc)'], createdAt: stamp, updatedAt: stamp }]);
    await list('Example Widgets plc', 'World Equity Tracker (Acc)');
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
    // What is left of the exempt amount is not said while a sale is missing, though the year has no other.
    expect(view(YEAR, '2026-03-01').headroom.remaining).toBe(3_000);
    await list('Example Widgets plc', 'World Equity Tracker (Acc)', 9);
    expect(view(YEAR, '2026-03-01').headroom).toMatchObject({ netGains: null, remaining: null });
    expect(view().boxes.filter((b) => b.check).map((b) => b.box)).toEqual(['23', '24', '25', '26', '27']);
  });

  it('a record of yours that is of no share here', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 100, 5_000));
    // By the share's own name, in either field, it is that share's.
    const eri = await add({ kind: 'excess_reportable_income', instrumentKey: 'example widgets PLC', date: '2025-01-01', amountGbp: 700 });
    const split = await add({ kind: 'stock_split', instrumentKey: 'widgets', name: 'Example Widgets plc', date: '2025-02-01', ratioFrom: 1, ratioTo: 4 });
    expect([eri, split].map((a) => a.kind !== 'prior_loss' && [a.instrumentKey, a.isin])).toEqual([['GB00EXAMPLE1', 'GB00EXAMPLE1'], ['GB00EXAMPLE1', 'GB00EXAMPLE1']]);
    expect(view().disposals[0]).toMatchObject({ allowableCost: 425, gain: 4_575 });
    // Of none, it is refused, and says how to name one.
    for (const instrumentKey of ['widgets', 'GB00EXAMPLE8', 'symbol:NONE']) {
      const res = await call('POST', '/cgt/adjustments', { kind: 'excess_reportable_income', instrumentKey, date: '2025-01-01', amountGbp: 700 });
      expect([res.status, ((await res.json()) as { error: string }).error], instrumentKey).toEqual([422, expect.stringContaining(`No share in your trades or holdings goes by “${instrumentKey}”`)]);
    }
    // A mistyped ISIN is no share's, whatever name is beside it.
    expect((await call('POST', '/cgt/adjustments', { kind: 'stock_split', instrumentKey: 'GB00EXAMPLE8', name: 'Example Widgets plc', date: '2025-02-01', ratioFrom: 1, ratioTo: 4 })).status).toBe(422);
    // One in the file already (a hand edit, or trades since taken away) is said, in every year.
    await store.updateCgtAdjustments(() => [{ id: eri.id, kind: 'excess_reportable_income', instrumentKey: 'Exampel Widgets', date: '2025-01-01', amountGbp: 700, createdAt: stamp, updatedAt: stamp }]);
    expect(view()).toMatchObject({ complete: false, problems: [{ code: 'unmatched-record', text: expect.stringContaining('The excess reportable income you gave for “Exampel Widgets”') as string }] });
    expect(view('2023/24').complete).toBe(false);
    await answerAll();
    expect(blockers()).toContain('SA108:26');
    // A holding from before is one you may give of a share nothing here has; alone, it changes nothing, and is said.
    await store.updateCgtAdjustments(() => []);
    await add({ kind: 'opening_pool', instrumentKey: 'Example Elsewhere', asOf: '2020-01-01', units: 5, allowableCostGbp: 50 });
    expect(view().problems.map((p) => p.code)).toEqual(['unmatched-record']);
    // With a sale of it, or a split, it is a share of its own.
    await add({ kind: 'stock_split', instrumentKey: 'Example Elsewhere', date: '2021-01-01', ratioFrom: 1, ratioTo: 2 });
    await add({ kind: 'manual_disposal', instrumentKey: 'Example Elsewhere', date: '2025-08-01', units: 10, proceedsGbp: 90 });
    expect(view()).toMatchObject({ complete: true, summary: { disposals: 2 } });
  });

  it('a sale whose next 30 days are on the calendar and in no record', async () => {
    await store.removeCoverageConfirmation('cov_000000000000');
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2026-03-30', 'sell', 100, 9_000));
    await answerAll();
    expect(view()).toMatchObject({ complete: false, disposals: [{ gain: 8_000 }], problems: [{ code: 'window-open', effect: 'check', text: expect.stringContaining('Records for Example Broker do not yet cover the 30 days after each sale: nothing is recorded from 31 Mar 2026') as string }] });
    expect(ret().readiness.ready).toBe(false);
    // Later rows reach past them.
    const later = deal('broker', '2026-04-29', 'buy', 1, 10, FUND);
    await deals(later);
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
    await store.deleteTransactions([later.id], 'test');
    // So does a later list of what is held, when it is just what the trades come to…
    await store.addHoldings([held('broker', '2026-05-10', [{ name: 'Example World Fund', isin: 'IE00EXAMPLE3', units: 3, value: 60, currency: 'GBP' }])], 'test');
    expect(view().complete).toBe(true);
    // …and not when some of it was bought back.
    await store.addHoldings([held('broker', '2026-05-10', [{ name: 'Example Widgets plc', isin: 'GB00EXAMPLE1', units: 40, value: 3_600, currency: 'GBP' }])], 'test', store.holdings('broker').map((h) => h.id));
    expect(view().problems).toMatchObject([{ code: 'window-open' }]);
    // Your own word that nothing is missing settles it.
    await store.addCoverageConfirmations([{ id: 'cov_0000000000aa', accountId: 'broker', from: '2026-03-31', to: '2026-04-29', confirmedAt: stamp }]);
    expect(view().complete).toBe(true);
    // Every taxable account must reach them, for a share can be bought back in any; one closed by then need not.
    await store.setAccounts([...store.accounts, acct('spare', 'gia', { name: 'Spare Account' })]);
    expect(view().problems).toMatchObject([{ text: expect.stringContaining('Records for Spare Account do not yet cover') as string }]);
    await store.setAccounts(store.accounts.map((a) => (a.id === 'spare' ? { ...a, status: 'closed' as const, closedOn: '2026-01-31' } : a)));
    expect(view().complete).toBe(true);
  });

  it('proceeds before the costs of selling, though the gains are a platform’s own', async () => {
    const sale = deal('broker', '2025-06-02', 'sell', 100, 49_990, WIDGETS, { trade: { side: 'sell', units: 100, ...WIDGETS, grossAmount: 50_100, fee: 110 } });
    await deals(deal('broker', '2024-05-01', 'buy', 100, 49_000), sale, deal('broker', '2025-06-03', 'sell', 1, 5));
    await store.addFigures([fig('capital_gain', 990, { accountId: 'broker' })], 'test');
    expect(cgtYear(store, ty, NOW)).toMatchObject({ basis: 'platform', grossMinor: 5_010_500, gainsMinor: 99_000 });
    expect(boxes('24', '26')).toEqual([50_105, 990]);
    expect(reasons()).toEqual([['Disposal proceeds over £50,000 (must report if registered for Self Assessment)', false]]);
    expect(ret().pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR2:Q7')).toMatchObject({ value: true });
  });

  it('a sale you gave the cost of, on the day of another of the same share, is one disposal with it', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 50, 5_000));
    await add({ kind: 'manual_disposal', instrumentKey: 'GB00EXAMPLE1', date: '2025-06-02', units: 10, proceedsGbp: 1_000, allowableCostGbp: 100 });
    expect([box('23')?.value, view().summary.disposals, view().disposals.length]).toEqual([1, 1, 2]);
    await add({ kind: 'manual_disposal', instrumentKey: 'GB00EXAMPLE1', date: '2025-06-03', units: 10, proceedsGbp: 1_000, allowableCostGbp: 100 });
    expect(box('23')?.value).toBe(2);
  });

  it('a published rate over a long weekend is the day’s; one older is to check', async () => {
    await store.setAccounts([acct('broker', 'gia', { currency: 'USD' })]);
    const usd = { currency: 'USD' };
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000, WIDGETS, usd), deal('broker', '2025-04-22', 'sell', 50, 5_000, WIDGETS, usd));
    // Good Friday to the Tuesday after Easter: four days.
    await store.appendRecords('research', [usdRates([['2024-05-01', 0.8], ['2025-04-18', 0.75]])], 'test');
    expect(view()).toMatchObject({ complete: true, disposals: [{ gain: 3_350, sales: [{ fx: { source: 'dated', rateDate: '2025-04-18' } }] }] });
    await deals(deal('broker', '2025-04-23', 'sell', 50, 5_000, WIDGETS, usd));
    expect(view()).toMatchObject({ complete: false, disposals: [{ problems: [] }, { gain: 3_350, problems: [{ code: 'rate-fallback', effect: 'check', text: expect.stringContaining('at the published rate for 18 Apr 2025 (0.75), 5 days before it') as string }] }] });
  });

  it('a price rounded, or a charge no one gave, is never made a cost of selling', async () => {
    const at = (units: number, unitPrice: number, cash: number, date = '2025-06-02') => deal('broker', date, 'sell', units, cash, WIDGETS, { trade: { side: 'sell', units, unitPrice, priceCurrency: 'GBP', ...WIDGETS } });
    await deals(deal('broker', '2024-05-01', 'buy', 200_000, 100_000), at(100_000, 0.53, 49_500));
    // £49,500 came in: that is what it raised, not £53,000 with £3,500 of fees, over the limit.
    expect(view()).toMatchObject({ complete: false, disposals: [{ grossProceeds: 49_500, disposalCosts: 0, gain: -500, problems: [{ code: 'price-gap', effect: 'check', text: expect.stringContaining('brought £49,500.00, but 100000 at its price come to £53,000.00') as string }] }] });
    expect(reasons()).toEqual([]);
    // A dealing charge's worth on a small sale, or a price's own rounding on a large one, is nothing to ask of.
    await store.deleteTransactions([store.transactions('broker').at(-1)!.id], 'test');
    await deals(at(100, 5, 494.01), at(100_000, 0.5, 49_600, '2025-06-03'));
    expect(view()).toMatchObject({ complete: true, summary: { grossProceeds: 494.01 + 49_600 } });
    // A charge its row could not put in pounds is said.
    await deals(row('2025-07-01', 450, T212('Market sell', 10, '56.25', '1.25', { 'Transaction fee': '3.00', 'Currency (Transaction fee)': 'EUR' })));
    expect(view().disposals.at(-1)!.problems).toMatchObject([{ code: 'missing-cost' }, { code: 'price-gap', text: expect.stringContaining('is in a currency its row gives no rate for') as string }].reverse());
  });

  it('a split of several lots, whatever order its rows are listed in', async () => {
    const half = (Action: string, units: number): Transaction => ({ id: `tx_${hex()}`, accountId: 'broker', date: '2025-05-01', amount: 0, currency: 'GBP', description: `${Action} · Example Widgets plc`, type: Action, category: 'trade', raw: { Action, ISIN: 'GB00EXAMPLE1', Ticker: 'EXA', Name: 'Example Widgets plc', 'No. of shares': String(units) }, source: {} });
    const lots = [half('Stock split close', 10), half('Stock split close', 20), half('Stock split open', 40), half('Stock split open', 20)];
    await deals(deal('broker', '2024-05-01', 'buy', 10, 1_000), deal('broker', '2024-06-01', 'buy', 20, 2_000), ...lots, deal('broker', '2025-06-02', 'sell', 60, 6_000));
    // 30 into 60: 2 for 1, not 4 for 1 by the first of each.
    expect(view()).toMatchObject({ complete: true, disposals: [{ allowableCost: 3_000, gain: 3_000 }], pools: [{ changes: [{}, {}, { kind: 'split', units: 30, unitsAfter: 60 }, { unitsAfter: 0 }] }] });
  });
});

describe('an export imported before splits were kept', () => {
  const HEAD = 'Action,Time (UTC),ISIN,Ticker,Name,Notes,ID,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total)\n';
  const BUY = 'Market buy,2025-05-01 10:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF1,10.0000000000,50.0000000000,USD,1.25000000,,,400.00,GBP\n';
  const SPLIT = 'Stock split close,2025-06-01 08:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF1,10.0000000000,60.0,USD,1.25,,,480.00,GBP\nStock split open,2025-06-01 08:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF1,40.0000000000,15.0,USD,1.25,,,480.00,GBP\n';
  const SELL = 'Market sell,2025-07-02 15:00:00+00:00,US00EXAMPLE2,EXUS,Example Income Inc,,EOF2,5.0000000000,16.0000000000,USD,1.25000000,14.00,GBP,64.00,GBP\n';
  const seen = (s: Store) => cgtView(s, ty, { basicBandLeft: 0, basis: 'documents' }, NOW);
  /** An import as the reader before left it: its document kept, its split's rows not recorded. */
  const before = async (rows: string) => {
    const imp = await importing([acct('t212', 'gia', { name: 'Trading 212', institutionId: 'trading-212' })]);
    const r = await imp.upload('from_2025-05-01_to_2025-08-31.csv', Buffer.from(HEAD + rows));
    await imp.svc.commit(r.id);
    await imp.store.deleteTransactions(imp.store.transactions('t212').filter((t) => t.type?.startsWith('Stock split')).map((t) => t.id), 'test');
    const file = path.join(imp.store.dataDir, imp.store.imports[0]!.path);
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll('"csv-3"', '"csv-2"'));
    await imp.store.load();
    return { imp, id: r.id, document: path.join(imp.store.dataDir, imp.store.imports[0]!.documentPath!) };
  };

  it('has its split counted from the document it kept, and said until you add it; reading that again does', async () => {
    const { imp, id } = await before(BUY + SPLIT + SELL);
    try {
      const { store: s, svc } = imp;
      expect(s.imports[0]).toMatchObject({ engineVersion: 'csv-2', detail: 'trading-212-utc' });
      expect(s.transactions('t212')).toHaveLength(2);
      const commits = s.version;
      // 5 of 40, not 5 of 10: £50 of the £400, and a gain of £14, not a loss of £136.
      expect(seen(s)).toMatchObject({ complete: false, disposals: [{ allowableCost: 50, gain: 14 }], problems: [{ code: 'split-not-recorded', effect: 'check', text: expect.stringContaining('Only the document “from_2025-05-01_to_2025-08-31.csv” says so') as string }] });
      // Looking at it wrote nothing.
      expect([s.version, s.transactions('t212').length]).toEqual([commits, 2]);
      // The file is not to be uploaded again: it is here. Reading it again, on this machine, lists the two rows to add.
      const again = await svc.startReread(id);
      const added = again.sections[0]!.rows.filter((x) => x.kind === 'added');
      expect(added.map((x) => x.read!.description)).toEqual(['Stock split close · Example Income Inc', 'Stock split open · Example Income Inc']);
      await svc.applyReread(id, added[0]!.key);
      // Half of it is no split: still counted from the document, and said.
      expect(seen(s)).toMatchObject({ complete: false, disposals: [{ gain: 14 }] });
      await svc.applyReread(id, added[1]!.key);
      const rows = s.transactions('t212').filter((t) => t.amount === 0);
      expect(rows.map((t) => [t.category, tradeOf(t)?.side, tradeOf(t)?.units, t.source.importId])).toEqual([['trade', 'split', 10, id], ['trade', 'split', 40, id]]);
      expect(seen(s)).toMatchObject({ complete: true, disposals: [{ allowableCost: 50, gain: 14 }], problems: [] });
      // Read once more, there is nothing to add.
      expect((await svc.startReread(id)).sections[0]!.rows.filter((x) => x.kind === 'added')).toEqual([]);
    } finally {
      await imp.close();
    }
  });

  it('a split you gave stands for it; and with no file to look in, that is said', async () => {
    const { imp, document } = await before(BUY + SPLIT + SELL);
    try {
      const { store: s } = imp;
      const given: CgtAdjustment = { id: 'cga_000000000001', kind: 'stock_split', instrumentKey: 'US00EXAMPLE2', date: '2025-06-01', ratioFrom: 1, ratioTo: 4, createdAt: stamp, updatedAt: stamp };
      await s.updateCgtAdjustments(() => [given]);
      expect(seen(s)).toMatchObject({ complete: true, disposals: [{ gain: 14 }] });
      await s.updateCgtAdjustments(() => []);
      // The document is of its contents: another with no split is another document, and has nothing to say.
      const quiet = await before(BUY + SELL);
      try {
        expect(seen(quiet.imp.store)).toMatchObject({ complete: true });
        await rm(quiet.document);
        await quiet.imp.store.updateCgtAdjustments(() => []);
        // Read already, it is known; from a fresh start it is not.
        vi.resetModules();
        const fresh = await import('../src/server/analytics/cgt');
        expect(fresh.cgtView(quiet.imp.store, ty, { basicBandLeft: 0, basis: 'documents' }, NOW)).toMatchObject({ complete: false, problems: [{ code: 'split-not-recorded', effect: 'check', text: expect.stringContaining('its file is not here to look in') as string }] });
        // An export of the same days, read since, shows what there was.
        const again = await quiet.imp.upload('from_2025-04-30_to_2025-09-01.csv', Buffer.from(`${HEAD}Deposit,2025-04-30 09:00:00+00:00,,,,Transaction ID: aaaa-1111,dep-1,,,,,,,5.00,GBP\n${BUY}${SELL}`));
        await quiet.imp.svc.commit(again.id);
        expect(fresh.cgtView(quiet.imp.store, ty, { basicBandLeft: 0, basis: 'documents' }, NOW)).toMatchObject({ complete: true });
      } finally {
        await quiet.imp.close();
      }
      expect(document).toContain('documents');
    } finally {
      await imp.close();
    }
  });
});

describe('a company’s trades', () => {
  it('are in no pool, disposal, box or trigger of yours', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 50, 900));
    const said = async () => [view(), ret(), prep(), await (await call('GET', '/cgt/2025-26')).json(), await (await call('GET', '/cgt/adjustments')).json()];
    const before = await said();
    await store.setCompanies([{ id: 'example-studio', name: 'EXAMPLE STUDIO LTD', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    const without = await said();
    await store.upsertAccount(acct('studio-invest', 'gia', { name: 'Studio Invest', companyId: 'example-studio', includeInNetWorth: false }));
    // The same share: bought the same day and within the 30 days, and sold for more than any limit.
    await deals(deal('studio-invest', '2025-06-02', 'buy', 50, 700), deal('studio-invest', '2025-06-10', 'buy', 50, 800), deal('studio-invest', '2025-08-01', 'sell', 100, 90_000), deal('studio-invest', '2025-08-01', 'sell', 10, 500, FUND));
    await store.addHoldings([held('studio-invest', '2025-08-02', [{ name: 'Example Widgets', isin: 'GB00EXAMPLE1', units: 900, value: 90_000, currency: 'GBP' }])], 'test');
    await store.addFigures([fig('capital_gain', 60_000, { accountId: 'studio-invest', payer: 'Studio Invest' })], 'test');
    expect(await said()).toEqual(without);
    expect(without[0]).toEqual(before[0]);
    expect(JSON.stringify(await said())).not.toContain('Studio Invest');
  });
});

describe('over the API', () => {
  it('gives a year’s working, with what it is not', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 50, 9_000));
    const r = (await (await call('GET', '/cgt/2025-26')).json()) as CgtResponse;
    expect(r).toMatchObject({ taxYear: { label: '2025/26', finished: true }, rules: { annualExemptAmount: 3_000, reportingProceeds: 50_000, badrRate: 0.14, rates: [{ lower: 0.18, higher: 0.24 }] }, summary: { gains: 8_500 }, tax: { basis: 'return', basicBandLeft: 37_700, amount: 990 }, reporting: { gainsOverExemptAmount: true, proceedsOverLimit: false }, headroom: { notAdvice: CGT_NOT_ADVICE } });
    expect(r.disclaimer).toContain('not tax advice');
    // The band your pay leaves is the return's.
    await store.addFigures([fig('gross_pay', 60_000, { payer: 'Example Ltd', label: 'P60', periodStart: ty.start, periodEnd: ty.end })], 'test');
    expect(((await (await call('GET', '/cgt/2025-26')).json()) as CgtResponse).tax).toMatchObject({ basicBandLeft: 0, amount: 1_320 });
    for (const bad of ['2025-27', 'nonsense', '1990-91', '2090-91']) expect((await call('GET', `/cgt/${bad}`)).status, bad).toBe(400);
  });

  it('keeps what you give in cgt.json, checked, logged and yours alone', async () => {
    expect(await readFile(path.join(store.dataDir, 'cgt.json'), 'utf8').catch(() => null)).toBeNull();
    expect((await (await call('GET', '/cgt/adjustments')).json()) as CgtAdjustmentsResponse).toEqual({ adjustments: [], holdings: [] });
    const good = { kind: 'opening_pool', instrumentKey: 'GB00EXAMPLE1', asOf: '2024-04-06', units: 12.5, allowableCostGbp: 90 };
    for (const bad of [
      {},
      { ...good, kind: 'nothing' },
      { ...good, units: 0 },
      { ...good, units: -1 },
      { ...good, allowableCostGbp: 10.005 },
      { ...good, allowableCostGbp: -1 },
      { ...good, asOf: '2024-02-30' },
      { ...good, isin: 'NOT-AN-ISIN' },
      { ...good, instrumentKey: ' ' },
      { kind: 'stock_split', instrumentKey: 'EXA', date: '2024-05-01', ratioFrom: 0, ratioTo: 4 },
      { kind: 'prior_loss', taxYear: '2024/26', amountGbp: 10 },
      { kind: 'prior_loss', taxYear: '2024/25', amountGbp: 0 },
    ]) expect((await call('POST', '/cgt/adjustments', bad)).status, JSON.stringify(bad)).toBe(400);
    for (const bad of [
      { ...good, asOf: '2090-01-01' },
      { kind: 'stock_split', instrumentKey: 'EXA', date: '2024-05-01', ratioFrom: 2, ratioTo: 2 },
      { kind: 'manual_disposal', instrumentKey: 'EXA', date: '2024-05-01', units: 1, proceedsGbp: 5, feesGbp: 6 },
      { kind: 'prior_loss', taxYear: '2090/91', amountGbp: 10 },
    ]) expect((await call('POST', '/cgt/adjustments', bad)).status, JSON.stringify(bad)).toBe(422);
    expect(store.cgtAdjustments).toEqual([]);

    const record = await add(good as CgtAdjustmentInput);
    expect(record).toMatchObject({ ...good, id: expect.stringMatching(/^cga_[0-9a-f]{12}$/) as string });
    const { adjustments, holdings } = (await (await call('GET', '/cgt/adjustments')).json()) as CgtAdjustmentsResponse;
    expect([adjustments, holdings]).toEqual([[record], [{ key: 'GB00EXAMPLE1', name: 'GB00EXAMPLE1', isin: 'GB00EXAMPLE1' }]]);
    // The change is in the audit log, record by record.
    type Entry = { summary: string; targets?: string[]; paths?: string[] };
    const log = (await (await call('GET', '/audit?all=1&limit=20')).json()) as { entries: Entry[] };
    expect(log.entries.find((e) => e.paths?.includes('cgt.json'))).toMatchObject({ summary: 'capital gains: add an opening holding', targets: [record.id] });

    // On disk it is the format as it was, read back the same.
    const again = await Store.open(store.dataDir);
    expect([again.meta.version, FORMAT_VERSION, again.issues, again.cgtAdjustments]).toEqual([13, 13, [], [record]]);
    // One a hand edit spoils is reported, and kept.
    const file = path.join(store.dataDir, 'cgt.json');
    await writeFile(file, JSON.stringify({ adjustments: [record, { ...record, id: 'cga_000000000001', units: 'many' }] }));
    const spoilt = await Store.open(store.dataDir);
    expect([spoilt.cgtAdjustments, spoilt.issues.map((i) => [i.file, i.severity])]).toEqual([[record], [['cgt.json#1', 'error']]]);
    await spoilt.updateCgtAdjustments((all) => [...all]);
    expect((JSON.parse(await readFile(file, 'utf8')) as { adjustments: unknown[] }).adjustments).toHaveLength(2);

    // An agent reads it, and changes nothing.
    const agent = { authorization: `Bearer ${(await app.ctx.tokens.create({ name: 'Test agent', scopes: ['records', 'imports', 'jobs'], days: 1 })).token}` };
    expect((await call('GET', '/cgt/adjustments', undefined, agent)).status).toBe(200);
    expect((await call('POST', '/cgt/adjustments', good, agent)).status).toBe(403);
    expect((await call('DELETE', `/cgt/adjustments/${record.id}`, undefined, agent)).status).toBe(403);
    expect((await call('DELETE', '/cgt/adjustments/cga_ffffffffffff')).status).toBe(404);
  });
});
