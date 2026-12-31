// Corporate actions and transfers between spouses, from what you record of them to your pools, the return's SA108 page
// and the API (src/server/analytics/cgt.ts, FORMULAS.md §24), and that data written before there were any reads as
// it did. The arithmetic alone is in cgt-reorganisations.test.ts. Every name, code and figure is invented.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cgtView } from '../src/server/analytics/cgt';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { runMigrations } from '../src/server/migrations';
import { FORMAT_VERSION, Store } from '../src/server/store';
import type { CgtActionView, CgtAdjustmentsResponse, CgtResponse } from '../src/shared/api';
import { ALWAYS_SMALL } from '../src/web/components/cgt/kinds';
import { SMALL_CASH } from '../src/shared/cgt';
import { CgtAdjustmentInputSchema, CgtFileSchema, ResearchSchema, type Account, type CgtAdjustment, type CgtAdjustmentInput, type HoldingsSnapshot, type Trade, type Transaction } from '../src/shared/schema';
import { parseTaxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, name: string, extra: Partial<Account> = {}): Account => ({ id, name, type: 'gia', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2025-04-06', createdAt: stamp, updatedAt: stamp, ...extra });
const OLD = { isin: 'GB00EXAMPLE1', symbol: 'EXA', name: 'Example Widgets plc' };
const NEW = { isin: 'GB00EXAMPLM5', symbol: 'EXB', name: 'Example Holdings plc' };
const FUND = { isin: 'IE00EXAMPLE3', symbol: 'EXFD', name: 'Example World Fund' };
const deal = (accountId: string, date: string, side: 'buy' | 'sell', units: number, cash: number, share: Partial<Trade> = OLD, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount: side === 'buy' ? -cash : cash, currency: 'GBP', description: `${side} ${share.name ?? ''}`, category: 'trade', trade: { side, units, ...share }, source: {}, ...extra });
/** A platform's row of a change to a holding with no sale. */
const merged = (accountId: string, date: string, share: Partial<Trade> = OLD): Transaction => ({ ...deal(accountId, date, 'buy', 1, 0, share), amount: 0, type: 'Merger', trade: { side: 'corporate_action', ...share } });
const list = (accountId: string, date: string, ...held: [typeof OLD, number][]): HoldingsSnapshot => ({ id: `hld_${hex()}`, accountId, date, holdings: held.map(([s, units]) => ({ isin: s.isin, name: s.name, units, value: units * 10, currency: 'GBP' })), totalValue: held.reduce((s, [, u]) => s + u * 10, 0), complete: true, source: {}, createdAt: stamp });

let dir: string;
let app: App;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-cgt-actions-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.setAccounts([acct('broker', 'Example Broker')]);
  await store.addCoverageConfirmations(['broker', 'second'].map((accountId, i) => ({ id: `cov_00000000000${i}`, accountId, from: '2016-04-06', to: NOW, confirmedAt: stamp })));
}, 60_000);
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const call = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) => app.app.request(`http://127.0.0.1/api${url}`, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json', ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const add = async (input: CgtAdjustmentInput): Promise<CgtAdjustment> => {
  const res = await call('POST', '/cgt/adjustments', input);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as CgtAdjustment;
};
const deals = (...rows: Transaction[]) => store.addTransactions(rows, 'test');
const view = (year = YEAR) => cgtView(store, parseTaxYear(year)!, { basicBandLeft: 0, basis: 'documents' }, NOW);
const box = (v: CgtResponse, no: string) => v.boxes.find((b) => b.box === no)!.value;
const pool = (v: CgtResponse, key: string) => v.pools.filter((p) => p.key === key).map((p) => [p.units, p.allowableCost])[0];
const action = (v: CgtResponse, kind: CgtActionView['kind']) => v.corporateActions.find((a) => a.kind === kind)!;
const codes = (v: CgtResponse) => v.problems.map((p) => p.code);

const TAKEOVER = { kind: 'share_exchange', instrumentKey: OLD.isin, date: '2025-07-01', newInstrumentKey: NEW.isin, newIsin: NEW.isin, newName: NEW.name, units: 300 } as const;

