// Spreadsheet exports (src/server/ingest/xlsx.ts): .xlsx, legacy .xls and HTML tables saved as .xls,
// read into rows for the CSV profiles. The workbooks are made here; all data is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { detectKind } from '../src/server/ingest/detect';
import { SHEET_LIMITS, sheetRows, sheetRowsSafe, workbookSheets, workbookSheetsSafe } from '../src/server/ingest/xlsx';
import type { ImportRecord } from '../src/shared/schema';

const CSRF = { 'x-finance-csrf': '1' };

/** A bank-style export: a title row, a blank row, then the table, with real date cells. */
function workbook(bookType: XLSX.BookType): Buffer {
  const rows = [
    ['Statement for account ending 4821'],
    [],
    ['Date', 'Description', 'Amount'],
    [new Date(Date.UTC(2026, 8, 1)), 'TESCO STORES 3297', -12.5],
    [new Date(Date.UTC(2026, 8, 2)), 'SALARY ACME LTD', 2150.75],
    [new Date(Date.UTC(2026, 8, 3)), 'PRET A MANGER', -4.2],
  ];
  const ws = XLSX.utils.aoa_to_sheet(rows, { cellDates: true, dateNF: 'dd/mm/yyyy' });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([]), 'Notes');
  XLSX.utils.book_append_sheet(wb, ws, 'Transactions');
  return XLSX.write(wb, { type: 'buffer', bookType }) as Buffer;
}

describe('reading a spreadsheet', () => {
  it('takes the first sheet with a table; dates as YYYY-MM-DD, numbers in full', () => {
    for (const bookType of ['xlsx', 'xls'] as const) {
      const { rows, sheet } = sheetRows(workbook(bookType));
      expect(sheet, bookType).toBe('Transactions');
      expect(rows, bookType).toEqual([['Statement for account ending 4821'], ['Date', 'Description', 'Amount'], ['2026-09-01', 'TESCO STORES 3297', '-12.5'], ['2026-09-02', 'SALARY ACME LTD', '2150.75'], ['2026-09-03', 'PRET A MANGER', '-4.2']]);
    }
  });

  it('knows a spreadsheet by its bytes or its name, including an HTML table saved as .xls', () => {
    expect(detectKind('export.xlsx', workbook('xlsx'))).toBe('xlsx');
    expect(detectKind('export.dat', workbook('xls'))).toBe('xlsx');
    const html = Buffer.from('<table><tr><td>Date</td><td>Description</td><td>Amount</td></tr><tr><td>01/09/2026</td><td>TESCO</td><td>-12.50</td></tr></table>');
    expect(detectKind('statement.xls', html)).toBe('xlsx');
    expect(sheetRows(html).rows).toEqual([
      ['Date', 'Description', 'Amount'],
      ['01/09/2026', 'TESCO', '-12.50'],
    ]);
    expect(() => sheetRows(XLSX.write(XLSX.utils.book_new(), { type: 'buffer', bookType: 'xlsx' }) as Buffer)).toThrow();
  });
});

/** SheetJS's zip reader and writer, which its types leave untyped. */
const CFB = XLSX.CFB as unknown as {
  read(bytes: Uint8Array, opts: { type: 'buffer' }): object;
  write(cfb: object, opts: { type: 'buffer'; fileType: 'zip'; compression: boolean }): Uint8Array;
  utils: { cfb_add(cfb: object, name: string, content: Uint8Array): void };
};

