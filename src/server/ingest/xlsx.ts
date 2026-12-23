// Spreadsheet exports (.xlsx, .xls, and the HTML tables some banks save as .xls), read into rows of
// text for the CSV profiles and column mapping (docs/INGESTION.md). Dates become YYYY-MM-DD and
// numbers keep full precision, whatever the cell's format.
//
// A spreadsheet that is not a list of payments (a timesheet, a form, a sheet a month) is read by
// Claude instead, from `workbookText`: every sheet's cells as text, the only thing sent.

import { inflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';

export const XLSX_ENGINE_VERSION = 'xlsx-1';

/**
 * The most a spreadsheet may hold. Far more than any statement, and little enough that reading one
 * holds the server up for seconds at worst: it is read on the main thread, and an import that was
 * being read when the server stopped is read again when it starts.
 */
export const SHEET_LIMITS = {
  /** Cells with a value, over the whole workbook. */
  cells: 300_000,
  /** Rows with a value, in one sheet (not the number of the last one: a stray cell far down is fine). */
  rows: 50_000,
  /** The last column with a value ("SR" is 512). */
  columns: 512,
  /** Characters of text over the whole workbook (one long shared string can be named by every cell). */
  text: 20_000_000,
  /** The .xlsx (a zip) once unpacked. */
  unpackedBytes: 64 * 1024 * 1024,
};

/** SheetJS's number-format helpers, which its types leave untyped. */
const SSF = XLSX.SSF as unknown as { is_date(format: string): boolean; parse_date_code(value: number): { y: number; m: number; d: number } | null };

/** One cell as text: a date as YYYY-MM-DD, a number as written in full, text as it is. */
function cellText(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.v === undefined || cell.v === null) return '';
  if (cell.t === 'd' && cell.v instanceof Date) {
    const d = cell.v;
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }
  if (cell.t === 'n' && typeof cell.v === 'number') {
    const format = typeof cell.z === 'string' ? cell.z : undefined;
    if (format && SSF.is_date(format)) {
      const p = SSF.parse_date_code(cell.v);
      if (p) return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
    }
    return String(cell.v);
  }
  if (cell.t === 'b') return cell.v ? 'TRUE' : 'FALSE';
  if (cell.t === 'e') return '';
  return String(cell.v).trim();
}

// raw: text cells stay text. Without it SheetJS reads "01/09/2026" in an HTML table as 9 January
// (US order); the CSV profiles read it day first, as a UK bank means it.
const readBook = (bytes: Uint8Array, shown = false) => {
  checkUnpackedSize(bytes);
  return XLSX.read(bytes, { type: 'buffer', raw: true, cellDates: false, cellNF: true, cellText: shown, dense: false });
};

const tooBig = (what: string) => new Error(`This spreadsheet is too big to read: ${what}. Export a shorter period, or save it as a CSV, and upload that.`);

/**
 * An .xlsx is a zip, and a small one can unpack to gigabytes. Each part is unpacked once with a cap on
 * its size (what the zip says its sizes are is not believed), before SheetJS unpacks them with none.
 */
function checkUnpackedSize(bytes: Uint8Array): void {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // "PK\x03\x04"; anything else (.xls, an HTML table) is not packed.
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) return;
  const limit = SHEET_LIMITS.unpackedBytes;
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buf.length) return;
  const entries = buf.readUInt16LE(end + 10);
  let left = limit;
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < entries && at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(at + 10);
    const local = buf.readUInt32LE(at + 42);
    at += 46 + buf.readUInt16LE(at + 28) + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (method !== 8 || local + 30 > buf.length) continue;
    const data = buf.subarray(local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28));
    try {
      left -= inflateRawSync(data, { maxOutputLength: Math.max(left, 1) }).length;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') left = -1;
      // Anything else is a damaged file: SheetJS says so.
    }
    if (left < 0) throw tooBig(`it unpacks to more than ${limit / 1024 / 1024} MB`);
  }
}

interface FilledCell {
  r: number;
  c: number;
  ref: string;
  cell: XLSX.CellObject;
  text: string;
}

/**
 * A sheet's cells with a value, by row, in reading order. Only the cells the sheet has are visited:
 * the range it claims (`!ref`) can be 17 thousand million cells for one stray value, so it is used
 * only as SheetJS uses it, to leave out what is outside it. `spent` counts towards the workbook's limits.
 */
function filledRows(ws: XLSX.WorkSheet, name: string, spent: { cells: number; text: number }): { first: number; rows: { r: number; cells: FilledCell[] }[] } {
  const range = XLSX.utils.decode_range(ws['!ref']!);
  const byRow = new Map<number, FilledCell[]>();
  for (const ref of Object.keys(ws)) {
    if (ref.startsWith('!')) continue;
    const { r, c } = XLSX.utils.decode_cell(ref);
    if (r < range.s.r || r > range.e.r || c < range.s.c || c > range.e.c) continue;
    const cell = ws[ref] as XLSX.CellObject;
    const text = cellText(cell);
    if (text === '') continue;
    if (c >= SHEET_LIMITS.columns) throw tooBig(`sheet "${name}" has a value in cell ${ref}, past column ${XLSX.utils.encode_col(SHEET_LIMITS.columns - 1)}`);
    if (++spent.cells > SHEET_LIMITS.cells) throw tooBig(`it has more than ${SHEET_LIMITS.cells.toLocaleString('en-GB')} cells with a value`);
    if ((spent.text += text.length) > SHEET_LIMITS.text) throw tooBig(`it holds more than ${SHEET_LIMITS.text.toLocaleString('en-GB')} characters of text`);
    const row = byRow.get(r);
    if (row) row.push({ r, c, ref, cell, text });
    else if (byRow.size >= SHEET_LIMITS.rows) throw tooBig(`sheet "${name}" has more than ${SHEET_LIMITS.rows.toLocaleString('en-GB')} rows`);
    else byRow.set(r, [{ r, c, ref, cell, text }]);
  }
  const rows = [...byRow].sort(([a], [b]) => a - b).map(([r, cells]) => ({ r, cells: cells.sort((a, b) => a.c - b.c) }));
  return { first: range.s.c, rows };
}