describe('a takeover you record', () => {
  it('moves the cost to the new shares, with what goes with the money a disposal on the return', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000), deal('broker', '2025-09-01', 'sell', 100, 5_000, NEW));
    // £8,000 and shares worth £24,000: a quarter of the £6,000 goes with the money.
    const record = await add({ ...TAKEOVER, newValueGbp: 24_000, cashGbp: 8_000 });
    const v = view();
    expect([v.complete, codes(v)]).toEqual([true, []]);
    expect(v.disposals.map((d) => [d.name, d.date, d.units, d.grossProceeds, d.allowableCost, d.gain, d.cash])).toEqual([[OLD.name, '2025-07-01', 0, 8_000, 1_500, 6_500, 'exchange'], [NEW.name, '2025-09-01', 100, 5_000, 1_500, 3_500, undefined]]);
    expect(['23', '24', '25', '26'].map((b) => box(v, b))).toEqual([2, 13_000, 3_000, 10_000]);
    expect([pool(v, OLD.isin), pool(v, NEW.isin)]).toEqual([[0, 0], [200, 3_000]]);
    expect(action(v, 'share_exchange')).toMatchObject({
      id: record.id,
      from: 'yours',
      units: 300,
      costCarried: 4_500,
      cash: { amount: 8_000, treatment: 'part-disposal', cost: 1_500, gain: 6_500 },
      pools: [{ key: OLD.isin, unitsBefore: 200, unitsAfter: 0, costBefore: 6_000, costAfter: 0 }, { key: NEW.isin, unitsBefore: 0, unitsAfter: 300, costBefore: 0, costAfter: 4_500 }],
    });
    // Each pool's own history names the other.
    expect(v.pools.map((p) => p.changes.filter((c) => c.kind === 'exchange').map((c) => c.other))).toEqual([[OLD.name], [NEW.name]]);
    // It is one of box 23's two on the return, by its own words.
    const page = taxReturn(store, YEAR, undefined, NOW)!.pages.find((p) => p.id === 'SA108')!;
    const at = (no: string) => page.boxes.find((b) => b.key === `SA108:${no}`)!;
    expect([at('23').value, at('24').value, at('26').value]).toEqual([2, 13_000, 10_000]);
    expect(at('23').trace.map((t) => t.label)).toEqual([`${OLD.name}: money paid in a takeover`, `${NEW.name}: 100 sold (100 from the pool)`]);
    // Only in the year it was.
    expect(view('2026/27').corporateActions).toEqual([]);
  });

  it('stands for a platform’s own row of it, which is a gain not known until then', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000), merged('broker', '2025-07-02'), merged('broker', '2025-07-02', NEW), deal('broker', '2025-09-01', 'sell', 100, 5_000, NEW));
    expect(view().disposals.map((d) => d.gain)).toEqual([null]);
    expect(codes(view())).toContain('corporate-action');
    await add({ ...TAKEOVER, units: 300 });
    expect([view().disposals.map((d) => d.gain), codes(view())]).toEqual([[3_000], []]);
  });

  it('of shares bought in dollars has each purchase’s own day’s rate in what it carries', async () => {
    await store.appendRecords('research', [ResearchSchema.parse({ id: `res_${hex()}`, kind: 'fx.rates', subject: { topic: 'fx:USD' }, asOf: '2026-01-01', sources: [{ title: 'Example published series' }], confidence: 'high', data: { base: 'USD', quote: 'GBP', points: [['2024-05-01', 0.8], ['2024-06-03', 0.75], ['2025-07-01', 0.72], ['2025-09-01', 0.7]].map(([date, rate]) => ({ date, rate })) }, provenance: { setBy: 'agent' }, createdAt: stamp })], 'test');
    const usd = { currency: 'USD' };
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000, OLD, usd), deal('broker', '2024-06-03', 'buy', 100, 2_000, OLD, usd), deal('broker', '2025-09-01', 'sell', 150, 3_000, NEW, usd));
    // $1,000 at 0.8 and $2,000 at 0.75 are £2,300. $400 of cash that day is £288, small, and off that.
    await add({ ...TAKEOVER, units: 300, newValueGbp: 5_760, cashGbp: 288 });
    const v = view();
    expect(v.disposals.map((d) => [d.name, d.grossProceeds, d.allowableCost, d.gain])).toEqual([[NEW.name, 2_100, 1_006, 1_094]]);
    expect([action(v, 'share_exchange').cash, v.complete]).toEqual([{ amount: 288, treatment: 'off-cost', cost: 288, gain: 0 }, true]);
  });

  it('is what the accounts’ lists should show: the old gone, and the new there', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000), deal('broker', '2025-09-01', 'sell', 100, 5_000, NEW));
    await add(TAKEOVER);
    await store.addHoldings([list('broker', '2025-06-30', [OLD, 200]), list('broker', '2025-07-01', [OLD, 200]), list('broker', '2025-07-31', [NEW, 300]), list('broker', '2026-03-31', [NEW, 200])], 'test');
    expect(codes(view())).toEqual([]);
    // One that shows none of either has some missing.
    await store.addHoldings([list('broker', '2025-08-15')], 'test');
    expect(codes(view())).toContain('missing-disposal');
  });

  it('is shared between the accounts that had the old shares, to the part of a share each was paid for in money', async () => {
    await store.setAccounts([acct('broker', 'Example Broker'), acct('second', 'Example Second')]);
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('second', '2024-05-01', 'buy', 51, 510), deal('broker', '2025-09-01', 'sell', 10, 500, NEW));
    // 1 for 2: 50 at one and 25 at the other, of 75.5.
    await add({ ...TAKEOVER, units: 75 });
    await store.addHoldings([list('broker', '2025-07-31', [NEW, 50]), list('second', '2025-07-31', [NEW, 25])], 'test');
    expect([codes(view()), pool(view(), NEW.isin)]).toEqual([[], [65, 1_308.67]]);
  });

  it('carries what is wrong with the old shares’ records to the new', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000), deal('broker', '2025-09-01', 'sell', 100, 5_000, NEW));
    await store.addHoldings([list('broker', '2025-05-31', [OLD, 240])], 'test');
    await add(TAKEOVER);
    const sale = view().disposals.find((d) => d.key === NEW.isin)!;
    expect(sale.problems.map((p) => [p.code, p.effect, p.about?.share])).toEqual([['units-mismatch', 'check', OLD.isin]]);
  });

  it('of shares nothing here has yet: from a holding you gave, and on to another', async () => {
    await add({ kind: 'opening_pool', instrumentKey: OLD.isin, name: OLD.name, asOf: '2024-05-01', units: 200, allowableCostGbp: 6_000 });
    await add(TAKEOVER);
    await add({ kind: 'share_exchange', instrumentKey: NEW.isin, date: '2025-10-01', newInstrumentKey: 'Example Group plc', newName: 'Example Group plc', units: 40 });
    await add({ kind: 'manual_disposal', instrumentKey: 'Example Group plc', date: '2025-11-03', units: 10, proceedsGbp: 2_000 });
    const v = view();
    expect([v.disposals.map((d) => [d.name, d.gain]), codes(v)]).toEqual([[['Example Group plc', 500]], []]);
    const { holdings } = (await (await call('GET', '/cgt/adjustments')).json()) as CgtAdjustmentsResponse;
    expect(holdings.map((h) => h.name)).toEqual(['Example Group plc', NEW.name, OLD.name]);
  });
});

