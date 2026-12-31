// A timestamp that says its zone is dated by the UK day it fell on, and a file whose rows were recorded
// on the day it printed (before csv-10) is still found recorded already. All data here is invented.

import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { findProfile, parseWithProfile, readCsvRows, suggestMapping } from '../src/server/ingest/csv';
import { candidateOf, classifyDuplicates, tradePartOf } from '../src/server/ingest/dedup';
import { buildDraft } from '../src/server/ingest/draft';
import { parseOfx } from '../src/server/ingest/ofx';
import { compareRows } from '../src/server/ingest/reread';
import { sameTrade } from '../src/server/ingest/split-trades';
import { inUkTime } from '../src/server/ingest/uk-time';
import { ukDateTimeOfUtc, zonedDateTime } from '../src/shared/dates';
import { ExtractionSchema, type Transaction } from '../src/shared/schema';
import { taxYearOf } from '../src/shared/uk';
import { acct, importing, type Importing } from './importing';

const read = (text: string) => {
  const { rows } = readCsvRows(text);
  const match = findProfile(rows) ?? { ...suggestMapping(rows)!, headerless: false };
  return { profile: match.profile, rows: parseWithProfile(rows, match).extraction.accounts.flatMap((a) => a.transactions) };
};
const T212 = 'Action,Time,ISIN,Ticker,Name,ID,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total,Currency (Total)';
const T212_UTC = T212.replace(',Time,', ',Time (UTC),');

