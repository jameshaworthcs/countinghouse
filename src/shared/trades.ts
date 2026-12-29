// A trade in its parts, read from the row its source gave (docs/DATA_FORMAT.md, "Trades"): what a
// platform's export says in its own columns (`raw`), or what a reader kept of a statement's
// (`attributes`). Nothing here guesses: a part the row does not give, or gives in a way that cannot be
// read, is left out, and a row that names no holding is not a trade.
//
// The format v13 migration writes these onto the rows already recorded. A row recorded since with no
// `trade` of its own reads the same through `tradeOf`, so read trades through it: on the rows of an account
// that holds investments (`holdsInvestments`), the only ones that have any.

import { ACCOUNT_TYPE_META, balanceModeOf } from './accounts';
import { isISODate } from './dates';
import { fromMinor, printedNumber, roundMoney, toMinor } from './money';
import { TradeSchema, type Account, type Trade, type TradeSide, type Transaction } from './schema';

/** What of a row says it was a trade. */
export type TradeRow = Pick<Transaction, 'amount' | 'currency' | 'description'> & Partial<Pick<Transaction, 'category' | 'type' | 'payee' | 'raw' | 'attributes' | 'trade'>>;

/** A trade's parts as they are put together: a part not known is not there. */
type Parts = { -readonly [K in keyof Trade]?: Trade[K] | undefined };