describe('a demerger you record', () => {
  it('shares the cost between the two by value, and each pool says so', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000), deal('broker', '2025-09-01', 'sell', 20, 500, NEW));
    await add({ kind: 'demerger', instrumentKey: OLD.isin, date: '2025-07-01', newInstrumentKey: NEW.isin, newName: NEW.name, units: 20, newValueGbp: 1_000, keptValueGbp: 9_000 });
    await store.addHoldings([list('broker', '2025-07-31', [OLD, 200], [NEW, 20])], 'test');
    const v = view();
    expect([v.disposals.map((d) => d.gain), pool(v, OLD.isin), codes(v)]).toEqual([[-100], [200, 5_400], []]);
    expect(action(v, 'demerger')).toMatchObject({ costCarried: 600, pools: [{ unitsBefore: 200, unitsAfter: 200, costBefore: 6_000, costAfter: 5_400 }, { unitsAfter: 20, costAfter: 600 }] });
  });
});

describe('capital and equalisation paid back', () => {
  it('equalisation comes off what the units cost before they are sold', async () => {
    await deals(deal('broker', '2025-05-01', 'buy', 1_000, 5_000, FUND), deal('broker', '2025-09-01', 'sell', 500, 3_000, FUND));
    await add({ kind: 'equalisation', instrumentKey: FUND.isin, date: '2025-06-30', amountGbp: 40 });
    const v = view();
    expect([v.disposals.map((d) => [d.allowableCost, d.gain]), v.summary.disposals, codes(v)]).toEqual([[[2_480, 520]], 1, []]);
    expect(action(v, 'equalisation')).toMatchObject({ cash: { amount: 40, treatment: 'off-cost', cost: 40, gain: 0 }, pools: [{ costBefore: 5_000, costAfter: 4_960 }] });
  });

  it('more than the shares cost is a gain, a disposal apart from a sale the same day', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 700), deal('broker', '2025-07-01', 'sell', 50, 900));
    await add({ kind: 'return_of_capital', instrumentKey: OLD.isin, date: '2025-07-01', amountGbp: 1_000 });
    const v = view();
    expect(v.disposals.map((d) => [d.units, d.allowableCost, d.gain])).toEqual([[50, 0, 900], [0, 700, 300]]);
    expect(['23', '24', '26'].map((b) => box(v, b))).toEqual([2, 1_900, 1_200]);
    expect([pool(v, OLD.isin), v.complete]).toEqual([[50, 0], true]);
  });

  it('on a day none was held counts for nothing, and is said', async () => {
    await deals(deal('broker', '2025-07-01', 'buy', 100, 700), deal('broker', '2025-09-01', 'sell', 50, 900));
    await add({ kind: 'return_of_capital', instrumentKey: OLD.isin, date: '2025-07-01', amountGbp: 100 });
    const v = view();
    expect([codes(v), v.disposals.map((d) => d.gain)]).toEqual([['cost-with-no-holding'], [550]]);
    expect(action(v, 'return_of_capital')).toMatchObject({ pools: [], problems: [{ code: 'cost-with-no-holding' }] });
  });

  it('the form asks for a value over the amount the working always takes as small', () => {
    expect(ALWAYS_SMALL * 100).toBe(SMALL_CASH.minor);
  });
});