describe('a spreadsheet that claims to be enormous', () => {
  const header: Record<string, XLSX.CellObject> = { A1: { t: 's', v: 'Date' }, B1: { t: 's', v: 'Amount' }, A2: { t: 's', v: '01/09/2026' }, B2: { t: 'n', v: -12.5 } };
  const written = (ws: XLSX.WorkSheet) => XLSX.write({ SheetNames: ['S'], Sheets: { S: ws } }, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  /** A small table with one stray cell far away. */
  const withStray = (ref: string) => written({ ...header, [ref]: { t: 's', v: 'stray' }, '!ref': `A1:${ref}` });

  // Visiting every cell of the range took over 4 seconds; this bound only has to tell the two apart.
  it('reads a sheet with a stray cell at Z200000 by its cells, and keeps every value', () => {
    const bytes = withStray('Z200000');
    const started = performance.now();
    const { rows } = sheetRows(bytes);
    const took = performance.now() - started;
    expect(rows).toEqual([['Date', 'Amount'], ['01/09/2026', '-12.5'], [...new Array<string>(25).fill(''), 'stray']]);
    expect(took).toBeLessThan(2000);
    const again = performance.now();
    expect(workbookSheets(bytes)[0]!.rows.map((r) => [r.r, r.cells.map((c) => c.ref)])).toEqual([[1, ['A1', 'B1']], [2, ['A2', 'B2']], [200000, ['Z200000']]]);
    expect(performance.now() - again).toBeLessThan(2000);
  });

  it('keeps the columns where they are when a sheet starts part-way across, with gaps in its rows', () => {
    const ws = { C3: { t: 's', v: 'Date' }, D3: { t: 's', v: 'In' }, E3: { t: 's', v: 'Out' }, E4: { t: 'n', v: 5 }, C4: { t: 's', v: '02/09/2026' }, '!ref': 'B2:F9' } as unknown as XLSX.WorkSheet;
    expect(sheetRows(written(ws)).rows).toEqual([['', 'Date', 'In', 'Out'], ['', '02/09/2026', '', '5']]);
  });

  it('says why when there is too much in it', () => {
    expect(() => sheetRows(withStray('ZZ2'))).toThrow(/too big to read: sheet "S" has a value in cell ZZ2, past column SR.*CSV/);
    const { rows, cells, text } = SHEET_LIMITS;
    try {
      SHEET_LIMITS.rows = 1;
      expect(() => sheetRows(written({ ...header, '!ref': 'A1:B2' }))).toThrow(/more than 1 rows/);
      SHEET_LIMITS.rows = rows;
      SHEET_LIMITS.cells = 3;
      expect(() => workbookSheets(written({ ...header, '!ref': 'A1:B2' }))).toThrow(/more than 3 cells with a value/);
      SHEET_LIMITS.cells = cells;
      SHEET_LIMITS.text = 10;
      expect(() => sheetRows(written({ ...header, '!ref': 'A1:B2' }))).toThrow(/more than 10 characters/);
    } finally {
      Object.assign(SHEET_LIMITS, { rows, cells, text });
    }
  });

  it('refuses a small file that unpacks to an enormous one, whatever sizes it gives', () => {
    const cfb = CFB.read(written({ ...header, '!ref': 'A1:B2' }), { type: 'buffer' });
    CFB.utils.cfb_add(cfb, '/xl/media/blank.bin', Buffer.alloc(4 * 1024 * 1024));
    const bytes = Buffer.from(CFB.write(cfb, { type: 'buffer', fileType: 'zip', compression: true }));
    const { unpackedBytes } = SHEET_LIMITS;
    try {
      expect(sheetRows(bytes).rows).toHaveLength(2);
      SHEET_LIMITS.unpackedBytes = 2 * 1024 * 1024;
      expect(bytes.length).toBeLessThan(SHEET_LIMITS.unpackedBytes);
      expect(() => sheetRows(bytes)).toThrow(/unpacks to more than 2 MB/);
    } finally {
      SHEET_LIMITS.unpackedBytes = unpackedBytes;
    }
  });
});

// ─── Files made to do harm ───────────────────────────────────────────────────────────────────────

interface Part {
  name: string;
  data: string | Buffer;
}
const u16 = (...values: number[]) => Buffer.concat(values.map((v) => (Buffer.from([v & 255, (v >> 8) & 255]))));
const u32 = (...values: number[]) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; }));

