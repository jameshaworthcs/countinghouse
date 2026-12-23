// A trade in its parts, read from the row its source gave (docs/DATA_FORMAT.md, "Trades"): what a
// platform's export says in its own columns (`raw`), or what a reader kept of a statement's
// (`attributes`). Nothing here guesses: a part the row does not give, or gives in a way that cannot be
// read, is left out, and a row that names no holding is not a trade.
//
// The format v13 migration writes these onto the rows already recorded. A row recorded since with no
// `trade` of its own reads the same through `tradeOf`, so read trades through it.

import { isISODate } from './dates';
import { fromMinor, roundMoney, toMinor } from './money';
import { TradeSchema, type Trade, type TradeSide, type Transaction } from './schema';

/** What of a row says it was a trade. */
export type TradeRow = Pick<Transaction, 'amount' | 'currency' | 'description'> & Partial<Pick<Transaction, 'category' | 'type' | 'raw' | 'attributes' | 'trade'>>;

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
const currencyIn = (v: unknown): string | undefined => {
  const s = textIn(v)?.toUpperCase();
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

/** Its columns by name, whatever their case, and with the currency in the name as older exports have it ("Total (GBP)"). */
function columnsOf(raw: Record<string, string>) {
  const by = new Map<string, { value: string; currency?: string }>();
  for (const [k, value] of Object.entries(raw)) {
    const own = /^(.*\S)\s*\(([A-Z]{3})\)$/.exec(k.trim());
    by.set(k.trim().toLowerCase(), { value });
    if (own) by.set(own[1]!.toLowerCase(), { value, currency: own[2]! });
  }
  const at = (name: string) => by.get(name.toLowerCase());
  return {
    text: (name: string) => textIn(at(name)?.value),
    number: (name: string) => numberIn(at(name)?.value),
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
 * The row's currency for one unit of the price's, from the rate the export prints. It prints a trade's
 * as the price's currency for one of the account's (1.25 dollars to the pound, 100 pence to the pound)
 * and a dividend's the other way round, so the way that makes the units come to the money is the one:
 * whichever is nearer, and, with no units or price to tell, the way that kind of row is printed.
 */
function ownRate(side: TradeSide, printed: number | undefined, units: number | undefined, price: number | undefined, cash: number): number | undefined {
  if (!printed || printed <= 0) return undefined;
  const [as, inverse] = [printed, 1 / printed];
  let rate = side === 'dividend' ? as : inverse;
  if (units && price && cash > 0) {
    const off = (r: number) => Math.abs(Math.log((units * price * r) / cash));
    rate = off(as) < off(inverse) ? as : inverse;
  }
  return Number(rate.toPrecision(12));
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
  const fxRate = abroad ? ownRate(side, col.number('Exchange rate'), units, unitPrice, Math.abs(t.amount)) : undefined;
  /** A column of money in the row's currency, in pence: null when it is in one the row gives no rate for. */
  const own = (name: string): number | null => {
    const v = Math.abs(col.number(name) ?? 0);
    const currency = col.currency(name) ?? t.currency;
    if (!v || currency === t.currency) return toMinor(v);
    if (currency === 'GBX' && t.currency === 'GBP') return toMinor(v / 100);
    return currency === priceCurrency && fxRate ? toMinor(v * fxRate) : null;
  };
  /** Several added up; undefined when any of them cannot be put in the row's currency. */
  const total = (names: string[]): number | undefined => {
    const parts = names.map(own);
    return parts.includes(null) ? undefined : parts.reduce<number>((s, v) => s + v!, 0);
  };
  const [fee, tax] = [total(T212_FEES), total(T212_TAXES)];
  const cash = Math.abs(toMinor(t.amount));
  const priced = side === 'buy' || side === 'sell' || side === 'dividend';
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

// ─── What a reader kept of a statement's columns ─────────────────────────────────────────────────

/** How a dividend's row begins ("Div 250 …"): not a fund with the word in its name. */
const DIVIDEND_WORDS = /^\s*(?:div|dividend|distribution)s?\b/i;
/** How far units × price may be from the cash that moved for the price to be in that unit: its charges, and the price's own rounding. */
const PRICE_UNIT_TOLERANCE = 0.1;

function fromAttributes(t: TradeRow, attributes: Record<string, unknown>): Trade | undefined {
  const by = new Map(Object.entries(attributes).map(([k, v]) => [k.toLowerCase().replace(/[^a-z]/g, ''), v]));
  const pick = (...names: string[]) => names.map((n) => by.get(n)).find((v) => v !== undefined && v !== null && v !== '');
  const signed = numberIn(pick('units', 'quantity', 'shares', 'noofshares'));
  const code = (v: unknown) => {
    const s = textIn(v)?.toUpperCase();
    return s && !/^(?:N\/?A|-+)$/.test(s) ? s : undefined;
  };
  const [symbol, sedol, isin] = [code(pick('symbol', 'ticker', 'epic')), code(pick('sedol')), code(pick('isin'))];
  const fund = textIn(pick('fund', 'fundname', 'security', 'investment'));
  if (!symbol && !sedol && !isin && !(fund && signed)) return undefined;
  const units = signed ? Math.abs(signed) : undefined;
  const side = ((): TradeSide | undefined => {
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
  const unitPrice = numberIn(pick('price', 'unitprice', 'dealprice', 'tradeprice'));
  // A price is given with no currency: pounds or pence, whichever makes the units come to the money.
  const near = (v: number) => Math.abs(v - Math.abs(t.amount)) <= Math.max(1, Math.abs(t.amount)) * PRICE_UNIT_TOLERANCE;
  const priceCurrency =
    currencyIn(pick('pricecurrency')) ??
    (units && unitPrice && t.amount !== 0 && side !== 'dividend' ? (near(units * unitPrice) ? t.currency : t.currency === 'GBP' && near((units * unitPrice) / 100) ? 'GBX' : undefined) : undefined);
  const charge = (v: unknown) => {
    const n = numberIn(v);
    return n ? roundMoney(Math.abs(n)) : undefined;
  };
  return finish({
    side,
    symbol,
    sedol,
    isin,
    name: fund,
    units,
    unitPrice,
    priceCurrency,
    fee: charge(pick('commission', 'dealingfee', 'charges')),
    tax: charge(pick('stampduty', 'withholdingtax')),
    settlementDate: dayIn(pick('settlementdate', 'settledate', 'settled')),
  });
}

/** The trade a row's source describes: from the export's own columns when it has them, else from what a reader kept. Never throws. */
export function readTrade(t: TradeRow): Trade | undefined {
  const raw = t.raw && typeof t.raw === 'object' ? t.raw : undefined;
  const fromRaw = raw && Object.keys(raw).some((k) => /^(?:isin|ticker|no\. of shares)$/i.test(k.trim())) ? fromTrading212(t, raw) : undefined;
  return fromRaw ?? (t.attributes && typeof t.attributes === 'object' ? fromAttributes(t, t.attributes) : undefined);
}

/** A row's trade: the one recorded on it, else what its source describes (a row recorded before its reader wrote trades). */
export const tradeOf = (t: TradeRow): Trade | undefined => t.trade ?? readTrade(t);
