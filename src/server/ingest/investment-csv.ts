// An investment platform's own list of what happened in an account: trades, dividends, money in and
// out, each as the cash it moved, with the trade beside it (docs/INGESTION.md, "Investment
// platforms' lists"). One engine, and a layout for each platform whose exact columns are known.
// Deterministic, read on this machine.
//
// Which way money went is the sign printed, and what each row says it is has to agree with it; with no
// sign printed, it is what the row says it is. So a layout reads its file whole or not at all: one kind of
// row it does not know, one that could go either way, a sign that is not its kind's, or balances that do
// not follow, and it gives null, and the columns are mapped as for any other file.

import { parseFlexibleDate, ukDateTimeOfUtc, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, parseAmount, printedNumber, roundMoney, toMinor } from '../../shared/money';
import { ExtractionSchema, type Extraction } from '../../shared/schema';
import { normHeader } from './csv';
import { oldestFirst } from '../../shared/order';

/** investment-csv-2 (2026-12-29): the tax withheld on Freetrade's list is put in the account's currency. */
export const INVESTMENT_CSV_VERSION = 'investment-csv-2';

/** What a row was, for working out gains and income from (`attributes.tradeType`). */
export type TradeType = 'buy' | 'sell' | 'free-share' | 'dividend' | 'interest' | 'deposit' | 'withdrawal' | 'transfer' | 'fee' | 'tax-relief' | 'reversal' | 'other';

/** What a kind of row does to the cash: takes it out of the account, puts it in, or can do either. */
type Way = -1 | 0 | 1;
/** Does the sign printed on a row's amount go against its kind? */
const goesAgainst = (amount: number, way: Way) => way !== 0 && amount !== 0 && Math.sign(amount) !== way;

/** One row, as every layout gives it. Money is in pounds (or the account's currency), signed. */
interface LedgerRow {
  /** Its place in the file, from 0. */
  row: number;
  date: ISODate;
  time?: string | undefined;
  amount: number;
  balanceAfter?: number | undefined;
  description: string;
  /** The security or other party, for a trade or a dividend. */
  name?: string | undefined;
  /** The platform's own word for it. */
  type?: string | undefined;
  tradeType: TradeType;
  id?: string | undefined;
  reference?: string | undefined;
  symbol?: string | undefined;
  isin?: string | undefined;
  sedol?: string | undefined;
  units?: number | undefined;
  /** Per unit, in the account's currency. */
  unitPrice?: number | undefined;
  /** Costs counted in `amount` already, positive: stamp duty, a conversion fee. */
  fee?: number | undefined;
  /** Tax taken abroad before a dividend was paid, positive. */
  taxWithheld?: number | undefined;
  raw: Record<string, string>;
}

interface Ledger {
  currency: string;
  rows: LedgerRow[];
  /** Its balance column is the account's cash. */
  cash?: boolean;
  notes: string[];
  /** What needs a look before any of it is recorded. */
  problems: string[];
}

export interface InvestmentLedger {
  extraction: Extraction;
  problems: string[];
  /** The layout, for the import's record. */
  detail: string;
}

type Cells = (column: string) => string;
/** A layout's table: its header's line, and each row under it by column name. */
interface Table {
  header: string[];
  rows: { row: number; cells: Cells; raw: Record<string, string>; list: string[] }[];
}

function tableAt(rows: string[][], headerIndex: number, end = rows.length, aliases: Record<string, string> = {}): Table {
  const header = rows[headerIndex]!;
  const names = header.map((h) => aliases[normHeader(h)] ?? normHeader(h));
  return {
    header: names,
    rows: rows.slice(headerIndex + 1, end).flatMap((list, i) => {
      if (list.every((c) => !c)) return [];
      return [{ row: headerIndex + 1 + i, list, cells: (column: string) => list[names.indexOf(column)] ?? '', raw: Object.fromEntries(header.flatMap((h, j) => (list[j] ? [[h, list[j]] as const] : []))) }];
    }),
  };
}

/** A file with no sign printed on any amount: which way each went is what its row says, so it waits for a look. `outs`: what those taken as money out say they are. */
const unsignedNote = (outs: readonly string[]) =>
  `The file prints no signs, so which way money went is worked out from what each row says it is: ${outs.length ? `${outs.length === 1 ? 'one is' : `${outs.length} are`} taken as money out (${[...new Set(outs)].slice(0, 5).join(', ')}), and the rest` : 'all of it is taken'} as money in. Check them against the platform.`;

