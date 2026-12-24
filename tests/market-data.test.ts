// Public market data (src/server/feeds/market-data.ts): daily exchange rates and fund prices. Off unless
// turned on; every request carries a public code and nothing of the owner's; and what comes back is
// checked before it is recorded as research. A fake fetch answers: nothing leaves the test. Funds'
// codes are real ones, as public as the prices; every other name and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { fxBookOf } from '../src/server/analytics/fx';
import { BalanceEngine } from '../src/server/analytics/balances';
import { FRANKFURTER, MARKET_RULES, MarketDataService, publicCode, YAHOO, type MarketDataOptions } from '../src/server/feeds/market-data';
import { balanceId, holdingsId, transactionId } from '../src/server/ids';
import { setOwnerRate } from '../src/server/records';
import { Store } from '../src/server/store';
import { addDays, today } from '../src/shared/dates';
import type { MarketDataRefreshResponse, MarketDataStatus } from '../src/shared/feeds';
import { AccountSchema, HoldingsSnapshotSchema, InstrumentSchema, SettingsSchema, TransactionSchema, type Account, type Instrument, type Settings } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
/** A Wednesday, in the afternoon. */
const NOW = Date.parse('2026-06-17T15:00:00Z');
const TODAY = '2026-06-17';
const YESTERDAY = '2026-06-16';

/** Two public funds: one asked for by its ISIN, one by its ticker. */
const ISIN = 'IE00B3XXRP09';
const FUND = 'example-world';
const SHARE = 'example-share';

// ─── The owner, whose every detail must stay here ────────────────────────────────────────────────

const OWNER = {
  name: 'Jo Quillfeather',
  account: 'Quillfeather Family Nest Egg',
  last4: '7391',
  number: '40417391',
  payee: 'Quillfeather Dentistry',
  units: 1234.5678,
  balance: 98765.43,
  note: 'for the twins, ask Aunt Perpetua',
};
const account = (a: Partial<Account> = {}): Account => AccountSchema.parse({ id: 'nest-egg', name: OWNER.account, type: 'gia', last4: OWNER.last4, notes: OWNER.note, aliases: [`${OWNER.name} ${OWNER.number}`], createdAt: stamp, updatedAt: stamp, ...a });
const instrument = (i: Partial<Instrument> & { id: string }): Instrument => InstrumentSchema.parse({ name: i.id, aliases: [], createdAt: stamp, updatedAt: stamp, ...i });
const settings = (marketData?: Settings['marketData']): Settings => SettingsSchema.parse({ ...(marketData ? { marketData } : {}) });
const ALL_ON = { enabled: true, fx: { enabled: true }, prices: { enabled: true } };

interface Sent {
  url: string;
  init: RequestInit | undefined;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const seconds = (d: string) => Date.parse(`${d}T08:00:00Z`) / 1000;
const chart = (symbol: string, currency: string, points: [string, number | null][]) => json({ chart: { result: [{ meta: { currency, symbol, exchangeTimezoneName: 'Europe/London' }, timestamp: points.map(([d]) => seconds(d)), indicators: { quote: [{ close: points.map(([, p]) => p) }] } }], error: null } });

/** The providers, faked: rates near 0.75, the fund near £100, the share near £5 in pence. */
function fakeNet(answer: (url: URL) => Response | undefined = () => undefined) {
  const sent: Sent[] = [];
  const fetchFn = ((input: string, init?: RequestInit) => {
    sent.push({ url: input, init });
    const url = new URL(input);
    const own = answer(url);
    if (own) return Promise.resolve(own);
    if (url.host === 'api.frankfurter.dev') return Promise.resolve(json({ amount: 1, base: url.searchParams.get('base'), rates: { '2026-05-29': { GBP: 0.75 }, '2026-06-15': { GBP: 0.751 }, '2026-06-16': { GBP: 0.752 }, [TODAY]: { GBP: 0.753 } } }));
    if (url.pathname === '/v1/finance/search') return Promise.resolve(json({ quotes: [{ symbol: 'EXWD.DE', exchange: 'GER' }, { symbol: 'EXWD.L', exchange: 'LSE' }] }));
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1)!);
    return Promise.resolve(symbol === 'EXWD.L' ? chart(symbol, 'GBP', [['2026-05-29', 100.1500015258789], ['2026-06-15', null], [YESTERDAY, 101.75], [TODAY, 150]]) : chart(symbol, 'GBp', [['2026-06-15', 529.4000244140625], [YESTERDAY, 531]]));
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, sent };
}

