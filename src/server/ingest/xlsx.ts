// Spreadsheet exports (.xlsx, .xls, and the HTML tables some banks save as .xls), read into rows of
// text for the CSV profiles and column mapping (docs/INGESTION.md). Dates become YYYY-MM-DD, times
// HH:MM, and numbers keep full precision, whatever the cell's format.
//
// A spreadsheet that is not a list of payments (a timesheet, a form, a sheet a month) is read by
// Claude instead, from `workbookText`: every sheet's cells as text, the only thing sent.
//
// SheetJS can be made to run for hours or out of memory by a small file, and nothing on this thread
// could stop it. So the server reads through `sheetRowsSafe` and `workbookSheetsSafe`, which do it in a
// process of its own (xlsx-worker.ts) with a deadline and a memory limit. Not a worker thread: one that
// runs out of memory can end the whole process, whatever its `resourceLimits`. `sheetRows` and
// `workbookSheets` are what that process runs: do not call them in the server's own.
//
// Node runs the worker by stripping its types, without tsx: nothing here may need more than that (no
// enums or parameter properties, and `.ts` on an import of our own).

import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';

export const XLSX_ENGINE_VERSION = 'xlsx-2';

/** The most a spreadsheet may hold: far more than any statement, and a few seconds' reading at worst. */
export const SHEET_LIMITS = {
  /** Cells with a value, over the whole workbook. */
  cells: 300_000,
  /** Rows with a value, in one sheet (not the number of the last one: a stray cell far down is fine). */
  rows: 50_000,
  /** The last column with a value ("SR" is 512). */
  columns: 512,
  /** Characters of text over the whole workbook (one long shared string can be named by every cell). */
  text: 20_000_000,
  /** Total cells in the padded row matrix (including empty gaps between columns A and SR). */
  paddedCells: 2_000_000,
  /** The .xlsx (a zip) once unpacked, or any other file as it is. */
  unpackedBytes: 64 * 1024 * 1024,
};

const shortName = (name: string) => (name.length > 80 ? `${name.slice(0, 77)}…` : name);

/** SheetJS's number-format helpers, which its types leave untyped. */
const SSF = XLSX.SSF as unknown as { is_date(format: string): boolean; parse_date_code(value: number, opts?: { date1904?: boolean }): { y: number; m: number; d: number } | null };

/** A number format's colours, conditions and language: all but its codes, once what it prints is out. */
const NOT_CODES = /\[(?!(?:h+|m+|s+)\])[^\]]*\]/gi;

/** What a number format prints as it is, which may hold a semicolon, a bracket or an "@". */
const PRINTED = /"[^"]*"?|[\\_*][^]/g;
const CONDITION = /\[(<=|>=|<>|<|>|=)(-?\d+(?:\.\d*)?)\]/;

/** Whether a number meets the condition a part of a format has ("[<1]"); undefined when it has none. */
function meets(value: number, part: string): boolean | undefined {
  const [, sign, text] = CONDITION.exec(part) ?? [];
  if (sign === undefined) return undefined;
  const limit = Number(text);
  if (sign === '=') return value === limit;
  if (sign === '<>') return value !== limit;
  return (sign.includes('=') && value === limit) || (sign.startsWith('<') ? value < limit : value > limit);
}

/**
 * The part of a number format that shows this value, without the text it prints. A format has up to
 * four, split by semicolons: above nothing, below nothing, nothing, and text. Nothing goes by the first
 * when there is no third, and so does a number below nothing when there is no second. When the first or
 * the second has a condition, they are for the numbers that meet theirs, the first before the second,
 * and what is left over goes by the third when both have one, else by the second. As SheetJS chooses
 * (its `choose_fmt`), so that the value read is the one it shows.
 */
function partFor(format: string, value: number): string {
  const all = format.replace(PRINTED, ' ').split(';');
  // The last of fewer than four is for text when it has an "@".
  const parts = all.length > 1 && all.length < 4 && all.at(-1)!.includes('@') ? all.slice(0, -1) : all;
  const first = parts[0]!;
  const [, second = first, third = first] = parts;
  const [one, two] = [meets(value, first), meets(value, second)];
  if (one === undefined && two === undefined) return value > 0 ? first : value < 0 ? second : third;
  if (one) return first;
  if (two) return second;
  return one !== undefined && two !== undefined ? third : second;
}