const units = (cell: string) => {
  const n = Number(cell.replace(/[,\s]/g, ''));
  return cell.trim() && Number.isFinite(n) && n !== 0 ? Math.abs(n) : undefined;
};
/** A price or cost to whatever precision it is printed, with its currency's mark or in brackets; undefined when blank, or not one number. */
const decimal = (cell: string) => {
  const n = printedNumber(cell);
  return n === undefined ? undefined : Math.abs(n);
};
const isinOf = (cell: string) => (/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(cell.trim().toUpperCase()) ? cell.trim().toUpperCase() : undefined);

/** Do units at a price, with its costs, come to the cash that moved? To 5p, or half a percent for a price printed short. */
function tradeAddsUp(r: Pick<LedgerRow, 'amount' | 'units' | 'unitPrice' | 'fee' | 'tradeType'>): boolean {
  if (r.units === undefined || r.unitPrice === undefined) return true;
  const value = r.units * r.unitPrice;
  const cost = r.tradeType === 'buy' ? value + (r.fee ?? 0) : value - (r.fee ?? 0);
  return Math.abs(Math.abs(r.amount) - cost) <= Math.max(0.05, Math.abs(r.amount) * 0.005);
}

// ─── Freetrade: the activity feed ────────────────────────────────────────────────────────────────

const FREETRADE = ['title', 'type', 'timestamp', 'account currency', 'total amount', 'buy / sell', 'ticker', 'isin', 'price per share in account currency', 'stamp duty', 'quantity', 'order id', 'instrument currency', 'fx fee amount', 'dividend net distribution amount', 'dividend withheld tax amount'];
/** Its newer exports' names for two of them. */
const FREETRADE_ALIASES = { 'total amount in account currency': 'total amount', 'total amount in instrument currency': 'total shares amount' };
/** Entries of the feed that are documents, not money. */
const FREETRADE_DOCUMENTS = new Set(['MONTHLY_STATEMENT', 'TAX_CERTIFICATE']);

/**
 * The tax withheld from a dividend, in the account's currency. The feed gives it, and the dividend left after
 * it, in the share's own: what that came to when it was paid in says what the tax did. With nothing left to go
 * by, only tax already in the account's currency (or in pence) is known.
 */
function freetradeTax(cells: Cells, paidIn: number, currency: string): number | undefined {
  const tax = decimal(cells('dividend withheld tax amount'));
  if (!tax) return undefined;
  const left = decimal(cells('dividend net distribution amount'));
  if (left && paidIn) return roundMoney((tax * paidIn) / left);
  // "GBp" is pence, told from pounds by its case alone.
  const printed = cells('instrument currency').trim();
  const own = printed === 'GBp' ? 'GBX' : printed.toUpperCase() || currency;
  return own === currency ? tax : own === 'GBX' && currency === 'GBP' ? roundMoney(tax / 100) : undefined;
}