let app: Importing | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('the day of a timestamp with a zone', () => {
  it.each([
    ['2026-04-05T23:30:00Z', '2026-04-06', '2026/27'],
    ['2026-07-01T23:30:00Z', '2026-07-02', '2026/27'],
    ['2026-01-15T23:30:00Z', '2026-01-15', '2025/26'],
    ['2026-04-06T00:30:00+02:00', '2026-04-05', '2025/26'],
    ['2026-04-05T22:59:59Z', '2026-04-05', '2025/26'],
    ['2026-04-05T19:30:00-0400', '2026-04-06', '2026/27'],
    ['2026-04-05 23:30:00.123+00', '2026-04-06', '2026/27'],
    ['2026-04-05 23:30:00 UTC', '2026-04-06', '2026/27'],
    ['05/04/2026 23:30 +00:00', '2026-04-06', '2026/27'],
    ['"05/04/2026, 23:30:00 UTC"', '2026-04-06', '2026/27'],
    // No offset is over 14 hours: a stretch of the day, or damaged.
    ['26/09/2026 10:15-23:30', '2026-09-26', '2026/27'],
    ['2026-04-05T23:30:00+99:00', '2026-04-05', '2025/26'],
    ['2026-04-05T23:30:00-14:01', '2026-04-05', '2025/26'],
    ['2026-04-05T23:30:00-14:00', '2026-04-06', '2026/27'],
    // No such second.
    ['2026-04-05T22:59:99Z', '2026-04-05', '2025/26'],
    // No zone: the day it says.
    ['2026-04-05T23:30:00', '2026-04-05', '2025/26'],
    ['2026-04-05', '2026-04-05', '2025/26'],
  ])('a generic CSV’s %s is %s, in %s', (stamp, day, year) => {
    const [row] = read(`Date,Description,Amount\n${stamp},EXAMPLE SHOP,-12.34\n`).rows;
    expect(row!.date).toBe(day);
    expect(taxYearOf(row!.date).label).toBe(year);
    // What the file printed is kept as it was.
    expect(row!.raw).toMatchObject({ Date: stamp.replaceAll('"', '') });
  });

  it('is right for every row of a file around the UK’s midnight', () => {
    const { rows } = read(readFileSync(new URL('./fixtures/uk-midnight.csv', import.meta.url), 'utf8'));
    expect(rows.map((r) => [r.description, r.date])).toEqual([
      ['EXAMPLE BAKERY', '2026-01-15'],
      ['EXAMPLE CINEMA', '2026-04-05'],
      ['EXAMPLE TAXI', '2026-04-06'],
      ['EXAMPLE CAFE', '2026-04-06'],
      ['EXAMPLE HOTEL', '2026-04-05'],
      ['EXAMPLE KIOSK', '2026-04-06'],
      ['EXAMPLE DINER', '2026-07-02'],
      ['EXAMPLE GROCER', '2026-07-02'],
    ]);
  });

  it('gives the UK’s time with it, from one column or two, and leaves a midnight as a date alone', () => {
    const time = (header: string, line: string) => read(`${header}\n${line}\n`).rows.map((r) => [r.date, r.time]);
    expect(time('Date,Time,Details,Value', '2026-07-01T23:30:00Z,23:30:00,EXAMPLE SHOP,-12.34')).toEqual([['2026-07-02', '00:30:00']]);
    expect(time('Date,Time,Details,Value', '2026-07-01T23:30:00Z,2026-07-01T23:30:00Z,EXAMPLE SHOP,-12.34')).toEqual([['2026-07-02', '00:30:00']]);
    expect(time('Date,Time,Details,Value', '2026-07-01T00:00:00Z,00:00:00,EXAMPLE SHOP,-12.34')).toEqual([['2026-07-01', '00:00:00']]);
    expect(time('Date,Time,Details,Value', '2026-07-01,23:30:00,EXAMPLE SHOP,-12.34')).toEqual([['2026-07-01', '23:30:00']]);
  });

  it('is read in the older Trading 212 layout too, whose times are UTC’s and do not say so', () => {
    const { profile, rows } = read(`${T212}\nMarket buy,2026-01-15 23:30:00,GB00EXAMPLE1,EXA,Example plc,EOF1,1,10,GBP,1,10.00,GBP\nDeposit,2026-04-05 23:30:00,,,,dep-1,,,,,100.00,GBP\n`);
    expect(profile).toMatchObject({ id: 'trading-212', timeZone: 'UTC' });
    expect(rows.map((r) => [r.date, r.time])).toEqual([['2026-01-15', '23:30:00'], ['2026-04-06', '00:30:00']]);
  });

  it.each([
    ['20260405233000[0:GMT]', '2026-04-06', '2026/27'],
    ['20260405233000.000[0:GMT]', '2026-04-06', '2026/27'],
    ['202604052330[0]', '2026-04-06', '2026/27'],
    ['20260115233000[0:GMT]', '2026-01-15', '2025/26'],
    ['20260405175959[-5:EST]', '2026-04-05', '2025/26'],
    ['20260405180000[-5:EST]', '2026-04-06', '2026/27'],
    ['20260406042959[5.5:IST]', '2026-04-05', '2025/26'],
    ['20260406043000[+5.5:IST]', '2026-04-06', '2026/27'],
    // The minutes themselves after the point: no zone is 5.3 hours out.
    ['20260406042959[+5.30:IST]', '2026-04-05', '2025/26'],
    ['20260406043000[+5.30:IST]', '2026-04-06', '2026/27'],
    ['20260405193000[-3.5:NST]', '2026-04-06', '2026/27'],
    // A midnight is how a date alone is written, wherever it is from.
    ['20260406000000[5.5:IST]', '2026-04-06', '2026/27'],
    ['20260405000000.000[-5:EST]', '2026-04-05', '2025/26'],
    // A space before the zone changes neither.
    ['20260405000000 [0:GMT]', '2026-04-05', '2025/26'],
    ['20260405233000 [0:GMT]', '2026-04-06', '2026/27'],
    // No zone, or none there is: the day written.
    ['20260405', '2026-04-05', '2025/26'],
    ['20260405233000', '2026-04-05', '2025/26'],
    ['20260405233000[99:XXX]', '2026-04-05', '2025/26'],
    ['20260405233000[GMT]', '2026-04-05', '2025/26'],
  ])('OFX’s %s is %s, in %s', (stamp, day, year) => {
    const row = parseOfx(`<OFX><STMTRS><BANKTRANLIST><STMTTRN><DTPOSTED>${stamp}<TRNAMT>-1.00</STMTTRN></BANKTRANLIST></STMTRS></OFX>`).accounts[0]!.transactions[0]!;
    expect([row.date, taxYearOf(row.date).label]).toEqual([day, year]);
    expect(row.raw).toMatchObject({ DTPOSTED: stamp });
    // Recorded on the day printed or on the UK's, it is compared on the UK's.
    const printed = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
    for (const date of [printed, day]) expect(inUkTime({ date, raw: { DTPOSTED: stamp, DTUSER: '20260401101500[0:GMT]' } }).row.date).toBe(day);
  });

  it('is no day when there is none', () => {
    expect(zonedDateTime('2026-02-30T23:30:00Z')).toBeNull();
    expect(ukDateTimeOfUtc('2026-07-01T25:00:00Z')).toBeNull();
    expect(ukDateTimeOfUtc('2026-04-05T22:59:99Z')).toBeNull();
    expect(zonedDateTime('2026-07-01T09:05:00Z')).toEqual({ printed: { date: '2026-07-01', time: '09:05:00' }, uk: { date: '2026-07-01', time: '10:05:00' } });
  });
});

