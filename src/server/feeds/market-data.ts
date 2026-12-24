// Public market data: daily exchange rates, and daily prices of the funds and shares you hold, fetched
// only when you ask and only once you have turned them on (settings.marketData; CLAUDE.md, "Privacy",
// approved 2026-12-23). They become research records (`fx.rates`, `instrument.prices`) through the same
// checked path as any other (records.ts), and the app runs the same without them.
//
// What a request says of you:
// - Nothing but a public code: a currency's three letters, or a fund's ISIN or ticker, with the days asked
//   for. A code is taken from the record of the fund alone (`instruments.json`) and must be of the right
//   shape (`publicCode`): a name, a note or a number typed there by mistake is not sent.
// - Every request goes out through one function (`ask`), which looks at the settings again first, takes
//   only the providers' own addresses, and sends no body, cookie or key.
// - What you hold is read here, never sent: a price is compared with the last one known, so that pence
//   taken for pounds are caught before they value anything.
//
// The providers are behind an interface each (`FxProvider`, `PriceProvider`), so another can stand in.

import { z } from 'zod';
import { addDays, diffDays, isISODate, maxDate, today, type ISODate } from '../../shared/dates';
import { exchangeTicker, type MarketDataAsk, type MarketDataRefreshResponse, type MarketDataStatus } from '../../shared/feeds';
import { isIsin } from '../../shared/isin';
import type { Instrument, Research } from '../../shared/schema';
import { FxBook, fxBookOf } from '../analytics/fx';
import { matchInstrument } from '../analytics/research';
import { nowISO } from '../fsutil';
import { applyRecords, researchIdOf, type RecordInput } from '../records';
import { StoreError, type Store } from '../store';
import { FeedError } from './driver';

/** The rules, named. */
export const MARKET_RULES = {
  /** How far back a series with nothing recorded is asked for, and the most days asked for at once. */
  firstDays: 90,
  maxDays: 1000,
  /** Between two requests to one provider. */
  gapMs: 1_000,
  timeoutMs: 15_000,
  /** A price more than this many times the last one known, or less than one part in it, is not believed: a hundredfold is pence taken for pounds. */
  priceJump: 10,
  /** The same for an exchange rate, which never moves so far; and the bounds of any rate there is, in pounds. */
  rateJump: 2,
  leastRate: 0.000001,
  mostRate: 100,
} as const;

/**
 * About what a unit of each currency the European Central Bank quotes is worth in pounds, late in 2026. Only to
 * tell a rate that could be from one that could not (pence for pounds, the wrong currency), for a currency with
 * no rate recorded and none in Settings: no figure is ever worked out from these.
 */
export const ROUGH_RATES: Readonly<Record<string, number>> = {
  AUD: 0.5, BRL: 0.14, CAD: 0.54, CHF: 0.93, CNY: 0.105, CZK: 0.035, DKK: 0.116, EUR: 0.87, HKD: 0.096, HUF: 0.0022, IDR: 0.000045, ILS: 0.22, INR: 0.0085, ISK: 0.006, JPY: 0.0049,
  KRW: 0.00052, MXN: 0.041, MYR: 0.18, NOK: 0.075, NZD: 0.43, PHP: 0.013, PLN: 0.2, RON: 0.17, SEK: 0.079, SGD: 0.58, THB: 0.023, TRY: 0.018, USD: 0.75, ZAR: 0.043,
};

type Source = 'fx' | 'prices';

// ─── Providers ───────────────────────────────────────────────────────────────────────────────────

/** Asks a provider's own address for JSON. The only way out there is. */
export type PublicGet = (url: string) => Promise<unknown>;

export interface FxProvider {
  readonly name: string;
  readonly publisher: string;
  /** The hosts it asks, and no other. */
  readonly hosts: readonly string[];
  /** Pounds for one unit of a currency, day by day. `source`: the page that gave them. */
  daily(get: PublicGet, q: { currency: string; from: ISODate; to: ISODate }): Promise<{ points: { date: string; rate: number }[]; source: string }>;
}

