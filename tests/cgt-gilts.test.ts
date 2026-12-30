// Gilts are exempt from Capital Gains Tax (TCGA 1992 s115(1)(a); FORMULAS.md §24): no gain, no loss and no proceeds of
// one reach the working or the return. Every name, code and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cgtView, cgtYear } from '../src/server/analytics/cgt';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';
import { CgtAdjustmentSchema, type Account, type HoldingsSnapshot, type Instrument, type Trade, type Transaction } from '../src/shared/schema';
import { parseTaxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-11-25';
const ty = parseTaxYear('2025/26')!;
const GILT = { isin: 'GB00EXAMPLE4', symbol: 'TEXA', name: 'Treasury 0.5% 31/01/2029' };
const WIDGETS = { isin: 'GB00EXAMPLE1', symbol: 'EXA', name: 'Example Widgets plc' };
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const deal = (date: string, side: 'buy' | 'sell', units: number, cash: number, share: Partial<Trade>, accountId = 'broker'): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount: side === 'buy' ? -cash : cash, currency: 'GBP', description: `${side} ${share.name ?? ''}`, category: 'trade', trade: { side, units, ...share }, source: {} });
const instrument = (extra: Partial<Instrument> & Pick<Instrument, 'id' | 'name'>): Instrument => ({ aliases: [], createdAt: stamp, updatedAt: stamp, ...extra });