/** The part of a number cell's format that shows its value, when that is a day or a time. */
function dateFormat(cell: XLSX.CellObject): string | undefined {
  if (cell.t !== 'n' || typeof cell.v !== 'number' || typeof cell.z !== 'string') return undefined;
  const format = partFor(cell.z, cell.v);
  return SSF.is_date(format) ? format : undefined;
}

/**
 * A number shown only as a time: a time of day ("09:00"), whatever day it also holds, or a length of
 * time in hours ("37:30" for `[h]:mm`), with its seconds when it has any and its sign when it is below
 * nothing. Undefined for any other cell, one that shows a day as well included.
 */
function timeText(cell: XLSX.CellObject): string | undefined {
  const format = dateFormat(cell);
  if (format === undefined || typeof cell.v !== 'number') return undefined;
  const codes = format.replace(NOT_CODES, ' ');
  const length = /\[[hms]+\]/i.test(codes);
  if (/[dy]|mmm/i.test(codes.replace(/\[[hms]+\]/gi, ' ')) || !(length || /[hs]/i.test(codes))) return undefined;
  const seconds = Math.round(Math.abs(cell.v) * 86_400) % (length ? Infinity : 86_400);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, ...(seconds % 60 ? [seconds % 60] : [])];
  return `${cell.v < 0 && seconds ? '-' : ''}${parts.map((n) => String(n).padStart(2, '0')).join(':')}`;
}

/** One cell as text: a date as YYYY-MM-DD, a time as HH:MM, a number as written in full, text as it is. `date1904`: the workbook counts its days from 1904. */
function cellText(cell: XLSX.CellObject | undefined, date1904: boolean): string {
  if (!cell || cell.v === undefined || cell.v === null) return '';
  if (cell.t === 'd' && cell.v instanceof Date) {
    const d = cell.v;
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }
  if (cell.t === 'n' && typeof cell.v === 'number') {
    const time = timeText(cell);
    if (time !== undefined) return time;
    if (dateFormat(cell) !== undefined) {
      const p = SSF.parse_date_code(cell.v, { date1904 });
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
// cellFormula: formulas are never used, only the values saved with them. Reading them, SheetJS copies a
// shared one out for every cell that shares it, and looks through every array formula at each cell.
const readBook = (bytes: Uint8Array, shown = false) =>
  XLSX.read(unpacked(bytes), { type: 'buffer', raw: true, cellDates: false, cellNF: true, cellFormula: false, cellText: shown, dense: false });

/** Whether a workbook counts its days from 1904, as Excel for Mac once did, and not from 1900. */
const from1904 = (wb: XLSX.WorkBook) => wb.Workbook?.WBProps?.date1904 === true;

const tooBig = (what: string) => new Error(`This spreadsheet is too big to read: ${what}. Export a shorter period, or save it as a CSV, and upload that.`);
const damaged = (what: string) => new Error(`This spreadsheet is damaged (${what}). Download or export it again, or save it as a CSV, and upload that.`);

const LOCAL_HEADER = 0x04034b50;
const DIRECTORY_ENTRY = 0x02014b50;
const DIRECTORY_END = 0x06054b50;
/** What a zip writes for a number kept elsewhere (zip64, for files past 4 GB). */
const ELSEWHERE = 0xffffffff;

/**
 * An .xlsx is a zip, and SheetJS trusts it: a damaged part can keep its unpacking going for ever, and a
 * small one can unpack to gigabytes. So every part is unpacked here, by Node and up to a limit, and SheetJS
 * is given a zip of the same parts with nothing left to unpack. What was checked is what it reads. A zip
 * that is not exactly what its directory says (counts, signatures, names, sizes, checksums) is refused.
 * Any other file (.xls, an HTML table) is given back as it is.
 */
function unpacked(bytes: Uint8Array): Uint8Array {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const limit = SHEET_LIMITS.unpackedBytes;
  const limitText = `more than ${limit / 1024 / 1024} MB`;
  // As SheetJS knows a zip: "PK" and any two low bytes, not only a first part's signature.
  if (!(buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2]! < 9 && buf[3]! < 9)) {
    if (buf.length > limit) throw tooBig(`it is ${limitText}`);
    return bytes;
  }

  // The last one there is, as SheetJS takes it.
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buf.length || buf.readUInt32LE(end) !== DIRECTORY_END) throw damaged('it has no list of its parts');
  const [here, count, size, start] = [buf.readUInt16LE(end + 8), buf.readUInt16LE(end + 10), buf.readUInt32LE(end + 12), buf.readUInt32LE(end + 16)];
  if (buf.readUInt32LE(end + 4) !== 0 || here !== count || count === 0 || count === 0xffff) throw damaged('it says two things about how many parts it has');
  if (start + size > end) throw damaged('the list of its parts is not where it says');

  const parts: { name: Buffer; data: Buffer }[] = [];
  const names = new Set<string>();
  const taken: [number, number][] = [];
  let left = limit;
  let at = start;
  for (let i = 0; i < count; i++) {
    if (at + 46 > start + size || buf.readUInt32LE(at) !== DIRECTORY_ENTRY) throw damaged('the list of its parts is cut short');
    const [flags, method] = [buf.readUInt16LE(at + 8), buf.readUInt16LE(at + 10)];
    const [crc, packed, plain, local] = [buf.readUInt32LE(at + 16), buf.readUInt32LE(at + 20), buf.readUInt32LE(at + 24), buf.readUInt32LE(at + 42)];
    const name = buf.subarray(at + 46, at + 46 + buf.readUInt16LE(at + 28));
    at += 46 + name.length + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (at > start + size) throw damaged('the list of its parts is cut short');
    const key = name.toString('latin1');
    if (names.has(key)) throw damaged('it has two parts of one name');
    names.add(key);

    if (local + 30 > start || buf.readUInt32LE(local) !== LOCAL_HEADER) throw damaged('a part is not where the list says');
    if (flags & 0x2041) throw new Error('This spreadsheet has a password. Save it without one, or as a CSV, and upload that.');
    const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const same = (field: number, listed: number) => {
      const own = buf.readUInt32LE(local + field);
      // Left at 0 when the sizes follow the part (flag 8), and kept in an extra field by a zip64 writer.
      return own === listed || own === ELSEWHERE || (own === 0 && Boolean(flags & 8));
    };
    if (buf.readUInt16LE(local + 8) !== method || !buf.subarray(local + 30, local + 30 + buf.readUInt16LE(local + 26)).equals(name) || !same(18, packed) || !same(22, plain)) throw damaged('a part is not what the list says');
    if (from + packed > start) throw damaged('a part runs past its end');
    taken.push([local, from + packed]);

    const raw = buf.subarray(from, from + packed);
    let data: Buffer;
    if (method === 0) data = raw;
    else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(left, 1) });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw tooBig(`it unpacks to ${limitText}`);
        throw damaged('a part cannot be unpacked');
      }
    } else throw damaged('a part is packed in a way spreadsheets are not');
    if ((left -= data.length) < 0) throw tooBig(`it unpacks to ${limitText}`);
    // A checksum of 0 is one that was never written: no real part has it.
    if (data.length !== plain || (crc !== 0 && crc32(data) !== crc)) throw damaged('a part is not what was saved');
    parts.push({ name, data });
  }
  if (at !== start + size) throw damaged('the list of its parts is longer than it says');
  taken.sort(([a], [b]) => a - b);
  if (taken.some(([from], i) => i > 0 && from < taken[i - 1]![1])) throw damaged('two of its parts overlap');
  return storedZip(parts);
}