function freetrade(rows: string[][]): Ledger | null {
  const headerIndex = rows.slice(0, 5).findIndex((r) => {
    const names = new Set(r.map((h) => (FREETRADE_ALIASES as Record<string, string>)[normHeader(h)] ?? normHeader(h)));
    return FREETRADE.every((h) => names.has(h));
  });
  if (headerIndex < 0) return null;
  const out: LedgerRow[] = [];
  let documents = 0;
  const currencies = new Set<string>();
  /** The signs printed on money that went out, and what those entries are. */
  const outs = new Set<number>();
  const went: string[] = [];
  for (const { row, cells, raw } of tableAt(rows, headerIndex, undefined, FREETRADE_ALIASES).rows) {
    const type = cells('type').toUpperCase();
    if (FREETRADE_DOCUMENTS.has(type)) {
      documents++;
      continue;
    }
    // Times are UTC; the day that counts is the UK's.
    const at = ukDateTimeOfUtc(cells('timestamp'));
    const total = parseAmount(cells('total amount'));
    const currency = cells('account currency').toUpperCase();
    if (!at || total === null || !/^[A-Z]{3}$/.test(currency)) return null;
    currencies.add(currency);
    const title = cells('title');
    const side = cells('buy / sell').toUpperCase();
    // The feed prints its amounts with no sign, and says which way each went by its type and side. A minus on
    // money coming in is something else (a dividend taken back), and is never made a payment to you.
    const way: Way = type === 'WITHDRAWAL' || side === 'BUY' ? -1 : 1;
    if (way === 1 && total < 0) return null;
    // A share given to you moves nothing.
    if (way === -1 && total && type !== 'FREESHARE_ORDER') {
      outs.add(Math.sign(total));
      went.push(type === 'ORDER' ? 'Buy' : 'Withdrawal');
    }
    const value = Math.abs(total);
    const base = { row, date: at.date, time: at.time, type, raw, ...(cells('order id') ? { id: cells('order id') } : {}) };
    const security = { name: title, symbol: cells('ticker') || undefined, isin: isinOf(cells('isin')) };
    if (type === 'ORDER' || type === 'FREESHARE_ORDER') {
      if (side !== 'BUY' && side !== 'SELL') return null;
      const free = type === 'FREESHARE_ORDER' && side === 'BUY';
      const fee = fromMinor(toMinor(decimal(cells('stamp duty')) ?? 0) + toMinor(decimal(cells('fx fee amount')) ?? 0));
      out.push({
        ...base,
        ...security,
        // A share given to you moves no cash; its price that day is kept, as what it cost for tax.
        amount: free ? 0 : side === 'BUY' ? -value : value,
        description: `${free ? 'Free share' : side === 'BUY' ? 'Buy' : 'Sell'} · ${title}`,
        tradeType: free ? 'free-share' : side === 'BUY' ? 'buy' : 'sell',
        units: units(cells('quantity')),
        unitPrice: decimal(cells('price per share in account currency')),
        ...(fee && !free ? { fee } : {}),
      });
    } else if (type === 'DIVIDEND') {
      const withheld = freetradeTax(cells, value, currency);
      out.push({ ...base, ...security, amount: value, description: `Dividend · ${title}`, tradeType: 'dividend', units: units(cells('dividend eligible quantity')), ...(withheld ? { taxWithheld: withheld } : {}) });
    } else if (type === 'TOP_UP') out.push({ ...base, amount: value, description: title || 'Top up', tradeType: 'deposit' });
    else if (type === 'WITHDRAWAL') out.push({ ...base, amount: -value, description: title || 'Withdrawal', tradeType: 'withdrawal' });
    else if (type === 'INTEREST_FROM_CASH') out.push({ ...base, amount: value, description: title || 'Interest', tradeType: 'interest' });
    else return null;
  }
  if (!out.length || currencies.size !== 1 || outs.size > 1) return null;
  return { currency: [...currencies][0]!, rows: out, notes: documents ? [`${documents === 1 ? 'An entry of the feed is a document' : `${documents} entries of the feed are documents`} (a monthly statement or tax certificate), not money, and left out.`] : [], problems: outs.has(-1) ? [] : [unsignedNote(went)] };
}

// ─── Vanguard (UK): its cash transactions, with its investment transactions under them ───────────

const VANGUARD_CASH = ['date', 'details', 'amount', 'balance'];
const VANGUARD_TRADES = ['date', 'investmentname', 'transactiondetails', 'quantity', 'price', 'cost'];
const TRADED = /^(Bought|Sold) ([\d,]*\.?\d+) (.+?)(?:\s*\(([^()]+)\))?$/;
const VANGUARD_KINDS: [RegExp, TradeType, Way][] = [
  [/^Reversal of /i, 'reversal', 0],
  [/^DIV: /, 'dividend', 1],
  [/^Cash Account Interest$/i, 'interest', 1],
  [/\b(account fee|dealing fee)\b/i, 'fee', -1],
  [/\b(regular deposit|deposit via|deposit for|payment by)\b/i, 'deposit', 1],
  [/\bcash transfer\b/i, 'transfer', 0],
  [/\bwithdrawal\b/i, 'withdrawal', -1],
];
const isTable = (r: string[], columns: string[]) => {
  const names = r.map(normHeader).filter(Boolean);
  return names.length === columns.length && columns.every((c, i) => names[i] === c);
};