/** A zip put together by hand, with any part of its bookkeeping changed (as one made to do harm would be). */
function zip(parts: Part[], change: { here?: number; total?: number; entrySignature?: number; localName?: string; spoil?: (packed: Buffer) => void; plainSize?: number; extraEntries?: number } = {}): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const data = Buffer.from(part.data);
    const packed = deflateRawSync(data, { level: 9 });
    change.spoil?.(packed);
    const [name, localName] = [Buffer.from(part.name), Buffer.from(change.localName ?? part.name)];
    const about = Buffer.concat([u32(crc32(data), packed.length, change.plainSize ?? data.length)]);
    files.push(u32(0x04034b50), u16(20, 0, 8, 0, 0), about, u16(localName.length, 0), localName, packed);
    directory.push(u32(change.entrySignature ?? 0x02014b50), u16(20, 20, 0, 8, 0, 0), about, u16(name.length, 0, 0, 0, 0), u32(0, offset), name);
    offset += 30 + localName.length + packed.length;
  }
  for (let i = 0; i < (change.extraEntries ?? 0); i++) directory.push(...directory.slice(-7));
  const list = Buffer.concat(directory);
  const count = parts.length + (change.extraEntries ?? 0);
  return Buffer.concat([...files, list, u32(0x06054b50), u16(0, 0, change.here ?? count, change.total ?? count), u32(list.length, offset), u16(0)]);
}

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const DOCUMENT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
/** The parts of a workbook with one sheet, "S", holding these rows (and padding after them). */
const bookOf = (rows: string, padding = 0): Part[] => [
  { name: '[Content_Types].xml', data: `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>` },
  { name: 'xl/workbook.xml', data: `<workbook xmlns="${MAIN}" xmlns:r="${DOCUMENT}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>` },
  { name: 'xl/_rels/workbook.xml.rels', data: `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${DOCUMENT}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>` },
  { name: 'xl/worksheets/sheet1.xml', data: Buffer.concat([Buffer.from(`<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`), Buffer.alloc(padding, 32)]) },
];
const row = (r: number, cell: string) => `<row r="${r}"><c r="A${r}">${cell}</c></row>`;
const manyRows = (n: number, cell: (r: number) => string) => Array.from({ length: n }, (_, i) => row(i + 1, cell(i + 1))).join('');
const TWO = manyRows(2, (r) => `<v>${r}</v>`);