const stored = (id: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${id.padStart(16, '0')}`, accountId: 'main', date, amount, currency: 'GBP', description, source: { importId: 'imp_20260901_120000_aaaa' }, createdAt: '2026-09-01T00:00:00+01:00', ...extra });

describe('a file whose rows were recorded on the day it printed', () => {
  it.each([
    ['Z', '2026-04-05', '2026-04-05T23:30:00Z', '2026-04-06'],
    ['a comma before the time', '2026-04-05', '05/04/2026, 23:30:00 UTC', '2026-04-06'],
    ['an offset', '2026-04-06', '2026-04-06T00:30:00+02:00', '2026-04-05'],
  ])('is found recorded already when imported again (%s)', async (_name, was, stamp, now) => {
    app = await importing([acct('main', 'current')]);
    const line = (d: string, what: string, amount: string) => `"${d}",${what},${amount}`;
    // Pre-fix rows, one with pence and one whole and small, which no fuzzy match would take for certain.
    await app.store.addTransactions([stored('1', was, -12.34, 'EXAMPLE SHOP', { raw: { Date: stamp, Description: 'EXAMPLE SHOP', Amount: '-12.34' } }), stored('2', was, -5, 'EXAMPLE CAFE', { raw: { Date: stamp, Description: 'EXAMPLE CAFE', Amount: '-5.00' } })], 'test');
    const r = await app.upload('again.csv', Buffer.from(['Date,Description,Amount', line(stamp, 'EXAMPLE SHOP', '-12.34'), line(stamp, 'EXAMPLE CAFE', '-5.00'), line(stamp, 'EXAMPLE CAFE', '-5.00'), ''].join('\n')), 'main');
    const rows = r.draft!.sections[0]!.transactions;
    expect(rows.map((t) => t.date)).toEqual([now, now, now]);
    // The second coffee is another one.
    expect(rows.map((t) => [t.status, t.include])).toEqual([['duplicate', false], ['duplicate', false], ['new', true]]);
    // The record itself is not moved.
    expect(app.store.transactions('main').map((t) => t.date)).toEqual([was, was]);
  });

  it.each([
    ['the older layout, again', T212, '2026-04-05 23:30:00'],
    ['the current layout', T212_UTC, '2026-04-05 23:30:00'],
    ['the current layout with its offset', T212_UTC, '2026-04-05 23:30:00+00:00'],
  ])('is found when it is a Trading 212 export: %s', async (_name, head, stamp) => {
    app = await importing([acct('t212', 'gia', { name: 'Trading 212', institutionId: 'trading-212' })]);
    const raw = { Action: 'Interest on cash', Time: '2026-04-05 23:30:00', Total: '0.42', 'Currency (Total)': 'GBP' };
    // Interest has no id to be matched by, and is under £20.
    await app.store.addTransactions([stored('1', '2026-04-05', 0.42, 'Interest on cash', { accountId: 't212', time: '23:30:00', raw })], 'test');
    const r = await app.upload('export.csv', Buffer.from(`${head}\nInterest on cash,${stamp},,,,,,,,,0.42,GBP\n`), 't212');
    expect(r.draft!.sections[0]!.transactions.map((t) => [t.date, t.status])).toEqual([['2026-04-06', 'duplicate']]);
  });

  it('is found by a draft made before, and by a row whose day has been put right since', () => {
    const raw = { Date: '2026-07-01T23:30:00Z', Time: '23:30:00' };
    const draft = { date: '2026-07-01', amount: -5, description: 'EXAMPLE CAFE', detail: { time: '23:30:00', raw } };
    const [was, now, corrected] = [stored('1', '2026-07-01', -5, 'EXAMPLE CAFE', { time: '23:30:00', raw }), stored('2', '2026-07-02', -5, 'EXAMPLE CAFE', { time: '00:30:00', raw }), stored('3', '2026-07-02', -5, 'EXAMPLE CAFE', { time: '23:30:00', raw })];
    for (const t of [was, now, corrected]) expect(classifyDuplicates([candidateOf(draft)], [t], 3, { sameClock: true })).toMatchObject([{ status: 'duplicate', duplicateOf: t.id }]);
  });

  it('is found by a waiting import drafted again from what was read before', async () => {
    app = await importing([acct('main', 'current')]);
    const raw = { Date: '2026-04-05T23:30:00Z', Description: 'EXAMPLE CAFE', Amount: '-5.00' };
    await app.store.addTransactions([stored('1', '2026-04-05', -5, 'EXAMPLE CAFE', { raw })], 'test');
    const waiting = ExtractionSchema.parse({ documentType: 'csv_export', accounts: [{ transactions: [{ date: '2026-04-05', description: 'EXAMPLE CAFE', amount: -5, raw }] }] });
    const [t] = buildDraft(waiting, { store: app.store, document: { id: 'doc_bbbbbbbbbbbbbbbb', sha256: 'b'.repeat(64), fileName: 'waiting.csv', mediaType: 'text/csv', size: 1 }, hintAccountId: 'main', uploadedOn: '2026-09-02' }).sections[0]!.transactions;
    // What was read stays as it was: only the comparison is on the UK's day.
    expect(t).toMatchObject({ status: 'duplicate', include: false, date: '2026-04-05' });
  });

  it('tells a trade at the UK’s midnight from one an hour after it', () => {
    const raw = { Action: 'Market buy', Time: '2026-07-01 23:00:00', ISIN: 'GB00EXAMPLE1', Ticker: 'EXA', Name: 'Example plc', 'No. of shares': '1', 'Price / share': '10', 'Currency (Price / share)': 'GBP', Total: '10.00' };
    const order = (time: string) => ({ side: 'buy' as const, units: 1, isin: 'GB00EXAMPLE1', date: '2026-07-02', time, ukTime: true, minor: 1000 });
    // As recorded now, and as before.
    for (const [date, time] of [['2026-07-02', '00:00:00'], ['2026-07-01', '23:00:00']] as const) {
      const part = tradePartOf(stored('1', date, -10, 'Market buy · Example plc', { time, raw }))!;
      expect(part).toMatchObject({ date: '2026-07-02', time: '00:00:00', ukTime: true });
      expect([sameTrade(order('00:00:00'), part), sameTrade(order('01:00:00'), part)]).toEqual([true, false]);
    }
    // One at UTC's midnight was at 01:00.
    expect(inUkTime({ date: '2026-07-02', time: '00:00:00', raw: { ...raw, Time: '2026-07-02 00:00:00' } })).toMatchObject({ row: { date: '2026-07-02', time: '01:00:00' }, known: true });
  });

  it('is offered its right day when the document is read again', () => {
    const was = stored('1', '2026-04-05', -5, 'EXAMPLE CAFE', { raw: { Date: '2026-04-05T23:30:00Z' }, source: { importId: 'imp_20260901_120000_aaaa', row: 1 } });
    expect(compareRows([{ date: '2026-04-06', amount: -5, description: 'EXAMPLE CAFE', row: 1 }], [was], 'imp_20260901_120000_aaaa', { byRow: true })).toMatchObject([{ kind: 'changed', changes: ['date'], stored: { id: was.id }, read: { date: '2026-04-06' } }]);
  });

  it('gives a trade of the older layout its UK time, however long ago it was recorded', () => {
    const raw = { Action: 'Market buy', Time: '2026-07-01 23:30:00', ISIN: 'GB00EXAMPLE1', Ticker: 'EXA', Name: 'Example plc', 'No. of shares': '1', 'Price / share': '10', 'Currency (Price / share)': 'GBP', Total: '10.00' };
    const part = (date: string, time: string) => tradePartOf(stored('1', date, -10, 'Market buy · Example plc', { time, raw }));
    expect(part('2026-07-01', '23:30:00')).toMatchObject({ date: '2026-07-02', time: '00:30:00', ukTime: true });
    expect(part('2026-07-02', '00:30:00')).toEqual(part('2026-07-01', '23:30:00'));
  });
});

describe('a row on the UK’s day', () => {
  it('is left alone when its day came from a column with no zone, or its stamps do not agree', () => {
    const plain = { date: '2026-07-01', raw: { Date: '01/07/2026', Created: '2026-07-01T23:30:00Z' } };
    expect(inUkTime(plain).row).toBe(plain);
    const clocked = { date: '2026-07-02', raw: { Date: '2026-07-02 12:00:00', Created: '2026-07-02T00:30:00+02:00' } };
    expect(inUkTime(clocked).row).toBe(clocked);
    const two = { date: '2026-07-01', raw: { Started: '2026-07-01T10:00:00Z', Completed: '2026-07-01T23:30:00Z' } };
    expect(inUkTime(two).row).toBe(two);
    const none = { date: '2026-07-01', time: '23:30', raw: { Time: '23:30', Date: '2026-07-01' } };
    expect(inUkTime(none)).toEqual({ row: none, known: false });
  });

  it('is the same read as it was recorded before and as it is now, for any moment and offset', () => {
    fc.assert(
      fc.property(fc.integer({ min: Date.UTC(2020, 0, 1) / 60_000, max: Date.UTC(2029, 0, 1) / 60_000 }), fc.integer({ min: -48, max: 56 }), (at, quarters) => {
        const local = new Date((at + quarters * 15) * 60_000).toISOString();
        const [sign, m] = [quarters < 0 ? '-' : '+', Math.abs(quarters) * 15];
        const stamp = `${local.slice(0, 19)}${sign}${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        const uk = ukDateTimeOfUtc(new Date(at * 60_000).toISOString().slice(0, 19))!;
        const [row] = read(`Date,Description,Amount\n${stamp},EXAMPLE SHOP,-1.00\n`).rows;
        expect(row!.date).toBe(uk.date);
        const raw = { Date: stamp };
        expect(inUkTime({ date: local.slice(0, 10), raw }).row.date).toBe(uk.date);
        expect(inUkTime({ date: uk.date, raw }).row.date).toBe(uk.date);
      }),
      { numRuns: 200 },
    );
  });
});