function vanguard(rows: string[][]): Ledger | null {
  const cashAt = rows.findIndex((r) => isTable(r, VANGUARD_CASH));
  if (cashAt < 0) return null;
  const tradesAt = rows.findIndex((r) => isTable(r, VANGUARD_TRADES));
  const titled = rows.slice(0, cashAt).some((r) => r.some((c) => /^cash transactions$/i.test(c)));
  const day = (cell: string) => parseFlexibleDate(cell, 'DMY');
  const end = tradesAt > cashAt ? tradesAt : rows.length;

  // Each trade's units and price, by its day and words: the cash table gives only what it moved.
  const trades = new Map<string, { units?: number | undefined; unitPrice?: number | undefined; name: string }[]>();
  if (tradesAt >= 0) {
    for (const { cells } of tableAt(rows, tradesAt, cashAt > tradesAt ? cashAt : undefined).rows) {
      const date = day(cells('date'));
      if (!date) continue;
      const key = `${date}|${cells('transactiondetails')}`;
      (trades.get(key) ?? trades.set(key, []).get(key)!).push({ units: units(cells('quantity')), unitPrice: decimal(cells('price')), name: cells('investmentname') });
    }
  }

  const out: LedgerRow[] = [];
  let final: number | undefined;
  for (const { row, cells, raw, list } of tableAt(rows, cashAt, end).rows) {
    const date = day(cells('date'));
    if (!date) {
      // "Balance,23.59" closes the table; anything else with no date is a title.
      const [label, value] = list.filter(Boolean);
      if (/^balance$/i.test(label ?? '') && value) final = parseAmount(value) ?? undefined;
      else if (list.filter(Boolean).length > 1) return null;
      continue;
    }
    const [details, amount, balance] = [cells('details'), parseAmount(cells('amount')), parseAmount(cells('balance'))];
    if (!details || amount === null || balance === null) return null;
    const trade = TRADED.exec(details);
    const [, kind, way] = trade ? ([undefined, trade[1] === 'Bought' ? 'buy' : 'sell', trade[1] === 'Bought' ? -1 : 1] as const) : (VANGUARD_KINDS.find(([re]) => re.test(details)) ?? []);
    if (!kind || goesAgainst(amount, way)) return null;
    const known = trades.get(`${date}|${details}`)?.shift();
    // "DIV: VUSA.XLON.GB @ GBP 0.25": the fund it is from.
    const symbol = trade?.[4] ?? /^DIV: ([^.\s]+)\./.exec(details)?.[1];
    out.push({ row, date, amount, balanceAfter: balance, description: details, tradeType: kind, raw, ...(trade ? { name: trade[3], units: known?.units ?? units(trade[2]!), unitPrice: known?.unitPrice } : {}), ...(symbol ? { symbol } : {}) });
  }
  // The four columns are any bank's too, and so are some of its words ("Deposit for…"): it is Vanguard's when
  // it says so, or has a trade or a dividend as Vanguard words them.
  const its = tradesAt >= 0 || titled || out.some((r) => ['buy', 'sell', 'dividend'].includes(r.tradeType));
  if (!out.length || !its) return null;
  const ordered = oldestFirst(out, (r) => r);
  if (ordered.some((r, i) => i > 0 && toMinor(ordered[i - 1]!.balanceAfter!) + toMinor(r.amount) !== toMinor(r.balanceAfter!))) return null;
  if (final !== undefined && toMinor(final) !== toMinor(ordered.at(-1)!.balanceAfter!)) return null;
  return { currency: 'GBP', rows: out, cash: true, notes: [], problems: [] };
}

// ─── AJ Bell: its transaction history ────────────────────────────────────────────────────────────

const AJ_BELL = ['date', 'transaction', 'description', 'quantity', 'price', 'amount (gbp)', 'reference'];
/** What each kind of row is, and what it does to the cash. */
const AJ_BELL_KINDS: [RegExp, TradeType, Way][] = [
  [/^(purchase|buy|bought)\b/i, 'buy', -1],
  [/^(sale|sell|sold|redemption)\b/i, 'sell', 1],
  [/\b(dividend|distribution)\b|^(fund )?income$/i, 'dividend', 1],
  [/\binterest\b/i, 'interest', 1],
  [/\btax relief\b/i, 'tax-relief', 1],
  [/\b(charge|fee|commission|stamp duty)\b/i, 'fee', -1],
  [/\b(withdrawal|payment out|benefit)\b/i, 'withdrawal', -1],
  [/\b(subscription|contribution|deposit|receipt|payment in|cash in)\b/i, 'deposit', 1],
];
/**
 * The kinds of money in that need no sign: these words, whole. Any other wording of one ("Overdraft interest",
 * "Dividend clawback", "Unpaid subscription") can be money out, so it is read only with a sign printed on it.
 */