describe('transfers between spouses and civil partners', () => {
  it('to your partner: at what they cost you, in no box, no count and no proceeds', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 1_000, 90_000));
    await add({ kind: 'spouse_transfer_out', instrumentKey: OLD.isin, date: '2025-07-01', units: 600 });
    await store.addHoldings([list('broker', '2025-07-31', [OLD, 400])], 'test');
    const v = view();
    expect([v.disposals, v.summary.disposals, v.summary.grossProceeds, v.reporting.proceedsOverLimit, codes(v)]).toEqual([[], 0, 0, false, []]);
    expect(pool(v, OLD.isin)).toEqual([400, 36_000]);
    expect(action(v, 'spouse_transfer_out')).toMatchObject({ units: 600, costCarried: 54_000, pools: [{ unitsBefore: 1_000, unitsAfter: 400, costBefore: 90_000, costAfter: 36_000 }] });
  });

  it('from your partner: at what they cost your partner, whatever they were worth', async () => {
    await add({ kind: 'spouse_transfer_in', instrumentKey: OLD.isin, name: OLD.name, date: '2025-07-01', units: 600, allowableCostGbp: 54_000 });
    await deals(deal('broker', '2025-09-01', 'sell', 100, 10_000));
    await store.addHoldings([list('broker', '2025-07-31', [OLD, 600])], 'test');
    const v = view();
    expect([v.disposals.map((d) => d.gain), pool(v, OLD.isin), codes(v)]).toEqual([[1_000], [500, 45_000], []]);
    expect(action(v, 'spouse_transfer_in')).toMatchObject({ costCarried: 54_000, pools: [{ unitsBefore: 0, unitsAfter: 600 }] });
  });

  it('stands for a row that shows the shares coming or going for no money, and is not counted beside it', async () => {
    await deals(
      { ...deal('broker', '2025-07-01', 'buy', 600, 0), trade: { side: 'buy', units: 600, ...OLD, unitPrice: 100, priceCurrency: 'GBP' } },
      deal('broker', '2025-07-20', 'sell', 100, 0),
      deal('broker', '2025-09-01', 'sell', 100, 10_000),
    );
    // Until you say so, they came at what they were worth, and went for money no one has said.
    expect(view().disposals.map((d) => d.gain)).toEqual([null, 0]);
    await add({ kind: 'spouse_transfer_in', instrumentKey: OLD.isin, date: '2025-07-02', units: 600, allowableCostGbp: 54_000 });
    await add({ kind: 'spouse_transfer_out', instrumentKey: OLD.isin, date: '2025-07-20', units: 100 });
    await store.addHoldings([list('broker', '2025-07-31', [OLD, 500])], 'test');
    const v = view();
    expect([v.disposals.map((d) => d.gain), pool(v, OLD.isin), codes(v)]).toEqual([[1_000], [400, 36_000], []]);
    expect(action(v, 'spouse_transfer_out').costCarried).toBe(9_000);
  });
});