/** A zip of these parts as they are, none of them packed. */
function storedZip(parts: { name: Buffer; data: Buffer }[]): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of parts) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_HEADER, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(DIRECTORY_ENTRY, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    files.push(local, name, data);
    directory.push(entry, name);
    offset += 30 + name.length + data.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(DIRECTORY_END, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, list, end]);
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
function filledRows(ws: XLSX.WorkSheet, name: string, date1904: boolean, spent: { cells: number; text: number }): { first: number; rows: { r: number; cells: FilledCell[] }[] } {
  const range = XLSX.utils.decode_range(ws['!ref']!);
  const byRow = new Map<number, FilledCell[]>();
  for (const ref of Object.keys(ws)) {
    if (ref.startsWith('!')) continue;
    const { r, c } = XLSX.utils.decode_cell(ref);
    if (r < range.s.r || r > range.e.r || c < range.s.c || c > range.e.c) continue;
    const cell = ws[ref] as XLSX.CellObject;
    const text = cellText(cell, date1904);
    if (text === '') continue;
    if (c >= SHEET_LIMITS.columns) throw tooBig(`sheet "${shortName(name)}" has a value in cell ${ref}, past column ${XLSX.utils.encode_col(SHEET_LIMITS.columns - 1)}`);
    if (++spent.cells > SHEET_LIMITS.cells) throw tooBig(`it has more than ${SHEET_LIMITS.cells.toLocaleString('en-GB')} cells with a value`);
    if ((spent.text += text.length) > SHEET_LIMITS.text) throw tooBig(`it holds more than ${SHEET_LIMITS.text.toLocaleString('en-GB')} characters of text`);
    const row = byRow.get(r);
    if (row) row.push({ r, c, ref, cell, text });
    else if (byRow.size >= SHEET_LIMITS.rows) throw tooBig(`sheet "${shortName(name)}" has more than ${SHEET_LIMITS.rows.toLocaleString('en-GB')} rows`);
    else byRow.set(r, [{ r, c, ref, cell, text }]);
  }
  const rows = [...byRow].sort(([a], [b]) => a - b).map(([r, cells]) => ({ r, cells: cells.sort((a, b) => a.c - b.c) }));
  return { first: range.s.c, rows };
}