const AJ_BELL_IN = [
  /^(?:sale|sell|sold|redemption)(?: of .+)?$/i,
  /^(?:(?:cash|gross|net|final|interim|special|ordinary|property income) )*(?:dividend|distribution)(?: (?:received|payment))?$/i,
  /^(?:fund )?income$/i,
  /^(?:(?:cash|gross|net|credit) )*interest(?: received)?$/i,
  /^tax relief(?: received)?$/i,
  /^(?:(?:regular|monthly|card|cash|isa|lisa|sipp|employer|employee|personal|member|lump sum|online) )*(?:subscription|contribution|deposit|receipt|payment in|cash in)(?: received)?$/i,
];
/** Words that turn a kind round, or can: interest charged to you, a dividend spent on more units, tax kept from one, a charge given back. */
const AJ_BELL_TURNED: [RegExp, TradeType, Way][] = [
  [/\brefund|\brebate|\brevers|\bcorrect|\badjust|\bcancel|\breturn|\bunpaid\b|\bbounce/i, 'reversal', 0],
  [/\bclaw|\brecall/i, 'reversal', -1],
  [/\bre-?invest/i, 'buy', -1],
  [/\bwith(?:held|holding)\b|\btax\b(?! relief| free| efficient)/i, 'other', -1],
  [/\b(?:charged|charge|debit|loan|payable|owed)\b|\boverdra/i, 'interest', -1],
];

/** The same said in what a row was for, which is otherwise a security's name ("Example Absolute Return Fund"). */
const AJ_BELL_TURNED_BY_NAME = /\bre-?invest|\bclaw|\brecall|\brefund|\brebate|\brevers(?:al|ed)\b|\breturned\b|\bunpaid\b|\bbounced\b|\bcancelled\b|\bcorrection\b|\badjustment\b|\bwith(?:held|holding)\b|\btax (?:deducted|withheld|taken)\b|\bless tax\b|\bcharged\b|\bdebit\b|\boverdra|\bloan interest\b/i;

interface AjBellKind {
  tradeType: TradeType;
  way: Way;
  /** Only with a sign printed: its words are too easily read the wrong way to go by alone. */
  signedOnly?: true;
}

/** What an AJ Bell row is; undefined when not known. */
function ajBellKind(type: string, name: string): AjBellKind | undefined {
  const kinds = AJ_BELL_KINDS.filter(([re]) => re.test(type));
  const [first] = kinds;
  if (!first) return undefined;
  // A charge or a fee is money out by its own name; the words that turn interest round say nothing of it.
  const turned = AJ_BELL_TURNED.find(([re, as]) => (as !== 'interest' || first[1] === 'interest') && re.test(type)) ?? (AJ_BELL_TURNED_BY_NAME.test(name) ? (AJ_BELL_TURNED.find(([re, as]) => (as !== 'interest' || first[1] === 'interest') && re.test(name)) ?? undefined) : undefined);
  if (turned) return { tradeType: turned[1], way: turned[2], signedOnly: true };
  // "Interest charge" is two kinds, one each way.
  if (!kinds.every(([, , way]) => way === first[2])) return { tradeType: first[1], way: 0, signedOnly: true };
  return first[2] === 1 && !AJ_BELL_IN.some((re) => re.test(type.trim())) ? { tradeType: first[1], way: 0, signedOnly: true } : { tradeType: first[1], way: first[2] };
}