/** What a fund or share is asked for by: public codes alone. */
export interface PublicCode {
  isin?: string;
  ticker?: string;
  /** Where the ticker is traded, when its code says. */
  market?: 'US' | 'LSE';
  /** The provider's own symbol, from the last prices recorded. */
  symbol?: string;
}

export interface PriceProvider {
  readonly name: string;
  readonly publisher: string;
  readonly hosts: readonly string[];
  /** Whether it can look this up at all. */
  takes(code: PublicCode): boolean;
  /** Closing prices, in a currency's main unit. `listing`: where they are quoted, as it is recorded. */
  daily(get: PublicGet, q: { code: PublicCode; from: ISODate; to: ISODate }): Promise<{ currency: string; listing: string; points: { date: string; price: number }[]; source: string }>;
}

const Series = z.object({ rates: z.record(z.string(), z.record(z.string(), z.number())) });

/** The European Central Bank's daily reference rates, through Frankfurter (https://frankfurter.dev): no key. */
export const FRANKFURTER: FxProvider = {
  name: 'Frankfurter',
  publisher: 'European Central Bank reference rates, through Frankfurter',
  hosts: ['api.frankfurter.dev'],
  async daily(get, { currency, from, to }) {
    const source = `https://api.frankfurter.dev/v1/${from}..${to}?base=${currency}&symbols=GBP`;
    const { rates } = Series.parse(await get(source));
    return { source, points: Object.entries(rates).flatMap(([date, r]) => (r.GBP === undefined ? [] : [{ date, rate: r.GBP }])) };
  },
};

const Found = z.object({ quotes: z.array(z.looseObject({ symbol: z.string(), exchange: z.string().optional() })).default([]) });
const Chart = z.object({
  chart: z.object({
    result: z
      .array(
        z.object({
          meta: z.looseObject({ currency: z.string(), symbol: z.string(), exchangeTimezoneName: z.string().optional() }),
          timestamp: z.array(z.number()).default([]),
          indicators: z.object({ quote: z.array(z.object({ close: z.array(z.number().nullable()).optional() })) }),
        }),
      )
      .nullable(),
  }),
});
/** Prices quoted in a hundredth of their currency: London's in pence, Johannesburg's in cents, Tel Aviv's in agorot. */
const HUNDREDTHS: Record<string, string> = { GBp: 'GBP', GBX: 'GBP', ZAc: 'ZAR', ZAC: 'ZAR', ILA: 'ILS' };
const SYMBOL = /^[A-Z0-9]{1,10}(?:[.-][A-Z0-9]{1,4})?$/;