describe('a spreadsheet made to do harm', () => {
  it('is read as it should be when nothing is wrong with it', async () => {
    expect((await sheetRowsSafe(zip(bookOf(TWO)))).rows).toEqual([['1'], ['2']]);
  });

  it('is refused when a byte of it is damaged, where SheetJS could unpack it for ever', async () => {
    const good = zip(bookOf(manyRows(300, (r) => `<v>${r * 7919}</v>`)));
    const packed = good.indexOf('xl/worksheets/sheet1.xml') + 'xl/worksheets/sheet1.xml'.length;
    expect(() => sheetRows(good)).not.toThrow();
    for (const [at, value] of [[0, 0x07], [40, 0xff], [200, 0x00], [333, 0x55]] as const) {
      const bad = Buffer.from(good);
      bad[packed + at] = bad[packed + at] === value ? value ^ 1 : value;
      await expect(sheetRowsSafe(bad, undefined, { timeoutMs: 10_000 }), `byte ${at}`).rejects.toThrow(/damaged \(a part (cannot be unpacked|is not what was saved)\).*CSV/);
    }
    // Cut short, too: the end of its last part gone with its directory still there.
    await expect(sheetRowsSafe(zip(bookOf(TWO), { spoil: (p) => p.fill(0, p.length - 4) }))).rejects.toThrow(/damaged/);
  });

  it('gives a formula’s saved value, however many cells share a long one', async () => {
    const formula = `"${'x'.repeat(200_000)}"&amp;A1`;
    const bytes = zip(bookOf(manyRows(20_000, (r) => (r === 1 ? `<f t="shared" si="0" ref="A1:A20000">${formula}</f><v>1</v>` : `<f t="shared" si="0"/><v>${r}</v>`))));
    expect(bytes.length).toBeLessThan(200_000);
    const { rows } = await sheetRowsSafe(bytes);
    expect([rows.length, rows[0], rows.at(-1)]).toEqual([20_000, ['1'], ['20000']]);
  });

  it('reads tens of thousands of array formulas without looking through them all at each cell', async () => {
    const bytes = zip(bookOf(manyRows(40_000, (r) => `<f t="array" ref="A${r}:B${r}">1</f><v>${r}</v>`)));
    expect((await sheetRowsSafe(bytes)).rows).toHaveLength(40_000);
  });

  it('is stopped when it takes too long, with the server free all the while: an HTML table of row spans', async () => {
    const bytes = Buffer.from(`<table>${'<tr><td rowspan=2>a</td></tr>'.repeat(100_000)}</table>`);
    let turns = 0;
    const ticking = setInterval(() => turns++, 20);
    const started = performance.now();
    try {
      const why = /took too long to read \(more than 2 seconds\).*CSV/;
      await Promise.all([expect(sheetRowsSafe(bytes, undefined, { timeoutMs: 1500 })).rejects.toThrow(why), expect(workbookSheetsSafe(bytes, { timeoutMs: 1500 })).rejects.toThrow(why)]);
    } finally {
      clearInterval(ticking);
    }
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(turns).toBeGreaterThan(10);
  });

  it('is refused when it runs out of memory, and only the reader goes', async () => {
    const bytes = Buffer.from(`<table>${'<tr><td>a</td><td>b</td></tr>'.repeat(400_000)}</table>`);
    await expect(sheetRowsSafe(bytes, undefined, { memoryMb: 48 })).rejects.toThrow(/too big to read: it needs more memory/);
    expect((await sheetRowsSafe(zip(bookOf(TWO)))).rows).toHaveLength(2);
  });

  it('is refused when its directory is not what the file holds, so nothing in it goes unchecked', () => {
    const bomb = bookOf(TWO, 200 * 1024 * 1024);
    const packed = zip(bomb);
    expect(packed.length).toBeLessThan(300 * 1024);
    expect(() => sheetRows(packed)).toThrow(/unpacks to more than 64 MB/);
    const altered: [string, Buffer][] = [
      ['no parts in all', zip(bomb, { total: 0 })],
      ['no parts on this disk', zip(bomb, { here: 0 })],
      ['no parts at all', zip(bomb, { here: 0, total: 0 })],
      ['fewer than there are', zip(bomb, { here: 2, total: 2 })],
      ['more than there are', zip(bookOf(TWO), { here: 9, total: 9 })],
      ['another signature', zip(bomb, { entrySignature: 0 })],
      ['another name at the part', zip(bookOf(TWO), { localName: 'x' })],
      ['a size that is not its own', zip(bookOf(TWO), { plainSize: 5 })],
      ['one part listed many times', zip(bookOf(TWO), { extraEntries: 500 })],
      ['a zip by another first signature', Buffer.concat([Buffer.from('PK\x07\x08'), zip(bomb)])],
      ['no directory', zip(bookOf(TWO)).subarray(0, -30)],
    ];
    for (const [name, bytes] of altered) {
      const started = performance.now();
      expect(() => sheetRows(bytes), name).toThrow(/damaged \(/);
      expect(performance.now() - started, name).toBeLessThan(2000);
    }
  });
});

describe('reading in a process of its own', () => {
  it('gives what reading here would, for every kind of file, and the sheet asked for', async () => {
    const html = Buffer.from('<table><tr><td>Date</td><td>Amount</td></tr><tr><td>01/09/2026</td><td>-12.50</td></tr></table>');
    for (const [bookType, bytes] of [['xlsx', workbook('xlsx')], ['xls', workbook('xls')], ['html', html]] as const) {
      expect(await sheetRowsSafe(bytes), bookType).toEqual(sheetRows(bytes));
      expect(await workbookSheetsSafe(bytes), bookType).toEqual(workbookSheets(bytes));
    }
    const wb = XLSX.utils.book_new();
    for (const name of ['One', 'Two']) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[name], ['x']]), name);
    const two = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    expect(await sheetRowsSafe(two, 'Two')).toEqual({ rows: [['Two'], ['x']], sheet: 'Two', sheets: ['One', 'Two'] });
  });

  it('says the same as reading here when it cannot, and keeps to the same limits', async () => {
    await expect(sheetRowsSafe(XLSX.write({ SheetNames: ['S'], Sheets: { S: XLSX.utils.aoa_to_sheet([]) } }, { type: 'buffer', bookType: 'xlsx' }) as Buffer)).rejects.toThrow('No table was found in this spreadsheet.');
    const { rows } = SHEET_LIMITS;
    try {
      SHEET_LIMITS.rows = 1;
      await expect(sheetRowsSafe(zip(bookOf(TWO)))).rejects.toThrow(/more than 1 rows/);
    } finally {
      SHEET_LIMITS.rows = rows;
    }
  });

  it('stops when told to, and reads many at once a few at a time', async () => {
    const slow = Buffer.from(`<table>${'<tr><td rowspan=2>a</td></tr>'.repeat(100_000)}</table>`);
    const stop = new AbortController();
    const read = sheetRowsSafe(slow, undefined, { signal: stop.signal });
    setTimeout(() => stop.abort(), 200);
    await expect(read).rejects.toThrow('Cancelled');
    await expect(sheetRowsSafe(slow, undefined, { signal: stop.signal })).rejects.toThrow('Cancelled');
    const all = await Promise.all(Array.from({ length: 6 }, () => sheetRowsSafe(zip(bookOf(TWO)))));
    expect(all.map((t) => t.rows.length)).toEqual([2, 2, 2, 2, 2, 2]);
  });

  it('caps wide sparse padding and aborts queued reads immediately without waiting for active ones', async () => {
    const { paddedCells } = SHEET_LIMITS;
    try {
      SHEET_LIMITS.paddedCells = 20;
      const ws: XLSX.WorkSheet = { A1: { t: 's', v: 'x' }, Z1: { t: 's', v: 'y' }, A2: { t: 's', v: 'a' }, Z2: { t: 's', v: 'b' }, '!ref': 'A1:Z2' };
      const bytes = XLSX.write({ SheetNames: ['Wide'], Sheets: { Wide: ws } }, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      await expect(sheetRowsSafe(bytes)).rejects.toThrow(/too wide across too many rows/);
    } finally {
      SHEET_LIMITS.paddedCells = paddedCells;
    }

    const slow = Buffer.from(`<table>${'<tr><td rowspan=2>a</td></tr>'.repeat(100_000)}</table>`);
    const activeStop = new AbortController();
    const queuedStop = new AbortController();
    const active1 = sheetRowsSafe(slow, undefined, { signal: activeStop.signal }).catch(() => 'aborted');
    const active2 = sheetRowsSafe(slow, undefined, { signal: activeStop.signal }).catch(() => 'aborted');
    const started = performance.now();
    const queued = sheetRowsSafe(slow, undefined, { signal: queuedStop.signal });
    setTimeout(() => queuedStop.abort(), 50);
    await expect(queued).rejects.toThrow('Cancelled');
    expect(performance.now() - started).toBeLessThan(1500);
    activeStop.abort();
    await Promise.all([active1, active2]);
  });
});