/** A sheet's table: its rows as text, the sheet's name, and every sheet with a table. */
export interface SheetTable {
  rows: string[][];
  sheet: string;
  sheets: string[];
}

/**
 * The rows of the workbook's first sheet with a table in it (two rows or more with text), or of the
 * sheet named, each cell as text. Empty rows are dropped, as the CSV reader drops them. In the worker
 * process only: elsewhere, `sheetRowsSafe`.
 */
export function sheetRows(bytes: Uint8Array, only?: string): SheetTable {
  const wb = readBook(bytes);
  const tables: { name: string; rows: string[][] }[] = [];
  const spent = { cells: 0, text: 0 };
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws?.['!ref']) continue;
    const { first, rows: filled } = filledRows(ws, name, from1904(wb), spent);
    if (filled.length < 2) continue;
    // Each row runs from the sheet's first column to its own last value, with '' for the gaps.
    let padded = 0;
    const rows = filled.map(({ cells }) => {
      const width = cells[cells.length - 1]!.c - first + 1;
      if ((padded += width) > SHEET_LIMITS.paddedCells) throw tooBig(`sheet "${shortName(name)}" is too wide across too many rows`);
      const row = new Array<string>(width).fill('');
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

/** Every sheet with two rows or more of text, cell by cell. In the worker process only: elsewhere, `workbookSheetsSafe`. */
export function workbookSheets(bytes: Uint8Array): Sheet[] {
  const wb = readBook(bytes, true);
  const out: Sheet[] = [];
  const spent = { cells: 0, text: 0 };
  wb.SheetNames.forEach((name, i) => {
    const ws = wb.Sheets[name];
    if (!ws?.['!ref']) return;
    const rows: Sheet['rows'] = filledRows(ws, name, from1904(wb), spent).rows.map(({ r, cells }) => ({
      r: r + 1,
      cells: cells.map(({ ref, cell, text }) => {
        const format = typeof cell.z === 'string' ? cell.z : '';
        // A time is its text alone: neither a day nor a number to add up.
        if (timeText(cell) !== undefined) return { ref, text };
        // A number no day has (one below nothing) is a number still, whatever its format.
        const date = cell.t === 'd' || (dateFormat(cell) !== undefined && SSF.parse_date_code(cell.v as number) !== null);
        const item: SheetCell = { ref, text };
        if (date) item.date = true;
        else if (cell.t === 'n' && typeof cell.v === 'number') {
          item.value = cell.v;
          if (MONEY_FORMAT.test(format)) item.money = true;
        }
        const shown = typeof cell.w === 'string' ? cell.w.trim() : '';
        if (!date && shown && shown !== text) {
          if ((spent.text += shown.length) > SHEET_LIMITS.text) throw tooBig(`it holds more than ${SHEET_LIMITS.text.toLocaleString('en-GB')} characters of text`);
          item.shown = shown;
        }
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
 * sheet shows it in brackets when that differs ("P10=115 [£115.00]"). Dates are YYYY-MM-DD, times HH:MM.
 */
export function workbookText(sheets: Sheet[], fileName: string): string {
  const lines = [`Spreadsheet "${fileName}": ${sheets.length} sheet${sheets.length === 1 ? '' : 's'} with content (${sheets.map((s) => `"${s.name}"`).join(', ')}).`, 'Each line is one row: its number, then its non-empty cells as CELL=value; [brackets] show how the sheet displays a value. Dates are YYYY-MM-DD; times and lengths of time are HH:MM.', ''];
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

// ─── Reading in a process of its own ─────────────────────────────────────────────────────────────

export interface SafeReadOptions {
  /** How long the reading may take before it is stopped (default `READ_TIMEOUT_MS`), from when it starts. */
  timeoutMs?: number;
  /** The reader's memory for objects and text, in MB (default `READ_MEMORY_MB`). */
  memoryMb?: number;
  /** Stops the reading, as when its import is cancelled. */
  signal?: AbortSignal | undefined;
}

export const READ_TIMEOUT_MS = 30_000;
export const READ_MEMORY_MB = 768;
/** Readings at once, each a process with that much memory: any more wait their turn. */
const MAX_READERS = 2;

/** What xlsx-worker.ts is sent. */
export interface WorkerInput {
  bytes: Uint8Array;
  what: 'rows' | 'sheets';
  only?: string | undefined;
  limits: typeof SHEET_LIMITS;
}
export type WorkerAnswer = { ok: true; value: unknown } | { ok: false; message: string };

const WORKER = fileURLToPath(new URL('./xlsx-worker.ts', import.meta.url));

let reading = 0;
const waiting: (() => void)[] = [];

async function readApart(input: Pick<WorkerInput, 'bytes' | 'what' | 'only'>, opts: SafeReadOptions): Promise<unknown> {
  if (opts.signal?.aborted) throw new Error('Cancelled');
  while (reading >= MAX_READERS) {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        opts.signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = waiting.indexOf(wake);
        if (idx >= 0) waiting.splice(idx, 1);
        reject(new Error('Cancelled'));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      waiting.push(wake);
    });
  }
  if (opts.signal?.aborted) throw new Error('Cancelled');
  reading++;
  try {
    return await inProcess({ ...input, limits: { ...SHEET_LIMITS } }, opts);
  } finally {
    reading--;
    waiting.shift()?.();
  }
}

function inProcess(input: WorkerInput, { timeoutMs = READ_TIMEOUT_MS, memoryMb = READ_MEMORY_MB, signal }: SafeReadOptions): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'));
    // Through a shell only to set two limits Node cannot: no core dump (it would hold the document), and
    // CPU time, which ends a reader left running if this process goes first. Nothing of the file's, or
    // this process's environment (its secrets), is on the command line or in the reader's environment.
    const cpuSeconds = Math.ceil(timeoutMs / 1000) * 4 + 10;
    const child = fork(WORKER, [], {
      execPath: '/bin/sh',
      execArgv: ['-c', `ulimit -c 0; ulimit -t ${cpuSeconds}; exec "$0" "$@"`, process.execPath, `--max-old-space-size=${memoryMb}`, '--disable-warning=ExperimentalWarning'],
      env: {},
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let said = '';
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (said = (said + d).slice(-4000)));
    let settle: (() => void) | undefined;
    // Its turn is over only once it is gone, so a run of bad files never has more than MAX_READERS going.
    const finish = (then: () => void) => {
      if (settle) return;
      settle = then;
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill('SIGKILL');
      else then();
    };
    const cancel = () => finish(() => reject(new Error('Cancelled')));
    const deadline = setTimeout(() => finish(() => reject(new Error(`This spreadsheet took too long to read (more than ${Math.round(timeoutMs / 1000)} seconds), so reading it was stopped. Save it as a CSV, and upload that.`))), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('message', (answer) => {
      const a = answer as WorkerAnswer;
      finish(() => (a.ok ? resolve(a.value) : reject(new Error(a.message))));
    });
    // `on`, not `once`: a write to a reader already gone can say so after the first.
    child.on('error', (err) => finish(() => reject(new Error(`This spreadsheet could not be read: ${err.message}`))));
    child.once('close', (code, by) => {
      if (settle) return settle();
      const outOfMemory = /heap out of memory|heap limit|Array buffer allocation failed/i.test(said);
      finish(() => reject(outOfMemory ? tooBig('it needs more memory than a statement should') : new Error(`This spreadsheet could not be read: the reader stopped (${by ?? code}).`)));
    });
    // A reader that has gone already is said by its close.
    child.send(input, () => undefined);
  });
}

/** `sheetRows` where a hostile or damaged file cannot hold up or bring down the server. */
export async function sheetRowsSafe(bytes: Uint8Array, only?: string, opts: SafeReadOptions = {}): Promise<SheetTable> {
  return (await readApart({ bytes, what: 'rows', only }, opts)) as SheetTable;
}

/** `workbookSheets` where a hostile or damaged file cannot hold up or bring down the server. */
export async function workbookSheetsSafe(bytes: Uint8Array, opts: SafeReadOptions = {}): Promise<Sheet[]> {
  return (await readApart({ bytes, what: 'sheets' }, opts)) as Sheet[];
}
