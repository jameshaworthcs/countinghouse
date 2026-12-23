// Spreadsheet exports (src/server/ingest/xlsx.ts): .xlsx, legacy .xls and HTML tables saved as .xls,
// read into rows for the CSV profiles. The workbooks are made here; all data is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { detectKind } from '../src/server/ingest/detect';
import { SHEET_LIMITS, sheetRows, workbookSheets } from '../src/server/ingest/xlsx';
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

  it('reads a sheet with a stray cell at Z200000 in no time, and keeps every value', () => {
    const bytes = withStray('Z200000');
    sheetRows(withStray('Z3')); // SheetJS warmed up: the time measured is the sheet's.
    const started = performance.now();
    const { rows } = sheetRows(bytes);
    const took = performance.now() - started;
    expect(rows).toEqual([['Date', 'Amount'], ['01/09/2026', '-12.5'], [...new Array<string>(25).fill(''), 'stray']]);
    expect(took).toBeLessThan(100);
    const again = performance.now();
    expect(workbookSheets(bytes)[0]!.rows.map((r) => [r.r, r.cells.map((c) => c.ref)])).toEqual([[1, ['A1', 'B1']], [2, ['A2', 'B2']], [200000, ['Z200000']]]);
    expect(performance.now() - again).toBeLessThan(100);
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