describe('public market data', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-market-'));
    store = await Store.open(path.join(dir, 'data'), { watch: false });
    await store.setProfile({ ...store.profile, name: OWNER.name });
    await store.upsertAccount(account());
    await store.upsertAccount(account({ id: 'dollars', name: `${OWNER.name} dollar account`, type: 'current', currency: 'USD', last4: '8412', aliases: [] }));
    await store.setInstruments([instrument({ id: FUND, name: 'Example World Fund', isin: ISIN, notes: OWNER.note }), instrument({ id: SHARE, name: 'Example Share', ticker: 'EXSHl_EQ' }), instrument({ id: 'private-shares', name: `${OWNER.payee} Ltd shares`, ticker: OWNER.payee.slice(0, 20) })], 'instruments');
    await store.addBalances([{ id: balanceId('nest-egg', '2026-05-01', OWNER.balance, 'statement'), accountId: 'nest-egg', date: '2026-05-01', balance: OWNER.balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'balance');
    await store.addHoldings(
      [HoldingsSnapshotSchema.parse({ id: holdingsId('nest-egg', '2026-05-01', OWNER.balance), accountId: 'nest-egg', date: '2026-05-01', holdings: [{ name: 'Example World Fund', isin: ISIN, units: OWNER.units, value: 122_838.5, currency: 'GBP' }, { name: 'Example Share', ticker: 'EXSHl_EQ', units: 100, value: 520, currency: 'GBP' }], totalValue: OWNER.balance, source: {}, createdAt: stamp })],
      'holdings',
    );
    await store.addTransactions([TransactionSchema.parse({ id: transactionId('dollars', '2026-05-02', -45.67, OWNER.payee, 0), accountId: 'dollars', date: '2026-05-02', amount: -45.67, currency: 'USD', description: `${OWNER.payee} ${OWNER.number}`, source: {}, createdAt: stamp })], 'payment');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const turn = (m?: Settings['marketData']) => store.setSettings(settings(m));
  const service = (net = fakeNet(), o: Partial<MarketDataOptions> = {}) => new MarketDataService(store, { fetch: net.fetch, now: () => NOW, wait: () => Promise.resolve(), ...o });
  const research = (kind: 'fx.rates' | 'instrument.prices') => store.research.filter((r) => r.kind === kind);

  // ── Opting in ──
  it('is off to begin with, and asks for nothing unless the whole and the part are both on', async () => {
    expect(SettingsSchema.parse({}).marketData).toBeUndefined();
    const off: (Settings['marketData'] | undefined)[] = [undefined, {}, { enabled: true }, { enabled: false, fx: { enabled: true }, prices: { enabled: true } }, { fx: { enabled: true }, prices: { enabled: true } }, { enabled: true, fx: {}, prices: { enabled: false } }];
    for (const m of off) {
      await turn(m);
      const net = fakeNet();
      const s = service(net);
      await expect(s.refresh(), JSON.stringify(m)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/is off/) as string });
      // What it would ask can still be seen, and asking that sends nothing.
      const dry = await s.refresh({ dryRun: true });
      expect(dry.asked.map((a) => a.code)).toEqual(['USD', ISIN, 'EXSH']);
      expect(net.sent).toEqual([]);
      expect(s.status()).toMatchObject({ fx: { enabled: false }, prices: { enabled: false } });
    }
    expect(store.research).toEqual([]);
  });

  it('each part is its own: rates on asks for no price, and prices on for no rate', async () => {
    for (const [m, host, only] of [[{ enabled: true, fx: { enabled: true } }, 'api.frankfurter.dev', 'prices'], [{ enabled: true, prices: { enabled: true } }, 'query1.finance.yahoo.com', 'fx']] as const) {
      await turn(m);
      const net = fakeNet();
      await expect(service(net).refresh({ only })).rejects.toMatchObject({ status: 409 });
      expect(net.sent).toEqual([]);
      await service(net).refresh();
      expect([...new Set(net.sent.map((s) => new URL(s.url).host))]).toEqual([host]);
    }
  });

  it('turned off half way, it asks for nothing more', async () => {
    await turn(ALL_ON);
    const net = fakeNet();
    const s = service({ ...net, fetch: (async (url: string, init?: RequestInit) => {
      const res = await net.fetch(url, init);
      await turn(undefined);
      return res;
    }) as unknown as typeof fetch });
    await s.refresh();
    expect(net.sent).toHaveLength(1);
  });

  // ── The privacy spy ──
  it('every request carries a public code and nothing of the owner’s: not a name, number, balance, unit or note', async () => {
    await turn(ALL_ON);
    const net = fakeNet();
    const s = service(net);
    await s.refresh();
    await s.refresh({ since: '2026-06-01' });
    expect(net.sent.length).toBeGreaterThanOrEqual(5);
    const words = [OWNER.name, OWNER.account, OWNER.payee, OWNER.note, ...store.accounts.flatMap((a) => [a.id, a.name, ...a.aliases])].flatMap((x) => x.toLowerCase().split(/[^a-z0-9]+/)).filter((w) => w.length >= 4);
    const amounts = [OWNER.last4, '8412', OWNER.number, String(OWNER.units), String(OWNER.balance), String(Math.trunc(OWNER.balance)), String(Math.trunc(OWNER.units)), '122838', '45.67', '520'];
    const personal = [...new Set([...words.filter((w) => !['example', 'dollar', 'account', 'current'].includes(w)), ...amounts])];
    expect(personal).toEqual(expect.arrayContaining(['quillfeather', 'nest', 'perpetua', '7391', '40417391', '1234.5678', '98765.43']));
    for (const { url, init } of net.sent) {
      const headers = Object.fromEntries(new Headers(init?.headers));
      const all = decodeURIComponent(`${url} ${JSON.stringify(headers)} ${typeof init?.body === 'string' ? init.body : ''}`).toLowerCase();
      for (const p of personal) expect(all, `${p} in ${url}`).not.toContain(p);
      expect(init?.body, url).toBeUndefined();
      expect(headers).toEqual({ accept: 'application/json', 'user-agent': 'Mozilla/5.0' });
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
      // Nothing beyond these forms: a host, a public code, days, and fixed words.
      expect(url).toMatch(/^https:\/\/(?:api\.frankfurter\.dev\/v1\/\d{4}-\d\d-\d\d\.\.\d{4}-\d\d-\d\d\?base=[A-Z]{3}&symbols=GBP|query1\.finance\.yahoo\.com\/(?:v1\/finance\/search\?q=[A-Z]{2}[A-Z0-9]{9}\d&quotesCount=6&newsCount=0|v8\/finance\/chart\/[A-Z0-9.]{1,12}\?interval=1d&period1=\d+&period2=\d+))$/);
    }
    // The fund it has no public code for is never asked about, and said.
    expect(s.status().prices.withoutCode).toEqual([{ instrumentId: 'private-shares', name: `${OWNER.payee} Ltd shares` }]);
  });

  it('whatever is typed in a fund’s fields, only a code of the right shape can leave', () => {
    const personal = fc.constantFrom('Jo Quillfeather', '40417391', 'GB29 NWBK 6016 1331 9268 19', 'jo@example.com', 'QQ123456C', '7391', 'units 1234.5', 'a/../b?x=1', 'EXWD&key=1', `${ISIN} mine`, 'IE00B3XXRP08');
    fc.assert(
      fc.property(fc.oneof(personal, fc.string({ maxLength: 20 })), fc.oneof(personal, fc.string({ maxLength: 60 }), personal.map((p) => `Yahoo Finance: ${p}`), personal.map((p) => `LSE: ${p}`)), fc.constantFrom('GBP', 'USD', undefined), (ticker, listing, currency) => {
        const code = publicCode({ ticker, isin: ticker, currency }, listing);
        for (const v of [code?.isin, code?.ticker, code?.symbol]) {
          if (v === undefined) continue;
          expect(v).toMatch(/^[A-Z0-9]{1,12}(?:[.-][A-Z0-9]{1,4})?$/);
          expect(v).toMatch(/[A-Z]/);
          expect(v).not.toMatch(/^\d+$/);
        }
        if (['Jo Quillfeather', '40417391', 'jo@example.com', '7391', 'IE00B3XXRP08', 'EXWD&key=1'].includes(ticker)) expect([code?.isin, code?.ticker]).toEqual([undefined, undefined]);
      }),
      { numRuns: 1000 },
    );
    expect(publicCode({ isin: ISIN })).toEqual({ isin: ISIN });
    expect(publicCode({ ticker: 'VUSAl_EQ' })).toEqual({ ticker: 'VUSA', market: 'LSE' });
    expect(publicCode({ ticker: 'AAPL_US_EQ' })).toEqual({ ticker: 'AAPL', market: 'US' });
    expect(publicCode({}, 'LSE: SWDA, the accumulating class of ours')).toEqual({ symbol: 'SWDA.L' });
    expect(publicCode({}, 'Yahoo Finance: 0P0000SAVS.L')).toEqual({ symbol: '0P0000SAVS.L' });
  });

  it('a provider may ask only its own hosts, over https', async () => {
    await turn(ALL_ON);
    for (const url of ['https://example.com/x', 'http://api.frankfurter.dev/v1/x', `https://user:pass${'@'}api.frankfurter.dev/`]) {
      const net = fakeNet();
      const r = await service(net, { fx: { ...FRANKFURTER, daily: async (get) => (await get(url)) as never } }).refresh({ only: 'fx' });
      expect(r.failed[0]!.reason, url).toMatch(/may only ask/);
      expect(net.sent).toEqual([]);
    }
  });

  // ── Exchange rates ──
  it('records rates as fx.rates research, a month to a record, which the app’s figures then use', async () => {
    await turn({ enabled: true, fx: { enabled: true } });
    const r = await service().refresh();
    expect(r.asked).toEqual([{ source: 'fx', code: 'USD', provider: 'Frankfurter', from: addDays(TODAY, -90), to: TODAY }]);
    expect(r.written.map((w) => [w.source, w.code, w.month, w.points])).toEqual([['fx', 'USD', '2026-05', 1], ['fx', 'USD', '2026-06', 3]]);
    expect(research('fx.rates').map((x) => ({ subject: x.subject, asOf: x.asOf, data: x.data, setBy: x.provenance.setBy }))).toEqual([
      { subject: { topic: 'fx:USD' }, asOf: '2026-05-29', data: { base: 'USD', quote: 'GBP', points: [{ date: '2026-05-29', rate: 0.75 }] }, setBy: 'system' },
      { subject: { topic: 'fx:USD' }, asOf: TODAY, data: { base: 'USD', quote: 'GBP', points: [{ date: '2026-06-15', rate: 0.751 }, { date: '2026-06-16', rate: 0.752 }, { date: TODAY, rate: 0.753 }] }, setBy: 'system' },
    ]);
    expect(research('fx.rates')[0]!.sources[0]).toMatchObject({ publisher: expect.stringMatching(/European Central Bank/) as string, retrievedOn: TODAY });
    expect(fxBookOf(store).rateOn('USD', '2026-06-16')).toEqual({ rate: 0.752, source: 'dated', rateDate: '2026-06-16' });
    // Up to date: nothing more to ask today; and tomorrow, only from the last day on.
    const again = fakeNet();
    expect((await service(again).refresh()).asked).toEqual([]);
    expect(again.sent).toEqual([]);
    expect((await service(again, { now: () => NOW + 86_400_000 }).refresh({ dryRun: true, only: 'fx' })).asked[0]).toMatchObject({ from: '2026-06-18', to: '2026-06-18' });
  });

  it('refuses a rate that could not be, and one twice or half the last', async () => {
    await turn({ enabled: true, fx: { enabled: true, currencies: ['EUR'] } });
    const bad = fakeNet(() => json({ rates: { '2026-06-10': { GBP: 0.85 }, '2026-06-11': { GBP: 85 }, '2026-06-12': { GBP: 0 }, '2026-06-15': { GBP: -0.85 }, '2026-06-16': { GBP: 0.86 }, '2025-01-01': { GBP: 0.5 } } }));
    const r = await service(bad).refresh();
    expect(r.asked[0]!.code).toBe('EUR');
    expect(r.rejected.map((x) => [x.date, x.reason])).toEqual([['2026-06-11', '100 times the last rate known'], ['2026-06-12', 'not a rate there could be'], ['2026-06-15', 'not a rate there could be']]);
    expect(research('fx.rates').flatMap((x) => (x.kind === 'fx.rates' ? x.data.points : []))).toEqual([{ date: '2026-06-10', rate: 0.85 }, { date: '2026-06-16', rate: 0.86 }]);
  });

  it('a first rate that could not be is refused, so the right ones after it are not', async () => {
    await turn({ enabled: true, fx: { enabled: true, currencies: ['USD'] } });
    const rates = (r: Record<string, number>) => fakeNet(() => json({ rates: Object.fromEntries(Object.entries(r).map(([d, GBP]) => [d, { GBP }])) }));
    const bad = await service(rates({ '2026-06-15': 75, '2026-06-16': 75.1 })).refresh();
    expect(bad.written).toEqual([]);
    expect(bad.rejected.map((x) => x.reason)).toEqual(['100 times what it is worth, roughly', '100 times what it is worth, roughly']);
    expect((await service(rates({ '2026-06-15': 0.0075 })).refresh()).rejected[0]!.reason).toBe('1/100 of what it is worth, roughly');
    const right = await service(rates({ '2026-06-16': 0.74, '2026-06-17': 0.75 })).refresh();
    expect(right).toMatchObject({ rejected: [], written: [{ code: 'USD', points: 2 }] });
  });

  it('yours in Settings is what a first rate is checked against, and one with nothing to check it by is not taken', async () => {
    const net = () => fakeNet(() => json({ rates: { [TODAY]: { GBP: 0.2 } } }));
    const only = (currencies: string[], fx = {}) => store.setSettings({ ...settings({ enabled: true, fx: { enabled: true, currencies } }), fx });
    await only(['AED']);
    expect((await service(net()).refresh()).rejected).toEqual([{ source: 'fx', code: 'AED', reason: 'no earlier rate of it to check these against: put today’s in Settings first' }]);
    await only(['AED'], { AED: 0.05 });
    expect((await service(net()).refresh()).rejected[0]!.reason).toBe('4 times the last rate known');
    await only(['AED'], { AED: 0.21 });
    expect((await service(net()).refresh()).written).toMatchObject([{ code: 'AED', points: 1 }]);
  });

  // ── Fund prices ──
  it('records closing prices in pounds as instrument.prices, never today’s, which is not over', async () => {
    await turn({ enabled: true, prices: { enabled: true } });
    const net = fakeNet();
    const r = await service(net).refresh();
    expect(r).toMatchObject({ rejected: [], failed: [] });
    expect(r.written.map((w) => [w.code, w.month, w.points])).toEqual([[ISIN, '2026-05', 1], [ISIN, '2026-06', 1], ['EXSH', '2026-06', 2]]);
    const data = research('instrument.prices').map((x) => [x.subject.instrumentId, x.data]);
    expect(data).toEqual([
      [FUND, { currency: 'GBP', listing: 'Yahoo Finance: EXWD.L', points: [{ date: '2026-05-29', price: 100.15 }] }],
      [FUND, { currency: 'GBP', listing: 'Yahoo Finance: EXWD.L', points: [{ date: YESTERDAY, price: 101.75 }] }],
      // Quoted in pence, recorded in pounds.
      [SHARE, { currency: 'GBP', listing: 'Yahoo Finance: EXSH.L', points: [{ date: '2026-06-15', price: 5.294 }, { date: YESTERDAY, price: 5.31 }] }],
    ]);
    // Its symbol is known now: the ISIN is looked up once.
    const next = fakeNet();
    await service(next, { now: () => NOW + 2 * 86_400_000 }).refresh();
    expect(next.sent.some((s) => s.url.includes('/search'))).toBe(false);
    // And the account is worth what it holds at them, as an estimate.
    const e = new BalanceEngine(store).balanceOn('nest-egg', YESTERDAY)!;
    expect(e).toMatchObject({ estimated: true, estimatedFrom: '2026-05-01' });
    expect(e.value).toBeCloseTo(OWNER.balance + (OWNER.units * 101.75 - 122_838.5) + (531 - 520), 2);
  });

  it('pence taken for pounds, either way round, are caught before anything is written', async () => {
    await turn({ enabled: true, prices: { enabled: true } });
    // The fund's units were worth about £99.50 each, the share's £5.20: a hundredfold out each way.
    const net = fakeNet((u) => (u.pathname.endsWith('/EXWD.L') ? chart('EXWD.L', 'GBP', [['2026-06-15', 9950], [YESTERDAY, 9960]]) : u.pathname.endsWith('/EXSH.L') ? chart('EXSH.L', 'GBp', [['2026-06-15', 5.29], [YESTERDAY, 5.31]]) : undefined));
    const r = await service(net).refresh();
    expect(r.written).toEqual([]);
    expect(r.rejected).toHaveLength(4);
    for (const x of r.rejected) expect(x.reason).toMatch(/pence and pounds look mixed up/);
    expect(research('instrument.prices')).toEqual([]);
  });

  it('one bad day among good ones is left out alone, and ten times the last price is the limit', async () => {
    await turn({ enabled: true, prices: { enabled: true } });
    const days = (points: [string, number | null][]) => service(fakeNet((u) => (u.pathname.endsWith('/EXWD.L') ? chart('EXWD.L', 'GBP', points) : u.pathname.endsWith('/EXSH.L') ? chart('EXSH.L', 'GBp', []) : undefined))).refresh();
    const r = await days([['2026-06-09', 100], ['2026-06-10', 10_100], ['2026-06-11', 102], ['2026-06-12', 1021], ['2026-06-15', 10.19], [YESTERDAY, 103]]);
    expect(r.rejected.map((x) => x.date)).toEqual(['2026-06-10', '2026-06-12', '2026-06-15']);
    expect(research('instrument.prices').flatMap((x) => (x.kind === 'instrument.prices' ? x.data.points.map((p) => p.price) : []))).toEqual([100, 102, 103]);
  });

  it('a fund with no price known to check against, or quoted in another currency than its prices, is not taken on trust', async () => {
    await turn({ enabled: true, prices: { enabled: true } });
    await store.setInstruments([instrument({ id: 'never-held', name: 'Never Held Fund', isin: 'GB00B3X7QG63' })], 'instruments');
    const r = await service().refresh();
    expect(r.written).toEqual([]);
    expect(r.rejected[0]!.reason).toMatch(/no earlier price of it in GBP to check/);
    await store.setInstruments([instrument({ id: FUND, name: 'Example World Fund', isin: ISIN })], 'instruments');
    await service().refresh();
    const dollars = await service(fakeNet((u) => (u.pathname.includes('/chart/') ? chart('EXWD.L', 'USD', [['2026-06-18', 135]]) : undefined)), { now: () => NOW + 3 * 86_400_000 }).refresh();
    expect(dollars.rejected[0]!.reason).toBe('quoted in USD, where the prices recorded are in GBP');
  });

  it('a provider that answers wrongly, or tells it to stop, is said, and changes nothing', async () => {
    await turn(ALL_ON);
    const cases: [string, (u: URL) => Response | undefined, RegExp][] = [
      ['not what it documents', () => json({ hello: 1 }), /something other than what it documents|has no|has nothing/],
      ['not JSON', () => new Response('<html>'), /not JSON/],
      ['unknown', () => json({}, 404), /does not know it/],
      ['another fund', (u) => (u.pathname.includes('/chart/') ? chart('OTHER.L', 'GBP', [[YESTERDAY, 100]]) : undefined), /answered for OTHER\.L, not/],
      ['no currency', (u) => (u.pathname.includes('/chart/') ? chart(decodeURIComponent(u.pathname.split('/').at(-1)!), 'pounds', [[YESTERDAY, 100]]) : undefined), /no currency known here/],
    ];
    for (const [what, answer, says] of cases) {
      const r = await service(fakeNet(answer)).refresh({ only: 'prices' });
      expect(r.failed.length, what).toBeGreaterThan(0);
      expect(r.failed.map((f) => f.reason).join(), what).toMatch(says);
      expect(r.written, what).toEqual([]);
    }
    const stop = fakeNet(() => json({}, 429));
    const r = await service(stop).refresh({ only: 'prices' });
    expect(stop.sent).toHaveLength(1);
    expect(r.failed[0]!.reason).toMatch(/too many requests/);
    expect(store.research).toEqual([]);
  });

  it('spaces its requests, and one refresh runs at a time', async () => {
    await turn(ALL_ON);
    const waits: number[] = [];
    const s = service(fakeNet(), { wait: (ms) => (waits.push(ms), Promise.resolve()) });
    const first = s.refresh();
    await expect(s.refresh()).rejects.toMatchObject({ status: 409 });
    const r = await first;
    expect(waits).toEqual(Array.from({ length: 3 }, () => MARKET_RULES.gapMs));
    expect(s.status().lastRun).toMatchObject({ written: r.written.length, problems: 0 });
  });

  it('nothing is asked for a weekend alone', async () => {
    await turn(ALL_ON);
    // Fetched on a Saturday, up to the Friday; asked again on the Sunday there is only Saturday to give.
    const saturday = Date.parse('2026-06-20T12:00:00Z');
    const friday = fakeNet((u) => (u.pathname.includes('/chart/') ? chart(decodeURIComponent(u.pathname.split('/').at(-1)!), 'GBp', [['2026-06-19', u.pathname.includes('EXWD') ? 10_100 : 530]]) : undefined));
    await service(friday, { now: () => saturday }).refresh({ only: 'prices' });
    expect((await service(fakeNet(), { now: () => saturday + 86_400_000 }).refresh({ dryRun: true, only: 'prices' })).asked).toEqual([]);
  });

  it('an owner-entered rate for a recent day never makes the feed skip earlier weekdays or reject valid published rates', async () => {
    await store.setSettings(SettingsSchema.parse({ marketData: { enabled: true, fx: { enabled: true } } }));
    // Owner enters a recent rate (and even an inverted mistyped rate) before the feed has fetched earlier days.
    await setOwnerRate(store, { currency: 'USD', date: '2026-06-15', rate: 1.6 });
    const asked: string[] = [];
    const net = fakeNet((u) => {
      asked.push(u.pathname);
      return json({ amount: 1, base: 'USD', rates: { '2026-06-12': { GBP: 0.75 }, '2026-06-15': { GBP: 0.75 }, '2026-06-16': { GBP: 0.76 }, '2026-06-17': { GBP: 0.75 } } });
    });
    const res = await service(net).refresh({ only: 'fx' });
    expect(res.rejected).toEqual([]);
    expect(asked.some((p) => p.includes('2026-03-19..2026-06-17'))).toBe(true);
    const book = fxBookOf(store);
    // Earlier weekday was fetched and dated; owner's rate still wins on 2026-06-15; later day was not rejected by the mistyped jump.
    expect(book.rateOn('USD', '2026-06-12')).toEqual({ rate: 0.75, source: 'dated', rateDate: '2026-06-12' });
    expect(book.rateOn('USD', '2026-06-15')).toEqual({ rate: 1.6, source: 'dated', rateDate: '2026-06-15' });
    expect(book.rateOn('USD', '2026-06-17')).toEqual({ rate: 0.75, source: 'dated', rateDate: '2026-06-17' });
  });
});