/** A number as an export prints it; undefined for a blank, "Not available", or anything else that is not one. */
function numberIn(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const s = v.trim().replace(/[−‒–—]/g, '-').replace(/^(-?)£/, '$1').replace(/,(?=\d{3}(?:\D|$))/g, '');
  return /^-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?$/i.test(s) ? Number(s) : undefined;
}
const textIn = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined);
/** A currency's code. Pence are GBX, "GBp" too: told by its case, before that is lost. */
const currencyIn = (v: unknown): string | undefined => {
  const own = textIn(v);
  const s = own === 'GBp' ? 'GBX' : own?.toUpperCase();
  return s && /^[A-Z]{3}$/.test(s) ? s : undefined;
};
/** A day as YYYY-MM-DD, or day first as UK documents print it (4/9/2026, 04-09-26). */
function dayIn(v: unknown): string | undefined {
  const s = textIn(v);
  if (!s) return undefined;
  if (isISODate(s.slice(0, 10))) return s.slice(0, 10);
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
  if (!m) return undefined;
  const iso = `${m[3]!.length === 2 ? '20' : ''}${m[3]!}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
  return isISODate(iso) ? iso : undefined;
}

/** The parts that are there, checked against the schema: a part it refuses is left out rather than the whole trade lost. */
function finish(parts: Parts & { side: TradeSide }): Trade | undefined {
  const kept = Object.fromEntries(Object.entries(parts).filter(([, v]) => v !== undefined));
  const whole = TradeSchema.safeParse(kept);
  if (whole.success) return whole.data;
  for (const issue of whole.error.issues) if (issue.path[0] !== 'side') delete kept[String(issue.path[0])];
  const rest = TradeSchema.safeParse(kept);
  return rest.success ? rest.data : undefined;
}

// ─── Trading 212's exports ───────────────────────────────────────────────────────────────────────

/** Its columns by name, whatever their case or spacing, and with the currency in the name as older exports have it ("Total (GBP)"). */
function columnsOf(raw: Record<string, string>) {
  const by = new Map<string, { value: string; currency?: string }>();
  for (const [printed, value] of Object.entries(raw)) {
    const k = printed.trim().replace(/\s+/g, ' ');
    const own = /^(.*\S)\s*\(([A-Z]{3}|GB[px])\)$/.exec(k);
    by.set(k.toLowerCase(), { value });
    if (own) by.set(own[1]!.toLowerCase(), { value, currency: currencyIn(own[2])! });
  }
  const at = (name: string) => by.get(name.toLowerCase());
  return {
    text: (name: string) => textIn(at(name)?.value),
    /** A number, with any mark of its currency left out: what it is in has a column of its own. */
    number: (name: string) => printedNumber(at(name)?.value),
    /** What a column of money is in: its "Currency (…)" column, else the currency in its name. */
    currency: (name: string) => currencyIn(at(`Currency (${name})`)?.value) ?? at(name)?.currency,
  };
}

/** Charges on dealing, each in its own column. Withheld tax is a dividend's; the rest of the taxes are a purchase's or a sale's. */
const T212_FEES = ['Currency conversion fee', 'Transaction fee', 'Finra fee', 'PTM levy', 'Charge amount'];
const T212_TAXES = ['Stamp duty reserve tax', 'Stamp duty', 'French transaction tax', 'Withholding tax'];

/** What an action did to a holding; undefined for one that moved cash alone (a deposit, interest, a card payment). */
function t212Side(action: string): TradeSide | undefined {
  if (/\bbuy$/i.test(action)) return 'buy';
  if (/\bsell$/i.test(action)) return 'sell';
  if (/^dividend\b/i.test(action)) return 'dividend';
  if (/^stock split\b/i.test(action)) return 'split';
  if (/^(?:stock distribution|spin-?\s?off|merger|demerger|takeover|rights issue|scrip|bonus issue|redemption|delisting)\b/i.test(action)) return 'corporate_action';
  if (/\bfee$/i.test(action)) return 'fee';
  return undefined;
}

/**
 * Which half of a split a Trading 212 row is. It prints two, a "Stock split close" with the units held before it
 * and a "Stock split open" with those after, each beside what the holding was worth: no money moved.
 */
export function splitPart(raw: Record<string, string> | undefined): 'before' | 'after' | undefined {
  const m = raw ? /^stock split\s+(close|open)\b/i.exec(columnsOf(raw).text('Action') ?? '') : null;
  return m ? (m[1]!.toLowerCase() === 'close' ? 'before' : 'after') : undefined;
}

/** Units at their price come to the money within this, or the price is of something else: the money's own rounding, and a price printed short. */
const CLOSE = 0.005;
/** A rate that does not bring the units within this of the money is no rate for the row, whichever way round it is read. */
const FAR = 0.1;

/**
 * The row's currency for one unit of the price's, from the rate the export prints. It prints a trade's as the
 * price's currency for one of the account's (1.25 dollars to the pound, 100 pence to the pound) and a
 * dividend's the other way round, and a price in pence with a rate in pounds. `cash`: what each reading of the
 * rate would make of the units, with the row's own charges and withheld tax, against what moved. The usual way
 * is taken when it comes to that; else whichever comes nearest; and none when neither is near, or a rate for the
 * wrong thing would be kept as the trade's. `off` counts a dividend's price as it is printed, or as given with its
 * tax off already: a rate read the wrong way round can come near the money by the one when the right rate comes to
 * it by the other, so the nearest of them all is taken, never the first that is near. When tax was withheld in a
 * currency the row gives no rate for (`taxUnknown`), the money falls short by an amount not known, which can make
 * the wrong way look right: it tells pence from pounds and nothing more, and the usual way stands. A dividend
 * with no units or price has nothing to tell the ways apart by, so it has none: its tax would be turned the wrong way.
 */
function ownRate(side: TradeSide, printed: number | undefined, pence: 'pounds' | 'abroad' | undefined, off: ((rate: number) => number) | undefined, taxUnknown: boolean): number | undefined {
  // Pence are always a hundredth of a pound, whatever is printed beside them.
  if (pence === 'pounds') return !off || taxUnknown || off(0.01) <= FAR ? 0.01 : undefined;
  if (!printed || printed <= 0 || (side === 'dividend' && !off)) return undefined;
  const usual = side === 'dividend' ? [printed, 1 / printed] : [1 / printed, printed];
  const read = taxUnknown ? usual.slice(0, 1) : usual;
  const ways = pence ? [...read, ...read.map((r) => r / 100)] : read;
  const pick = !off ? usual[0]! : ways.map((r) => ({ r, off: off(r) })).sort((a, b) => a.off - b.off).find((x) => taxUnknown || x.off <= FAR)?.r;
  return pick === undefined ? undefined : Number(pick.toPrecision(12));
}

function fromTrading212(t: TradeRow, raw: Record<string, string>): Trade | undefined {
  const col = columnsOf(raw);
  const action = col.text('Action');
  const side = action ? t212Side(action) : undefined;
  const [isin, symbol] = [col.text('ISIN')?.toUpperCase(), col.text('Ticker')];
  // A row that names no holding is cash alone, whatever it is called ("Currency conversion fee").
  if (!side || !(isin || symbol)) return undefined;
  const units = Math.abs(col.number('No. of shares') ?? 0) || undefined;
  const unitPrice = col.number('Price / share');
  const priceCurrency = col.currency('Price / share');
  const abroad = priceCurrency !== undefined && priceCurrency !== t.currency;
  const priced = side === 'buy' || side === 'sell' || side === 'dividend';
  const cash = Math.abs(toMinor(t.amount));
  /** Several columns of money added up in the row's currency, in pence, at a rate; undefined when one is in a currency the row gives none for. */
  const total = (names: string[], rate: number | undefined): number | undefined => {
    let sum = 0;
    for (const name of names) {
      const v = Math.abs(col.number(name) ?? 0);
      const currency = col.currency(name) ?? t.currency;
      if (!v) continue;
      if (currency === t.currency) sum += toMinor(v);
      else if (currency === 'GBX' && t.currency === 'GBP') sum += toMinor(v / 100);
      else if (currency === priceCurrency && rate) sum += toMinor(v * rate);
      else return undefined;
    }
    return sum;
  };
  const beforeTax = units && unitPrice ? units * unitPrice : undefined;
  /** How far a rate is from making this row's units come to its money, as a share of it: with what was taken off, or with a price given after tax. */
  const off = (rate: number): number => {
    const [fee, tax] = [total(T212_FEES, rate) ?? 0, total(T212_TAXES, rate) ?? 0];
    const value = beforeTax! * rate * 100;
    const ways = side === 'buy' ? [value + fee + tax] : side === 'dividend' ? [value - fee - tax, value - fee] : [value - fee - tax];
    // Within a penny is the money's own rounding.
    return Math.min(...ways.map((v) => Math.max(0, Math.abs(v - cash) - 1) / cash));
  };
  const fxRate = abroad ? ownRate(side, col.number('Exchange rate'), priceCurrency === 'GBX' ? (t.currency === 'GBP' ? 'pounds' : 'abroad') : undefined, priced && beforeTax && cash > 0 ? off : undefined, total(['Withholding tax'], 1) === undefined) : undefined;
  const [fee, tax] = [total(T212_FEES, fxRate), total(T212_TAXES, fxRate)];
  const gross = priced && cash > 0 && fee !== undefined && tax !== undefined ? (side === 'buy' ? cash - fee - tax : cash + fee + tax) : undefined;
  return finish({
    side,
    isin,
    symbol,
    name: col.text('Name'),
    units,
    unitPrice,
    priceCurrency,
    grossAmount: gross !== undefined && gross >= 0 ? fromMinor(gross) : undefined,
    fee: fee ? fromMinor(fee) : undefined,
    tax: tax ? fromMinor(tax) : undefined,
    fxRate,
  });
}

/**
 * The tax a platform's export says was taken off a dividend, in the currency it is given in, and that
 * currency's worth in the row's own where the row says (`rate`): Trading 212 by the trade's rate, whichever
 * way round it printed it, once its units at their price have borne that out, and only when the share is priced
 * in the tax's currency, as the rate is the price's; Freetrade, which gives the tax and what was left of the
 * dividend in the share's own currency, by what that came to when it was paid in. Pence are given as pounds.
 * Undefined when the row gives none.
 */
export function taxWithheld(t: TradeRow): { amount: number; currency: string; rate?: number } | undefined {
  if (!t.raw || typeof t.raw !== 'object') return undefined;
  const col = columnsOf(t.raw);
  const inPounds = (amount: number, currency: string) => (currency === 'GBX' ? { amount: amount / 100, currency: 'GBP' } : { amount, currency });
  const freetrade = Math.abs(col.number('Dividend Withheld Tax Amount') ?? 0);
  if (freetrade) {
    const left = Math.abs(col.number('Dividend Net Distribution Amount') ?? 0);
    const currency = currencyIn(col.text('Instrument Currency')) ?? t.currency;
    return left && t.amount ? { amount: freetrade, currency, rate: Math.abs(t.amount) / left } : inPounds(freetrade, currency);
  }
  const amount = Math.abs(col.number('Withholding tax') ?? 0);
  if (!amount) return undefined;
  const currency = col.currency('Withholding tax') ?? t.currency;
  if (currency === t.currency || currency === 'GBP' || currency === 'GBX') return inPounds(amount, currency);
  const trade = tradeOf(t);
  // One kept with no units or price beside it was never held against the money.
  const rate = trade?.priceCurrency === currency && trade.units && trade.unitPrice ? trade.fxRate : undefined;
  return { amount, currency, ...(rate ? { rate } : {}) };
}

// ─── What a reader kept of a statement's columns ─────────────────────────────────────────────────

/** How a dividend's row begins ("Div 250 …"): not a fund with the word in its name. */
const DIVIDEND_WORDS = /^\s*(?:div|dividend|distribution)s?\b/i;
/** How far units × price may be from the cash that moved for the price to be in that unit: its charges, and the price's own rounding. */
const PRICE_UNIT_TOLERANCE = 0.1;

/** What a platform's list says a row was (`attributes.tradeType`): the ones that are about a holding. A share given to you is one bought for nothing: its price that day is kept, as what it cost for tax. */
const TRADE_TYPES: Record<string, TradeSide> = { buy: 'buy', 'free-share': 'buy', sell: 'sell', dividend: 'dividend', fee: 'fee' };
/** What a row in an investment account is filed under when it is about a holding. */
const HOLDING_CATEGORIES = new Set(['trade', 'investment-income', 'dividends', 'investment-fee']);

function fromAttributes(t: TradeRow, attributes: Record<string, unknown>): Trade | undefined {
  const by = new Map(Object.entries(attributes).map(([k, v]) => [k.toLowerCase().replace(/[^a-z]/g, ''), v]));
  const pick = (...names: string[]) => names.map((n) => by.get(n)).find((v) => v !== undefined && v !== null && v !== '');
  const signed = numberIn(pick('units', 'quantity', 'shares', 'noofshares'));
  const code = (v: unknown) => {
    const s = textIn(v)?.toUpperCase();
    return s && /^[A-Z0-9][A-Z0-9.:-]*$/.test(s) && !/^(?:N\/?A|-+)$/.test(s) ? s : undefined;
  };
  const [symbol, sedol, isin] = [code(pick('symbol', 'ticker', 'epic')), code(pick('sedol')), code(pick('isin'))];
  const tradeType = textIn(pick('tradetype'))?.toLowerCase();
  const fund = textIn(pick('fund', 'fundname', 'security', 'investment'));
  // A platform's list that prints no code for a fund names it: in the row's words, or as who it was with.
  const name = fund ?? (tradeType ? (textIn(/ · (.+)$/.exec(t.description)?.[1]) ?? textIn(t.payee)) : undefined);
  if (!symbol && !sedol && !isin && !(name && (signed || tradeType === 'dividend'))) return undefined;
  const units = signed ? Math.abs(signed) : undefined;
  const side = ((): TradeSide | undefined => {
    if (tradeType) return TRADE_TYPES[tradeType];
    // Filed as something else, it is that: a shop's receipt can have a quantity and a price too.
    if (t.category && !HOLDING_CATEGORIES.has(t.category) && !fund) return undefined;
    if (t.category === 'investment-fee') return 'fee';
    if (t.category === 'investment-income' || t.category === 'dividends' || (t.category !== 'trade' && t.amount > 0 && [t.type ?? '', t.description].some((x) => DIVIDEND_WORDS.test(x)))) return 'dividend';
    if (!units) return undefined;
    // Signed units say which way they went (a pension's trade history), whatever the money's sign.
    if (signed! < 0) return 'sell';
    if (fund) return 'buy';
    if (t.amount === 0) return /\bsplit\b|\bconsolidation\b/i.test(`${t.type ?? ''} ${t.description}`) ? 'split' : 'corporate_action';
    return t.amount < 0 ? 'buy' : 'sell';
  })();
  if (!side) return undefined;
  const unitPrice = numberIn(pick('unitprice', 'price', 'dealprice', 'tradeprice'));
  const cash = Math.abs(t.amount);
  // A price is given with no currency: pounds or pence, whichever makes the units come to the money.
  const near = (v: number) => Math.abs(v - cash) <= Math.max(1, cash) * PRICE_UNIT_TOLERANCE;
  const priceCurrency =
    currencyIn(pick('pricecurrency')) ??
    // A platform's list gives it in the account's own.
    (tradeType && unitPrice !== undefined ? t.currency : undefined) ??
    (units && unitPrice && t.amount !== 0 && side !== 'dividend' ? (near(units * unitPrice) ? t.currency : t.currency === 'GBP' && near((units * unitPrice) / 100) ? 'GBX' : undefined) : undefined);
  const charge = (v: unknown) => {
    const n = numberIn(v);
    return n ? roundMoney(Math.abs(n)) : undefined;
  };
  const fee = charge(pick('fee', 'commission', 'dealingfee', 'charges'));
  const tax = charge(pick('taxwithheld', 'withholdingtax', 'stampduty'));
  // A list gives every charge it took off, so what is left is the units' own: said when they come to it.
  const [taken, moved] = [toMinor(fee ?? 0) + toMinor(tax ?? 0), toMinor(cash)];
  const gross = moved && tradeType ? (side === 'buy' ? moved - taken : moved + taken) : 0;
  const comes = side === 'dividend' || Boolean(units && unitPrice && Math.abs(units * unitPrice * 100 - gross) <= Math.max(5, gross * CLOSE));
  return finish({
    side,
    symbol,
    sedol,
    isin,
    name,
    units,
    unitPrice,
    priceCurrency,
    grossAmount: gross > 0 && comes ? fromMinor(gross) : undefined,
    fee,
    tax,
    settlementDate: dayIn(pick('settlementdate', 'settledate', 'settled')),
  });
}

/** The trade a row's source describes: from the export's own columns when it has them, else from what a reader kept. Never throws. */
export function readTrade(t: TradeRow): Trade | undefined {
  const raw = t.raw && typeof t.raw === 'object' ? t.raw : undefined;
  const fromRaw = raw && Object.keys(raw).some((k) => /^(?:isin|ticker|no\. of shares)$/i.test(k.trim())) ? fromTrading212(t, raw) : undefined;
  return fromRaw ?? (t.attributes && typeof t.attributes === 'object' ? fromAttributes(t, t.attributes) : undefined);
}

/** Whether an account can hold units of anything: one valued at market, but for a house, another thing you own and a pension that is an income. */
export const holdsInvestments = (a: Pick<Account, 'type'> & Partial<Pick<Account, 'balanceMode'>>): boolean =>
  a.type === 'gia' || a.type === 'crypto' || (balanceModeOf(a) === 'market' && !['property', 'other_asset', 'state_pension', 'db_pension'].includes(a.type));

/**
 * An account whose gains are taxed: one that holds investments and is no ISA, no pension and not a company's.
 * Crypto is pooled the same way but goes on a section of the return of its own, and is not worked out here.
 */
export function isCgtAccount(a: Pick<Account, 'type'> & Partial<Pick<Account, 'balanceMode' | 'companyId'>>): boolean {
  const meta = ACCOUNT_TYPE_META[a.type];
  return !a.companyId && a.type !== 'crypto' && !meta.isa && !meta.pension && !meta.liability && holdsInvestments(a);
}

/** A row's trade: the one recorded on it, else what its source describes (a row recorded before its reader wrote trades). */
export const tradeOf = (t: TradeRow): Trade | undefined => t.trade ?? readTrade(t);