/** Yahoo Finance's daily chart: no key, and no promise it stays. By ISIN (looked up once, for its symbol) or ticker. */
export const YAHOO: PriceProvider = {
  name: 'Yahoo Finance',
  publisher: 'Yahoo Finance',
  hosts: ['query1.finance.yahoo.com'],
  takes: (code) => Boolean(code.symbol ?? code.isin ?? (code.ticker && code.market)),
  async daily(get, { code, from, to }) {
    let symbol = code.symbol;
    if (!symbol && code.isin) {
      const { quotes } = Found.parse(await get(`https://query1.finance.yahoo.com/v1/finance/search?q=${code.isin}&quotesCount=6&newsCount=0`));
      // Quoted in London first: that is where a UK platform deals, and in pounds or pence.
      const fits = quotes.filter((q) => SYMBOL.test(q.symbol));
      symbol = (fits.find((q) => q.symbol.endsWith('.L')) ?? fits[0])?.symbol;
      if (!symbol) throw new FeedError(`Yahoo Finance has nothing under ${code.isin}.`, 404);
    }
    symbol ??= code.market === 'LSE' ? `${code.ticker}.L` : code.ticker!;
    const second = (d: ISODate) => Date.parse(`${d}T00:00:00Z`) / 1000;
    const source = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&period1=${second(from)}&period2=${second(addDays(to, 1))}`;
    const r = Chart.parse(await get(source)).chart.result?.[0];
    if (!r) throw new FeedError(`Yahoo Finance has no prices for ${symbol}.`, 404);
    if (r.meta.symbol !== symbol) throw new FeedError(`Yahoo Finance answered for ${r.meta.symbol}, not ${symbol}.`);
    const main = HUNDREDTHS[r.meta.currency];
    const currency = main ?? r.meta.currency;
    if (!/^[A-Z]{3}$/.test(currency)) throw new FeedError(`Yahoo Finance gives ${symbol} in "${r.meta.currency}", which is no currency known here.`);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: r.meta.exchangeTimezoneName ?? 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
    const close = r.indicators.quote[0]?.close ?? [];
    const points = r.timestamp.flatMap((t, i) => {
      const c = close[i];
      // Given to about 7 figures, with a tail of noise: 106.1500015258789 is 106.15.
      return typeof c === 'number' && c > 0 ? [{ date: day.format(new Date(t * 1000)), price: Number((Number(c.toPrecision(7)) / (main ? 100 : 1)).toPrecision(10)) }] : [];
    });
    return { currency, listing: `Yahoo Finance: ${symbol}`, points, source };
  },
};

// ─── What may be sent ────────────────────────────────────────────────────────────────────────────

/** A ticker is short, has a letter, and is no run of digits: nothing that could be a name, a note or an account's number. */
const tickerOf = (s: string): string | undefined => (/^[A-Z0-9]{1,6}$/.test(s) && /[A-Z]/.test(s) && !/\d{4}/.test(s) ? s : undefined);

/**
 * The public codes an instrument can be asked for by, or none. Only its own ISIN (its check digit right),
 * its ticker, and the listing of prices recorded before, and each only when it is of that shape: whatever
 * else is written in those fields stays here.
 */
export function publicCode(instrument: Pick<Instrument, 'isin' | 'ticker' | 'currency'>, listing?: string): PublicCode | undefined {
  const code: PublicCode = {};
  if (instrument.isin && isIsin(instrument.isin)) code.isin = instrument.isin;
  const own = /^Yahoo Finance: ([A-Z0-9]{1,10}(?:[.-][A-Z0-9]{1,4})?)$/.exec(listing ?? '')?.[1];
  const london = tickerOf(/^(?:LSE|LON)\s?:\s?([A-Z0-9]{1,6})(?=$|[^A-Z0-9])/.exec(listing ?? '')?.[1] ?? '');
  if (own && /[A-Z]/.test(own)) code.symbol = own;
  else if (london) code.symbol = `${london}.L`;
  const given = exchangeTicker(instrument.ticker ?? '');
  const ticker = tickerOf(given.ticker);
  if (ticker && given.market !== 'other') {
    code.ticker = ticker;
    const market = given.market ?? (instrument.currency === 'GBP' ? 'LSE' : instrument.currency === 'USD' ? 'US' : undefined);
    if (market) code.market = market;
  }
  return Object.keys(code).length ? code : undefined;
}

const wordOf = (c: PublicCode): string => c.isin ?? c.symbol ?? c.ticker ?? '';

// ─── The service ─────────────────────────────────────────────────────────────────────────────────

export interface MarketDataOptions {
  /** Tests stand in for the network with this. */
  fetch?: typeof fetch;
  fx?: FxProvider;
  prices?: PriceProvider;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  /** Runs the writing as the app (the audit log names it). */
  asActor?: <T>(fn: () => Promise<T>) => Promise<T>;
}

type PricesResearch = Extract<Research, { kind: 'instrument.prices' }>;

interface Planned extends MarketDataAsk {
  instrument?: Instrument;
  public?: PublicCode;
}

export class MarketDataService {
  private readonly fx: FxProvider;
  private readonly prices: PriceProvider;
  private readonly doFetch: typeof fetch;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private running = false;
  private lastAsked = 0;
  private lastRun: MarketDataStatus['lastRun'];

  constructor(
    private readonly store: Store,
    private readonly opts: MarketDataOptions = {},
  ) {
    this.fx = opts.fx ?? FRANKFURTER;
    this.prices = opts.prices ?? YAHOO;
    this.doFetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.wait = opts.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Turned on, the whole of it and this part: anything but a plain yes to both is no. */
  private on(source: Source): boolean {
    const m = this.store.settings.marketData;
    return m?.enabled === true && m[source]?.enabled === true;
  }

  private get today(): ISODate {
    return today(new Date(this.now()));
  }

  /** The currencies to ask rates for: those chosen in Settings, else those your accounts and your funds' prices are in. */
  private currencies(): string[] {
    const chosen = this.store.settings.marketData?.fx?.currencies;
    const used = chosen ?? [...this.store.accounts.filter((a) => a.status === 'open').map((a) => a.currency), ...this.store.instruments.flatMap((i) => i.currency ?? []), ...this.priceRecords().map((r) => r.data.currency)];
    return [...new Set(used)].filter((c) => /^[A-Z]{3}$/.test(c) && c !== 'GBP' && c !== 'GBX').sort();
  }

  private priceRecords(instrumentId?: string): PricesResearch[] {
    return this.store.research.filter((r): r is PricesResearch => r.kind === 'instrument.prices' && (instrumentId === undefined || r.subject.instrumentId === instrumentId));
  }

  private code(i: Instrument): PublicCode | undefined {
    const listing = this.priceRecords(i.id)
      .filter((r) => r.data.listing)
      .sort((a, b) => a.asOf.localeCompare(b.asOf) || a.createdAt.localeCompare(b.createdAt))
      .at(-1)?.data.listing;
    const code = publicCode(i, listing);
    return code && this.prices.takes(code) ? code : undefined;
  }

  private latestPrice(id: string): ISODate | undefined {
    return maxDate(...this.priceRecords(id).flatMap((r) => r.data.points.map((p) => p.date)));
  }

  status(): MarketDataStatus {
    const book = fxBookOf(this.store);
    const m = this.store.settings.marketData;
    const instruments = this.store.instruments.map((i) => ({ i, code: this.code(i) }));
    return {
      enabled: m?.enabled === true,
      fx: { enabled: this.on('fx'), provider: this.fx.name, series: this.currencies().map((currency) => ({ currency, latest: book.span(currency)?.to ?? null })) },
      prices: {
        enabled: this.on('prices'),
        provider: this.prices.name,
        series: instruments.flatMap(({ i, code }) => (code ? [{ instrumentId: i.id, name: i.name, code: wordOf(code), latest: this.latestPrice(i.id) ?? null }] : [])),
        withoutCode: instruments.flatMap(({ i, code }) => (code ? [] : [{ instrumentId: i.id, name: i.name }])),
      },
      ...(this.lastRun ? { lastRun: this.lastRun } : {}),
    };
  }

  /** Published rates from feeds/agents only, excluding owner-typed overrides so a recent or mistyped owner rate never skips or poisons feed fetches. */
  private feedFxBook(): FxBook {
    return new FxBook({ settings: this.store.settings, research: this.store.research.filter((r) => r.kind === 'fx.rates' && r.provenance.setBy !== 'owner') });
  }

  /** What there is to ask for, by source: nothing for a series that is up to date. */
  private plan(source: Source, since: ISODate | undefined): Planned[] {
    // A day's rate is published that afternoon; a price is only its close once the day is over.
    const to = source === 'fx' ? this.today : addDays(this.today, -1);
    const from = (latest: ISODate | undefined) => maxDate(since ?? (latest ? addDays(latest, 1) : addDays(to, -MARKET_RULES.firstDays)), addDays(to, -MARKET_RULES.maxDays))!;
    const feedBook = source === 'fx' ? this.feedFxBook() : undefined;
    const list: Planned[] =
      source === 'fx'
        ? this.currencies().map((code) => ({ source, code, provider: this.fx.name, from: from(feedBook!.span(code)?.to), to }))
        : this.store.instruments.flatMap((instrument) => {
            const code = this.code(instrument);
            return code ? [{ source, code: wordOf(code), provider: this.prices.name, from: from(this.latestPrice(instrument.id)), to, instrumentId: instrument.id, instrument, public: code }] : [];
          });
    // Nothing is published at a weekend, so a stretch of nothing else has nothing to give.
    const weekday = (a: Planned) => Array.from({ length: Math.min(7, diffDays(a.from, a.to) + 1) }, (_, i) => new Date(`${addDays(a.from, i)}T12:00:00Z`).getUTCDay()).some((d) => d !== 0 && d !== 6);
    return list.filter((a) => a.from <= a.to && weekday(a));
  }

  /**
   * One request, and the only place one is made: the settings are looked at again first, so turning it off
   * stops a refresh half way. It takes the provider's own hosts over https, and sends no body and nothing
   * of the browser's or yours.
   */
  private async ask(source: Source, provider: FxProvider | PriceProvider, url: string): Promise<unknown> {
    if (!this.on(source)) throw new StoreError('Public market data was turned off, so nothing more was asked for.', 409);
    const to = new URL(url);
    if (to.protocol !== 'https:' || !provider.hosts.includes(to.host) || to.username || to.password) throw new Error(`${provider.name} may only ask ${provider.hosts.join(', ')}.`);
    const early = this.lastAsked + MARKET_RULES.gapMs - this.now();
    if (early > 0) await this.wait(early);
    this.lastAsked = this.now();
    let res: Response;
    try {
      res = await this.doFetch(to.href, { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' }, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(MARKET_RULES.timeoutMs) });
    } catch (err) {
      throw new FeedError((err as Error).name === 'TimeoutError' ? `${provider.name} did not answer within ${MARKET_RULES.timeoutMs / 1000}s.` : `Could not reach ${provider.name}.`);
    }
    if (!res.ok) throw new FeedError(res.status === 404 ? `${provider.name} does not know it.` : res.status === 429 ? `${provider.name} says too many requests: try again later.` : `${provider.name} answered ${res.status}.`, res.status);
    try {
      return await res.json();
    } catch {
      throw new FeedError(`${provider.name} answered with something that is not JSON.`);
    }
  }

  /** Fetch what is new and record it as research. `dryRun`: only say what would be asked. */
  async refresh(opts: { dryRun?: boolean | undefined; only?: Source | undefined; since?: ISODate | undefined } = {}): Promise<MarketDataRefreshResponse> {
    const sources: Source[] = opts.only ? [opts.only] : ['fx', 'prices'];
    const out: MarketDataRefreshResponse = { dryRun: Boolean(opts.dryRun), asked: [], written: [], known: 0, rejected: [], failed: [] };
    const askOf = ({ instrument: _i, public: _p, ...a }: Planned): MarketDataAsk => a;
    if (opts.dryRun) {
      out.asked = sources.flatMap((s) => this.plan(s, opts.since)).map(askOf);
      return out;
    }
    const on = sources.filter((s) => this.on(s));
    if (!on.length) throw new StoreError('Public market data is off. Turn it on in Settings first (marketData.enabled, and its exchange rates or fund prices): until then nothing is asked for.', 409);
    if (this.running) throw new StoreError('Market data is being fetched already.', 409);
    this.running = true;
    try {
      // Rates first: a price in another currency is checked at them.
      for (const source of on) {
        let refused = false;
        for (const a of this.plan(source, opts.since)) {
          if (refused || !this.on(source)) break;
          out.asked.push(askOf(a));
          try {
            await (source === 'fx' ? this.fetchRates(a, out) : this.fetchPrices(a, out));
          } catch (err) {
            if (!this.on(source)) break;
            out.failed.push({ source, code: a.code, reason: err instanceof z.ZodError ? `${a.provider} answered with something other than what it documents.` : (err as Error).message });
            // Told to stop asking, it is asked no more this time.
            refused = err instanceof FeedError && err.status === 429;
          }
        }
      }
    } finally {
      this.running = false;
      this.lastRun = { at: nowISO(new Date(this.now())), written: out.written.length, problems: out.rejected.length + out.failed.length };
    }
    return out;
  }

  private async fetchRates(a: Planned, out: MarketDataRefreshResponse): Promise<void> {
    const got = await this.fx.daily((url) => this.ask('fx', this.fx, url), { currency: a.code, from: a.from, to: a.to });
    const known = new Set(this.store.research.flatMap((r) => (r.kind === 'fx.rates' && r.data.base === a.code && r.provenance.setBy !== 'owner' ? r.data.points.map((p) => p.date) : [])));
    const book = this.feedFxBook();
    const before = book.span(a.code) ? book.rateOn(a.code, a.from) : null;
    // The first of a currency has none before it to be checked with: yours in Settings, else about what it is worth.
    const rough = before || this.store.settings.fx[a.code] !== undefined ? undefined : ROUGH_RATES[a.code];
    let last = before?.rate ?? this.store.settings.fx[a.code] ?? rough;
    const given = inOrder(got.points, a);
    if (given.length && last === undefined) return void out.rejected.push({ source: 'fx', code: a.code, reason: 'no earlier rate of it to check these against: put today’s in Settings first' });
    const points: { date: string; rate: number }[] = [];
    for (const p of given) {
      if (known.has(p.date)) {
        out.known++;
        continue;
      }
      const why = !(p.rate >= MARKET_RULES.leastRate && p.rate <= MARKET_RULES.mostRate) ? 'not a rate there could be' : jumps(p.rate / last!, MARKET_RULES.rateJump) ? `${times(p.rate / last!)} ${points.length || !rough ? 'the last rate known' : 'what it is worth, roughly'}` : undefined;
      if (why) {
        out.rejected.push({ source: 'fx', code: a.code, date: p.date, reason: why });
        continue;
      }
      last = p.rate;
      points.push(p);
    }
    await this.write(a, points, out, (month) => ({
      type: 'research',
      record: { kind: 'fx.rates', subject: { topic: `fx:${a.code}` }, asOf: month.at(-1)!.date, data: { base: a.code, quote: 'GBP', points: month }, sources: [{ title: `Daily exchange rates of ${a.code} in pounds`, url: got.source, publisher: this.fx.publisher.slice(0, 120), retrievedOn: this.today }], confidence: 'high' },
    }));
  }

  private async fetchPrices(a: Planned, out: MarketDataRefreshResponse): Promise<void> {
    const instrument = a.instrument!;
    const got = await this.prices.daily((url) => this.ask('prices', this.prices, url), { code: a.public!, from: a.from, to: a.to });
    const reject = (reason: string, date?: string) => out.rejected.push({ source: 'prices', code: a.code, ...(date ? { date } : {}), reason });
    const recorded = this.priceRecords(instrument.id);
    const known = new Map(recorded.flatMap((r) => r.data.points.map((p) => [p.date, r.data.currency] as const)));
    // Prices in pounds stand alone where there are any (analytics/prices.ts): others beside them would never be used.
    const own = recorded.at(-1)?.data.currency;
    if (own && own !== got.currency) return void reject(`quoted in ${got.currency}, where the prices recorded are in ${own}`);
    const points = inOrder(got.points, a);
    const last = this.lastKnown(instrument, got.currency);
    // Nothing to tell pence from pounds by: a price that cannot be checked is not taken on trust.
    if (points.length && last === undefined) return void reject(`no earlier price of it in ${got.currency} to check these against: import a statement that shows its units and value first`);
    let before = last;
    const kept: { date: string; price: number }[] = [];
    for (const p of points) {
      if (known.has(p.date)) {
        out.known++;
        continue;
      }
      if (!Number.isFinite(p.price) || p.price <= 0) {
        reject('not a price', p.date);
        continue;
      }
      const ratio = p.price / before!;
      if (jumps(ratio, MARKET_RULES.priceJump)) {
        reject(`${times(ratio)} the last price known${Math.abs(Math.log10(ratio)) > 1.7 && Math.abs(Math.log10(ratio)) < 2.3 ? ': pence and pounds look mixed up' : ''}`, p.date);
        continue;
      }
      before = p.price;
      kept.push(p);
    }
    await this.write(a, kept, out, (month) => ({
      type: 'research',
      record: { kind: 'instrument.prices', subject: { instrumentId: instrument.id }, asOf: month.at(-1)!.date, data: { currency: got.currency, listing: got.listing.slice(0, 200), points: month }, sources: [{ title: `Daily closing prices, ${got.listing}`.slice(0, 300), url: got.source, publisher: this.prices.publisher.slice(0, 120), retrievedOn: this.today }], confidence: 'medium' },
    }));
  }

  /**
   * The newest price of a fund known here, in a currency: the last one published, or what a unit of it
   * was worth in your holdings (the value over the units, which no unit of price can mistake).
   */
  private lastKnown(instrument: Instrument, currency: string): number | undefined {
    const book = fxBookOf(this.store);
    const into = (price: number, from: string, date: ISODate): number | undefined => {
      if (from === currency) return price;
      const [a, b] = [book.rateOn(from, date), book.rateOn(currency, date)];
      return a && b ? (price * a.rate) / b.rate : undefined;
    };
    const seen: { date: ISODate; price: number }[] = [];
    for (const r of this.priceRecords(instrument.id)) {
      const p = r.data.points.reduce((a, b) => (b.date > a.date ? b : a));
      const price = into(p.price, r.data.currency, p.date);
      if (price !== undefined) seen.push({ date: p.date, price });
    }
    for (const account of this.store.accounts) {
      for (const snap of this.store.holdings(account.id)) {
        for (const h of snap.holdings) {
          if (matchInstrument(h, [instrument])?.id !== instrument.id) continue;
          const each = h.units && h.value > 0 ? h.value / h.units : h.price;
          const price = each ? into(each, h.currency, snap.date) : undefined;
          if (price !== undefined && price > 0) seen.push({ date: snap.date, price });
        }
      }
    }
    return seen.sort((a, b) => a.date.localeCompare(b.date)).at(-1)?.price;
  }

  /** Record points, a month to a record. */
  private async write<P extends { date: string }>(a: Planned, points: P[], out: MarketDataRefreshResponse, make: (month: [P, ...P[]]) => RecordInput): Promise<void> {
    if (!points.length) return;
    const months = new Map<string, P[]>();
    for (const p of points) (months.get(p.date.slice(0, 7)) ?? months.set(p.date.slice(0, 7), []).get(p.date.slice(0, 7))!).push(p);
    const made = [...months.entries()].map(([month, list]) => ({ month, points: list.length, input: make(list as [P, ...P[]]) }));
    const run = this.opts.asActor ?? (<T>(fn: () => Promise<T>) => fn());
    const { written } = await run(() => applyRecords(this.store, { provenance: { setBy: 'system', session: 'market-data' }, records: made.map((m) => m.input) }));
    const ids = new Set(written.map((w) => w.id));
    for (const m of made) {
      const id = m.input.type === 'research' ? researchIdOf(m.input.record) : '';
      if (ids.has(id)) out.written.push({ id, source: a.source, code: a.code, month: m.month, points: m.points });
    }
  }
}

const jumps = (ratio: number, most: number): boolean => ratio > most || ratio < 1 / most;
const times = (ratio: number): string => (ratio >= 1 ? `${Number(ratio.toPrecision(3))} times` : `1/${Number((1 / ratio).toPrecision(3))} of`);

/** The points in the stretch asked for, a day once, oldest first (a provider can give the last day before it). */
function inOrder<P extends { date: string }>(points: readonly P[], a: { from: ISODate; to: ISODate }): P[] {
  const days = new Map(points.filter((p) => isISODate(p.date) && p.date >= a.from && p.date <= a.to).map((p) => [p.date, p]));
  return [...days.values()].sort((x, y) => x.date.localeCompare(y.date));
}
