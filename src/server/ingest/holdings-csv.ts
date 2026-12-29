// Portfolio exports: a platform's list of holdings as CSV (interactive investor's "Export" on the
// portfolio page, and similar), one row per holding with quantity, price, value and cost. Not
// transactions, so the transaction profiles do not apply. Deterministic, read on this machine.

import { parseFlexibleDate, type ISODate } from '../../shared/dates';
import { formatMoney, parseAmount } from '../../shared/money';
import { ExtractionSchema, type AccountType, type Extraction } from '../../shared/schema';
import { normHeader } from './csv';

export const HOLDINGS_CSV_VERSION = 'holdings-csv-4';

const NAME = /^(name|investment|holding|security|stock|description|fund)( name)?$/;
/** "Holding" is the units only where no other column gives them and it has numbers in it: it can be what is held. */
const UNITS = [/^(qty|quantity|units|units held|shares)$/, /^holding$/];
const PRICE = /^(price|last price|current price|unit price|price \((?:pence|p|£)\)|price £)$/;
const VALUE = [/^market value £$/, /^(market value|value|value £|value \(£\)|market value \(£\)|current value)$/];

const pick = (headers: string[], ...names: RegExp[]) => {
  for (const re of names) {
    const i = headers.findIndex((h) => re.test(h));
    if (i >= 0) return i;
  }
  return -1;
};

/** A price as printed: "290.19p" is pence, "£7.1375" pounds; any precision. */
export function price(cell: string | undefined): number | null {
  if (!cell) return null;
  const s = cell.replace(/[£,\s]/g, '');
  const pence = /p$/i.test(s);
  const n = Number(s.replace(/p$/i, ''));
  if (!Number.isFinite(n)) return null;
  return pence ? Math.round(n * 10_000) / 1_000_000 : n;
}

/** Hargreaves Lansdown's own set of columns. Above them the export says which account it is, and its cash. */
const HL_COLUMNS = ['code', 'stock', 'units held', 'price (pence)', 'value (£)', 'cost (£)', 'gain/loss (£)'];

/** What an export says above its columns, a label and its value on each line ("Total cash:", "12.34"). */
function above(rows: readonly string[][]): Map<string, string> {
  return new Map(rows.flatMap((r) => {
    const [label, value] = r.filter(Boolean);
    return label && value ? [[normHeader(label), value] as const] : [];
  }));
}

/** SEDOL (7 characters, no vowels, check digit), ISIN, or else a ticker. */
function identifier(cell: string | undefined): { isin?: string; sedol?: string; ticker?: string } {
  const s = (cell ?? '').trim().toUpperCase();
  if (!s) return {};
  if (/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(s)) return { isin: s };
  if (/^[0-9BCDFGHJKLMNPQRSTVWXYZ]{6}\d$/.test(s) && /\d/.test(s.slice(0, 6))) return { sedol: s };
  return /^[A-Z0-9.]{1,12}$/.test(s) ? { ticker: s } : {};
}

/** The wrapper a file name suggests ("…-ISA.csv", "…SIPP…"). */
function typeFromName(fileName: string): AccountType | null {
  const n = fileName.toLowerCase();
  if (/\blisa\b|lifetime/.test(n)) return 'lisa';
  if (/sipp|pension/.test(n)) return 'sipp';
  if (/(^|[^a-z])isa([^a-z]|$)/.test(n)) return 'stocks_isa';
  if (/trading|\bgia\b|fund.?and.?share/.test(n)) return 'gia';
  return null;
}

/**
 * Parse a holdings export, or return null when the file is not one (it has dates, or lacks a name,
 * quantity or value column). `left`: takes the rows left out as they could not be read, in words.
 */