describe('a split', () => {
  it('and a consolidation are in the year’s corporate actions, with the pool before and after', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), deal('broker', '2025-09-01', 'sell', 100, 600));
    const record = await add({ kind: 'stock_split', instrumentKey: OLD.isin, date: '2025-07-01', ratioTo: 4, ratioFrom: 1 });
    const v = view();
    expect([v.disposals.map((d) => d.gain), v.corporateActions]).toEqual([[350], [{ id: record.id, kind: 'stock_split', date: '2025-07-01', from: 'yours', key: OLD.isin, name: OLD.name, isin: OLD.isin, ratio: { to: 4, from: 1 }, pools: [{ key: OLD.isin, name: OLD.name, isin: OLD.isin, unitsBefore: 100, unitsAfter: 400, costBefore: 1_000, costAfter: 1_000 }], problems: [] }]]);
  });

  it('stands for a platform’s row of bonus shares', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 100, 1_000), { ...merged('broker', '2025-07-01'), type: 'Bonus issue' }, deal('broker', '2025-09-01', 'sell', 110, 600));
    expect(view().disposals[0]!.gain).toBeNull();
    await add({ kind: 'stock_split', instrumentKey: OLD.isin, date: '2025-07-01', ratioTo: 11, ratioFrom: 10 });
    expect([view().disposals[0]!.allowableCost, codes(view())]).toEqual([1_000, []]);
  });
});