describe('importing a spreadsheet', () => {
  let app: App;
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-xlsx-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false });
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const req = (p: string, init: RequestInit = {}) => app.app.request(`http://127.0.0.1${p}`, { ...init, headers: { host: '127.0.0.1', ...(init.headers ?? {}) } });

  it('goes through the CSV profiles, like a CSV of the same layout', async () => {
    const form = new FormData();
    form.append('file', new Blob([workbook('xlsx')]), 'current-account.xlsx');
    const { results } = (await (await req('/api/imports', { method: 'POST', headers: CSRF, body: form })).json()) as { results: { id: string }[] };
    let rec: ImportRecord | undefined;
    for (let i = 0; i < 100 && rec?.status !== 'review'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      rec = (await (await req(`/api/imports/${results[0]!.id}`)).json()) as ImportRecord;
    }
    expect(rec!.status).toBe('review');
    expect(rec!.document.mediaType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(rec!.extraction.engine).toBe('csv');
    expect(rec!.extraction.engineVersion).toMatch(/^xlsx-1\+/);
    expect(rec!.extraction.detail).toMatch(/^sheet “Transactions”/);
    expect(rec!.draft!.sections[0]!.transactions.map((t) => [t.date, t.amount, t.description])).toEqual([
      ['2026-09-01', -12.5, 'TESCO STORES 3297'],
      ['2026-09-02', 2150.75, 'SALARY ACME LTD'],
      ['2026-09-03', -4.2, 'PRET A MANGER'],
    ]);
    const table = (await (await req(`/api/imports/${results[0]!.id}/table`)).json()) as { sheet: string; rows: string[][] };
    expect(table.sheet).toBe('Transactions');
  });
});