export function parseHoldingsCsv(rows: string[][], fileName: string, left: string[] = []): Extraction | null {
  const columnsAt = (r: string[] | undefined) => {
    const h = (r ?? []).map(normHeader);
    return pick(h, NAME) >= 0 && pick(h, ...UNITS) >= 0 && pick(h, ...VALUE) >= 0;
  };
  // The columns' own line, below whatever the export says of itself.
  const named = rows.slice(0, 30).findIndex(columnsAt);
  const headerIndex = named >= 0 ? named : rows.findIndex((r) => r.filter(Boolean).length >= 3);
  if (headerIndex < 0) return null;
  const headers = rows[headerIndex]!.map(normHeader);
  if (headers.some((h) => /^(date|trade date|settlement date|transaction date)$/.test(h))) return null;
  const unitsAt = pick(headers, ...UNITS);
  const cells = rows.slice(headerIndex + 1).map((r) => (r[unitsAt] ?? '').replace(/[,\s]/g, '')).filter((c) => c && !/^(total|totals|gbp)$/i.test(c));
  const counts = cells.filter((c) => Number.isFinite(Number(c))).length;
  // Where "Holding" is the units, the name is another column's, if there is one.
  const otherName = unitsAt >= 0 && NAME.test(headers[unitsAt]!) && counts > cells.length / 2 ? headers.findIndex((h, i) => i !== unitsAt && NAME.test(h)) : -1;
  const col = {
    name: otherName >= 0 ? otherName : pick(headers, NAME),
    symbol: pick(headers, /^(symbol|ticker|epic|code|sedol|isin)$/),
    units: unitsAt,
    price: pick(headers, PRICE),
    // The day the prices are from, when the file prints one (a pension provider's "Price Date").
    priced: pick(headers, /^(price date|priced at|valuation date|value date|as at|as of)$/),
    value: pick(headers, ...VALUE),
    cost: pick(headers, /^(book cost|cost|total cost|amount invested|cost £|book cost £|cost \(£\)|book cost \(£\))$/),
    gain: pick(headers, /^(gain\/loss|gain \/ loss|profit\/loss|total gain\/loss|gain|gain\/loss £|gain ?\/ ?loss \(£\)|profit\/loss \(£\))$/),
  };
  // A column headed in pence has its prices in pence, whether or not each says so; one that says "£" is in pounds.
  const inPence = col.price >= 0 && /\b(pence|p)\b/.test(headers[col.price]!);
  if (col.name < 0 || col.units < 0 || col.value < 0) return null;

  const holdings: Extraction['accounts'][number]['holdings'] = [];
  let printedTotal: number | null = null;
  let printedGain: number | null = null;
  const notes: string[] = [];
  const pricedOn: ISODate[] = [];
  for (const row of rows.slice(headerIndex + 1)) {
    const name = row[col.name]?.trim() ?? '';
    const value = parseAmount(row[col.value]);
    // The totals line: no holding name, a value, and the growth on all of them.
    if (!name || /^(total|totals|gbp)$/i.test(name)) {
      if (value !== null && row.some((c) => /^(gbp|total|totals)$/i.test(c.trim()))) {
        printedTotal = value;
        printedGain = col.gain >= 0 ? parseAmount(row[col.gain]) : null;
      }
      continue;
    }
    if (value === null) {
      notes.push(`"${name}" has no value and was left out.`);
      left.push(`“${name.slice(0, 60)}” has no value`);
      continue;
    }
    const day = col.priced >= 0 ? parseFlexibleDate(row[col.priced], 'DMY') : null;
    if (day) pricedOn.push(day);
    const units = Number((row[col.units] ?? '').replace(/,/g, ''));
    const cost = col.cost >= 0 ? parseAmount(row[col.cost]) : null;
    const gain = col.gain >= 0 ? parseAmount(row[col.gain]) : null;
    const id = identifier(col.symbol >= 0 ? row[col.symbol] : undefined);
    holdings.push({
      name,
      isin: id.isin ?? null,
      ticker: id.ticker ?? null,
      sedol: id.sedol ?? null,
      units: Number.isFinite(units) && units > 0 ? units : null,
      price: col.price >= 0 ? price(inPence && /^[^£]*\d$/.test(row[col.price] ?? '') ? `${row[col.price]}p` : row[col.price]) : null,
      value,
      currency: 'GBP',
      assetClass: null,
      costBasis: cost,
      gain,
    });
  }
  if (!holdings.length) return null;
  const sum = Math.round(holdings.reduce((s, h) => s + h.value * 100, 0)) / 100;
  if (printedTotal !== null && Math.abs(printedTotal - sum) > 0.01) notes.push(`The file's own total (£${printedTotal.toFixed(2)}) differs from its rows (£${sum.toFixed(2)}).`);
  const gains = holdings.map((h) => h.gain).filter((g): g is number => g !== null);
  const gainSum = gains.length === holdings.length ? Math.round(gains.reduce((s, g) => s + g * 100, 0)) / 100 : null;
  if (printedGain !== null && gainSum !== null && Math.abs(printedGain - gainSum) > 0.01) notes.push(`The file's own total growth (£${printedGain.toFixed(2)}) differs from its rows (£${gainSum.toFixed(2)}).`);
  // interactive investor's export has its own set of columns, and so has Hargreaves Lansdown's, which
  // gives its cash and total above them: used when the two and the holdings add up.
  const ii = headers.includes('day gain/loss') && headers.includes('average price');
  const hl = HL_COLUMNS.every((h) => headers.includes(h));
  const top = hl ? above(rows.slice(0, headerIndex)) : new Map<string, string>();
  const [cash, whole] = [parseAmount(top.get('total cash')), parseAmount(top.get('total value'))];
  const withCash = cash !== null && whole !== null && Math.abs(Math.round(whole * 100) - Math.round(cash * 100) - Math.round((printedTotal ?? sum) * 100)) <= 1;
  notes.push(
    withCash
      ? `The value recorded is the account’s total, with its uninvested cash of ${formatMoney(cash)}, as the export gives them.`
      : 'A holdings export lists investments only: any uninvested cash is not in it, so the value recorded is what the investments are worth.',
  );
  const provider = ii ? 'interactive investor' : hl ? 'Hargreaves Lansdown' : null;
  const createdOn = parseFlexibleDate(top.get('spreadsheet created at'), 'DMY');
  // Priced on one day: the holdings' value is as at that day, whenever the file was saved.
  const valuedOn = pricedOn.length === holdings.length && new Set(pricedOn).size === 1 ? pricedOn[0]! : null;
  if (pricedOn.length && !valuedOn) notes.push(`Its funds are priced on different days (${[...new Set(pricedOn)].sort().join(', ')}), so it is dated by the file.`);
  return ExtractionSchema.parse({
    documentType: 'csv_export',
    institutionName: provider,
    accounts: [
      {
        institutionName: provider,
        accountType: typeFromName(fileName) ?? (hl ? typeFromName(rows[0]?.find(Boolean) ?? '') : null),
        currency: 'GBP',
        closingBalance: withCash ? whole : (printedTotal ?? sum),
        ...(withCash ? { cashBalance: cash } : {}),
        balanceDate: valuedOn ?? createdOn,
        gainLoss: printedGain,
        holdings,
      },
    ],
    notes,
    confidence: 'high',
  });
}
