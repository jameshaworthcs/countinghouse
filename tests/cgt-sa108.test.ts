// Capital Gains Tax from your records (src/server/analytics/cgt.ts), on the return's SA108 page, in Self
// Assessment prep and over the API (FORMULAS.md §24 and §20). Every name, code and figure is invented.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cgtView, cgtYear } from '../src/server/analytics/cgt';
import { selfAssessment, selfAssessmentAlerts } from '../src/server/analytics/selfassessment';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { CSV_ENGINE_VERSION } from '../src/server/ingest/csv';
import { FORMAT_VERSION, Store } from '../src/server/store';
import type { CgtAdjustmentsResponse, CgtResponse, ReturnBoxView } from '../src/shared/api';
import { actionsFor } from '../src/web/components/cgt/actions';
import { addDays, formatDate, today } from '../src/shared/dates';
import { CGT_NOT_ADVICE } from '../src/shared/disclaimers';
import { ExtractionSchema, ResearchSchema, type Account, type CgtAdjustment, type CgtAdjustmentInput, type Figure, type HoldingsSnapshot, type Trade, type Transaction } from '../src/shared/schema';
import { tradeOf } from '../src/shared/trades';
import { parseTaxYear, taxYearOf } from '../src/shared/uk';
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
/** Your word that an account's records are whole over some days: the tax year these tests are of, unless told. */
let covers = 0;
const confirm = (s: Store, accountId: string, from: string = ty.start, to: string = ty.end) => s.addCoverageConfirmations([{ id: `cov_c${String(covers++).padStart(11, '0')}`, accountId, from, to, confirmedAt: stamp }]);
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

  it('counts a dated copy of a platform statement once in the gains and losses on SA108', async () => {
    const annual = { accountId: 'broker', periodStart: ty.start, periodEnd: ty.end };
    const dated = { ...annual, taxYear: undefined };
    await store.addFigures([
      fig('capital_gain', 8_000, annual), fig('capital_gain', 8_000, dated),
      fig('capital_loss', 1_000, dated), fig('capital_loss', 1_000, annual),
    ], 'test');
    expect(boxes('26', '27')).toEqual([8_000, 1_000]);
    expect(view().summary).toMatchObject({ gains: 8_000, losses: 1_000 });
  });

  it('says which copies of a platform’s figures it leaves out, and changes nothing else', async () => {
    const annual = { accountId: 'broker', periodStart: ty.start, periodEnd: ty.end, label: 'Annual result', payer: 'Example Broker' };
    const dated = { ...annual, taxYear: undefined };
    await store.addFigures([fig('capital_gain', 8_000, annual), fig('capital_loss', 1_000, annual)], 'test');
    const once = view();
    expect(once.skippedCopies).toEqual([]);
    await store.addFigures([fig('capital_gain', 8_000, dated), fig('capital_loss', 1_000, dated)], 'test');
    const said = (what: string) => `A ${what} (Annual result, Example Broker, 6 Apr 2025 – 5 Apr 2026) looks like a copy of another figure here, so it is not counted.`;
    expect(view()).toEqual({ ...once, skippedCopies: [said('gain of £8,000.00'), said('loss of £1,000.00')] });
    // A copy in an ISA was never going to be counted, and one of another year is said in that year.
    await store.setAccounts([acct('broker', 'gia'), acct('isa', 'stocks_isa')]);
    await store.addFigures([fig('capital_gain', 700, { ...annual, accountId: 'isa' }), fig('capital_gain', 700, { ...dated, accountId: 'isa' })], 'test');
    expect(view().skippedCopies).toHaveLength(2);
    expect(view('2024/25').skippedCopies).toEqual([]);
  });

  it('keeps equal amounts on different accounts and keeps a loss separate from a gain', async () => {
    await store.setAccounts([acct('broker', 'gia'), acct('second', 'gia')]);
    const dated = { date: ty.end, taxYear: undefined, label: 'Annual result' };
    await store.addFigures([
      fig('capital_gain', 4_000, { ...dated, accountId: 'broker' }),
      fig('capital_gain', 4_000, { ...dated, accountId: 'second' }),
      fig('capital_loss', 4_000, { ...dated, accountId: 'broker' }),
    ], 'test');
    expect(boxes('26', '27')).toEqual([8_000, 4_000]);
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
    expect(cgtYear(store, ty, NOW).problems).toEqual([{ code: 'units-mismatch', effect: 'check', key: 'GB00EXAMPLE1', text: expect.stringContaining('come to 90 of Example Widgets plc, but its holdings on 20 Jul 2025 show 140') as string, about: { units: 50, date: '2025-07-20' } }]);
    // They agreed after the sale: what is missing since came the day after at the earliest, the last of its 30 days…
    const agreed = held('broker', '2025-07-01', [{ name: 'Example Widgets', ticker: 'EXA', units: 90, value: 4_000, currency: 'GBP' }]);
    await store.addHoldings([agreed], 'test');
    expect(cgtYear(store, ty, NOW).problems).toMatchObject([{ code: 'units-mismatch', text: expect.stringContaining('show 140') as string }]);
    // …or later than that, and then it is no part of what the sale cost.
    await store.addHoldings([{ ...agreed, id: `hld_${hex()}`, date: '2025-07-02' }], 'test', [agreed.id]);
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
    // One newer than the records reach says as much as any.
    await store.addHoldings([held('broker', '2026-12-01', [{ name: 'Example Widgets', ticker: 'EXA', units: 500, value: 9_000, currency: 'GBP' }])], 'test', store.holdings('broker').map((h) => h.id));
    expect(cgtYear(store, ty, '2026-12-20').problems).toMatchObject([{ code: 'units-mismatch', text: expect.stringContaining('show 500') as string }]);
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
    expect(box('45')).toMatchObject({ value: 2_000, state: 'check', check: expect.stringContaining('£2,000.00 of losses in 2024/25 are from your records alone') as string });
    expect(ret().readiness.ready).toBe(false);
    await add({ kind: 'prior_loss', taxYear: '2024/25', amountGbp: 2_000 });
    await add({ kind: 'prior_loss', taxYear: '2021/22', amountGbp: 7_000, note: 'On that year’s return' });
    expect([box('45'), box('47')].map((b) => [b!.value, b!.state])).toEqual([[5_000, 'records'], [4_000, 'records']]);
    expect(ret()).toMatchObject({ readiness: { ready: true }, calculation: { capitalGains: { broughtForwardUsed: 5_000, taxable: 0, tax: 0 } } });
    expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 9_000, lossesUsed: 5_000, lossesCarriedForward: 4_000, exemptAmountUsed: 3_000 }, losses: { broughtForward: [{ taxYear: '2021/22', amount: 7_000, basis: 'stated' }, { taxYear: '2024/25', amount: 2_000, basis: 'stated' }] } });
    // One loss for each year.
    expect((await call('POST', '/cgt/adjustments', { kind: 'prior_loss', taxYear: '2021/22', amountGbp: 1 })).status).toBe(422);
  });

  it.each(['return', 'statement'] as const)('uses losses in a year with only a %s and no trades', async (source) => {
    await add({ kind: 'prior_loss', taxYear: '2023/24', amountGbp: 10_000 });
    if (source === 'return') {
      await store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'SA108:26': { value: 12_000, updatedAt: stamp }, 'SA108:27': { value: 1_000, updatedAt: stamp } }, updatedAt: stamp }]);
    } else {
      await store.addFigures([fig('capital_gain', 12_000, { taxYear: '2024/25' }), fig('capital_loss', 1_000, { taxYear: '2024/25' })], 'test');
    }
    await deals(deal('broker', '2025-05-01', 'buy', 100, 1_000), deal('broker', '2025-07-01', 'sell', 100, 11_000));
    // 2024/25 used £12,000 − £1,000 − £3,000 = £8,000. Only £2,000 can offset this year's £10,000 gain.
    expect(view()).toMatchObject({ summary: { lossesBroughtForward: 2_000, lossesUsed: 2_000, taxable: 5_000 }, tax: { amount: 1_200 } });
    expect(boxes('45', '47')).toEqual([2_000, null]);
  });

  it('carries a loss entered on a return alone, still subject to confirmation', async () => {
    await store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'SA108:27': { value: 4_000, updatedAt: stamp } }, updatedAt: stamp }]);
    expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 4_000, lossesCarriedForward: 4_000 } });
  });

  describe('an earlier year whose own gains are not known', () => {
    /** A sale its platform's export says nothing of but the money. */
    const unread = (date: string, cash: number, accountId = 'broker') => deal(accountId, date, 'sell', 1, cash, WIDGETS, { trade: undefined, description: 'Online trade' });
    const lost = () => add({ kind: 'prior_loss', taxYear: '2023/24', amountGbp: 10_000 });
    /** £10,000 gained in 2025/26: £7,000 over its exempt amount. */
    const gained = () => deals(deal('broker', '2025-05-01', 'buy', 100, 1_000), deal('broker', '2025-07-01', 'sell', 100, 11_000));
    const notKnown = { complete: false, summary: { lossesBroughtForward: 0, lossesUsed: 0, taxable: 7_000 }, tax: { amount: 1_680 } };

    it('never gives a loss twice when its only sale says nothing of what was sold', async () => {
      await lost();
      await deals(unread('2024-06-03', 30_000));
      await gained();
      expect(view()).toMatchObject({ ...notKnown, losses: { broughtForward: [], check: expect.stringContaining('£10,000.00 of earlier years’ losses may be left, but the gains or losses of 2024/25 are not all worked out') as string } });
      expect(view().boxes.filter((b) => ['45', '47'].includes(b.box))).toMatchObject([{ value: null, check: expect.stringContaining('None is counted here') as string }, { value: null, check: expect.any(String) as string }]);
      for (const b of ['45', '47']) expect(box(b)).toMatchObject({ value: null, state: 'check', check: expect.stringContaining('2024/25 are not all worked out') as string });
      await answerAll();
      expect(ret().readiness.ready).toBe(false);
      expect(ret().calculation.capitalGains).toMatchObject({ broughtForwardUsed: 0, taxable: 7_000 });
      expect(prep().mayNeedToFile.map((m) => m.detail).join()).toContain('how much of earlier years’ losses is left is not known');
      // What was left settles it, as box 47 of its return says, though there are no forms for that year here.
      expect(view().losses.years).toEqual(['2024/25']);
      const give = async (key: string, value: unknown, status = 200) => expect((await call('PUT', '/self-assessment/entry', { taxYear: '2024/25', key, value })).status, `${key} ${String(value)}`).toBe(status);
      expect((await call('PUT', '/self-assessment/entry', { taxYear: '2098/99', key: 'SA108:47', value: 5 })).status).toBe(400);
      for (const [key, value] of [['SA108:47', -1], ['SA108:47', 1.234], ['SA108:47', 'many'], ['SA108:26', 5]] as const) await give(key, value, 400);
      await give('SA108:47', 1_000);
      expect(view('2024/25').lossesLeftGiven).toBe(1_000);
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 1_000, lossesUsed: 1_000, taxable: 6_000 } });
      expect(box('45')).toMatchObject({ value: 1_000, state: 'records' });
      await give('SA108:47', null);
      expect(view('2024/25').lossesLeftGiven).toBe(0);
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 0 } });
      // More than there was before it is the year's own, which is a loss to give as one.
      await give('SA108:47', 12_000);
      expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 12_000 }, losses: { check: expect.stringContaining('add any loss of its own') as string } });
      await add({ kind: 'prior_loss', taxYear: '2024/25', amountGbp: 2_000 });
      expect(view()).toMatchObject({ complete: true, losses: { broughtForward: [{ taxYear: '2023/24', amount: 10_000 }, { taxYear: '2024/25', amount: 2_000, basis: 'stated' }] } });
      await call('DELETE', `/cgt/adjustments/${store.cgtAdjustments.at(-1)!.id}`);
      expect((await call('PUT', '/self-assessment/entry', { taxYear: '2024/25', key: 'SA108:47', clear: true })).status).toBe(200);
      expect(view()).toMatchObject(notKnown);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['a sale with no purchase', () => deals(deal('broker', '2024-06-03', 'sell', 100, 30_000, FUND))],
      ['a sale that raised no money it says', () => deals(deal('broker', '2024-06-03', 'sell', 100, 30_000, FUND), unread('2024-07-03', 5_000))],
      ['crypto', async () => {
        await store.setAccounts([...store.accounts, acct('coins', 'crypto')]);
        await deals(deal('coins', '2024-06-03', 'sell', 1, 30_000, { name: 'Example Coin' }));
      }],
      ['a platform’s figure with no exchange rate', () => store.addFigures([fig('capital_gain', 30_000, { taxYear: '2024/25', currency: 'JPY' })], 'test')],
      ['something else you said you sold', () => store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'q:capital-gains': { value: true, updatedAt: stamp } }, updatedAt: stamp }])],
    ])('is the same for %s', async (_, happen) => {
      await lost();
      await happen();
      await gained();
      expect(view()).toMatchObject(notKnown);
      expect(view().losses.check).toContain('2024/25');
    });

    it('goes by a platform’s own figure for it, to check', async () => {
      await lost();
      await deals(unread('2024-06-03', 30_000));
      await store.addFigures([fig('capital_gain', 12_000, { taxYear: '2024/25', accountId: 'broker' })], 'test');
      await gained();
      expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 1_000, lossesUsed: 1_000 }, losses: { check: 'The gains of 2024/25 are still to check, so more or less of the losses before may be left.' } });
      expect(box('45')).toMatchObject({ value: 1_000, state: 'check' });
    });

    it('says when its records have days missing, and no sale', async () => {
      await lost();
      await gained();
      expect(view()).toMatchObject({ complete: true, summary: { lossesUsed: 7_000 } });
      await store.setAccounts([{ ...store.account('broker')!, openedOn: '2016-04-06' }]);
      for (const c of store.coverageConfirmations) await store.removeCoverageConfirmation(c.id);
      await store.addCoverageConfirmations([{ id: 'cov_000000000009', accountId: 'broker', from: '2025-04-06', to: NOW, confirmedAt: stamp }]);
      expect(view()).toMatchObject({ complete: false, losses: { check: expect.stringContaining('The gains of 2024/25 are still to check') as string } });
    });

    it('matters only while it can change what is left', async () => {
      await deals(unread('2023-06-03', 30_000));
      await gained();
      // No loss before it.
      expect(view()).toMatchObject({ complete: true, losses: { broughtForward: [] } });
      // One made since is whole, and what was left before is still not known. £4,000 of it is counted, and is not all £7,000 takes.
      await add({ kind: 'prior_loss', taxYear: '2022/23', amountGbp: 10_000 });
      await add({ kind: 'prior_loss', taxYear: '2024/25', amountGbp: 4_000 });
      expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 4_000, lossesUsed: 4_000, taxable: 3_000 }, losses: { check: expect.stringContaining('£14,000.00 of earlier years’ losses may be left') as string } });
      expect(boxes('45', '47')).toEqual([null, null]);
      // The return's tax counts the same £4,000, but for a figure or a nil of yours.
      expect(ret().calculation.capitalGains).toMatchObject({ broughtForwardUsed: 4_000, taxable: 3_000 });
      await put('SA108:45', null);
      expect(ret().calculation.capitalGains).toMatchObject({ broughtForwardUsed: 0 });
      expect((await call('PUT', '/self-assessment/entry', { taxYear: YEAR, key: 'SA108:45', clear: true })).status).toBe(200);
      // What the year uses is known when what is left for certain covers it; what it leaves is not.
      await store.deleteTransactions(store.transactions('broker').filter((t) => t.date > '2025-06-01').map((t) => t.id), 'test');
      await deals(deal('broker', '2025-07-01', 'sell', 100, 6_000));
      expect(boxes('45', '47')).toEqual([2_000, null]);
    });

    it('a year you gave a loss for used none from before, whatever its sales do not say', async () => {
      await lost();
      await add({ kind: 'prior_loss', taxYear: '2024/25', amountGbp: 4_000 });
      await deals(unread('2024-06-03', 30_000));
      await gained();
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 14_000, lossesUsed: 7_000, lossesCarriedForward: 7_000 } });
      // But one whose sales come to a gain is not what you said of it.
      await deals(deal('broker', '2024-07-01', 'buy', 10, 100, FUND), deal('broker', '2024-07-01', 'sell', 10, 20_100, FUND));
      expect(view()).toMatchObject({ complete: false, losses: { check: expect.stringContaining('You gave a loss of £4,000.00 for 2024/25, and your records come to a gain of £20,000.00') as string } });
    });

    it('takes away no more than all the sale raised could have used', async () => {
      await lost();
      // £5,000 raised is £5,000 of gain at most, and £2,000 over the exempt amount.
      await deals(unread('2024-06-03', 5_000));
      await gained();
      expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 8_000, lossesUsed: 7_000, taxable: 0 }, losses: { check: expect.stringContaining('£10,000.00 of earlier years’ losses may be left') as string } });
      // What is used is the same either way; what is left is not.
      expect(boxes('45', '47')).toEqual([7_000, null]);
      // £3,000 is within the exempt amount whatever it cost, so it used none.
      await store.deleteTransactions(store.transactions('broker').filter((t) => t.date === '2024-06-03').map((t) => t.id), 'test');
      await deals(unread('2024-06-03', 3_000));
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 10_000 } });
    });

    it('puts no limit on one that does not say what it raised, nor sets one against another', async () => {
      const silent = (amount: number, extra: Partial<Transaction> = {}) => deal('broker', '2024-06-03', 'sell', 1, amount, WIDGETS, { trade: { side: 'sell', ...WIDGETS }, ...extra });
      await lost();
      await gained();
      for (const rows of [[silent(0)], [silent(-29_000), unread('2024-06-04', 30_000)]]) {
        await deals(...rows);
        expect(view()).toMatchObject(notKnown);
        await store.deleteTransactions(rows.map((t) => t.id), 'test');
      }
      // Crypto sold for an amount it does not say is the same.
      await store.setAccounts([...store.accounts, acct('coins', 'crypto', { name: 'Example Coins' })]);
      await deals({ ...deal('coins', '2024-06-03', 'sell', 1, 0, { name: 'Example Coin' }) });
      expect(view()).toMatchObject(notKnown);
    });

    it('a platform’s own gain this year leaves what it uses to check, and so does a loss given for a year that gained', async () => {
      await lost();
      await store.addFigures([fig('capital_gain', 12_000, { accountId: 'broker' })], 'test');
      expect([box('45'), box('47')].map((b) => [b!.value, b!.state])).toEqual([[9_000, 'check'], [1_000, 'check']]);
      await deals(deal('broker', '2023-06-01', 'buy', 10, 100, FUND), deal('broker', '2023-06-01', 'sell', 10, 20_100, FUND));
      expect(view('2024/25').losses.check).toContain('You gave a loss of £10,000.00 for 2023/24, and your records come to a gain of £20,000.00');
    });

    it('puts no limit on one in pounds only at another day’s rate', async () => {
      await lost();
      await gained();
      const usd = { ...unread('2024-06-03', 3_600), currency: 'USD' };
      await deals(usd);
      await store.appendRecords('research', [usdRates([['2018-06-03', 0.5]])], 'test');
      // At 0.5 it raised £1,800, which would have used none. Nothing says that is what it raised.
      expect(view()).toMatchObject(notKnown);
      await store.appendRecords('research', [usdRates([['2018-06-03', 0.5], ['2024-06-03', 0.8]])], 'test');
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 10_000 } });
    });

    describe('shares redeemed or taken over for money', () => {
      const change = (type: string, date: string, cash: number, accountId = 'broker', share = FUND): Transaction => ({ ...deal(accountId, date, 'sell', 100, cash, share), type, trade: { side: 'corporate_action', units: 100, ...share } });
      const sale = (proceedsGbp: number, extra: Partial<Extract<CgtAdjustmentInput, { kind: 'manual_disposal' }>> = {}) => add({ kind: 'manual_disposal', instrumentKey: FUND.isin, date: '2024-06-03', units: 100, proceedsGbp, ...extra });
      const held = () => deals(deal('broker', '2023-05-01', 'buy', 100, 1_000, FUND));

      it('are a sale not worked out, until a sale of yours is for as much', async () => {
        await lost();
        await held();
        await deals(change('Redemption', '2024-06-03', 30_000));
        await gained();
        expect(view()).toMatchObject(notKnown);
        const then = view('2024/25');
        expect(then).toMatchObject({ complete: false, summary: { disposals: 1, grossProceeds: 30_000 }, problems: [{ code: 'corporate-action', effect: 'unknown', text: expect.stringContaining('£30,000.00 came with it, and no record of yours within 7 days (60 after a takeover) has that much') as string }] });
        expect(then.boxes.filter((b) => b.check).map((b) => b.box)).toEqual(['23', '24', '25', '26', '27', '45', '47']);
        // £29,000 gained used all £10,000. Before or after the costs of selling, and up to a week apart.
        await sale(30_012, { feesGbp: 12, date: '2024-06-08' });
        expect(view('2024/25')).toMatchObject({ complete: true, summary: { disposals: 1, grossProceeds: 30_012 }, disposals: [{ gain: 29_000 }] });
        expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 0, taxable: 7_000 } });
        // In this year it leaves this year's own figures open.
        await deals(change('Redemption', '2025-06-03', 30_000));
        expect(view()).toMatchObject({ complete: false, problems: [{ code: 'corporate-action', effect: 'unknown' }] });
      });

      it('are not settled by a record with other money in it', async () => {
        await lost();
        await held();
        await gained();
        const records: [string, () => Promise<unknown>][] = [
          ['another sale', () => sale(1_200, { units: 10 })],
          ['a little paid back', () => add({ kind: 'return_of_capital', instrumentKey: FUND.isin, date: '2024-06-03', amountGbp: 50 })],
          ['a takeover for £1', () => add({ kind: 'share_exchange', instrumentKey: FUND.isin, date: '2024-06-03', newInstrumentKey: 'Example Holdings plc', units: 5, newValueGbp: 100, cashGbp: 1 })],
          ['a takeover for none', () => add({ kind: 'share_exchange', instrumentKey: FUND.isin, date: '2024-06-03', newInstrumentKey: 'Example Holdings plc', units: 5 })],
          ['a split', () => add({ kind: 'stock_split', instrumentKey: FUND.isin, date: '2024-06-03', ratioFrom: 1, ratioTo: 2 })],
        ];
        await deals(change('Redemption', '2024-06-06', 30_000));
        for (const [name, record] of records) {
          const made = (await record()) as CgtAdjustment;
          expect(view(), name).toMatchObject(notKnown);
          expect(view('2024/25').boxes.find((b) => b.box === '24'), name).toMatchObject({ check: expect.stringContaining('£30,000.00 came with it') as string });
          expect(view('2024/25').summary.grossProceeds, name).toBeGreaterThanOrEqual(30_000);
          await call('DELETE', `/cgt/adjustments/${made.id}`);
        }
        // One of two rows, and the record of it: the other is still not worked out.
        await deals(change('Redemption', '2024-06-03', 1_200));
        await sale(1_200, { units: 10 });
        expect(view()).toMatchObject(notKnown);
      });

      it('from two accounts are one sale of yours for both', async () => {
        await store.setAccounts([...store.accounts, acct('second', 'gia', { name: 'Example Second' })]);
        await held();
        await deals(change('Redemption', '2024-06-03', 20_000), change('Redemption', '2024-06-04', 10_000, 'second'));
        await sale(20_000, { units: 60 });
        expect(view('2024/25')).toMatchObject({ complete: false, problems: [{ text: expect.stringContaining('£10,000.00 came with it') as string }] });
        await call('DELETE', `/cgt/adjustments/${store.cgtAdjustments.at(-1)!.id}`);
        await sale(30_000);
        expect(view('2024/25')).toMatchObject({ complete: true, disposals: [{ gain: 29_000 }] });
      });

      it('have each record and each row used once, and units of no money only in their own account', async () => {
        await store.setAccounts([...store.accounts, acct('second', 'gia', { name: 'Example Second' })]);
        await deals(deal('broker', '2023-05-01', 'buy', 200, 20_000, FUND), deal('second', '2023-05-01', 'buy', 100, 10_000, FUND));
        // Two of £30,000, and two records that are one of them.
        await deals(change('Redemption', '2024-06-03', 30_000), change('Redemption', '2024-06-06', 30_000));
        await sale(10_000, { units: 40 });
        await sale(20_000, { units: 60 });
        expect(view('2024/25')).toMatchObject({ complete: false, summary: { disposals: 2, grossProceeds: 60_000 }, problems: [{ code: 'corporate-action' }] });
        await sale(30_000, { date: '2024-06-06' });
        expect(view('2024/25')).toMatchObject({ complete: true, summary: { grossProceeds: 60_000 } });
        // The other account's units went for money that is in no row.
        await deals(change('Redemption', '2024-06-04', 0, 'second'));
        expect(view('2024/25')).toMatchObject({ complete: false, problems: [{ code: 'corporate-action', effect: 'check' }] });
      });

      it('three days apart, each recorded as two sales, are those four', async () => {
        await deals(deal('broker', '2023-05-01', 'buy', 100, 20_000, FUND), change('Redemption', '2024-06-03', 30_000), change('Redemption', '2024-06-06', 20_000));
        for (const [proceeds, date] of [[12_000, '2024-06-03'], [18_000, '2024-06-03'], [8_000, '2024-06-06'], [12_000, '2024-06-06']] as const) await sale(proceeds, { units: 25, date });
        expect(view('2024/25')).toMatchObject({ complete: true, summary: { disposals: 2, grossProceeds: 50_000, gains: 30_000 } });
      });

      it('are not settled by a record that had no holding to come from', async () => {
        await lost();
        await gained();
        const row = change('Takeover', '2024-06-03', 30_000);
        await deals(row);
        const records: CgtAdjustmentInput[] = [
          { kind: 'share_exchange', instrumentKey: FUND.isin, date: '2024-06-03', newInstrumentKey: 'Example Holdings plc', units: 50, newValueGbp: 10_000, cashGbp: 30_000 },
          { kind: 'return_of_capital', instrumentKey: FUND.isin, date: '2024-06-03', amountGbp: 30_000, valueAfterGbp: 10_000 },
        ];
        for (const record of records) {
          const made = await add(record);
          expect(view(), record.kind).toMatchObject(notKnown);
          expect(view('2024/25').problems.map((p) => p.text).join(), record.kind).toContain('no shares it can be for were in your records by then');
          // With what it was for, the money is worked out.
          const before = await add({ kind: 'opening_pool', instrumentKey: FUND.isin, asOf: '2024-04-06', units: 100, allowableCostGbp: 8_000 });
          expect(view('2024/25'), record.kind).toMatchObject({ complete: true, summary: { gains: 24_000 } });
          expect(view(), record.kind).toMatchObject({ complete: true, summary: { lossesBroughtForward: 0 } });
          for (const x of [made, before]) await call('DELETE', `/cgt/adjustments/${x.id}`);
        }
      });

      it('leave what the rest cost in doubt too, whatever else you recorded of them', async () => {
        await deals(deal('broker', '2024-05-05', 'buy', 100, 31_000, FUND), change('Consolidation', '2024-06-06', 30_000), deal('broker', '2025-07-01', 'sell', 50, 11_000, FUND));
        const records: CgtAdjustmentInput[] = [
          { kind: 'stock_split', instrumentKey: FUND.isin, date: '2024-06-06', ratioFrom: 1, ratioTo: 2 },
          { kind: 'demerger', instrumentKey: FUND.isin, date: '2024-06-06', newInstrumentKey: 'Example Anvils plc', units: 10, newValueGbp: 1_000, keptValueGbp: 99_000 },
          { kind: 'return_of_capital', instrumentKey: FUND.isin, date: '2024-05-31', amountGbp: 30_000, valueAfterGbp: 1_000 },
          { kind: 'share_exchange', instrumentKey: FUND.isin, date: '2024-06-03', newInstrumentKey: 'Example Holdings plc', units: 50, newValueGbp: 1_000, cashGbp: 30_000 },
        ];
        for (const record of [undefined, ...records]) {
          const made = record && (await add({ ...record, ...(record.kind === 'return_of_capital' || record.kind === 'share_exchange' ? { date: '2024-05-04' } : {}) }));
          expect(view('2024/25').complete, record?.kind).toBe(false);
          expect(view().disposals.map((d) => d.gain), record?.kind).toEqual([null]);
          if (made) await call('DELETE', `/cgt/adjustments/${made.id}`);
        }
      });

      it('come later than a takeover, and are of all that the shares became', async () => {
        const MILLS = { isin: 'GB00EXAMPLM5', symbol: 'EXM', name: 'Example Mills plc' };
        const CO = { isin: 'GB00EXAMPLC6', symbol: 'EXC', name: 'Example Carts plc' };
        const into = (from: typeof FUND, to: typeof FUND, date: string, extra = {}) => add({ kind: 'share_exchange', instrumentKey: from.isin, date, newInstrumentKey: to.isin, newIsin: to.isin, newName: to.name, units: 100, ...extra });
        await deals(deal('broker', '2023-05-05', 'buy', 100, 31_000, FUND), deal('broker', '2025-07-01', 'sell', 100, 11_000, MILLS));
        const whole = await into(FUND, MILLS, '2024-06-01');
        for (const date of ['2024-06-05', '2024-06-11', '2024-09-01']) {
          const row = change('Takeover', date, 30_000);
          await deals(row);
          expect([view('2024/25').complete, view().disposals.map((d) => d.gain)], date).toEqual([false, [null]]);
          await store.deleteTransactions([row.id], 'test');
        }
        await call('DELETE', `/cgt/adjustments/${whole.id}`);
        // With its money on the record, a row two weeks behind is that.
        await into(FUND, MILLS, '2024-06-01', { newValueGbp: 10_000, cashGbp: 30_000 });
        await deals(change('Takeover', '2024-06-15', 30_000));
        expect(view('2024/25')).toMatchObject({ complete: true, summary: { disposals: 1, grossProceeds: 30_000 } });
        await call('DELETE', `/cgt/adjustments/${store.cgtAdjustments.at(-1)!.id}`);
        // On to another: that is in doubt too.
        await into(FUND, MILLS, '2024-06-01');
        await into(MILLS, CO, '2024-06-03');
        await deals(deal('broker', '2025-08-01', 'sell', 100, 11_000, CO));
        expect(view().disposals.find((d) => d.key === CO.isin)!.gain).toBeNull();
      });

      it('equalisation is a record of it, and one in dollars with no rate asks for the rate', async () => {
        await held();
        await deals(change('Redemption', '2024-06-03', 400));
        await add({ kind: 'equalisation', instrumentKey: FUND.isin, date: '2024-06-03', amountGbp: 400 });
        expect(view('2024/25').complete).toBe(true);
        await deals({ ...change('Redemption', '2024-07-03', 60_000), currency: 'USD' });
        await sale(48_000, { date: '2024-07-03' });
        expect(view('2024/25').problems.map((p) => p.text).join()).toContain('there is no published rate for USD on that day');
      });

      it('a takeover’s dollars that no record comes to have a rate to add, which settles them', async () => {
        await held();
        await deals({ ...change('Takeover', '2025-06-03', 60_000), currency: 'USD' });
        await add({ kind: 'share_exchange', instrumentKey: FUND.isin, date: '2025-06-03', newInstrumentKey: WIDGETS.isin, newName: 'Example Widgets', units: 100, newValueGbp: 48_000, cashGbp: 48_000 });
        const problem = view().problems.find((p) => p.code === 'corporate-action')!;
        expect(problem).toMatchObject({ text: expect.stringContaining('add that rate') as string, about: { date: '2025-06-03', currency: 'USD' } });
        expect(actionsFor(problem, view(), [])[0]).toEqual({ label: 'Add exchange rate', add: { kind: 'exchange_rate', currency: 'USD', date: '2025-06-03' } });
        expect((await call('POST', '/exchange-rates', { currency: 'USD', date: '2025-06-03', rate: 0.8 })).status).toBeLessThan(300);
        expect(view().complete).toBe(true);
      });

      it('in pounds are settled to the pound, whatever is beside them in dollars', async () => {
        await store.setAccounts([...store.accounts, acct('second', 'gia', { name: 'Example Second' })]);
        await store.appendRecords('research', [usdRates([['2024-06-03', 0.8]])], 'test');
        await deals(deal('broker', '2023-05-01', 'buy', 300, 30_000, FUND), { ...change('Redemption', '2024-06-03', 250_000), currency: 'USD' }, change('Redemption', '2024-06-03', 106_500, 'second'));
        for (const proceeds of [103_000, 100_000, 100_000]) await sale(proceeds);
        // £200,000 is two of them. £106,500 is not £103,000.
        expect(view('2024/25')).toMatchObject({ complete: false, problems: [{ text: expect.stringContaining('£106,500.00 came with it') as string }] });
      });

      it('in another currency are settled by about as much, as your rate may be another', async () => {
        await store.appendRecords('research', [usdRates([['2024-06-03', 0.8]])], 'test');
        await held();
        await deals({ ...change('Redemption', '2024-06-03', 10_000), currency: 'USD' });
        const other = await sale(7_500);
        expect(view('2024/25')).toMatchObject({ complete: false, problems: [{ code: 'corporate-action' }] });
        await call('DELETE', `/cgt/adjustments/${other.id}`);
        await sale(7_900);
        expect(view('2024/25').problems).toEqual([]);
        expect(view('2024/25')).toMatchObject({ complete: true, disposals: [{ gain: 6_900 }] });
      });

      it('are one sale of yours when a platform gives the units and the money a row each, or you gave it as two', async () => {
        await held();
        await deals(change('Redemption', '2024-06-03', 0), change('Redemption', '2024-06-05', 30_000));
        const whole = await sale(30_000);
        expect(view('2024/25')).toMatchObject({ complete: true, summary: { disposals: 1, grossProceeds: 30_000 }, disposals: [{ gain: 29_000 }] });
        await call('DELETE', `/cgt/adjustments/${whole.id}`);
        await sale(15_000, { units: 50 });
        expect(view('2024/25').complete).toBe(false);
        await sale(15_000, { units: 50, date: '2024-06-04' });
        expect(view('2024/25')).toMatchObject({ complete: true, summary: { disposals: 2, grossProceeds: 30_000, gains: 29_000 } });
      });

      it('for nothing are to check, until you record the sale or what it was', async () => {
        await lost();
        await held();
        await deals(change('Delisting', '2024-06-03', 0));
        expect(view('2024/25')).toMatchObject({ complete: false, problems: [{ code: 'corporate-action', effect: 'check' }] });
        expect(view().losses.check).toContain('The gains of 2024/25 are still to check');
        await sale(0);
        expect(view('2024/25')).toMatchObject({ complete: true, disposals: [{ gain: -1_000 }] });
      });

      it('of a gilt are of no account, on the return as well', async () => {
        const GILT = { isin: 'GB00EXAMPLG7', name: '4% Treasury Gilt 2025' } as typeof FUND;
        await deals(deal('broker', '2024-05-01', 'buy', 100, 9_900, GILT), change('Redemption', '2025-06-03', 10_000, 'broker', GILT));
        expect(view()).toMatchObject({ complete: true, summary: { disposals: 0, grossProceeds: 0 }, exempt: [{ proceeds: 10_000 }] });
        await answerAll();
        expect(ret().readiness.blockers).toEqual([]);
        expect(ret().pages.map((p) => p.id)).not.toContain('SA108');
      });
    });

    it('a year’s own gains and losses settle its shares, and not crypto, which goes in other boxes', async () => {
      await lost();
      await store.setAccounts([...store.accounts, acct('coins', 'crypto', { name: 'Example Coins' })]);
      await deals(unread('2024-06-03', 30_000));
      await gained();
      await store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'SA108:26': { value: 12_000, updatedAt: stamp }, 'SA108:27': { value: 0, updatedAt: stamp } }, updatedAt: stamp }]);
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 1_000 } });
      // The gains alone are not enough: the losses may be more than the records show.
      await store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'SA108:26': { value: 12_000, updatedAt: stamp } }, updatedAt: stamp }]);
      expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 0 } });
      await store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'SA108:26': { value: 500, updatedAt: stamp }, 'SA108:27': { value: 0, updatedAt: stamp } }, updatedAt: stamp }]);
      await deals(deal('coins', '2024-06-03', 'sell', 1, 60_000, { name: 'Example Coin' }));
      expect(view()).toMatchObject(notKnown);
    });

    it('the return has what you said this year used, on a page of its own if need be', async () => {
      await store.addFigures([fig('capital_gain', 2_000, { accountId: 'broker' })], 'test');
      await answerAll();
      expect(ret().pages.map((p) => p.id)).not.toContain('SA108');
      await put('SA108:47', 400);
      expect(box('47')).toMatchObject({ value: 400, state: 'yours' });
    });

    it('a platform’s figure that is only compared, with no exchange rate, takes nothing away', async () => {
      await lost();
      await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000, FUND), deal('broker', '2024-05-01', 'sell', 100, 2_000, FUND));
      await store.addFigures([fig('capital_gain', 900_000, { taxYear: '2024/25', currency: 'JPY', accountId: 'broker' })], 'test');
      await gained();
      expect(view().summary).toMatchObject({ lossesBroughtForward: 10_000, lossesUsed: 7_000 });
    });

    it('crypto or anything else sold this year leaves what it uses to check', async () => {
      await lost();
      await gained();
      await answerAll();
      expect([view().complete, box('45')!.state]).toEqual([true, 'records']);
      await put('q:capital-gains', true);
      expect(view()).toMatchObject({ complete: false, problems: [{ effect: 'unknown', text: expect.stringContaining('You said on your 2025/26 return') as string }] });
      expect([box('45'), box('47')].map((b) => b!.state)).toEqual(['check', 'check']);
      // Nor do its shares' own gains and losses settle that.
      await put('SA108:26', 10_000);
      await put('SA108:27', 0);
      expect(box('45')!.state).toBe('check');
      for (const key of ['SA108:26', 'SA108:27']) await call('PUT', '/self-assessment/entry', { taxYear: YEAR, key, clear: true });
      await put('q:capital-gains', false);
      await store.setAccounts([...store.accounts, acct('coins', 'crypto', { name: 'Example Coins' })]);
      await deals(deal('coins', '2025-06-03', 'sell', 1, 30_000, { name: 'Example Coin' }));
      expect(view()).toMatchObject({ complete: false, problems: [{ text: expect.stringContaining('You sold crypto in 2025/26 on Example Coins') as string }], reporting: { proceedsOverLimit: false } });
      await deals(deal('coins', '2025-06-04', 'sell', 1, 10_000, { name: 'Example Coin' }));
      expect(view().reporting.proceedsOverLimit).toBe(true);
      expect(box('45')!.state).toBe('check');
    });

    it('crypto is of the year it was sold in, on the return and in prep too, whatever its row says it raised', async () => {
      await lost();
      await gained();
      await answerAll();
      await store.setAccounts([...store.accounts, acct('coins', 'crypto', { name: 'Example Coins' })]);
      const coin = (amount: number, extra: Partial<Transaction>) => ({ ...deal('coins', '2026-04-08', 'sell', 1, Math.abs(amount), { name: 'Example Coin' }), amount, ...extra });
      const says = () => [view().complete, ret().readiness.ready, prep().sections.flatMap((x) => x.items).find((i) => i.id === 'capital-gains')?.status];
      expect(says()).toEqual([true, true, 'ready']);
      for (const row of [coin(30_000, { transactionDate: '2026-04-04' }), coin(0, { transactionDate: '2026-04-04' }), coin(-30_000, { transactionDate: '2026-04-04' })]) {
        await deals(row);
        expect(says(), String(row.amount)).toEqual([false, false, 'check']);
        expect(blockers()).toContain('crypto');
        await store.deleteTransactions([row.id], 'test');
      }
      // Sold in the year before, and posted in this one.
      await deals(coin(30_000, { date: '2025-04-08', transactionDate: '2025-04-04' }));
      expect(blockers()).not.toContain('crypto');
      expect(ret().pages.find((p) => p.id === 'SA108')!.boxes.find((b) => b.key === 'SA108:24')!.value).toBe(11_000);
      expect(view()).toMatchObject(notKnown);
    });

    it('a sale with no units and no money is a sale', async () => {
      await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-03', 'sell', 1, 0, WIDGETS, { trade: { side: 'sell', ...WIDGETS } }));
      expect(view()).toMatchObject({ complete: false, problems: [{ code: 'unread-trade', effect: 'unknown' }] });
    });

    it('a year with only sales that say nothing takes your totals on its own return', async () => {
      await deals(unread('2025-06-03', 30_000));
      await answerAll();
      expect(ret().readiness.blockers.map((b) => b.key)).toEqual(['q:capital-gains', 'cgt-rates']);
      await put('SA108:26', 2_000);
      await put('SA108:27', 0);
      expect(box('26')).toMatchObject({ value: 2_000, state: 'yours' });
      expect(ret().readiness.ready).toBe(true);
      // A gain over the exempt amount is taxed.
      await put('SA108:26', 20_000);
      expect(ret().calculation.capitalGains).toMatchObject({ taxable: 17_000 });
    });

    describe('what you say of a year is held against its own sales', () => {
      const say = (entries: Partial<Record<string, number>>, taxYear = '2024/25') => store.setReturns([...store.returns.filter((x) => x.taxYear !== taxYear), { id: taxYear.replace('/', '-'), taxYear, entries: Object.fromEntries(Object.entries(entries).map(([b, value]) => [`SA108:${b}`, { value: value!, updatedAt: stamp }])), updatedAt: stamp }]);
      /** £20,000 gained in 2024/25, which used all £10,000. */
      const gainedThen = (cash = 20_100) => deals(deal('broker', '2024-07-01', 'buy', 10, 100, FUND), deal('broker', '2024-07-01', 'sell', 10, cash, FUND));

      it('more left, or less used, than they leave is to check, and never a loss used twice', async () => {
        await lost();
        await gainedThen();
        await gained();
        for (const entries of [{ 47: 10_000 }, { 45: 10_000, 47: 10_000 }, { 45: 0 }, { 45: 0, 47: 10_000 }]) {
          await say(entries);
          expect(view(), JSON.stringify(entries)).toMatchObject({ complete: false, summary: { lossesBroughtForward: 0, taxable: 7_000 }, losses: { years: ['2024/25'], check: expect.stringContaining('and your records come to') as string } });
          expect(ret().readiness.ready).toBe(false);
        }
        // To the pound, they agree.
        for (const entries of [{ 47: 0 }, { 45: 10_000 }, { 45: 10_000, 47: 1 }]) {
          await say(entries);
          expect(view().complete, JSON.stringify(entries)).toBe(true);
        }
      });

      it('whatever else is, or is not, in the year or between', async () => {
        const given = (taxYear: string, amountGbp = 10_000) => add({ kind: 'prior_loss', taxYear, amountGbp });
        const clash = (words: string) => {
          expect(view()).toMatchObject({ complete: false, losses: { check: expect.stringContaining(words) as string } });
          expect(ret().readiness.ready).toBe(false);
        };
        await gained();
        // £10,000 lost and used, and then a year with nothing in it, or only a sale of £1 that says nothing.
        await given('2022/23');
        const used = [deal('broker', '2023-07-01', 'buy', 10, 100, FUND), deal('broker', '2023-07-01', 'sell', 10, 20_100, FUND)];
        await deals(...used);
        await say({ 47: 10_000 });
        for (const extra of [[], [unread('2024-06-03', 1)], [unread('2023-06-03', 1)]]) {
          await deals(...extra);
          // With a sale that cannot be worked out, what you say is counted, to check.
          expect(view().summary.lossesBroughtForward).toBe(extra.length ? 10_000 : 0);
          clash('You said £10,000.00 was left in losses at the end of 2024/25');
          await store.deleteTransactions(extra.map((t) => t.id), 'test');
        }
        // Boxes 26 and 27 that leave out a gain that can be read.
        await store.setReturns([]);
        await say({ 26: 0, 27: 0 }, '2023/24');
        clash('You said 2023/24 had gains of £0.00 and losses of £0.00, and your records come to £20,000.00 and £0.00. Your records are counted here');
        // A sale of £1 can have used none of a loss that is left.
        await store.setReturns([]);
        await store.deleteTransactions(used.map((t) => t.id), 'test');
        await deals(unread('2024-06-03', 1));
        for (const entries of [{ 47: 0 }, { 45: 10_000 }]) {
          await say(entries);
          clash('and your records come to');
        }
        // And a loss given for a year that gained is said, whatever was left.
        await store.setReturns([]);
        await given('2024/25');
        await gainedThen();
        await say({ 47: 10_000 });
        clash('You gave a loss of £10,000.00 for 2024/25, and your records come to a gain of £20,000.00');
      });

      it('gains given are never less than those of the sales that can be read, whatever else was sold', async () => {
        await lost();
        await gainedThen(13_100);
        await gained();
        // £13,000 gained; and £13,000 gained and lost.
        const other = { id: '2024-25', taxYear: '2024/25', updatedAt: stamp };
        await store.setReturns([{ ...other, entries: { 'q:capital-gains': { value: true, updatedAt: stamp }, 'SA108:26': { value: 1_000, updatedAt: stamp }, 'SA108:27': { value: 0, updatedAt: stamp } } }]);
        expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 0 }, losses: { check: expect.stringContaining('Your records are counted here') as string } });
        await deals(deal('broker', '2024-08-01', 'buy', 10, 13_100, FUND), deal('broker', '2024-08-01', 'sell', 10, 100, FUND));
        await say({ 26: 0, 27: 10_000, 47: 10_000 });
        expect(view()).toMatchObject({ complete: false, losses: { check: expect.stringContaining('had gains of £0.00 and losses of £10,000.00, and your records come to £13,000.00 and £13,000.00') as string } });
        expect(ret().readiness.ready).toBe(false);
      });

      it('with sales that cannot be worked out, or a platform’s figure, what you say is counted, to check', async () => {
        await lost();
        await gained();
        const theirs = (amount: number) => store.addFigures([fig('capital_gain', amount, { taxYear: '2024/25', accountId: 'broker' })], 'test');
        const counts = (broughtForward: number, complete = false) => {
          const v = view();
          expect({ complete: v.complete, broughtForward: v.summary.lossesBroughtForward, check: Boolean(v.losses.check) }).toEqual({ complete, broughtForward, check: !complete });
        };
        // A sale that is not worked out lost £12,000, beside a gain of £13,000.
        const mixed = [deal('broker', '2024-07-01', 'buy', 10, 100, FUND), deal('broker', '2024-07-01', 'sell', 10, 13_100, FUND), unread('2024-07-02', 1_000)];
        await deals(...mixed);
        for (const entries of [{ 47: 10_000 }, { 45: 0, 47: 10_000 }, { 26: 13_000, 27: 12_000, 45: 0, 47: 10_000 }, { 26: 13_000, 27: 12_000 }]) {
          await say(entries);
          counts(10_000);
        }
        // So did a sale of crypto.
        await store.deleteTransactions([mixed[2]!.id], 'test');
        await store.setAccounts([...store.accounts, acct('coins', 'crypto', { name: 'Example Coins' })]);
        const coin = deal('coins', '2024-07-02', 'sell', 1, 1_000, { name: 'Example Coin' });
        await deals(coin);
        await say({ 26: 13_000, 27: 0, 45: 0, 47: 10_000 });
        counts(10_000);
        // A platform's figure is only ever to check.
        await store.deleteTransactions([mixed[0]!.id, mixed[1]!.id, coin.id], 'test');
        await theirs(12_000);
        await say({ 26: 5_000, 27: 0, 45: 2_000, 47: 8_000 });
        counts(8_000);
        await say({ 26: 0, 27: 0 });
        counts(10_000);
      });

      it('more in this year’s box 45 than is left is yours to give, and says so', async () => {
        await gained();
        await put('SA108:45', 7_000);
        expect(box('45')).toMatchObject({ value: 7_000, state: 'yours', notes: [expect.stringContaining('your records come to £0.00, and your figure is counted')] });
        await lost();
        expect(box('45')!.notes).toEqual([]);
        // Less than it uses, or more left than that leaves, is said too.
        await put('SA108:45', 0);
        expect(box('45')!.notes).toEqual([expect.stringContaining('your records come to £7,000.00')]);
        await put('SA108:45', 7_000);
        await put('SA108:47', 10_000);
        expect(box('47')!.notes).toEqual([expect.stringContaining('your records come to £3,000.00')]);
        await put('SA108:47', 3_000);
        expect(box('47')!.notes).toEqual([]);
      });

      it('this year’s own gains and losses stay when box 47, which opened the page, is cleared', async () => {
        await store.addFigures([fig('capital_gain', 2_000, { accountId: 'broker' })], 'test');
        await put('SA108:47', 400);
        await put('SA108:26', 20_000);
        expect((await call('PUT', '/self-assessment/entry', { taxYear: YEAR, key: 'SA108:47', clear: true })).status).toBe(200);
        expect(box('26')).toMatchObject({ value: 20_000, state: 'yours' });
        expect(ret().calculation.capitalGains).toMatchObject({ taxable: 17_000 });
      });

      it('a loss of an earlier year typed in this year’s box 27 is said', async () => {
        await lost();
        await gained();
        await put('SA108:27', 10_000);
        expect(box('27')!.notes).toEqual([expect.stringContaining('your records come to £0.00, and your figure is counted. Losses of earlier years go in box 45')]);
        await put('SA108:26', 1_000);
        expect(box('26')!.notes[0]).toContain('your records come to £10,000.00');
      });

      it('a loss only the records show is named whole, as it is added, whatever of it is used', async () => {
        await deals(deal('broker', '2023-07-01', 'buy', 10, 10_100, FUND), deal('broker', '2023-07-01', 'sell', 10, 100, FUND), deal('broker', '2024-07-01', 'buy', 10, 100, FUND), deal('broker', '2024-07-01', 'sell', 10, 7_100, FUND));
        await gained();
        expect(view()).toMatchObject({ summary: { lossesBroughtForward: 6_000 }, losses: { check: expect.stringContaining('£6,000.00 of losses in 2023/24 are from your records alone') as string } });
        expect(view().losses.check).toContain('add what you told it of: all that year lost, and not only what is left (£10,000.00 in 2023/24 by your records)');
        await add({ kind: 'prior_loss', taxYear: '2023/24', amountGbp: 10_000 });
        expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 6_000 } });
      });

      it('names no amount for a loss of a year with a sale that is not worked out', async () => {
        await deals(deal('broker', '2023-07-01', 'buy', 10, 10_100, FUND), deal('broker', '2023-07-01', 'sell', 10, 100, FUND), unread('2023-07-02', 3_000));
        await gained();
        expect(view().losses.check).toContain('all that year lost, and not only what is left.');
      });

      it('a minus kept from before box 45 refused one adds nothing to a loss', async () => {
        await lost();
        await gained();
        await say({ 45: -10_000 });
        expect(view().summary.lossesBroughtForward).toBe(10_000);
      });

      it('a loss used before and given again in box 27 is to check, whatever box 47 says', async () => {
        await add({ kind: 'prior_loss', taxYear: '2022/23', amountGbp: 10_000 });
        await deals(deal('broker', '2023-07-01', 'buy', 10, 100, FUND), deal('broker', '2023-07-01', 'sell', 10, 20_100, FUND));
        await gained();
        const both = [deal('broker', '2024-07-01', 'buy', 10, 100, FUND), deal('broker', '2024-07-01', 'sell', 10, 13_100, FUND), deal('broker', '2024-08-01', 'buy', 10, 13_100, FUND), deal('broker', '2024-08-01', 'sell', 10, 100, FUND)];
        const clash = (broughtForward: number) => {
          expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: broughtForward }, losses: { check: expect.stringContaining('You said 2024/25 had gains of') as string } });
          expect(ret().readiness.ready).toBe(false);
        };
        // No sale of that year here: what you said is counted.
        await say({ 26: 0, 27: 10_000, 47: 10_000 });
        clash(10_000);
        await deals(...both);
        for (const entries of [{ 26: 13_000, 27: 23_000, 47: 10_000 }, { 27: 23_000, 47: 10_000 }]) {
          await say(entries);
          clash(0);
        }
        await deals(unread('2024-06-03', 1));
        clash(10_000);
      });

      it('gains given a little low change nothing with no losses to use', async () => {
        await gainedThen(13_100);
        await gained();
        await say({ 26: 12_900, 27: 0 });
        expect(view().complete).toBe(true);
        expect(view().losses.years).toBeUndefined();
        // But a loss you said there was, and the records do not show, is not left out with nothing said.
        await say({ 26: 0, 27: 5_000 });
        expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 0 }, losses: { years: ['2024/25'] } });
      });

      it('a loss only the records show may never have been told to HMRC, so less left is yours to say', async () => {
        await deals(deal('broker', '2024-07-01', 'buy', 10, 10_100, FUND), deal('broker', '2024-07-01', 'sell', 10, 100, FUND));
        await gained();
        await say({ 47: 0 });
        expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 0 } });
      });

      it('less left than they leave is to check, and counted', async () => {
        await lost();
        await gained();
        await say({ 47: 0 });
        expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 0 }, losses: { check: expect.stringContaining('You said £0.00 was left in losses at the end of 2024/25, and your records come to £10,000.00') as string } });
      });

      it('said before its sale could be read, it is held against the sale once it can', async () => {
        await lost();
        const row = unread('2024-06-03', 30_000);
        await deals(row);
        await gained();
        await say({ 47: 10_000 });
        expect(view()).toMatchObject({ complete: true, summary: { lossesUsed: 7_000 } });
        await store.deleteTransactions([row.id], 'test');
        await gainedThen(30_100);
        expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 0 } });
      });

      it('left from years with nothing here, it is brought forward, and stands for the doubts before it', async () => {
        await gained();
        await say({ 47: 10_000 }, '2023/24');
        expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 10_000, lossesUsed: 7_000 }, losses: { broughtForward: [{ taxYear: '2023/24', basis: 'stated' }] } });
        await add({ kind: 'prior_loss', taxYear: '2021/22', amountGbp: 10_000 });
        await store.addFigures([fig('capital_gain', 2_000, { taxYear: '2022/23' })], 'test');
        expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 10_000 } });
      });

      it('over any four years, true or not, never counts more than their sales left as certain', async () => {
        const YEARS = ['2021/22', '2022/23', '2023/24', '2024/25'];
        const EXEMPT = [12_300, 12_300, 6_000, 3_000];
        const thousand = fc.integer({ min: 0, max: 20 }).map((x) => x * 1_000);
        // Most left out, so that not every history has one that clashes.
        const maybe = (amount: fc.Arbitrary<number>) => fc.oneof({ weight: 3, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: amount });
        const one = fc.record({ sold: fc.constantFrom('read', 'read', 'none', 'small'), net: fc.integer({ min: -15, max: 25 }).map((x) => x * 1_000), gains: maybe(thousand), losses: thousand, left: maybe(thousand), used: maybe(thousand), gave: maybe(thousand.filter((x) => x > 0)) });
        let [sure, stopped] = [0, 0];
        await fc.assert(
          fc.asyncProperty(fc.array(one, { minLength: 4, maxLength: 4 }), async (years) => {
            await store.deleteTransactions(store.transactions('broker').map((t) => t.id), 'test');
            for (const a of store.cgtAdjustments) await call('DELETE', `/cgt/adjustments/${a.id}`);
            await store.setReturns([]);
            let left = 0;
            for (const [i, { sold, net: made, left: said, used, gave, gains, losses }] of years.entries()) {
              // Nothing sold, or a sale that can be read, alone or beside one for £1 that cannot.
              const net = sold === 'none' ? 0 : made;
              const date = `${YEARS[i]!.slice(0, 4)}-06-01`;
              if (sold !== 'none') await deals(deal('broker', date, 'buy', 10, 50_000), deal('broker', date, 'sell', 10, 50_000 + net), ...(sold === 'small' ? [unread(date, 1)] : []));
              if (said !== undefined || used !== undefined || gains !== undefined) await say({ ...(said === undefined ? {} : { 47: said }), ...(used === undefined ? {} : { 45: used }), ...(gains === undefined ? {} : { 26: gains, 27: losses }) }, YEARS[i]);
              // Before anything else here, a loss or what was left is yours to say.
              const heard = years.slice(0, i).some((x) => x.sold !== 'none' || x.gave !== undefined || x.left !== undefined || x.gains !== undefined);
              if (sold === 'none' && !heard) left = Math.max(said ?? 0, gave ?? 0, gains === undefined ? 0 : losses - gains);
              else if (sold === 'none' && gave !== undefined) left += gave;
              if (sold === 'none') {
                if (gave !== undefined) await add({ kind: 'prior_loss', taxYear: YEARS[i]!, amountGbp: gave });
                continue;
              }
              if (gave !== undefined) await add({ kind: 'prior_loss', taxYear: YEARS[i]!, amountGbp: gave });
              // A sale that cannot be worked out can have lost what you gave as the year's loss: then it used nothing from before.
              if (sold === 'small' && gave !== undefined && net <= EXEMPT[i]!) left += Math.max(gave, -net);
              else left = net < 0 ? left - net : left - Math.min(left, Math.max(0, net - EXEMPT[i]!));
            }
            const { losses, summary } = view();
            // A loss from the records alone is always to check, for HMRC to have been told of it: here only what they come to matters.
            const certain = !/and your records come to/.test(losses.check ?? '');
            if (certain) {
              expect(summary.lossesBroughtForward).toBeLessThanOrEqual(left + 12);
              sure++;
            } else stopped++;
          }),
          { numRuns: 300 },
        );
        expect(Math.min(sure, stopped)).toBeGreaterThan(0);
      }, 60_000);

      it('a loss given for a year whose sales gained, or lost less, is to check', async () => {
        await add({ kind: 'prior_loss', taxYear: '2024/25', amountGbp: 10_000 });
        await gainedThen(2_100);
        await gained();
        expect(view()).toMatchObject({ complete: false, losses: { check: expect.stringContaining('You gave a loss of £10,000.00 for 2024/25, and your records come to a gain of £2,000.00') as string } });
        await say({ 45: 0 });
        expect(view().complete).toBe(false);
        await deals(deal('broker', '2024-08-01', 'buy', 10, 3_000, FUND), deal('broker', '2024-08-01', 'sell', 10, 10, FUND));
        expect(view().losses.check).toContain('your records come to a loss of £990.00');
      });
    });

    it('a loss of its own stays in doubt once you say only what the year used, and is settled by what it left', async () => {
      await deals(deal('broker', '2024-05-01', 'buy', 100, 9_000, FUND), deal('broker', '2024-06-01', 'sell', 100, 1_000, FUND), unread('2024-06-03', 500));
      await gained();
      await store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'SA108:45': { value: 0, updatedAt: stamp } }, updatedAt: stamp }]);
      // £7,500 is left whatever the £500 was. The other £500 is not known.
      expect(view()).toMatchObject({ complete: false, summary: { lossesBroughtForward: 7_500 }, losses: { years: ['2024/25'], check: expect.stringMatching(/£8,000\.00 of earlier years’ losses may be left.*£7,500\.00 of losses in 2024\/25 are from your records alone/) as string } });
      expect((await call('PUT', '/self-assessment/entry', { taxYear: '2024/25', key: 'SA108:47', value: 8_000 })).status).toBe(200);
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 8_000 } });
    });

    it('a loss worked out in a year with a sale that is not is not counted either', async () => {
      await deals(deal('broker', '2024-05-01', 'buy', 100, 9_000, FUND), deal('broker', '2024-06-01', 'sell', 100, 1_000, FUND), unread('2024-06-03', 30_000));
      await gained();
      expect(view()).toMatchObject({ ...notKnown, losses: { check: expect.stringContaining('£8,000.00 of earlier years’ losses may be left') as string } });
      // That it used none from before says nothing of its own. The loss it made, as you told HMRC, does.
      await store.setReturns([{ id: '2024-25', taxYear: '2024/25', entries: { 'SA108:45': { value: 0, updatedAt: stamp } }, updatedAt: stamp }]);
      expect(view()).toMatchObject(notKnown);
      await add({ kind: 'prior_loss', taxYear: '2024/25', amountGbp: 2_500 });
      expect(view()).toMatchObject({ complete: true, summary: { lossesBroughtForward: 2_500 } });
    });

    it('over any five years, counts no more than is left whatever the sales not known came to', async () => {
      const YEARS = [2021, 2022, 2023, 2024, 2025];
      const exempt = new Map([[2021, 12_300], [2022, 12_300], [2023, 6_000], [2024, 3_000], [2025, 3_000]]);
      await fc.assert(
        fc.asyncProperty(fc.array(fc.record({ net: fc.integer({ min: -20, max: 30 }), sale: fc.option(fc.integer({ min: -20, max: 30 }), { nil: null }) }), { minLength: 5, maxLength: 5 }), async (years) => {
          years[4]!.sale = null;
          await store.deleteTransactions(store.transactions('broker').map((t) => t.id), 'test');
          // Bought and sold on one day, so nothing else touches the gain; £50,000 is the cost of each.
          await deals(...years.flatMap(({ net, sale }, i) => [...(net ? [deal('broker', `${YEARS[i]}-06-01`, 'buy', 10, 50_000), deal('broker', `${YEARS[i]}-06-01`, 'sell', 10, 50_000 + net * 1_000)] : []), ...(sale === null ? [] : [unread(`${YEARS[i]}-07-01`, 40_000)])]));
          // What is left by the law's own order, were the sales not known to come to `of`.
          const left = (of: (sale: number, net: number) => number) => {
            let pool = 0;
            years.slice(0, 4).forEach(({ net, sale }, i) => {
              const all = net * 1_000 + (sale === null ? 0 : of(sale, net * 1_000));
              pool = all < 0 ? pool - all : pool - Math.min(pool, Math.max(0, all - exempt.get(YEARS[i]!)!));
            });
            return pool;
          };
          const v = view();
          // It gained no more than the £40,000 it raised; or it lost, and its year used none.
          const [truth, all, none] = [left((x) => x * 1_000), left(() => 40_000), left((_, net) => Math.min(0, -net))];
          expect(v.summary.lossesBroughtForward).toBe(all);
          expect(v.summary.lossesBroughtForward).toBeLessThanOrEqual(truth);
          const carried = v.boxes.find((b) => b.box === '47')!.value;
          if (none !== all) expect(carried).toBeNull();
          if (none !== all) expect(v.complete).toBe(false);
        }),
        { numRuns: 60 },
      );
    }, 60_000);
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
      await confirm(imp.store, 't212');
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
  /** A holding as a list gives it, with its ISIN. */
  const lot = (share: { isin: string; name: string }, units: number): HoldingsSnapshot['holdings'][number] => ({ name: share.name, isin: share.isin, units, value: Math.round(units * 2_000) / 100, currency: 'GBP' });
  /** A picture of one fund's page, and what is read from it. */
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const fundPage = ExtractionSchema.parse({ documentType: 'holding_detail_screenshot', documentDate: '2026-02-01', confidence: 'high', accounts: [{ balanceDate: '2026-02-01', closingBalance: 200, holdings: [lot(FUND, 10)] }] });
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
    expect(view().problems).toEqual([{ code: 'missing-disposal', effect: 'check', key: 'GB00EXAMPLE1', text: expect.stringContaining('come to 60 of Example Widgets plc, but its holdings on 1 Feb 2026 show none: a sale of it, or a move out, is missing') as string, about: { units: 60, date: '2026-02-01' } }]);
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

  it('a share that left one account as it came to another is yours to settle: moved, or sold and bought', async () => {
    await store.setAccounts([acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' }), acct('isa', 'stocks_isa', { name: 'Example ISA' })]);
    // The second has none of it in its trades: it only lists it.
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 40, 800), deal('second', '2024-05-01', 'buy', 5, 60, FUND));
    await store.addHoldings([held('second', '2026-02-02', [lot(FUND, 5), lot(WIDGETS, 60)]), held('broker', '2026-02-01', [])], 'test');
    await answerAll();
    // It could be a sale and a purchase, neither recorded, as well as a move: said, and not settled by itself.
    expect(view()).toMatchObject({ complete: false, disposals: [{ gain: 400 }], problems: [{ code: 'possible-move', effect: 'check', key: 'GB00EXAMPLE1', text: expect.stringContaining('60 of Example Widgets plc left Broker A by 1 Feb 2026, and as many came to Broker B by 2 Feb 2026') as string }] });
    expect(blockers()).toEqual(['SA108:26']);
    for (const b of ['23', '24', '26']) expect(box(b), b).toMatchObject({ state: 'check' });
    // The move you add settles it, and nothing else about the return has to be given.
    const move = await add({ kind: 'account_transfer', instrumentKey: 'EXA', date: '2026-01-20', units: 60, fromAccountId: 'broker', toAccountId: 'second' });
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
    expect(view().pools.find((p) => p.key === 'GB00EXAMPLE1')).toMatchObject({ units: 60, allowableCost: 600, problems: [] });
    // One of fewer leaves the rest to say.
    await call('DELETE', `/cgt/adjustments/${move.id}`);
    await add({ kind: 'account_transfer', instrumentKey: 'EXA', date: '2026-01-20', units: 59, fromAccountId: 'broker', toAccountId: 'second' });
    expect(view().problems).toMatchObject([{ code: 'possible-move', text: expect.stringContaining('1 of Example Widgets plc left') as string }]);
    // Shares go into an ISA only by being sold.
    const isa = await call('POST', '/cgt/adjustments', { kind: 'account_transfer', instrumentKey: 'EXA', date: '2026-01-20', units: 1, fromAccountId: 'broker', toAccountId: 'isa' });
    expect([isa.status, ((await isa.json()) as { error: string }).error]).toEqual([422, expect.stringContaining('Example ISA is not a taxable account that holds shares. Shares put into an ISA')]);
    for (const x of [{}, { fromAccountId: 'broker', toAccountId: 'broker' }, { fromAccountId: 'nowhere' }]) expect((await call('POST', '/cgt/adjustments', { kind: 'account_transfer', instrumentKey: 'EXA', date: '2026-01-20', units: 1, ...x })).status, JSON.stringify(x)).toBe(422);
  });

  it('and not a move when the days of it cannot be: a sale at one, and a purchase at the other', async () => {
    await store.setAccounts([acct('broker', 'gia'), acct('second', 'gia')]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('second', '2024-05-01', 'buy', 5, 60));
    // The second had its 60 more in June 2024; the first still had all of its own in August 2025.
    await store.addHoldings([held('second', '2024-06-01', [lot(WIDGETS, 65)]), held('broker', '2025-08-01', [lot(WIDGETS, 100)]), held('broker', '2026-02-01', [lot(WIDGETS, 40)])], 'test');
    expect(cgtYear(store, ty, NOW).problems).toMatchObject([{ code: 'missing-disposal', text: expect.stringContaining('show 40: a sale of it, or a move out, is missing from your records (2 Aug 2025 – 1 Feb 2026)') as string }]);
    // Bounded by the list that had them all: no earlier year has it.
    expect(cgtYear(store, parseTaxYear('2024/25')!, NOW).problems).toEqual([]);
  });

  it('a list with a share left out of it is a sale missing, whatever else is on it or the account is worth', async () => {
    const other = { isin: 'GB00EXAMPLE9', symbol: 'OTH', name: 'Other Example plc' };
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2024-05-01', 'buy', 10, 100, FUND));
    await answerAll();
    expect(ret().readiness.ready).toBe(true);
    const only = async (...holdings: HoldingsSnapshot['holdings']) => store.addHoldings([held('broker', '2026-02-01', holdings)], 'test', store.holdings('broker').map((h) => h.id));
    const missing = () => cgtYear(store, ty, NOW).problems.filter((p) => p.code === 'missing-disposal').map((p) => p.key);
    // As many units of a share with a code of its own are of that share.
    await only(lot(FUND, 10), lot(other, 100));
    expect(missing()).toEqual(['GB00EXAMPLE1']);
    await only(lot(FUND, 10), { ...lot(other, 100), isin: undefined, ticker: 'OTH' });
    expect(missing()).toEqual(['GB00EXAMPLE1']);
    // Nor is one under its own name that has another code.
    await only(lot(FUND, 10), { ...lot(WIDGETS, 100), isin: 'GB00EXAMPLE9' });
    expect(missing()).toEqual(['GB00EXAMPLE1']);
    // The account is worth £9,000 more than its list, which gives no cash: what the shares brought, as like as not.
    await only(lot(FUND, 10));
    await store.addBalances([{ id: `bal_${hex()}`, accountId: 'broker', date: '2026-02-01', balance: 9_200, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');
    expect(missing()).toEqual(['GB00EXAMPLE1']);
    expect(ret().readiness.ready).toBe(false);
    // Not all it held: what you say it held that day stands for the list.
    const said = await add({ kind: 'confirmed_holding', instrumentKey: 'EXA', date: '2026-02-01', accountId: 'broker', units: 100 });
    expect([missing(), ret().readiness.ready]).toEqual([[], true]);
    expect((await call('POST', '/cgt/adjustments', { kind: 'confirmed_holding', instrumentKey: 'EXA', date: '2026-02-01', accountId: 'broker', units: 90 })).status).toBe(422);
    await call('DELETE', `/cgt/adjustments/${said.id}`);
    // One holding's own page is of that holding alone.
    const page = await importing([acct('broker', 'gia', { name: 'Example Broker' })], () => Promise.resolve(fundPage));
    try {
      await page.store.addTransactions(store.transactions('broker'), 'test');
      const read = await page.upload('page.png', PNG, 'broker');
      await page.svc.commit(read.id);
      expect(page.store.holdings('broker')).toMatchObject([{ date: '2026-02-01', complete: false, holdings: [{ name: 'Example World Fund', units: 10 }] }]);
      const said = () => cgtYear(page.store, ty, NOW).problems.map((p) => p.code);
      expect(said()).toEqual(['not-covered']);
      // One recorded before pages were marked is told by its import; and one marked is, whatever it came from.
      const { complete: _marked, ...bare } = page.store.holdings('broker')[0]!;
      const again = (s: HoldingsSnapshot) => page.store.addHoldings([{ ...s, id: `hld_${hex()}` }], 'test', page.store.holdings('broker').map((x) => x.id));
      await again(bare);
      expect(said()).toEqual(['not-covered']);
      await again({ ...bare, source: {} });
      expect(said()).toEqual(['missing-disposal', 'not-covered']);
      await again({ ...bare, source: {}, holdings: [lot(FUND, 10), lot(other, 1)], complete: false });
      expect(said()).toEqual(['not-covered']);
    } finally {
      await page.close();
    }
  });

  it('every list counts, and not only the last', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2024-05-01', 'buy', 10, 100, FUND));
    await answerAll();
    // Gone in September, and there again in February: sold, and bought again, neither of them here.
    await store.addHoldings([held('broker', '2025-09-01', [lot(FUND, 10)]), held('broker', '2026-02-01', [lot(FUND, 10), lot(WIDGETS, 100)])], 'test');
    expect(view().problems).toMatchObject([{ code: 'missing-disposal', key: 'GB00EXAMPLE1', text: expect.stringContaining('holdings on 1 Sep 2025 show none') as string }]);
    expect(ret().readiness.ready).toBe(false);
    // With both of them given, the lists have nothing more to say.
    await add({ kind: 'manual_disposal', instrumentKey: 'EXA', date: '2025-08-01', units: 100, proceedsGbp: 1_500 });
    await deals(deal('broker', '2025-12-01', 'buy', 100, 2_000));
    expect(view()).toMatchObject({ complete: true, disposals: [{ gain: 500 }], problems: [] });
    // A list from after every row and document there is counts as well.
    await store.removeCoverageConfirmation('cov_000000000000');
    await store.addHoldings([held('broker', '2026-10-01', [lot(FUND, 10)])], 'test');
    expect(cgtYear(store, parseTaxYear('2026/27')!, NOW).problems).toMatchObject([{ code: 'missing-disposal', key: 'GB00EXAMPLE1' }, { code: 'not-covered' }]);
  });

  it('a whole share gone from a large holding is a sale; the last place a platform prints is not', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100_000, 200_000, FUND), deal('broker', '2024-05-01', 'buy', 12.3456, 100));
    const only = async (fund: number, widgets: number) => {
      await store.addHoldings([held('broker', '2026-02-01', [lot(FUND, fund), lot(WIDGETS, widgets)])], 'test', store.holdings('broker').map((h) => h.id));
      return cgtYear(store, ty, NOW).problems.map((p) => [p.code, p.key]);
    };
    expect(await only(100_000, 12.35)).toEqual([]);
    expect(await only(100_000, 12.346)).toEqual([]);
    expect(await only(99_901, 12.35)).toEqual([['missing-disposal', 'IE00EXAMPLE3']]);
    expect(await only(99_999, 12.35)).toEqual([['missing-disposal', 'IE00EXAMPLE3']]);
    expect(await only(100_000, 12)).toEqual([['missing-disposal', 'GB00EXAMPLE1']]);
    // Two lists rounded each their own way are one gap, not two.
    await store.addHoldings([held('broker', '2026-03-01', [lot(FUND, 100_000), lot(WIDGETS, 12.0012)])], 'test');
    expect(cgtYear(store, ty, NOW).problems).toHaveLength(1);
  });

  it('a holding or a sale you gave counts in what should be there, and turns nothing off', async () => {
    await store.setAccounts([acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' })]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('second', '2024-05-01', 'buy', 5, 60));
    await answerAll();
    await store.addHoldings([held('second', '2026-02-01', [lot(WIDGETS, 5)]), held('broker', '2026-02-01', [lot(WIDGETS, 40)])], 'test');
    const codes = () => view().problems.map((p) => p.code);
    expect(codes()).toEqual(['missing-disposal']);
    // One share from before, on either of them.
    const opening = await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2020-01-01', units: 1, allowableCostGbp: 5 });
    expect(view().problems).toMatchObject([{ code: 'missing-disposal', text: expect.stringContaining('come to 101 of Example Widgets plc') as string }]);
    expect(ret().readiness.ready).toBe(false);
    await call('DELETE', `/cgt/adjustments/${opening.id}`);
    // The 60 sold, at a cost of your own or at the pool's: there is nothing missing after it.
    for (const cost of [{ allowableCostGbp: 600 }, {}]) {
      const sale = await add({ kind: 'manual_disposal', instrumentKey: 'EXA', date: '2025-08-01', units: 60, proceedsGbp: 1_000, ...cost });
      expect([codes(), ret().readiness.ready], JSON.stringify(cost)).toEqual([[], true]);
      await call('DELETE', `/cgt/adjustments/${sale.id}`);
    }
    // Of fewer, the rest is still missing.
    await add({ kind: 'manual_disposal', instrumentKey: 'EXA', date: '2025-08-01', units: 50, proceedsGbp: 1_000, allowableCostGbp: 500 });
    expect(codes()).toEqual(['missing-disposal']);
  });

  it('flags opening units left unaccounted for when a manual sale and split or morning list exist', async () => {
    await answerAll();
    await add({ kind: 'opening_pool', instrumentKey: 'EXA', isin: WIDGETS.isin, asOf: '2024-01-01', units: 100, allowableCostGbp: 1_000 });
    await deals(deal('broker', '2024-06-01', 'buy', 10, 100));
    await add({ kind: 'manual_disposal', instrumentKey: 'EXA', date: '2025-05-01', units: 20, proceedsGbp: 400 });
    await add({ kind: 'stock_split', instrumentKey: 'EXA', date: '2025-06-01', ratioFrom: 1, ratioTo: 10 });
    await store.addHoldings([held('broker', '2026-02-01', [lot(WIDGETS, 100)])], 'test');
    expect(view().problems.map((p) => p.code)).toContain('missing-disposal');
    expect(ret().readiness.ready).toBe(false);
  });

  it('a list from a day as many were bought may be from before they were, and a sale missing shows on the next', async () => {
    // 10 bought, 10 sold and 10 bought back. Without the sale the trades come to 20, and to 10 before the last of them.
    await deals(deal('broker', '2025-05-01', 'buy', 10, 100), deal('broker', '2025-06-15', 'buy', 10, 100));
    const list = (date: string) => store.addHoldings([held('broker', date, [lot(WIDGETS, 10)])], 'test');
    await list('2025-06-15');
    expect(view().problems).toEqual([]);
    await list('2025-06-16');
    expect(view().problems.map((p) => p.code)).toEqual(['missing-disposal']);
    await deals(deal('broker', '2025-05-15', 'sell', 10, 100));
    expect(view().problems).toEqual([]);
  });

  it('a sale missing is said in every year it can have been in, though a list since fits the records at the start of its day', async () => {
    const years = () => ['2023/24', '2024/25', '2025/26'].map((y) => cgtYear(store, parseTaxYear(y)!, NOW).problems.map((p) => p.code));
    const list = (date: string, units: number) => store.addHoldings([held('broker', date, [lot(WIDGETS, units)])], 'test');
    // 10 bought, and 10 more in June 2025. The 10 sold in March 2025, the year before, are not here.
    await deals(deal('broker', '2024-05-01', 'buy', 10, 100), deal('broker', '2025-06-15', 'buy', 10, 100));
    await list('2025-06-15', 10);
    expect(years()).toEqual([[], [], []]);
    await list('2025-06-16', 10);
    expect(years()).toEqual([[], ['missing-disposal'], ['missing-disposal']]);
    expect(view().problems[0]!.text).toContain('(1 May 2024 – 16 Jun 2025)');
    // With it, nothing is said of any year.
    const sold = deal('broker', '2025-03-01', 'sell', 10, 100);
    await deals(sold);
    expect(years()).toEqual([[], [], []]);
    await store.deleteTransactions([sold.id], 'test');
    // Fewer gone than were bought that day: the first list was from before them, and is right to then.
    await store.addHoldings([held('broker', '2025-06-15', [lot(WIDGETS, 10)]), held('broker', '2025-06-16', [lot(WIDGETS, 15)])], 'test', store.holdings('broker').map((h) => h.id));
    expect(years()).toEqual([[], [], ['missing-disposal']]);
    // A list between that fits by the end of its day leaves only the days since.
    await list('2025-05-01', 10);
    await store.addHoldings([held('broker', '2025-06-16', [lot(WIDGETS, 10)])], 'test', store.holdings('broker').filter((h) => h.date === '2025-06-16').map((h) => h.id));
    expect(years()).toEqual([[], [], ['missing-disposal']]);
    expect(view().problems[0]!.text).toContain('(2 May – 16 Jun 2025)');
  });

  it('any one sale taken out of any records is said, and whole ones have nothing to say', async () => {
    await store.setAccounts([acct('broker', 'gia'), acct('second', 'gia')]);
    const step = fc.record({ second: fc.boolean(), sell: fc.boolean(), quarters: fc.integer({ min: 1, max: 80 }), listed: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 10 }), fc.nat(), async (steps, pick) => {
        const had = { broker: 0, second: 0 };
        const [rows, lists]: [Transaction[], HoldingsSnapshot[]] = [[], []];
        steps.forEach((s, i) => {
          const id = s.second ? 'second' : 'broker';
          const units = s.sell ? Math.min(had[id], s.quarters / 4) : s.quarters / 4;
          const date = `2025-${String(5 + Math.floor(i / 2)).padStart(2, '0')}-${i % 2 ? '15' : '01'}`;
          if (units) rows.push(deal(id, date, s.sell ? 'sell' : 'buy', units, units * 10));
          had[id] += s.sell ? -units : units;
          if (s.listed || i === steps.length - 1) for (const a of ['broker', 'second'] as const) lists.push(held(a, date, had[a] ? [lot(WIDGETS, had[a])] : []));
        });
        // And once more the day after the last trade: a list of a trade's own day may be from before it (the case above).
        for (const a of ['broker', 'second'] as const) lists.push(held(a, addDays(rows.at(-1)?.date ?? '2025-05-01', 1), had[a] ? [lot(WIDGETS, had[a])] : []));
        await store.deleteTransactions(store.transactions().map((t) => t.id), 'test');
        await store.addHoldings(lists, 'test', store.holdings().map((h) => h.id));
        await deals(...rows);
        expect(view().problems).toEqual([]);
        const sales = rows.filter((t) => t.amount > 0);
        if (!sales.length) return;
        await store.deleteTransactions([sales[pick % sales.length]!.id], 'test');
        expect(view().problems.map((p) => p.code)).toContain('missing-disposal');
      }),
      { numRuns: 30 },
    );
  });

  it('a list that fits the end of a day with a sale can be from before it, with as many missing by then', async () => {
    const years = () => ['2023/24', '2024/25', '2025/26'].map((y) => cgtYear(store, parseTaxYear(y)!, NOW).problems.map((p) => p.code));
    // 20 bought. 10 sold in March 2025, which are not here, and 10 in June. The list of 15 June is of that morning.
    await deals(deal('broker', '2024-05-01', 'buy', 20, 200), deal('broker', '2025-06-15', 'sell', 10, 100));
    await store.addHoldings([held('broker', '2025-06-15', [lot(WIDGETS, 10)])], 'test');
    expect(years()).toEqual([[], [], []]);
    await store.addHoldings([held('broker', '2025-06-16', [])], 'test');
    expect(years()).toEqual([[], ['missing-disposal'], ['missing-disposal']]);
    expect(view().problems[0]!.text).toContain('(1 May 2024 – 16 Jun 2025)');
    await deals(deal('broker', '2025-03-01', 'sell', 10, 100));
    expect(years()).toEqual([[], [], []]);
  });

  it('several lists of one day are read together, in any order among its trades', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 10, 100), deal('broker', '2025-06-15', 'buy', 10, 100), deal('broker', '2025-06-15', 'buy', 5, 50));
    const problems = async (...units: number[]) => {
      await store.addHoldings(units.map((u) => held('broker', '2025-06-15', [lot(WIDGETS, u)])), 'test', store.holdings('broker').map((h) => h.id));
      return ['2024/25', '2025/26'].map((y) => cgtYear(store, parseTaxYear(y)!, NOW).problems.map((p) => p.code));
    };
    // Twice that morning; before and after; and between the two purchases, whichever came first.
    for (const units of [[10, 10], [10, 25], [25, 10], [20], [15], [25, 20, 10], [10, 15, 25]]) expect(await problems(...units), units.join()).toEqual([[], []]);
    // 15 and 20 cannot both have been there, and nor can 12: a sale can be missing, of either year.
    for (const units of [[15, 20], [20, 15], [12]]) expect(await problems(...units), units.join()).toEqual([['missing-disposal'], ['missing-disposal']]);
  });

  it('a list is not doubted for a sale of its own day after it was taken: the message says there may be one', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 10, 100));
    // 10 on the last day of 2024/25, and none two days after. The sale can have been late on 5 April.
    await store.addHoldings([held('broker', '2025-04-05', [lot(WIDGETS, 10)]), held('broker', '2025-04-07', [])], 'test');
    expect(cgtYear(store, parseTaxYear('2024/25')!, NOW).problems).toEqual([]);
    expect(view().problems).toMatchObject([{ code: 'missing-disposal', text: expect.stringContaining('(6 Apr – 7 Apr 2025), or went on 5 Apr 2025 after that day’s list was taken') as string }]);
  });

  describe('a day’s lists and trades that can be read more than one way', () => {
    const [none, sale] = [[] as string[], ['missing-disposal']];
    const says = () => ['2023/24', '2024/25', '2025/26'].map((y) => cgtYear(store, parseTaxYear(y)!, NOW).problems.map((p) => p.code));
    const lists = (...of: [string, number][]) => store.addHoldings(of.map(([date, units]) => held('broker', date, units ? [lot(WIDGETS, units)] : [])), 'test');

    it('a sale missing between two lists of 5 April is of the tax year that ends that day', async () => {
      // 20 that morning and none that evening, with a sale of 10 here and another that is not.
      await deals(deal('broker', '2024-05-04', 'buy', 20, 200), deal('broker', '2025-04-05', 'sell', 10, 100));
      await lists(['2025-04-05', 20], ['2025-04-05', 0]);
      expect(says()).toEqual([none, sale, none]);
      expect(cgtYear(store, parseTaxYear('2024/25')!, NOW).problems).toMatchObject([{ about: { units: 10, date: '2025-04-05' } }]);
    });

    it('is a sale before the day when a purchase of as many after its trades would explain the list too', async () => {
      await deals(deal('broker', '2023-12-23', 'buy', 5, 50), deal('broker', '2024-07-13', 'sell', 2, 20));
      // 4 that morning, after a sale of 1 in March that is not here; or 4 that evening, after buying 1.
      await lists(['2024-07-13', 4], ['2024-07-14', 2]);
      expect(says()).toEqual([sale, sale, none]);
    });

    it('lists that round their own way agree when each is within its last place', async () => {
      await deals(deal('broker', '2024-05-01', 'buy', 10.002, 100), deal('broker', '2025-06-15', 'buy', 5, 50));
      await lists(['2025-06-15', 10], ['2025-06-15', 10.002]);
      expect(says()).toEqual([none, none, none]);
    });

    it('nor does their rounding hide that a sale can have been before an earlier list', async () => {
      // 2 sold in June 2024 are not here. The list of 9 July 2025 is of that morning, to 2 places; the next is too.
      await deals(deal('broker', '2024-05-01', 'buy', 9.006, 90), deal('broker', '2025-07-09', 'sell', 2, 20), deal('broker', '2025-11-10', 'buy', 4.012, 40));
      await lists(['2025-07-09', 7.01], ['2025-11-11', 9.02]);
      expect(says()).toEqual([none, sale, sale]);
    });

    it('no reading has fewer than none held: all of a year’s shares sold later were not missing from it', async () => {
      await deals(deal('broker', '2024-05-01', 'buy', 10, 100), deal('broker', '2025-06-15', 'sell', 10, 100), deal('broker', '2025-07-01', 'buy', 10, 100));
      await lists(['2025-06-15', 0], ['2025-08-01', 0]);
      expect(says()).toEqual([none, none, sale]);
    });

    it('nor has one that a later sale shows to be wrong', async () => {
      // The sale of 20 June needs all 20 to have been there: the list of 15 June was from after that day's sale.
      await deals(deal('broker', '2024-05-01', 'buy', 20, 200), deal('broker', '2025-06-15', 'sell', 10, 100), deal('broker', '2025-06-20', 'sell', 10, 100), deal('broker', '2025-07-01', 'buy', 10, 100));
      await lists(['2025-06-15', 10], ['2025-08-01', 0]);
      expect(says()).toEqual([none, none, sale]);
    });

    it('says the one day it can have been, and the day before after its list', async () => {
      await deals(deal('broker', '2024-05-01', 'buy', 10, 100));
      await lists(['2025-04-05', 10], ['2025-04-06', 0]);
      expect(view().problems[0]!.text).toContain('is missing from your records (6 Apr 2025), or went on 5 Apr 2025 after that day’s list was taken, so');
    });
  });

  it('whichever sale is missing, the tax year it was in says so, and whole records say nothing of any year', async () => {
    await store.setAccounts([acct('broker', 'gia', { openedOn: '2023-04-06' })]);
    // Few sizes, so that a day's lists can often be read two ways: taken before its trades, between them or after.
    const trade = fc.record({ sell: fc.boolean(), units: fc.integer({ min: 1, max: 3 }), listed: fc.boolean() });
    const day = fc.record({ after: fc.integer({ min: 1, max: 200 }), trades: fc.array(trade, { minLength: 1, maxLength: 3 }), listed: fc.boolean() });
    const YEARS = ['2023/24', '2024/25', '2025/26', '2026/27'];
    await fc.assert(
      fc.asyncProperty(fc.array(day, { minLength: 2, maxLength: 6 }), fc.nat(), fc.boolean(), async (days, pick, backwards) => {
        let [had, date] = [0, '2023-06-10'];
        const [rows, lists]: [Transaction[], HoldingsSnapshot[]] = [[], []];
        const list = (on: string) => lists.push(held('broker', on, had ? [lot(WIDGETS, had)] : []));
        for (const d of days) {
          date = addDays(date, d.after);
          for (const t of d.trades) {
            if (t.listed) list(date);
            const units = t.sell ? Math.min(had, t.units) : t.units;
            if (units) rows.push(deal('broker', date, t.sell ? 'sell' : 'buy', units, units * 10));
            had += t.sell ? -units : units;
          }
          if (d.listed) list(date);
        }
        list(addDays(date, 1));
        await store.deleteTransactions(store.transactions().map((t) => t.id), 'test');
        await store.addHoldings(backwards ? lists.reverse() : lists, 'test', store.holdings().map((h) => h.id));
        await deals(...rows);
        const said = (y: string) => cgtYear(store, parseTaxYear(y)!, NOW).problems.filter((p) => p.code !== 'not-covered');
        for (const y of YEARS) expect(said(y), y).toEqual([]);
        const sales = rows.filter((t) => t.amount > 0);
        if (!sales.length) return;
        const gone = sales[pick % sales.length]!;
        await store.deleteTransactions([gone.id], 'test');
        const missing = (y: string) => said(y).filter((p) => p.code === 'missing-disposal');
        // Its own year says so; or another does, and that it may have been on the day of a list, after it (the case above).
        if (!missing(taxYearOf(gone.date).label).length) expect(YEARS.flatMap((y) => missing(y).map((p) => p.text)).join()).toContain(`or went on ${formatDate(gone.date, { year: true })} after that day’s list`);
      }),
      { numRuns: 40 },
    );
  });

  it('a whole holding you give takes nothing back of what was missing before it', async () => {
    const [a, b] = [acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' })];
    await store.setAccounts([a, b]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('second', '2024-05-01', 'buy', 5, 60));
    await answerAll();
    await store.addHoldings([held('broker', '2025-05-01', [lot(WIDGETS, 100)]), held('broker', '2025-08-01', [lot(WIDGETS, 40)]), held('second', '2025-08-01', [lot(WIDGETS, 5)])], 'test');
    const missing = [{ code: 'missing-disposal', text: expect.stringContaining('show 40: a sale of it, or a move out, is missing from your records (2 May – 1 Aug 2025)') as string }];
    expect(view().problems).toMatchObject(missing);
    const whole = await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2025-10-01', units: 45, allowableCostGbp: 460, whole: true });
    expect([view().problems.length, view().problems, ret().readiness.ready]).toMatchObject([1, missing, false]);
    // What it is of is right from that day: a year after it has nothing to answer for.
    await store.addHoldings([held('broker', '2026-05-01', [lot(WIDGETS, 40)]), held('second', '2026-05-01', [lot(WIDGETS, 5)])], 'test');
    await deals(deal('broker', '2026-06-01', 'sell', 10, 500));
    expect(cgtYear(store, parseTaxYear('2026/27')!, NOW).disposals[0]!.d).toMatchObject({ gainMinor: 39_778, problems: [] });
    // The sale given, the year has all of it.
    await add({ kind: 'manual_disposal', instrumentKey: 'EXA', date: '2025-07-01', units: 60, proceedsGbp: 900 });
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
    // Fewer than your records had by then is a sale missing too, with no list to show it; so are fewer on the lists after.
    await call('DELETE', `/cgt/adjustments/${whole.id}`);
    await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2025-10-01', units: 30, allowableCostGbp: 300, whole: true });
    expect(view().problems).toMatchObject([{ code: 'missing-disposal', text: expect.stringContaining('Your records come to 45 of Example Widgets plc by 1 Oct 2025, and you gave the whole holding that day as 30') as string }]);
    // On one account, the same: and its later lists agree with what you said.
    await store.updateCgtAdjustments(() => []);
    await store.setAccounts([a]);
    await store.addHoldings([held('broker', '2025-12-01', [lot(WIDGETS, 40)])], 'test', store.holdings('broker').filter((x) => x.date > '2025-10-01').map((x) => x.id));
    await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2025-10-01', units: 40, allowableCostGbp: 400, whole: true });
    expect([view().problems.length, view().problems]).toMatchObject([1, missing]);
  });

  it('a sale you gave the cost of takes its shares from the pool, and none of them is sold twice', async () => {
    await deals(deal('broker', '2023-05-01', 'buy', 100, 10_000), deal('broker', '2025-03-01', 'buy', 40, 400), deal('broker', '2025-07-01', 'sell', 80, 8_800));
    await store.addHoldings([held('broker', '2025-02-01', [lot(WIDGETS, 40)]), held('broker', '2025-09-01', [])], 'test');
    const own = { kind: 'manual_disposal', instrumentKey: 'EXA', date: '2024-08-01', units: 60, proceedsGbp: 6_000 } as const;
    const sale = await add({ ...own, allowableCostGbp: 6_000 });
    await answerAll();
    // £10,400 for all of them, £6,000 of it for the 60: £4,400 for the 80, and over the exempt amount.
    expect(view()).toMatchObject({ complete: true, disposals: [{ allowableCost: 4_400, gain: 4_400 }], pools: [{ units: 0, allowableCost: 0 }] });
    expect(reasons()).toEqual([['Capital gains over £3,000 annual exempt amount', true]]);
    expect(ret().readiness.ready).toBe(true);
    // More than your records make them cost would be counted twice.
    await call('DELETE', `/cgt/adjustments/${sale.id}`);
    const dear = await add({ ...own, allowableCostGbp: 9_000 });
    expect(view('2024/25').problems).toMatchObject([{ code: 'stated-cost', text: expect.stringContaining('You gave £9,000.00 as what the 60 of Example Widgets plc sold on 1 Aug 2024 cost, and your records come to £6,000.00') as string }]);
    // With them still on a list after it, they were others than these, and these are as they were.
    await call('DELETE', `/cgt/adjustments/${dear.id}`);
    await store.addHoldings([held('broker', '2025-02-01', [lot(WIDGETS, 100)]), held('broker', '2025-09-01', [lot(WIDGETS, 60)])], 'test', store.holdings('broker').map((h) => h.id));
    await add({ ...own, allowableCostGbp: 9_000 });
    expect(view()).toMatchObject({ problems: [], disposals: [{ gain: 2_857.14 }], pools: [{ units: 60 }] });
    expect(view('2024/25').problems).toEqual([]);
  });

  it('shares moved in from where none are recorded cost something no one has said', async () => {
    await store.setAccounts([acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' })]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 5_000), deal('broker', '2025-07-01', 'sell', 100, 6_000));
    await answerAll();
    await store.addHoldings([held('broker', '2025-05-01', [lot(WIDGETS, 200)]), held('broker', '2026-02-01', [lot(WIDGETS, 100)])], 'test');
    expect(view().problems.map((p) => p.code)).toEqual(['units-mismatch']);
    for (const [from, where] of [[{}, 'from an account that is not here'], [{ fromAccountId: 'second' }, 'from Broker B, whose records had none to move']] as const) {
      const move = await add({ kind: 'account_transfer', instrumentKey: 'EXA', date: '2025-01-10', units: 100, toAccountId: 'broker', ...from });
      expect(view()).toMatchObject({ complete: false, disposals: [{ gain: null, allowableCost: null }], problems: [{ code: 'missing-cost', effect: 'unknown', text: expect.stringContaining(`100 of Example Widgets plc came to Broker A on 10 Jan 2025 ${where}`) as string }], pools: [{ units: 100, allowableCost: null }] });
      expect(ret().readiness.blockers).toMatchObject([{ key: 'SA108:26', kind: 'missing' }]);
      // What they cost, held there before the move: half of all 200 were sold, for £2,550.
      const opening = await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2020-01-01', units: 100, allowableCostGbp: 100 });
      expect(view()).toMatchObject({ complete: true, disposals: [{ allowableCost: 2_550, gain: 3_450 }], pools: [{ units: 100, allowableCost: 2_550 }] });
      expect(ret().readiness.ready).toBe(true);
      // Of only some of them, the rest are as unknown as before.
      await call('DELETE', `/cgt/adjustments/${opening.id}`);
      const some = await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2020-01-01', units: 60, allowableCostGbp: 60 });
      expect(view().problems, where).toMatchObject([{ code: 'missing-cost', text: expect.stringContaining('40 of Example Widgets plc came to Broker A') as string }]);
      for (const x of [some, move]) await call('DELETE', `/cgt/adjustments/${x.id}`);
    }
  });

  it('nor were shares there that an account sold with none on its records, though another has some', async () => {
    await store.setAccounts([acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' })]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('second', '2025-06-02', 'sell', 40, 4_000));
    await answerAll();
    expect(view()).toMatchObject({ disposals: [{ gain: 3_600 }], problems: [{ code: 'units-mismatch', text: expect.stringContaining('40 of Example Widgets plc were sold from Broker B on 2 Jun 2025, and its records had none by then') as string }] });
    expect(ret().readiness.ready).toBe(false);
    // Moved there from the other, they are the ones it bought.
    const move = await add({ kind: 'account_transfer', instrumentKey: 'EXA', date: '2025-05-01', units: 40, fromAccountId: 'broker', toAccountId: 'second' });
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
    // Bought there before its records, they cost what you say.
    await call('DELETE', `/cgt/adjustments/${move.id}`);
    await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2020-01-01', units: 40, allowableCostGbp: 3_200 });
    expect(view()).toMatchObject({ complete: true, disposals: [{ allowableCost: 1_200 }] });
  });

  it('shares moved to an account that is not here are somewhere a sale would not show', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000));
    await store.addHoldings([held('broker', '2026-02-01', [])], 'test');
    await answerAll();
    await add({ kind: 'account_transfer', instrumentKey: 'EXA', date: '2025-06-02', units: 100, fromAccountId: 'broker' });
    expect(view().problems).toMatchObject([{ code: 'not-covered', effect: 'check', key: 'GB00EXAMPLE1', text: expect.stringContaining('100 of Example Widgets plc left Example Broker on 2 Jun 2025 for an account that is not here') as string }]);
    expect(ret().readiness.ready).toBe(false);
    // In every year since, and none before.
    expect(['2024/25', '2026/27'].map((y) => cgtYear(store, parseTaxYear(y)!, NOW).problems.filter((p) => p.key).map((p) => p.code))).toEqual([[], ['not-covered']]);
    // Back again within the year, they are here to be seen from then on.
    await add({ kind: 'account_transfer', instrumentKey: 'EXA', date: '2026-03-01', units: 100, toAccountId: 'broker' });
    expect([YEAR, '2026/27'].map((y) => cgtYear(store, parseTaxYear(y)!, NOW).problems.filter((p) => p.key).map((p) => p.code))).toEqual([['not-covered'], []]);
    // Named, the account they went to answers for them.
    await store.updateCgtAdjustments(() => []);
    await store.setAccounts([...store.accounts, acct('second', 'gia', { name: 'Broker B' })]);
    await add({ kind: 'account_transfer', instrumentKey: 'EXA', date: '2025-06-02', units: 100, fromAccountId: 'broker', toAccountId: 'second' });
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
  });

  it('nothing is left in an account that has closed: shares its records leave there went somewhere', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000));
    await answerAll();
    expect(ret().readiness.ready).toBe(true);
    const closed = (closedOn: string) => store.setAccounts([acct('broker', 'gia', { name: 'Example Broker', status: 'closed', closedOn })]);
    await closed('2025-12-31');
    expect(view().problems).toMatchObject([{ code: 'missing-disposal', key: 'GB00EXAMPLE1', text: expect.stringContaining('Example Broker closed on 31 Dec 2025, and its records leave 100 of Example Widgets plc there') as string }]);
    expect(ret().readiness.ready).toBe(false);
    // Sold by then, or closed on another day than that, there is nothing to say.
    await add({ kind: 'manual_disposal', instrumentKey: 'EXA', date: '2025-12-01', units: 100, proceedsGbp: 2_000 });
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
    await store.updateCgtAdjustments(() => []);
    await closed('2026-05-31');
    expect(cgtYear(store, ty, NOW).problems).toMatchObject([{ code: 'missing-disposal' }]);
    await store.addHoldings([held('broker', '2026-04-06', [lot(WIDGETS, 100)])], 'test');
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
  });

  it('the days a return waits for are listed where it sends you to confirm them', async () => {
    await store.removeCoverageConfirmation('cov_000000000000');
    await store.setAccounts([acct('broker', 'gia', { name: 'Example Broker' }), acct('coins', 'crypto'), acct('isa', 'stocks_isa')]);
    await deals(deal('broker', '2025-04-14', 'buy', 100, 1_000), deal('broker', '2026-03-20', 'buy', 1, 10));
    await answerAll();
    expect(view().problems).toMatchObject([{ code: 'not-covered', text: expect.stringContaining('do not cover 6 Apr – 13 Apr 2025, 21 Mar – 5 Apr 2026') as string }]);
    const gaps = async () => ((await (await call('GET', '/data-health')).json()) as { coverageGaps: { accountId: string; from: string; to: string }[] }).coverageGaps;
    expect((await gaps()).map((g) => g.accountId)).toEqual(expect.arrayContaining(['broker', 'coins']));
    // Each of them can be confirmed from there, and that settles the return.
    const stretches = (await gaps()).filter((g) => g.accountId === 'broker').map(({ accountId, from, to }) => ({ accountId, from, to }));
    expect(stretches[0]).toEqual({ accountId: 'broker', from: '2025-04-06', to: '2025-04-13' });
    expect((await call('POST', '/coverage/confirmations', { stretches })).status).toBe(200);
    expect([view().complete, ret().readiness.ready, (await gaps()).filter((g) => g.accountId === 'broker')]).toEqual([true, true, []]);
  });

  it('a share an account lists and never traded, bought there in the 30 days after a sale', async () => {
    await store.setAccounts([acct('broker', 'gia', { name: 'Broker A' }), acct('second', 'gia', { name: 'Broker B' })]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 100, 9_000), deal('second', '2024-05-01', 'buy', 5, 60, FUND));
    await answerAll();
    expect(ret().readiness.ready).toBe(true);
    await store.addHoldings([held('second', '2025-07-10', [lot(FUND, 5), lot(WIDGETS, 100)])], 'test');
    expect(view()).toMatchObject({ complete: false, disposals: [{ gain: 8_000, problems: [{ code: 'units-mismatch', text: expect.stringContaining('Your trades on Broker B come to 0 of Example Widgets plc, but its holdings on 10 Jul 2025 show 100') as string }] }] });
    expect(ret().readiness.ready).toBe(false);
    // There since before the records begin, they are given as that; the sale is from the pool of both.
    await add({ kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2024-04-06', units: 100, allowableCostGbp: 3_000 });
    expect(view()).toMatchObject({ complete: true, disposals: [{ allowableCost: 2_000, gain: 7_000 }] });
  });

  it('nor one a list names another way, with no code', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2024-05-01', 'buy', 12.5, 100, FUND));
    const list = (first: string, second: string, units = 12.5) => store.addHoldings([held('broker', '2026-02-01', [{ name: first, units: 100, value: 2_000, currency: 'GBP' }, { name: second, units, value: 250, currency: 'GBP' }])], 'test', store.holdings('broker').map((h) => h.id));
    // Under its own name, and under it cut short and in another order, in just the units traded.
    await list('Example Widgets plc', 'WORLD EX FD (Acc)');
    expect(cgtYear(store, ty, NOW).problems).toEqual([]);
    // In others, or under a name that is another's, nothing says it is that.
    for (const [name, units] of [['WORLD EX FD (Acc)', 9], ['World Equity Tracker (Acc)', 12.5], ['Quite Another Trust', 12.5], ['Example Bond Fund', 12.5]] as const) {
      await list('Example Widgets plc', name, units);
      expect(cgtYear(store, ty, NOW).problems, name).toMatchObject([{ code: 'missing-disposal', key: 'IE00EXAMPLE3' }]);
    }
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
    // Nor is one of the instruments you keep that no taxable account ever had.
    await store.setInstruments([{ id: 'inc', name: 'Example Income Fund', isin: 'IE00EXAMPLE7', ticker: 'EXIN', aliases: [], createdAt: stamp, updatedAt: stamp }]);
    for (const instrumentKey of ['IE00EXAMPLE7', 'EXIN', 'Example Income Fund']) expect((await call('POST', '/cgt/adjustments', { kind: 'excess_reportable_income', instrumentKey, date: '2025-05-20', amountGbp: 700 })).status, instrumentKey).toBe(422);
    // A mistyped ISIN is no share's, whatever name is beside it.
    expect((await call('POST', '/cgt/adjustments', { kind: 'stock_split', instrumentKey: 'GB00EXAMPLE8', name: 'Example Widgets plc', date: '2025-02-01', ratioFrom: 1, ratioTo: 4 })).status).toBe(422);
    // One in the file already (a hand edit, or trades since taken away) is said, in every year.
    await store.updateCgtAdjustments(() => [{ id: eri.id, kind: 'excess_reportable_income', instrumentKey: 'Exampel Widgets', date: '2025-01-01', amountGbp: 700, createdAt: stamp, updatedAt: stamp }]);
    expect(view()).toMatchObject({ complete: false, problems: [{ code: 'unmatched-record', text: expect.stringContaining('The excess reportable income you gave for “Exampel Widgets”') as string }] });
    expect(view('2023/24').complete).toBe(false);
    await store.updateCgtAdjustments(() => [{ id: eri.id, kind: 'excess_reportable_income', instrumentKey: 'IE00EXAMPLE7', date: '2025-05-20', amountGbp: 700, createdAt: stamp, updatedAt: stamp }]);
    expect(view().problems).toMatchObject([{ code: 'unmatched-record', text: expect.stringContaining('“IE00EXAMPLE7”') as string }]);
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
    await confirm(store, 'broker', ty.start, '2026-04-10');
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2026-03-30', 'sell', 100, 9_000));
    await answerAll();
    // The year is covered to its end, and the 30 days are not.
    expect(view()).toMatchObject({ complete: false, disposals: [{ gain: 8_000 }], problems: [{ code: 'window-open', effect: 'check', text: expect.stringContaining('Records for Example Broker do not yet cover the 30 days after each sale: nothing is recorded from 11 Apr 2026') as string }] });
    expect(ret().readiness.ready).toBe(false);
    // Later rows reach past them.
    const later = deal('broker', '2026-04-11', 'buy', 1, 10, FUND);
    await deals(later);
    await confirm(store, 'broker', '2026-04-12', '2026-04-28');
    expect(view().problems).toMatchObject([{ code: 'window-open', text: expect.stringContaining('from 29 Apr 2026') as string }]);
    // A later list of just what the trades come to does not: shares can have been bought and sold again before it.
    await store.addHoldings([held('broker', '2026-05-10', [lot(FUND, 1)])], 'test');
    expect(view().problems.map((p) => p.code)).toEqual(['window-open']);
    // Your own word that nothing is missing settles it.
    await confirm(store, 'broker', '2026-04-29', '2026-04-29');
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
    // Every taxable account must reach them, for a share can be bought back in any; one closed by then need not.
    await store.setAccounts([...store.accounts, acct('spare', 'gia', { name: 'Spare Account' })]);
    expect(view().problems).toMatchObject([{ code: 'window-open', text: expect.stringContaining('Records for Spare Account do not yet cover') as string }, { code: 'not-covered' }]);
    const closed = (closedOn?: string) => store.setAccounts(store.accounts.map((a) => (a.id === 'spare' ? { ...a, status: 'closed' as const, openedOn: '2024-05-01', ...(closedOn ? { closedOn } : {}) } : a)));
    // Closed on no day it says, it may have been open.
    await closed();
    expect(view().problems.map((p) => [p.code, p.text.includes('If it had closed by then, set its closing date.')])).toEqual([['window-open', true], ['not-covered', true]]);
    await closed('2025-04-05');
    expect(view().complete).toBe(true);
  });

  it('records that stop part way through a tax year', async () => {
    await store.removeCoverageConfirmation('cov_000000000000');
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 40, 4_000), deal('broker', '2025-07-31', 'buy', 1, 10, FUND));
    await answerAll();
    // The sale has its 30 days; one in August would be nowhere.
    expect(view()).toMatchObject({ complete: false, disposals: [{ gain: 3_600, problems: [] }], problems: [{ code: 'not-covered', effect: 'check', text: expect.stringContaining('Records for Example Broker do not cover 1 Aug 2025 – 5 Apr 2026: a sale then would be in no figure here.') as string }] });
    expect(blockers()).toEqual(['SA108:26']);
    for (const b of ['23', '24', '25', '26', '27']) expect(box(b), b).toMatchObject({ state: 'check' });
    // A list from after it with what the trades come to is not every day before it.
    await store.addHoldings([held('broker', '2026-05-10', [lot(WIDGETS, 60), lot(FUND, 1)])], 'test');
    expect(view().problems.map((p) => p.code)).toEqual(['not-covered']);
    // A year not over is held only to the days gone by, and says what is left of its exempt amount with what that rests on.
    const now = view(YEAR, '2025-09-01');
    expect(now.problems.map((p) => p.text)).toEqual([expect.stringContaining('do not cover 1 Aug – 31 Aug 2025')]);
    expect(now.headroom).toMatchObject({ netGains: 3_600, remaining: 0, check: expect.stringContaining('do not cover 1 Aug – 31 Aug 2025') as string });
    // With no sale at all it is still not known that there was none.
    await store.deleteTransactions(store.transactions('broker').filter((t) => t.trade?.side === 'sell').map((t) => t.id), 'test');
    await store.addHoldings([held('broker', '2026-05-10', [lot(WIDGETS, 100), lot(FUND, 1)])], 'test', store.holdings('broker').map((h) => h.id));
    expect([view().problems.map((p) => p.code), ret().readiness.ready]).toEqual([['not-covered'], false]);
    expect(ret().pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR2:Q7')).toMatchObject({ state: 'missing', basis: 'Not known: a sale may be missing from your records' });
    await confirm(store, 'broker', '2025-08-01');
    expect([view().complete, ret().readiness.ready]).toEqual([true, true]);
  });

  it('a low figure of a platform’s never hides the gains your trades show on that account', async () => {
    await deals(deal('broker', '2025-05-01', 'buy', 10, 1_000), deal('broker', '2025-08-02', 'sell', 10, 9_000), deal('broker', '2025-06-02', 'sell', 1, 50, FUND));
    const over = ['Capital gains over £3,000 annual exempt amount', true];
    expect([view().summary.gains, reasons()]).toEqual([8_000, [over]]);
    const figure = fig('capital_gain', 100, { accountId: 'broker', payer: 'Example Broker' });
    await store.addFigures([figure], 'test');
    expect(view()).toMatchObject({ summary: { gains: 8_000 }, reporting: { gainsOverExemptAmount: true }, problems: [{ code: 'missing-cost' }, { code: 'platform-differs', text: expect.stringContaining('Example Broker gives a gain of £100.00 for the year, and the sales there that are worked out come to £8,000.00 of gains') as string }] });
    expect(reasons()).toEqual([over]);
    expect(box('26')).toMatchObject({ value: 8_000, state: 'check' });
    // One that has them and more counts for the account: the sale of unknown cost is in it alone.
    await store.deleteFigure(figure.id, 'test');
    await store.addFigures([{ ...figure, amount: 8_040 }], 'test');
    expect(view()).toMatchObject({ summary: { gains: 8_040 }, problems: [{ code: 'missing-cost' }] });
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

  it('reports the net gain of one share sold twice on the same day, including a cost you gave', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-06-02', 'sell', 50, 3_550));
    await add({ kind: 'manual_disposal', instrumentKey: 'GB00EXAMPLE1', date: '2025-06-02', units: 10, proceedsGbp: 20, allowableCostGbp: 100 });
    expect(view().reporting.gainsOverExemptAmount).toBe(false);
    expect(cgtYear(store, ty, NOW)).toMatchObject({ count: 1, gainsMinor: 297_000, lossesMinor: 0 });
    await add({ kind: 'manual_disposal', instrumentKey: 'GB00EXAMPLE1', date: '2025-06-03', units: 10, proceedsGbp: 200, allowableCostGbp: 100 });
    expect(boxes('23', '26', '27')).toEqual([2, 3_070, 0]);
    expect(box('26')?.trace.map((t) => t.amount)).toEqual([3_050, -80, 100]);

    // The next day's disposal turns into a loss. Keep its two sales together in box 27.
    await add({ kind: 'manual_disposal', instrumentKey: 'GB00EXAMPLE1', date: '2025-06-03', units: 20, proceedsGbp: 10, allowableCostGbp: 200 });
    await put('q:capital-gains', true);
    expect(boxes('23', '26', '27')).toEqual([2, 2_970, 90]);
    expect(box('27')?.trace.map((t) => t.amount)).toEqual([-100, 190]);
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

describe('a document read again', () => {
  it('adds a sale with what its reader made of it, so it is the trade it was', async () => {
    const imp = await importing([acct('ajb', 'gia', { name: 'AJ Bell', institutionId: 'aj-bell' })]);
    try {
      const r = await imp.upload('ajbell.csv', Buffer.from('Date,Transaction,Description,Quantity,Price,Amount (GBP),Reference\n01/05/2025,Purchase,Example Widgets plc,100,10.00,-1000.00,REF1\n02/06/2025,Sale,Example Widgets plc,100,50.00,5000.00,REF2\n31/07/2025,Deposit,Cash received,,,5.00,REF3\n'));
      await imp.svc.commit(r.id);
      await confirm(imp.store, 'ajb');
      const seen = () => cgtView(imp.store, ty, { basicBandLeft: 0, basis: 'documents' }, NOW);
      const sale = () => imp.store.transactions('ajb').find((t) => t.amount === 5_000);
      const was = structuredClone(sale()!);
      expect([was.attributes?.units, seen().complete, seen().summary.gains]).toEqual([100, true, 4_000]);
      await imp.store.deleteTransactions([was.id], 'test');
      expect(seen().summary.disposals).toBe(0);
      const added = (await imp.svc.startReread(r.id)).sections[0]!.rows.filter((x) => x.kind === 'added');
      await imp.svc.applyReread(r.id, added[0]!.key);
      expect([sale()!.attributes, sale()!.raw, sale()!.category, tradeOf(sale()!)]).toEqual([was.attributes, was.raw, was.category, tradeOf(was)]);
      expect([seen().complete, seen().summary.gains]).toEqual([true, 4_000]);
    } finally {
      await imp.close();
    }
  });
});

describe('a fund with no ticker, read again', () => {
  it('is still the fund its other rows are of', async () => {
    const imp = await importing([acct('van', 'gia', { name: 'Vanguard', institutionId: 'vanguard' })]);
    try {
      const rows = ['Cash Transactions', 'Date,Details,Amount,Balance', '03/06/2025,Bought 4 Example World Fund,-393.40,120.03', '25/06/2025,Sold 1 Example World Fund,101.00,221.03', 'Balance,221.03', '', 'Investment Transactions', 'Date,InvestmentName,TransactionDetails,Quantity,Price,Cost', '03/06/2025,Example World Fund,Bought 4 Example World Fund,4,98.3500,393.40', '25/06/2025,Example World Fund,Sold 1 Example World Fund,-1,101.0000,-101.00', 'Cost,292.40'];
      const r = await imp.upload('transactions.csv', Buffer.from(rows.join('\n')));
      await imp.svc.commit(r.id);
      const sale = () => imp.store.transactions('van').find((t) => t.amount === 101)!;
      const { id: _id, notes: _notes, createdAt: _at, source: _source, ...was } = structuredClone(sale());
      const seen = () => cgtView(imp.store, ty, { basicBandLeft: 0, basis: 'documents' }, NOW);
      expect([was.payee, seen().disposals.map((d) => [d.name, d.gain])]).toEqual(['Example World Fund', [['Example World Fund', 2.65]]]);
      await imp.store.deleteTransactions([sale().id], 'test');
      const added = (await imp.svc.startReread(r.id)).sections[0]!.rows.filter((x) => x.kind === 'added');
      await imp.svc.applyReread(r.id, added[0]!.key);
      // All an import keeps of it, who it was with and the balance after it among them.
      expect(sale()).toMatchObject(was);
      expect(tradeOf(sale())).toEqual(tradeOf(was));
      expect([seen().disposals.map((d) => [d.name, d.gain]), seen().pools.length]).toEqual([[['Example World Fund', 2.65]], 1]);
    } finally {
      await imp.close();
    }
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
    await confirm(imp.store, 't212');
    const file = path.join(imp.store.dataDir, imp.store.imports[0]!.path);
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll(JSON.stringify(CSV_ENGINE_VERSION), '"csv-2"'));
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

  it('scales a stand-in share-class price series by movement in headroom and ignores broken jumps, matching account valuation', async () => {
    const now = today();
    const bought = addDays(now, -200);
    const listed = addDays(now, -6);
    const priced = addDays(now, -1);
    await store.addCoverageConfirmations([{ id: 'cov_000000000099', accountId: 'broker', from: bought, to: now, confirmedAt: stamp }]);
    await deals(deal('broker', bought, 'buy', 100, 4_000, FUND));
    await store.setInstruments([{ id: 'example-world', name: FUND.name, isin: FUND.isin, ticker: FUND.symbol, type: 'fund', aliases: [], currency: 'GBP', createdAt: stamp, updatedAt: stamp }]);
    // Holdings snapshot values 100 units at £50 each (£5,000); published series is another class at £200 -> £210 (+5%).
    await store.addHoldings([held('broker', listed, [{ name: FUND.name, isin: FUND.isin, units: 100, value: 5_000, currency: 'GBP' }])], 'test');
    await store.addBalances([{ id: `bal_${hex()}`, accountId: 'broker', date: listed, balance: 5_000, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');
    await store.appendRecords('research', [
      ResearchSchema.parse({
        id: `res_${hex()}`,
        kind: 'instrument.prices',
        subject: { instrumentId: 'example-world' },
        asOf: priced,
        sources: [{ title: 'Example published series' }],
        confidence: 'medium',
        data: { currency: 'GBP', listing: 'Example World Fund Acc', points: [{ date: listed, price: 200 }, { date: priced, price: 210 }] },
        provenance: { setBy: 'agent' },
        createdAt: stamp,
      }),
    ], 'test');

    const account = app.ctx.analytics.investments().accounts[0]!;
    const currentTy = taxYearOf(now);
    const view = cgtView(store, currentTy, { basicBandLeft: 0, basis: 'documents' }, now);
    const h = view.headroom.holdings[0]!;
    expect(account.value).toBeCloseTo(5_250, 0);
    expect(h.value).toBeCloseTo(account.value!, 0);
    expect(h.valueFrom).toBe('prices');
    expect(h.unrealisedGain).toBeCloseTo(1_250, 0);

    // A series that jumps past runWithin (>2x in a step) is ignored, falling back to the holdings snapshot.
    await store.appendRecords('research', [
      ResearchSchema.parse({
        id: `res_${hex()}`,
        kind: 'instrument.prices',
        subject: { instrumentId: 'example-world' },
        asOf: now,
        sources: [{ title: 'Example broken jump' }],
        confidence: 'medium',
        data: { currency: 'GBP', listing: 'Example World Fund Acc', points: [{ date: listed, price: 200 }, { date: priced, price: 800 }] },
        provenance: { setBy: 'agent' },
        createdAt: stamp,
      }),
    ], 'test');
    const fallback = cgtView(store, currentTy, { basicBandLeft: 0, basis: 'documents' }, now).headroom.holdings[0]!;
    expect(fallback.value).toBeCloseTo(5_000, 0);
    expect(fallback.valueFrom).toBe('holdings');
  });
});