describe('over the API', () => {
  it('refuses what cannot be so, in words, and changes nothing', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000), deal('broker', '2024-05-01', 'buy', 10, 60, FUND));
    const spin = { kind: 'demerger', instrumentKey: OLD.isin, date: '2025-07-01', newInstrumentKey: NEW.isin, units: 20, newValueGbp: 1_000, keptValueGbp: 9_000 };
    for (const bad of [
      { ...TAKEOVER, units: 0 },
      { ...TAKEOVER, newInstrumentKey: ' ' },
      { ...TAKEOVER, newIsin: 'NOT-AN-ISIN' },
      { ...TAKEOVER, cashGbp: 0 },
      { ...TAKEOVER, cashGbp: 10.005 },
      { ...spin, keptValueGbp: undefined },
      { ...spin, newValueGbp: 0 },
      { kind: 'return_of_capital', instrumentKey: OLD.isin, date: '2025-07-01', amountGbp: -5 },
      { kind: 'equalisation', instrumentKey: FUND.isin, date: '2025-07-01', amountGbp: 0 },
      { kind: 'spouse_transfer_in', instrumentKey: OLD.isin, date: '2025-07-01', units: 5 },
      { kind: 'spouse_transfer_out', instrumentKey: OLD.isin, date: '2025-02-30', units: 5 },
    ]) expect((await call('POST', '/cgt/adjustments', bad)).status, JSON.stringify(bad)).toBe(400);
    const refused = async (body: unknown) => {
      const res = await call('POST', '/cgt/adjustments', body);
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await refused({ ...TAKEOVER, cashGbp: 10 })).toEqual([422, expect.stringContaining('what those were worth')]);
    expect(await refused({ ...TAKEOVER, newInstrumentKey: 'EXA', newIsin: undefined, newName: undefined })).toEqual([422, expect.stringContaining('choose another')]);
    expect(await refused({ ...TAKEOVER, date: '2090-01-01' })).toEqual([422, expect.stringContaining('in the future')]);
    expect(await refused({ kind: 'return_of_capital', instrumentKey: OLD.isin, date: '2025-07-01', amountGbp: 3_000.01 })).toEqual([422, expect.stringContaining('over £3,000')]);
    for (const kind of ['spouse_transfer_out', 'equalisation', 'demerger']) expect(await refused({ ...spin, kind, amountGbp: 5, instrumentKey: 'GB00EXAMPLG9' })).toEqual([422, expect.stringContaining('No share in your trades')]);
    expect(store.cgtAdjustments).toEqual([]);
    await add(TAKEOVER);
    expect(await refused(TAKEOVER)).toEqual([422, expect.stringContaining('already')]);
    const agent = { authorization: `Bearer ${(await app.ctx.tokens.create({ name: 'Test agent', scopes: ['records', 'imports', 'jobs'], days: 1 })).token}` };
    expect((await call('POST', '/cgt/adjustments', spin, agent)).status).toBe(403);
  });

  it('gives them in the year’s working, named as your trades name them', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000));
    // By its ticker, and the new one by its ISIN alone.
    expect(await add({ kind: 'share_exchange', instrumentKey: 'EXA', date: '2025-07-01', newInstrumentKey: NEW.isin.toLowerCase().toUpperCase(), units: 300 })).toMatchObject({ instrumentKey: OLD.isin, isin: OLD.isin, name: OLD.name, newInstrumentKey: NEW.isin, newIsin: NEW.isin });
    const r = (await (await call('GET', '/cgt/2025-26')).json()) as CgtResponse;
    expect(r.corporateActions).toMatchObject([{ kind: 'share_exchange', name: OLD.name, pools: [{ key: OLD.isin }, { key: NEW.isin }] }]);
  });

  it('a hand edit that gives a share for itself, or round in a ring on one day, counts for nothing and is said', async () => {
    await deals(deal('broker', '2024-05-01', 'buy', 200, 6_000), deal('broker', '2024-05-01', 'buy', 10, 60, NEW));
    const record = (i: number, extra: object) => ({ ...TAKEOVER, id: `cga_00000000000${i}`, createdAt: stamp, updatedAt: stamp, ...extra }) as CgtAdjustment;
    await store.updateCgtAdjustments(() => [record(1, { newInstrumentKey: OLD.isin, newIsin: OLD.isin }), record(2, {}), record(3, { instrumentKey: NEW.isin, newInstrumentKey: OLD.isin, newIsin: OLD.isin })]);
    expect(view().pools.map((p) => p.allowableCost).reduce((a, b) => (a === null || b === null ? null : a + b), 0)).toBe(6_060);
    await deals(deal('broker', '2025-09-01', 'sell', 100, 5_000, NEW));
    expect([view().disposals.map((d) => d.allowableCost), codes(view())]).toEqual([[1_954.84], ['unmatched-record', 'unmatched-record']]);
  });
});