function ajBell(rows: string[][]): Ledger | null {
  const headerIndex = rows.slice(0, 15).findIndex((r) => isTable(r, AJ_BELL));
  if (headerIndex < 0) return null;
  const read = tableAt(rows, headerIndex).rows.map(({ row, cells, raw }) => ({ row, raw, date: parseFlexibleDate(cells('date'), 'DMY'), type: cells('transaction'), name: cells('description'), amount: parseAmount(cells('amount (gbp)')), units: units(cells('quantity')), price: decimal(cells('price')), reference: cells('reference'), kind: ajBellKind(cells('transaction'), cells('description')) }));
  if (!read.length || read.some((r) => !r.date || r.amount === null || !r.kind)) return null;
  // Its amounts are signed, or none is: then what each row is says which way it went, when that can only be one.
  const signed = read.some((r) => r.amount! < 0);
  if (read.some((r) => (signed ? goesAgainst(r.amount!, r.kind!.way) : r.kind!.signedOnly && r.amount !== 0))) return null;
  const problems = signed ? [] : [unsignedNote(read.filter((r) => r.kind!.way === -1 && r.amount !== 0).map((r) => r.type))];
  const out: LedgerRow[] = [];
  for (const r of read) {
    const { tradeType, way } = r.kind!;
    const amount = signed || way !== -1 ? r.amount! : -r.amount!;
    let unitPrice: number | undefined;
    if ((tradeType === 'buy' || tradeType === 'sell') && r.units && r.price) {
      // In pounds or in pence: whichever comes to what was paid, within a dealing charge and stamp duty.
      const off = (p: number) => Math.abs(Math.abs(amount) - r.units! * p);
      const price = off(r.price / 100) < off(r.price) ? Math.round(r.price * 10_000) / 1_000_000 : r.price;
      if (off(price) > 15 + Math.abs(amount) * 0.015) return null;
      unitPrice = price;
    }
    out.push({ row: r.row, date: r.date!, amount, description: [r.type, r.name].filter(Boolean).join(' · '), name: r.name || undefined, type: r.type, tradeType, raw: r.raw, ...(r.reference ? { reference: r.reference } : {}), ...(r.units ? { units: r.units } : {}), ...(unitPrice !== undefined ? { unitPrice } : {}) });
  }
  return { currency: 'GBP', rows: out, notes: [], problems };
}

const LAYOUTS: { provider: string; detail: string; read: (rows: string[][]) => Ledger | null }[] = [
  { provider: 'Freetrade', detail: 'Freetrade activity', read: freetrade },
  { provider: 'Vanguard Investor', detail: 'Vanguard transactions', read: vanguard },
  { provider: 'AJ Bell', detail: 'AJ Bell transactions', read: ajBell },
];

/** A platform's list of transactions in a layout known here, or null when it is not one, or not all of it can be read. */
export function parseInvestmentCsv(rows: string[][]): InvestmentLedger | null {
  for (const { provider, detail, read } of LAYOUTS) {
    const ledger = read(rows);
    if (!ledger) continue;
    const txs = oldestFirst(ledger.rows, (r) => r);
    const odd = txs.filter((r) => (r.tradeType === 'buy' || r.tradeType === 'sell') && provider !== 'AJ Bell' && !tradeAddsUp(r));
    const problems = [...ledger.problems, ...(odd.length ? [`${odd.length === 1 ? 'A trade’s units and price do' : `${odd.length} trades’ units and prices do`} not come to the cash it moved (${odd.slice(0, 5).map((r) => `${r.date} ${r.description}, ${formatMoney(Math.abs(r.amount), { currency: ledger.currency })}`).join('; ')}): check ${odd.length === 1 ? 'it' : 'them'} against the platform.`] : [])];
    const [first, last] = [txs[0]!, txs.at(-1)!];
    const extraction = ExtractionSchema.parse({
      documentType: 'csv_export',
      institutionName: provider,
      accounts: [
        {
          institutionName: provider,
          currency: ledger.currency,
          periodStart: first.date,
          periodEnd: last.date,
          ...(ledger.cash ? { openingBalance: fromMinor(toMinor(first.balanceAfter!) - toMinor(first.amount)), cashBalance: last.balanceAfter, runningBalanceOf: 'cash' } : {}),
          transactions: txs.map((r) => ({
            date: r.date,
            ...(r.time ? { time: r.time } : {}),
            description: r.description,
            amount: r.amount,
            currency: ledger.currency,
            ...(r.balanceAfter !== undefined ? { balanceAfter: r.balanceAfter } : {}),
            ...(r.name ? { payee: r.name } : {}),
            ...(r.type ? { type: r.type } : {}),
            ...(r.id ? { sourceId: r.id } : {}),
            ...(r.reference ? { reference: r.reference } : {}),
            raw: r.raw,
            row: r.row,
            attributes: Object.fromEntries(Object.entries({ tradeType: r.tradeType, symbol: r.symbol, isin: r.isin, sedol: r.sedol, units: r.units, unitPrice: r.unitPrice, fee: r.fee, taxWithheld: r.taxWithheld }).filter(([, v]) => v !== undefined)),
          })),
        },
      ],
      notes: [...ledger.notes, ...problems],
      confidence: 'high',
    });
    return { extraction, problems, detail };
  }
  return null;
}