let dir: string;
let app: App;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-gilts-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.setAccounts([{ id: 'broker', name: 'Example Broker', type: 'gia', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2024-04-06', createdAt: stamp, updatedAt: stamp } satisfies Account]);
  await store.addCoverageConfirmations([{ id: 'cov_000000000001', accountId: 'broker', from: '2016-04-06', to: NOW, confirmedAt: stamp }]);
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const deals = (...rows: Transaction[]) => store.addTransactions(rows, 'test');
const view = () => cgtView(store, ty, { basicBandLeft: 0, basis: 'documents' }, NOW);
/** 1,000 units bought, and all sold in 2025/26. */
const bothWays = (share: Partial<Trade>, bought = 90_000, sold = 99_000) => deals(deal('2024-05-01', 'buy', 1_000, bought, share), deal('2025-06-02', 'sell', 1_000, sold, share));

it('a gilt sold at a gain is no disposal, has no tax and does not reach the return', async () => {
  await bothWays(GILT);
  expect(view()).toMatchObject({ complete: true, summary: { disposals: 0, grossProceeds: 0, gains: 0, taxable: 0 }, tax: { amount: 0 }, reporting: { gainsOverExemptAmount: false, proceedsOverLimit: false }, disposals: [], pools: [] });
  const ret = taxReturn(store, '2025/26', undefined, NOW)!;
  expect(ret.pages.some((p) => p.id === 'SA108')).toBe(false);
  expect(ret.readiness.blockers.map((b) => b.key)).not.toContain('q:capital-gains');
  expect(selfAssessment(store, '2025/26').mayNeedToFile.filter((m) => /capital gains|proceeds/i.test(m.reason))).toEqual([]);
});

it('a loss on a gilt takes nothing off the gains on shares, and is not carried forward', async () => {
  await bothWays(WIDGETS, 10_000, 18_000);
  await bothWays(GILT, 95_000, 90_000);
  expect(view()).toMatchObject({ summary: { disposals: 1, grossProceeds: 18_000, allowableCosts: 10_000, gains: 8_000, losses: 0, taxable: 5_000 }, tax: { amount: 1_200 } });
  expect(cgtView(store, parseTaxYear('2026/27')!, { basicBandLeft: 0, basis: 'documents' }, NOW).summary.lossesBroughtForward).toBe(0);
});

it('the sale is still listed, as one that is not taxed', async () => {
  await bothWays(GILT);
  expect(view()).toMatchObject({ exempt: [{ key: GILT.isin, name: GILT.name, date: '2025-06-02', units: 1_000, proceeds: 99_000 }] });
});

it('a gilt whose cost is not known holds nothing back', async () => {
  await deals(deal('2025-06-02', 'sell', 1_000, 99_000, GILT));
  expect(view()).toMatchObject({ complete: true, problems: [], summary: { gains: 0 } });
  expect(cgtYear(store, ty, NOW).basis).toBe('trades');
});

it('a gilt you hold uses none of the exempt amount if sold, and says why', async () => {
  await deals(deal('2024-05-01', 'buy', 1_000, 90_000, GILT));
  await store.addHoldings([{ id: `hld_${hex()}`, accountId: 'broker', date: '2026-10-01', holdings: [{ isin: GILT.isin, name: GILT.name, units: 1_000, value: 99_000, currency: 'GBP' }], totalValue: 99_000, source: {}, createdAt: stamp } satisfies HoldingsSnapshot], 'test');
  expect(view().headroom).toMatchObject({ holdings: [], left: [{ key: GILT.isin, reason: expect.stringContaining('exempt') as string }] });
});

it.each([
  ['0⅛% Treasury Gilt 2028'],
  ['1⅛% Index-linked Treasury Gilt 2035'],
  ['UK Treasury 4 1/4% 07/12/2027'],
  ['0⅞% Green Gilt 2033'],
  ['9% Exchequer Stock 2029'],
  ['Treasury 4.25% 2027'],
  ['TREASURY 4 1/4 2027'],
  ['TREASURY 1.125% INDEX-LKD 2037'],
  ['Treasury 1.125% IDX LKD 22/11/2037'],
  ['Treasury 0.125% I/L 22 Mar 2029'],
  ['UKT 4.125% 2027'],
  ['UKTI 0.125% 2028'],
  ['UKT 0 1/2 01/31/29'],
  ['UK Gilts 4.25% 2027'],
  ['HM Treasury 4.25% 7-Dec-27'],
  ['UK Government Bond 4.25% 2034'],
  ['United Kingdom (Government of) 4.25% 07/06/2032'],
  ['UNITED KINGDOM(GOVERNMENT OF) 4.25% SNR BDS 07/06/32 GBP1000'],
  ['TREASURY 4.25% GILT SNR BDS 2032'],
  ['UK Treasury 4.25% Bond 2027'],
  ['Treasury 4.25% 2027 £100'],
])('%s is told by its name', async (name) => {
  await bothWays({ sedol: 'B0XMPL1', name });
  expect(view().summary).toMatchObject({ disposals: 0, gains: 0 });
});

it.each(['UK Treasury Bond 4.25% 2027', 'UK Treasury-Bond 4.25% 2027', 'UK 0.125% 31/01/28', 'United Kingdom 4.25% 07/06/2032'])('%s is told by its name and its UK ISIN', async (name) => {
  await bothWays({ isin: 'GB00EXAMPLE4', name });
  expect(view().summary).toMatchObject({ disposals: 0, gains: 0 });
});

it('a short “UK 5% 2028” is taxed when another row says it is a company’s', async () => {
  const isin = 'GB00EXAMPLE5';
  await deals(deal('2024-05-01', 'buy', 1_000, 90_000, { isin, name: 'UK Example Homes plc 5% 2028' }), deal('2025-06-02', 'sell', 1_000, 99_000, { isin, name: 'UK 5% 2028' }));
  expect(view().summary).toMatchObject({ disposals: 1, gains: 9_000 });
});

it.each(['TN25', 'TN28', 'T26', 'TR30', 'TG34', 'TN28.L', 'LSE:TG34'])('the ticker %s is a gilt’s, in sterling', async (symbol) => {
  await bothWays({ symbol, priceCurrency: 'GBX' });
  expect(view().summary).toMatchObject({ disposals: 0, gains: 0 });
});

it.each<[string, Partial<Trade>]>([
  ['a gilt index fund', { isin: 'GB00EXAMPLE5', name: 'Example UK Gilt Index Fund Acc' }],
  ['a gilt ETF priced off a coupon', { isin: 'GB00EXAMPLE5', name: 'Example 5% Capped Gilt UCITS ETF' }],
  ['iShares Core UK Gilts', { symbol: 'IGLT', name: 'iShares Core UK Gilts' }],
  ['Vanguard UK Gilt UCITS ETF', { symbol: 'VGOV', name: 'Vanguard UK Gilt UCITS ETF' }],
  ['a short gilt ETF', { symbol: 'GLTS', name: 'GLTS' }],
  ['an index-linked gilt ETF', { symbol: 'INXG', name: 'INXG' }],
  ['Royal London Short Duration Gilts Fund', { isin: 'GB00EXAMPLE5', name: 'Royal London Short Duration Gilts Fund' }],
  ['a fund of gilts that names a coupon and a year', { isin: 'GB00EXAMPLE5', name: 'UK Gilt 4.25% 2027 Fund' }],
  ['a US Treasury', { isin: 'US00EXAMPLE5', name: 'Treasury 4.25% 2029' }],
  ['a US Treasury whose ISIN is cut short', { isin: 'US00EXAMPL', name: 'Treasury 4.25% 2029' }],
  ['a US Treasury with no ISIN', { symbol: 'UST9', name: 'US Treasury 4.25% 2029' }],
  ['a Treasury Note', { name: 'Treasury Note 4.25% 15/11/2034' }],
  ['a Treasury Bond', { name: 'Treasury Bond 1.1% 15/05/2029' }],
  ['a Treasury-Bond', { name: 'Treasury-Bond 4.5% 15/02/2036' }],
  ['a Treas. Bond', { name: 'Treas. Bond 4.25% 2034' }],
  ['a Treasury (Bond)', { name: 'Treasury (Bond) 4.25% 2034' }],
  ['a Treasury 4.5% Bond', { name: 'Treasury 4.5% Bond 15/02/2036' }],
  ['a bond of the Treasury', { name: 'BDS TREASURY 4.5% 15/02/2036' }],
  ['a Treasury with a dollar sign', { name: 'TREASURY $ 4.25% 2034' }],
  ['a Treasury with a euro sign', { name: 'Treasury 4.25% 2029 €' }],
  ['a dollar sign beside a UK ISIN', { isin: 'GB00EXAMPLE5', name: 'Treasury $ 4.25% 2034' }],
  ['a UK bond with no ISIN', { name: 'UK 0.125% 31/01/28' }],
  ['a UK bond with another country’s ISIN', { isin: 'IE00EXAMPLE5', name: 'UK 0.125% 31/01/28' }],
  ['a UK company’s bond', { isin: 'GB00EXAMPLE5', name: 'UK Example Homes 5% 2028' }],
  ['a UK loan stock', { isin: 'GB00EXAMPLE5', name: 'UK 8% Loan Stock 2028' }],
  ['a UK bond with no year', { isin: 'GB00EXAMPLE5', name: 'UK 0.125%' }],
  ['a UK Treasury Bond with another country’s ISIN', { isin: 'US00EXAMPLE5', name: 'UK Treasury Bond 4.25% 2027' }],
  ['a Treasury Bill', { name: 'UK Treasury Bill 4.25% 15/05/2026' }],
  ['a Treasury priced in dollars', { name: 'Treasury 4.25% 2029', priceCurrency: 'USD' }],
  ['a ticker like a gilt’s priced in dollars', { symbol: 'TN28', priceCurrency: 'USD' }],
  ['a ticker like a gilt’s with another name', { symbol: 'TN28', name: 'Example Nickel plc' }],
  ['US-Treasury', { name: 'US-Treasury 4.5% 2028' }],
  ['U.S. Treasury', { name: 'U.S. Treasury 4.5% 2028' }],
  ['Treasury (US)', { name: 'Treasury 4.25% 2029 (US)' }],
  ['Treasury USD', { name: 'Treasury 4.25% 2029 USD' }],
  ['an Irish bond', { name: 'Irish Treasury 5.4% 2025' }],
  ['an Australian bond', { name: 'Australia Treasury Bond 4.25% 2036' }],
  ['a Canadian bond', { name: 'Canada Treasury 3% 2034' }],
  ['a German bond', { name: 'German Treasury 2.5% 2034' }],
  ['a French bond', { name: 'French Treasury 2.5% 2034' }],
  ['a Japanese bond', { name: 'Japan Treasury 1.5% 2034' }],
  ['a company with Treasury in its name', { name: 'Treasury Wine Estates 4.5% Notes 2030' }],
  ['a company with Exchequer in its name', { name: 'Exchequer Example Partnership 5% 2036' }],
  ['a note linked to gilts', { isin: 'GB00EXAMPLE5', name: 'Example Bank 6% Gilt-Linked Note 2028' }],
  ['a name with no interest in it', { isin: 'GB00EXAMPLE5', name: 'UK Treasury 2029' }],
  ['a name with no year in it', { isin: 'GB00EXAMPLE5', name: 'UK Treasury 4.25%' }],
  ['a preference share', { isin: 'GB00EXAMPLE5', name: 'Example Assurance 8% Preference' }],
])('%s is still taxed', async (_, share) => {
  await bothWays(share);
  expect(view()).toMatchObject({ summary: { disposals: 1, gains: 9_000 }, tax: { amount: 1_440 }, exempt: [] });
});

it('a Treasury bought and sold on an account in dollars is still taxed', async () => {
  await deals({ ...deal('2024-05-01', 'buy', 1_000, 90_000, { name: 'Treasury 4.25% 2029' }), currency: 'USD' }, { ...deal('2025-06-02', 'sell', 1_000, 99_000, { name: 'Treasury 4.25% 2029' }), currency: 'USD' });
  expect(view()).toMatchObject({ summary: { disposals: 1 }, exempt: [] });
});

it.each([[false], [true]])('a short name on another row does not make a gilt taxed again (short one last: %s)', async (last) => {
  const [full, short] = [{ isin: GILT.isin, name: 'UK Treasury 4.25% 2027' }, { isin: GILT.isin, name: 'UK TREAS GILT XD' }];
  await deals(deal('2024-05-01', 'buy', 1_000, 90_000, last ? full : short), deal('2025-06-02', 'sell', 1_000, 99_000, last ? short : full));
  expect(view().summary).toMatchObject({ disposals: 0, gains: 0 });
});

it('a fuller name that says it is American does make one taxed, when no ISIN says otherwise', async () => {
  await deals(deal('2024-05-01', 'buy', 1_000, 90_000, { sedol: 'B0XMPL1', name: 'US Treasury 4.25% 2029' }), deal('2025-06-02', 'sell', 1_000, 99_000, { sedol: 'B0XMPL1', name: 'Treasury 4.25% 2029' }));
  expect(view().summary).toMatchObject({ disposals: 1, gains: 9_000 });
});

it.each<[string, Partial<Trade>]>([
  ['an index-linked one', { isin: 'GB00EXAMPLE4', name: 'TREASURY 1.125% INDEX-LKD 2037' }],
  ['one priced in dollars', { isin: 'GB00EXAMPLE4', name: 'Example Stock', priceCurrency: 'USD' }],
])('a kind of gilt you gave stands whatever else its name or price says: %s', async (_, share) => {
  await bothWays(share);
  await store.setInstruments([instrument({ id: 'mine', name: 'My gilt', isin: share.isin, type: 'gilt' }), instrument({ id: 'again', name: 'My gilt', isin: share.isin, type: 'bond' })], 'test');
  expect(view().summary).toMatchObject({ disposals: 0, gains: 0 });
});

it.each<[string, Partial<Trade>]>([
  ['another country’s code', { isin: 'IE00EXAMPLE5', name: 'Example Stock' }],
  ['a fund’s name', { isin: 'GB00EXAMPLE5', name: 'Example UK Gilt UCITS ETF' }],
  ['both', { isin: 'IE00EXAMPLE5', name: 'Example UK Gilt UCITS ETF' }],
])('the kind “gilt” is not believed against %s', async (_, share) => {
  await bothWays(share);
  await store.setInstruments([instrument({ id: 'found', name: share.name!, isin: share.isin, type: 'gilt' })], 'test');
  expect(view()).toMatchObject({ summary: { disposals: 1, gains: 9_000 }, exempt: [] });
});

it.each<[string, Partial<Trade>]>([
  ['with no code', { name: 'EXAMPLE STK 31' }],
  ['beside a ticker', { symbol: 'EXS1', name: 'EXAMPLE STK 31' }],
  ['beside an ISIN', { isin: 'GB00EXAMPLE6', name: 'EXAMPLE STK 31' }],
])('a gilt you gave is matched by its other names: %s', async (_, share) => {
  await bothWays(share);
  expect(view().summary.gains).toBe(9_000);
  await store.setInstruments([instrument({ id: 'mine', name: 'Example 2031 Stock', aliases: ['Example Stk 31'], type: 'gilt' })], 'test');
  expect(view().summary).toMatchObject({ disposals: 0, gains: 0 });
});

it('a gilt you gave is not another share that has its name and another code', async () => {
  await bothWays({ isin: 'GB00EXAMPLE6', name: 'EXAMPLE STK 31' });
  await store.setInstruments([instrument({ id: 'mine', name: 'Example Stk 31', isin: 'GB00EXAMPLE4', type: 'gilt' })], 'test');
  expect(view().summary.gains).toBe(9_000);
});

it.each(['fund', 'etf', 'investment_trust', 'share', 'money_market', 'crypto'] as const)('one you gave as %s is taxed, whatever its name', async (type) => {
  await bothWays(GILT);
  await store.setInstruments([instrument({ id: 'mine', name: GILT.name, isin: GILT.isin, type })], 'test');
  expect(view().summary).toMatchObject({ disposals: 1, gains: 9_000 });
});

it('a gilt sale that does not say how many units is listed, and is in no count or total', async () => {
  await bothWays(WIDGETS, 10_000, 18_000);
  const { units: _, ...trade } = deal('2025-06-02', 'sell', 1, 60_000, { ...GILT, fee: 10 }).trade!;
  await deals({ ...deal('2025-06-02', 'sell', 1, 60_000, GILT), trade });
  const v = view();
  expect(v).toMatchObject({ complete: true, problems: [], summary: { disposals: 1, grossProceeds: 18_000, gains: 8_000 }, reporting: { proceedsOverLimit: false } });
  expect(v.exempt).toEqual([{ key: GILT.isin, name: GILT.name, date: '2025-06-02', units: null, proceeds: 60_010 }]);
  expect(selfAssessment(store, '2025/26').mayNeedToFile.filter((m) => /proceeds/i.test(m.reason))).toEqual([]);
});

it('a purchase of a gilt with no units is nothing to check', async () => {
  await bothWays(WIDGETS, 10_000, 18_000);
  const { units: _, ...trade } = deal('2025-05-02', 'buy', 1, 5_000, GILT).trade!;
  await deals({ ...deal('2025-05-02', 'buy', 1, 5_000, GILT), trade });
  expect(view()).toMatchObject({ complete: true, problems: [] });
});

const byHand = (name: string, cost: { allowableCostGbp?: number }) => store.updateCgtAdjustments(() => [CgtAdjustmentSchema.parse({ id: 'cga_000000000001', kind: 'manual_disposal', instrumentKey: name, date: '2025-06-02', units: 1_000, proceedsGbp: 99_000, ...cost, createdAt: stamp, updatedAt: stamp })]);

it.each([[{ allowableCostGbp: 90_000 }], [{}]])('a gilt sale you gave yourself is not taxed (%j)', async (cost) => {
  await byHand('UK Treasury 4.25% 2027', cost);
  expect(view()).toMatchObject({ summary: { disposals: 0, grossProceeds: 0, gains: 0 }, exempt: [{ proceeds: 99_000, units: 1_000 }] });
});

it('a Treasury sale you gave yourself is taxed when nothing says it is the UK’s', async () => {
  await byHand('Treasury 4.25% 2029', { allowableCostGbp: 90_000 });
  expect(view()).toMatchObject({ summary: { disposals: 1, gains: 9_000 }, exempt: [] });
});

it('the kind you gave an instrument decides before its name does', async () => {
  const plain = { isin: 'GB00EXAMPLE6', name: 'Example 2031 Stock' };
  await bothWays(plain);
  expect(view().summary.gains).toBe(9_000);
  await store.setInstruments([instrument({ id: 'plain', name: plain.name, isin: plain.isin, type: 'gilt' })], 'test');
  expect(view().summary.gains).toBe(0);
  await store.setInstruments([instrument({ id: 'plain', name: plain.name, isin: plain.isin, type: 'bond' })], 'test');
  expect(view().summary.gains).toBe(9_000);
});