describe('through the API', () => {
  let dir: string;
  let app: App;
  let sent: string[];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-market-api-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    sent = [];
    app = await createApp(config, { version: 'test', env: {}, inbox: false, marketDataFetch: ((url: string) => (sent.push(url), Promise.resolve(json({ rates: { [today()]: { GBP: 0.8 } } })))) as unknown as typeof fetch });
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = (method: string, url: string, body?: unknown) => app.app.request(url, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it('says it is off, refuses to fetch, and fetches once Settings turns it on', async () => {
    expect((await (await call('GET', '/api/feeds/market-data')).json()) as MarketDataStatus).toMatchObject({ enabled: false, fx: { enabled: false, provider: 'Frankfurter' }, prices: { enabled: false, provider: 'Yahoo Finance' } });
    const refused = await call('POST', '/api/feeds/market-data/refresh');
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(/is off\. Turn it on in Settings/);
    expect((await call('POST', '/api/feeds/market-data/refresh', { dryRun: true })).status).toBe(200);
    expect((await call('POST', '/api/feeds/market-data/refresh', { only: 'everything' })).status).toBe(400);
    expect((await call('POST', '/api/feeds/market-data/refresh', { since: '2999-01-01' })).status).toBe(400);
    expect(sent).toEqual([]);

    const now = (await (await call('GET', '/api/settings')).json()) as Settings;
    expect((await call('PUT', '/api/settings', { ...now, marketData: { enabled: true, fx: { enabled: true, currencies: ['GBP'] } } })).status).toBe(400);
    expect((await call('PUT', '/api/settings', { ...now, marketData: { enabled: true, fx: { enabled: true, currencies: ['USD'] } } })).status).toBe(200);
    const r = (await (await call('POST', '/api/feeds/market-data/refresh')).json()) as MarketDataRefreshResponse;
    expect(r.written).toMatchObject([{ source: 'fx', code: 'USD', points: 1 }]);
    expect(sent).toHaveLength(1);
    expect(((await (await call('GET', '/api/feeds/market-data')).json()) as MarketDataStatus).fx.series).toEqual([{ currency: 'USD', latest: today() }]);
    // Settings saved without it is off again: a page that does not know of it never leaves it on by mistake.
    await call('PUT', '/api/settings', now);
    expect((await call('POST', '/api/feeds/market-data/refresh')).status).toBe(409);
  });
});

it('the providers answer in the forms they document', async () => {
  const get = (body: unknown) => () => Promise.resolve(body);
  expect(await FRANKFURTER.daily(get({ amount: 1, base: 'USD', start_date: '2025-12-31', end_date: '2026-01-02', rates: { '2025-12-31': { GBP: 0.74264 }, '2026-01-02': { GBP: 0.74388 } } }), { currency: 'USD', from: '2026-01-01', to: '2026-01-02' })).toEqual({ source: 'https://api.frankfurter.dev/v1/2026-01-01..2026-01-02?base=USD&symbols=GBP', points: [{ date: '2025-12-31', rate: 0.74264 }, { date: '2026-01-02', rate: 0.74388 }] });
  expect(YAHOO.takes({ isin: ISIN })).toBe(true);
  expect(YAHOO.takes({ ticker: 'EXSH' })).toBe(false);
});