/**
 * The rows of the workbook's first sheet with a table in it (two rows or more with text), or of the
 * sheet named, each cell as text. Empty rows are dropped, as the CSV reader drops them.
 */
export function sheetRows(bytes: Uint8Array, only?: string): { rows: string[][]; sheet: string; sheets: string[] } {
  const wb = readBook(bytes);
  const tables: { name: string; rows: string[][] }[] = [];
  const spent = { cells: 0, text: 0 };
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws?.['!ref']) continue;
    const { first, rows: filled } = filledRows(ws, name, spent);
    if (filled.length < 2) continue;
    // Each row runs from the sheet's first column to its own last value, with '' for the gaps.
    const rows = filled.map(({ cells }) => {
      const row = new Array<string>(cells[cells.length - 1]!.c - first + 1).fill('');
      for (const cell of cells) row[cell.c - first] = cell.text;
      return row;
    });
    tables.push({ name, rows });
  }
  const first = (only !== undefined ? tables.find((t) => t.name === only) : undefined) ?? tables[0];
  if (!first) throw new Error('No table was found in this spreadsheet.');
  return { rows: first.rows, sheet: first.name, sheets: tables.map((t) => t.name) };
}

/** One non-empty cell: where it is, its text as the CSV reader gives it, and how the sheet shows it. */
export interface SheetCell {
  /** "D10" */
  ref: string;
  text: string;
  /** A number cell's value (dates excepted). */
  value?: number;
  /** The cell as the spreadsheet shows it, when that differs from `text` ("£115.00"). */
  shown?: string;
  /** Formatted as money (a currency symbol in its number format). */
  money?: boolean;
  /** A date cell (its text is YYYY-MM-DD). */
  date?: boolean;
}

export interface Sheet {
  name: string;
  hidden: boolean;
  /** Rows with any text, by their row number in the sheet (1-based). */
  rows: { r: number; cells: SheetCell[] }[];
}

const MONEY_FORMAT = /[£$€¥]|\[\$[^\]]*\]/;

/** Every sheet with two rows or more of text, cell by cell. */
export function workbookSheets(bytes: Uint8Array): Sheet[] {
  const wb = readBook(bytes, true);
  const out: Sheet[] = [];
  const spent = { cells: 0, text: 0 };
  wb.SheetNames.forEach((name, i) => {
    const ws = wb.Sheets[name];
    if (!ws?.['!ref']) return;
    const rows: Sheet['rows'] = filledRows(ws, name, spent).rows.map(({ r, cells }) => ({
      r: r + 1,
      cells: cells.map(({ ref, cell, text }) => {
        const format = typeof cell.z === 'string' ? cell.z : '';
        const date = cell.t === 'd' || (cell.t === 'n' && Boolean(format) && SSF.is_date(format));
        const item: SheetCell = { ref, text };
        if (date) item.date = true;
        else if (cell.t === 'n' && typeof cell.v === 'number') {
          item.value = cell.v;
          if (MONEY_FORMAT.test(format)) item.money = true;
        }
        const shown = typeof cell.w === 'string' ? cell.w.trim() : '';
        if (!date && shown && shown !== text) item.shown = shown;
        return item;
      }),
    }));
    if (rows.length >= 2) out.push({ name, hidden: Boolean(wb.Workbook?.Sheets?.[i]?.Hidden), rows });
  });
  return out;
}

/** Numbers as text: full precision, without floating-point noise ("98.38333333333334" → "98.383333"). */
const numberText = (v: number) => String(Number(v.toFixed(6)));

/**
 * The workbook as text for the reader: each sheet's rows, each cell as REF=value, with how the
 * sheet shows it in brackets when that differs ("P10=115 [£115.00]"). Dates are YYYY-MM-DD.
 */
export function workbookText(sheets: Sheet[], fileName: string): string {
  const lines = [`Spreadsheet "${fileName}": ${sheets.length} sheet${sheets.length === 1 ? '' : 's'} with content (${sheets.map((s) => `"${s.name}"`).join(', ')}).`, 'Each line is one row: its number, then its non-empty cells as CELL=value; [brackets] show how the sheet displays a value. Dates are YYYY-MM-DD.', ''];
  for (const s of sheets) {
    lines.push(`=== Sheet "${s.name}"${s.hidden ? ' (hidden)' : ''} ===`);
    for (const row of s.rows) lines.push(`${row.r}: ${row.cells.map((c) => `${c.ref}=${c.value !== undefined ? numberText(c.value) : c.text.replace(/\s+/g, ' ')}${c.shown ? ` [${c.shown}]` : ''}`).join(' | ')}`);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Is this table a list of payments? It is not when no column could hold an amount, or when the
 * workbook has several sheets and the columns could not be worked out with confidence: a sheet a
 * month, a timesheet, a form. Such a spreadsheet is read by Claude, like a PDF.
 */
export function looksLikeLedger(suggestion: { confident: boolean; profile: { columns: { amount?: unknown; debit?: unknown; credit?: unknown } } } | null, sheets: number): boolean {
  if (!suggestion) return false;
  const c = suggestion.profile.columns;
  if (c.amount === undefined && c.debit === undefined && c.credit === undefined) return false;
  return suggestion.confident || sheets < 2;
}