describe('the data format', () => {
  const base = { createdAt: stamp, updatedAt: stamp };
  const id = (i: number) => `cga_${String(i).padStart(12, '0')}`;
  /** Every kind there was before these, as version 13 wrote them. */
  const BEFORE = [
    { id: id(1), kind: 'opening_pool', instrumentKey: OLD.isin, asOf: '2024-04-06', units: 100, allowableCostGbp: 900, ...base },
    { id: id(2), kind: 'stock_split', instrumentKey: OLD.isin, date: '2024-05-01', ratioFrom: 1, ratioTo: 2, ...base },
    { id: id(3), kind: 'notional_distribution', instrumentKey: OLD.isin, date: '2024-05-02', amountGbp: 10, ...base },
    { id: id(4), kind: 'excess_reportable_income', instrumentKey: OLD.isin, date: '2024-05-03', amountGbp: 5, ...base },
    { id: id(5), kind: 'manual_disposal', instrumentKey: OLD.isin, date: '2025-05-01', units: 50, proceedsGbp: 700, ...base },
    { id: id(6), kind: 'account_transfer', instrumentKey: OLD.isin, date: '2025-05-02', units: 5, fromAccountId: 'broker', ...base },
    { id: id(7), kind: 'confirmed_holding', instrumentKey: OLD.isin, date: '2025-05-03', accountId: 'broker', units: 145, ...base },
    { id: id(8), kind: 'prior_loss', taxYear: '2023/24', amountGbp: 100, ...base },
  ];

  it('is still version 13: a store from before reads the same, with nothing to migrate and no file rewritten', async () => {
    const data = path.join(dir, 'before');
    await Store.open(data);
    const [file, meta] = [path.join(data, 'cgt.json'), path.join(data, 'meta.json')];
    await writeFile(file, `${JSON.stringify({ adjustments: BEFORE }, null, 2)}\n`);
    const was = [await readFile(file, 'utf8'), await readFile(meta, 'utf8')];
    expect(JSON.parse(was[1]!)).toMatchObject({ version: 13 });
    expect(await runMigrations(data, () => undefined)).toBeNull();
    const opened = await Store.open(data);
    expect([opened.meta.version, FORMAT_VERSION, opened.issues, opened.cgtAdjustments]).toEqual([13, 13, [], BEFORE]);
    const sale = cgtView(opened, parseTaxYear(YEAR)!, { basicBandLeft: 0, basis: 'documents' }, NOW);
    // 200 at £915: 50 cost £228.75.
    expect([sale.disposals.map((d) => d.gain), sale.corporateActions]).toEqual([[471.25], []]);
    expect([await readFile(file, 'utf8'), await readFile(meta, 'utf8')]).toEqual(was);
  });

  it('keeps the new kinds beside the old, and gives them back as they were', async () => {
    const inputs: CgtAdjustmentInput[] = [
      { ...TAKEOVER, newValueGbp: 5_000, cashGbp: 100, note: 'Circular' },
      { kind: 'demerger', instrumentKey: OLD.isin, date: '2025-06-01', newInstrumentKey: 'name:example group plc', units: 1.5, newValueGbp: 1, keptValueGbp: 2 },
      { kind: 'return_of_capital', instrumentKey: OLD.isin, date: '2025-05-20', amountGbp: 4_000, valueAfterGbp: 0 },
      { kind: 'equalisation', instrumentKey: OLD.isin, date: '2025-05-21', amountGbp: 0.01 },
      { kind: 'spouse_transfer_in', instrumentKey: OLD.isin, date: '2025-05-22', units: 1, allowableCostGbp: 0 },
      { kind: 'spouse_transfer_out', instrumentKey: OLD.isin, date: '2025-05-23', units: 0.12345678 },
    ];
    expect(inputs.map((x) => CgtAdjustmentInputSchema.parse(x))).toEqual(inputs);
    const records = [...BEFORE, ...inputs.map((x, i) => ({ id: id(i + 20), ...x, ...base }))] as CgtAdjustment[];
    await store.updateCgtAdjustments(() => records);
    const again = await Store.open(store.dataDir);
    expect([again.meta.version, again.issues, again.cgtAdjustments]).toEqual([13, [], records]);
    expect(CgtFileSchema.parse(JSON.parse(await readFile(path.join(store.dataDir, 'cgt.json'), 'utf8')))).toEqual({ adjustments: records });
  });
});
