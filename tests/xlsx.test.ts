// Spreadsheet exports (src/server/ingest/xlsx.ts): .xlsx, legacy .xls and HTML tables saved as .xls,
// read into rows for the CSV profiles. The workbooks are made here; all data is invented.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import * as XLSX from 'xlsx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { detectKind } from '../src/server/ingest/detect';
import { SHEET_LIMITS, sheetRows, sheetRowsSafe, workbookSheets, workbookSheetsSafe, workbookText } from '../src/server/ingest/xlsx';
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

describe('times and dates in a spreadsheet', () => {
  const written = (cells: [value: number, format: string][], bookType: XLSX.BookType = 'xlsx', date1904 = false) => {
    const ws: XLSX.WorkSheet = { '!ref': `A1:A${cells.length + 1}`, A1: { t: 's', v: 'Heading' } };
    cells.forEach(([v, z], i) => (ws[`A${i + 2}`] = { t: 'n', v, z }));
    return XLSX.write({ SheetNames: ['S'], Sheets: { S: ws }, Workbook: { WBProps: { date1904 } } }, { type: 'buffer', bookType }) as Buffer;
  };
  const read = (bytes: Buffer) => sheetRows(bytes).rows.slice(1).map((r) => r[0]);

  it('reads a time of day as one, not as a day in 1900', () => {
    const cells: [number, string][] = [[0.375, 'h:mm'], [0, 'hh:mm:ss'], [17.5 / 24, 'h:mm AM/PM'], [(9 * 3600 + 5 * 60 + 7) / 86_400, '[$-F400]h:mm:ss AM/PM'], [0.5, 'hh:mm;@']];
    for (const bookType of ['xlsx', 'xls'] as const) expect(read(written(cells, bookType)), bookType).toEqual(['09:00', '00:00', '17:30', '09:05:07', '12:00']);
  });

  it('reads a length of time in hours, past a day too', () => {
    expect(read(written([[37.5 / 24, '[h]:mm'], [7.25 / 24, '[hh]:mm:ss'], [90 / 1440, '[mm]:ss']]))).toEqual(['37:30', '07:15', '01:30']);
  });

  it('reads a cell shown only as a time as the time, whatever day it also holds', () => {
    expect(read(written([[46266.375, 'hh:mm'], [46266.375, '[$-409]h:mm AM/PM;@'], [46266, 'h:mm'], [46266.375, 'dd/mm/yyyy hh:mm']]))).toEqual(['09:00', '09:00', '00:00', '2026-09-01']);
  });

  it('takes only an elapsed-time code for a length of time, not text, a colour or a language', () => {
    const formats = ['h:mm "[h]"', 'h:mm \\[\\h\\]', '[Red]h:mm', '[$-409]h:mm', '[$h]h:mm'];
    expect(read(written(formats.map((z) => [1.375, z])))).toEqual(formats.map(() => '09:00'));
    expect(read(written([[1.375, '[Red][h]:mm'], [1.375, '[h]:mm "days"'], [1.375, '[$-409][hh]:mm:ss;@']]))).toEqual(['33:00', '33:00', '33:00']);
  });

  it('goes by the part of a format that shows the value, not by another', () => {
    const cells: [value: number, format: string, text: string][] = [
      [1.375, 'hh:mm;[Red][h]:mm', '09:00'],
      [46266.375, 'hh:mm;[Red]yyyy-mm-dd', '09:00'],
      // Below nothing: the second part, or the only one there is for numbers.
      [-1.375, 'hh:mm;[Red][h]:mm', '-33:00'],
      [-1.375, '[h]:mm;hh:mm', '-09:00'],
      [-1.375, '[h]:mm', '-33:00'],
      [-1.375, '[h]:mm;@', '-33:00'],
      [-1.5, 'hh:mm;0.00', '-1.5'],
      // Nothing: the third part, or the first when there is none for it.
      [0, 'yyyy-mm-dd;0.00;hh:mm', '00:00'],
      [0, 'hh:mm;0.00;0', '0'],
      [0, 'hh:mm;yyyy-mm-dd', '00:00'],
      [0, 'hh:mm;yyyy-mm-dd;@', '00:00'],
      [46266, '0;0;hh:mm', '46266'],
      [46266, 'yyyy-mm-dd;0;hh:mm;@', '2026-09-01'],
    ];
    expect(read(written(cells.map(([v, z]) => [v, z])))).toEqual(cells.map(([, , text]) => text));
  });

  it('does not end a part of a format at a semicolon it prints', () => {
    const formats = ['hh:mm";";[h]:mm', 'hh:mm\\;;[h]:mm', '";"hh:mm;yyyy-mm-dd', 'hh:mm_;;[h]:mm'];
    expect(read(written(formats.map((z) => [1.375, z])))).toEqual(formats.map(() => '09:00'));
    expect(read(written(formats.map((z) => [-1.375, z])))).toEqual(['-33:00', '-33:00', '-1.375', '-33:00']);
  });

  it('goes by the conditions of a format that has them', () => {
    const cells: [value: number, format: string, text: string][] = [
      [0.375, '[<1]hh:mm;[h]:mm', '09:00'],
      [1.375, '[<1]hh:mm;[h]:mm', '33:00'],
      [1, '[<=1][h]:mm;hh:mm', '24:00'],
      [0, '[=0]0;[<1]hh:mm;[h]:mm', '0'],
      [0.375, '[=0]0;[<1]hh:mm;[h]:mm', '09:00'],
      [1.375, '[=0]0;[<1]hh:mm;[h]:mm', '33:00'],
      [1.375, '[>=1.5]yyyy-mm-dd;[<0]0;[h]:mm', '33:00'],
      [-0.375, 'yyyy-mm-dd;[<0]hh:mm', '-09:00'],
      // A condition it prints is not one.
      [1.375, '"[<1]"hh:mm;[h]:mm', '09:00'],
    ];
    expect(read(written(cells.map(([v, z]) => [v, z])))).toEqual(cells.map(([, , text]) => text));
  });

  it('goes by the part left over when a value meets no condition', () => {
    const formats = ['[>=1]yyyy-mm-dd;hh:mm;0', '[>=1]hh:mm;[<0]yyyy-mm-dd', '[>=1.]yyyy-mm-dd;hh:mm'];
    const cells = workbookSheets(written(formats.map((z) => [0.375, z])))[0]!.rows.slice(1).map((r) => r.cells[0]!);
    expect(cells.map((c) => [c.text, c.date])).toEqual(formats.map(() => ['09:00', undefined]));
  });

  it('takes a condition only as SheetJS reads one, with a digit before any point', () => {
    const cell = workbookSheets(written([[0, '[<.5]yyyy-mm-dd;hh:mm;hh:mm']]))[0]!.rows[1]!.cells[0]!;
    expect([cell.text, cell.date]).toEqual(['00:00', undefined]);
  });

  it('chooses the part of a format that SheetJS shows', () => {
    const SSF = XLSX.SSF as unknown as { format(format: string, value: number): string };
    // Few enough formats for SheetJS's own list of them, which is one for the whole process.
    const conditions = ['', '[<0]', '[=0]', '[>=1.]', '[<1.5]'];
    const values = [-1.375, -0.375, 0, 0.375, 1, 1.375];
    const cases: { value: number; codes: string; shown: string }[] = [];
    for (const a of conditions) {
      for (const b of conditions) {
        for (const [parts, text] of [[2, ''], [3, ''], [2, ';@']] as const) {
          const withParts = (codes: string[]) => [`${a}${codes[0]}`, `${b}${codes[1]}`, codes[2]].slice(0, parts).join(';') + text;
          for (const value of values) cases.push({ value, codes: withParts(['hh:mm', '[h]:mm', '0.0']), shown: SSF.format(withParts(['"A"', '"B"', '"C"']), value).replace('-', '') });
        }
      }
    }
    const texts = read(written(cases.map((c) => [c.value, c.codes])));
    const shownAs = (value: number, part: string) => read(written([[value, { A: 'hh:mm', B: '[h]:mm', C: '0.0' }[part]!]]))[0];
    const expected = new Map(values.flatMap((v) => ['A', 'B', 'C'].map((part) => [`${v} ${part}`, shownAs(v, part)])));
    expect(cases.map((c, i) => `${c.value} ${c.codes}: ${texts[i]}`)).toEqual(cases.map((c) => `${c.value} ${c.codes}: ${expected.get(`${c.value} ${c.shown}`)}`));
  });

  it('takes a cell for a date only when the part that shows it is one', () => {
    const cells = workbookSheets(written([[46266.375, 'hh:mm;yyyy-mm-dd'], [12.5, '0.00;yyyy-mm-dd'], [46266, 'yyyy-mm-dd;0.00']]))[0]!.rows.slice(1).map((r) => r.cells[0]!);
    expect(cells.map((c) => [c.text, c.value, c.date])).toEqual([['09:00', undefined, undefined], ['12.5', 12.5, undefined], ['2026-09-01', undefined, true]]);
  });

  it('keeps the sign of a time below nothing, and never takes it or a day below nothing for a date', () => {
    for (const date1904 of [false, true]) {
      const bytes = written([[-0.375, 'h:mm'], [-37.5 / 24, '[h]:mm'], [-0.000001, '[h]:mm'], [-3, 'dd/mm/yyyy']], 'xlsx', date1904);
      const cells = workbookSheets(bytes)[0]!.rows.slice(1).map((r) => r.cells[0]!);
      expect(cells.map((c) => c.text)).toEqual(['-09:00', '-37:30', '00:00', '-3']);
      expect(cells.some((c) => c.date)).toBe(false);
    }
  });

  it('reads the times and lengths of time of a timesheet’s file', async () => {
    const bytes = await readFile(path.join(import.meta.dirname, 'fixtures/timesheet-times.xlsx'));
    expect(sheetRows(bytes).rows).toEqual([['Date', 'Start', 'End', 'Hours'], ['2026-09-01', '09:00', '17:30', '08:30'], ['2026-09-02', '08:45', '17:15', '08:30'], ['Total', '', '', '37:30']]);
    expect(workbookSheets(bytes)[0]!.rows.map((r) => r.cells.filter((c) => c.date).length)).toEqual([0, 1, 1, 0]);
  });

  it('still reads a day, with a time or without, as the day', () => {
    expect(read(written([[46266, 'dd/mm/yyyy'], [46266.75, 'dd/mm/yyyy hh:mm'], [46266, 'mmm'], [46266, '[$-809]dd mmmm yyyy;@']]))).toEqual(Array(4).fill('2026-09-01'));
  });

  it('counts days from 1904 in a workbook that does', () => {
    for (const bookType of ['xlsx', 'xls'] as const) {
      const bytes = written([[46266 - 1462, 'dd/mm/yyyy'], [0.375, 'h:mm'], [37.5 / 24, '[h]:mm']], bookType, true);
      expect(read(bytes), bookType).toEqual(['2026-09-01', '09:00', '37:30']);
      expect(workbookSheets(bytes)[0]!.rows[1]!.cells[0], bookType).toMatchObject({ text: '2026-09-01', date: true });
    }
  });

  it('gives the reader of a timesheet its times, and does not take them for dates', () => {
    const sheets = workbookSheets(written([[46266, 'dd/mm/yyyy'], [0.375, 'h:mm'], [37.5 / 24, '[h]:mm']]));
    expect(sheets[0]!.rows.slice(1).map((r) => r.cells[0])).toEqual([{ ref: 'A2', text: '2026-09-01', date: true }, { ref: 'A3', text: '09:00' }, { ref: 'A4', text: '37:30' }]);
    expect(workbookText(sheets, 'hours.xlsx')).toMatch(/A3=09:00\n4: A4=37:30\n/);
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
    expect(rec!.extraction.engineVersion).toMatch(/^xlsx-2\+/);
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
