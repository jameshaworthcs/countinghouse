// Awkward bank and broker exports taken from upload to review by the readers on this machine: a byte
// order mark, CRLF and UTF-16, money out and in with a column each and a reversal in one, pending rows beside
// the posted ones, fees of nothing, empty statements, and rows that cannot be read. Everything is invented.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { BalanceEngine } from '../src/server/analytics/balances';
import { findProfile, parseWithProfile, readCsvRows, suggestMapping } from '../src/server/ingest/csv';
import { parseOfx } from '../src/server/ingest/ofx';
import { fromMinor, sumMoney } from '../src/shared/money';
import { sectionChecks } from '../src/shared/review';
import type { AccountType, ImportRecord } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8');
const exported = (name: string) => fixture(`uk-exports/${name}`);

let app: Importing | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});
const everyday = acct('everyday', 'current', { last4: '1234' });
const open = async () => (app ??= await importing([everyday]));
const upload = async (name: string, content: string | Buffer) => (await open()).upload(name, Buffer.isBuffer(content) ? content : Buffer.from(content), 'everyday');
const section = (r: ImportRecord) => r.draft!.sections[0]!;
const rows = (r: ImportRecord) => section(r).transactions.map((t) => [t.date, t.amount, t.description]);
const reasons = (r: ImportRecord) => app!.svc.readiness(r).reasons;
const reconciles = (r: ImportRecord) => sectionChecks(section(r), { accountType: 'current', latest: '2026-12-30' }).find((c) => c.id === 'reconcile')?.status;
const csv = (header: string, ...lines: string[]) => [header, ...lines, ''].join('\n');
/** The rows of a CSV as its layout, known or worked out, reads them. */
const read = (text: string) => {
  const { rows: cells } = readCsvRows(text);
  const s = suggestMapping(cells);
  const parsed = parseWithProfile(cells, findProfile(cells) ?? { profile: s!.profile, headerIndex: s!.headerIndex, headerless: false });
  return { ...parsed, amounts: parsed.extraction.accounts[0]!.transactions.map((t) => t.amount) };
};

/** Money out and money in with a column each, as you would choose them. */
const sidesProfile = (balance: boolean) => ({ id: 'saved', name: 'Saved', headerSignature: ['date'], dateOrder: 'DMY' as const, amountSign: 'normal' as const, columns: { date: 'Date', description: ['Description'], debit: 'Money Out', credit: 'Money In', ...(balance ? { balance: 'Balance' } : {}) } });

describe('one export, however its bytes are written', () => {
  const crlf = (t: string) => t.replace(/\r?\n/g, '\r\n');
  const written: [string, (t: string) => Buffer][] = [
    ['with a byte order mark', (t) => Buffer.from(`\uFEFF${t}`)],
    ['with CRLF', (t) => Buffer.from(crlf(t))],
    ['with both', (t) => Buffer.from(`\uFEFF${crlf(t)}`)],
    ['in UTF-16', (t) => Buffer.from(`\uFEFF${crlf(t)}`, 'utf16le')],
    ['in UTF-16, big endian', (t) => Buffer.from(`\uFEFF${crlf(t)}`, 'utf16le').swap16()],
  ];
  const files = ['uk-exports/split-reversal.csv', 'uk-exports/lone-reversal.csv', 'uk-exports/status-column.csv', 'uk-exports/unread-rows.ofx', 'uk-exports/unread-rows.qif', 'uk-exports/unread-rows.txt', 'uk-exports/zoned-midnight.ofx', 'uk-exports/missing-end.qif', 'starling.csv', 'natwest.csv', 'statement.ofx', 'statement.qif'];

  it.each(files)('%s is read the same with a byte order mark, CRLF or UTF-16', async (file) => {
    const text = fixture(file).replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
    const name = path.basename(file);
    const plain = await upload(name, text);
    expect(plain.status).toBe('review');
    expect(section(plain).transactions.length).toBeGreaterThan(0);
    for (const [how, bytes] of written) {
      const r = await upload(name, bytes(text));
      const said = ({ extraction, draft }: ImportRecord) => ({ raw: extraction.raw, warnings: extraction.warnings, notes: draft!.notes });
      expect([how, said(r)]).toEqual([how, said(plain)]);
    }
  });
});

describe('money out and money in with a column each', () => {
  it('a reversal, printed in the money out column with a minus, is money back', async () => {
    const r = await upload('split-reversal.csv', exported('split-reversal.csv'));
    expect(rows(r)).toEqual([['2026-09-01', 112, 'EXAMPLE PAYROLL'], ['2026-09-02', -12, 'EXAMPLE OUTFITTERS'], ['2026-09-03', -24, 'EXAMPLE ENERGY'], ['2026-09-04', 12, 'EXAMPLE OUTFITTERS'], ['2026-09-05', 0, 'EXAMPLE ACCOUNT FEE']]);
    expect([section(r).openingBalance, section(r).balance, reconciles(r)]).toEqual([50, 138, 'ok']);
    // Its balances show which way it went, so nothing is left to ask.
    expect(reasons(r)).toEqual([]);
  });

  it.each<[string, string[], number[]]>([
    ['neither column prints a sign', ['01/09/2026,EXAMPLE CAFE,5.00,,95.00', '02/09/2026,EXAMPLE PAY,,50.00,145.00'], [-5, 50]],
    ['money out is printed with a minus', ['01/09/2026,EXAMPLE CAFE,-5.00,,95.00', '02/09/2026,EXAMPLE GROCER,-20.00,,75.00', '03/09/2026,EXAMPLE PAY,,50.00,125.00'], [-5, -20, 50]],
    ['the empty side is 0.00', ['01/09/2026,EXAMPLE CAFE,5.00,0.00,95.00', '02/09/2026,EXAMPLE FEE,0.00,0.00,95.00', '03/09/2026,EXAMPLE PAY,0.00,50.00,145.00'], [-5, 0, 50]],
    ['money in is taken back', ['01/09/2026,EXAMPLE PAY,,50.00,150.00', '02/09/2026,EXAMPLE PAY RECALLED,,-50.00,100.00', '03/09/2026,EXAMPLE CAFE,5.00,,95.00'], [50, -50, -5]],
    ['more reversals than payments', ['01/09/2026,EXAMPLE SHOP,30.00,,70.00', '02/09/2026,EXAMPLE SHOP BACK,-10.00,,80.00', '03/09/2026,EXAMPLE SHOP BACK,-20.00,,100.00', '04/09/2026,EXAMPLE PAY,,10.00,110.00'], [-30, 10, 20, 10]],
    ['a reversal and nothing else out', ['01/09/2026,EXAMPLE PAY,,50.00,150.00', '02/09/2026,EXAMPLE SHOP BACK,-10.00,,160.00', '03/09/2026,EXAMPLE PAY,,5.00,165.00'], [50, 10, 5]],
    ['a minus on all money out but a reversal', ['01/09/2026,EXAMPLE SHOP,-30.00,,70.00', '02/09/2026,EXAMPLE SHOP BACK,10.00,,80.00', '03/09/2026,EXAMPLE CAFE,-5.00,,75.00', '04/09/2026,EXAMPLE PAY,,10.00,85.00'], [-30, 10, -5, 10]],
  ])('%s: each amount goes the way the balances do', (_what, lines, amounts) => {
    const r = read(csv('Date,Description,Money Out,Money In,Balance', ...lines));
    expect(r.amounts).toEqual(amounts);
    expect(r.problems).toEqual([]);
  });

  it('with no balances to say, a minus among amounts without one is taken as a reversal, and said', () => {
    const r = read(csv('Date,Description,Money Out,Money In', '01/09/2026,EXAMPLE SHOP,30.00,', '02/09/2026,EXAMPLE SHOP BACK,-10.00,', '03/09/2026,EXAMPLE CAFE,5.00,', '04/09/2026,EXAMPLE PAY,,50.00'));
    expect(r.amounts).toEqual([-30, 10, -5, 50]);
    expect(r.problems).toEqual([expect.stringContaining('“Money Out” has amounts with a minus and without')]);
  });

  it('DR and CR say which way an amount went, whatever its column prints or its minus', () => {
    const saved = { id: 'saved', name: 'Saved', headerSignature: ['when', 'what', 'out', 'in', 'left'], dateOrder: 'DMY' as const, amountSign: 'normal' as const, columns: { date: 'When', description: ['What'], debit: 'Out', credit: 'In', balance: 'Left' } };
    const { rows: cells } = readCsvRows(csv('When,What,Out,In,Left', '01/09/2026,EXAMPLE SHOP,30.00,,170.00', '02/09/2026,EXAMPLE RENT,50.00 DR,,120.00', '03/09/2026,EXAMPLE CAFE,5.00,,115.00', '04/09/2026,EXAMPLE RENT,-50 DR,,65.00', '05/09/2026,EXAMPLE SHOP BACK,10.00 CR,,75.00', '06/09/2026,EXAMPLE PAY,,40.00 CR,115.00', '07/09/2026,EXAMPLE PAY RECALLED,,40.00 DR,75.00'));
    for (const lines of [cells, cells.slice(0, 5), cells.slice(0, 4), cells.map((r) => r.slice(0, 4))]) {
      const r = parseWithProfile(lines, { profile: saved, headerIndex: 0, headerless: false }, 'current');
      expect(r.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-30, -50, -5, -50, 10, 40, -40].slice(0, lines.length - 1));
      // Nothing is in doubt, so nothing is said of a minus or of balances.
      expect(r.problems).toEqual([]);
    }
  });

  it.each<[string, AccountType | undefined, string[]]>([
    ['a card whose balances are printed as money owed, below nothing', 'credit_card', ['-30.00', '-20.00', '-25.00', '-32.00']],
    ['a card whose balances are printed as what is owed', 'credit_card', ['30.00', '20.00', '25.00', '32.00']],
    ['no account known, and balances of what is owed', undefined, ['30.00', '20.00', '25.00', '32.00']],
    ['a current account, and balances of what is owed', 'current', ['30.00', '20.00', '25.00', '32.00']],
    ['no account known, and balances of what it holds', undefined, ['170.00', '180.00', '175.00', '168.00']],
  ])('with no money in to compare, balances fit either way round: %s keeps most of the column as payments, and it is said', (_what, type, balances) => {
    const { rows: cells } = readCsvRows(csv('Date,Description,Money Out,Money In,Balance', ...['30.00', '-10.00', '5.00', '7.00'].map((out, i) => `0${i + 1}/09/2026,EXAMPLE SHOP,${out},,${balances[i]}`)));
    const s = suggestMapping(cells, { accountType: type })!;
    const r = parseWithProfile(cells, { profile: s.profile, headerIndex: s.headerIndex, headerless: false }, type);
    expect(r.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-30, 10, -5, -7]);
    expect(r.problems).toEqual([expect.stringContaining('its balances fit either way')]);
    expect(r.problems.join()).not.toContain('no balances');
  });

  it('with no money in to compare, a current account’s balances of what it holds agree with most of the column, so nothing is asked', () => {
    const { rows: cells } = readCsvRows(csv('Date,Description,Money Out,Money In,Balance', '01/09/2026,EXAMPLE SHOP,30.00,,170.00', '02/09/2026,EXAMPLE SHOP BACK,-10.00,,180.00', '03/09/2026,EXAMPLE CAFE,5.00,,175.00'));
    const s = suggestMapping(cells)!;
    const r = parseWithProfile(cells, { profile: s.profile, headerIndex: s.headerIndex, headerless: false }, 'current');
    expect([r.extraction.accounts[0]!.transactions.map((t) => t.amount), r.problems]).toEqual([[-30, 10, -5], []]);
  });

  it('with no balances, a minus on every one is how that file prints money out', () => {
    const r = read(csv('Date,Description,Money Out,Money In', '01/09/2026,EXAMPLE SHOP,-30.00,', '02/09/2026,EXAMPLE CAFE,-5.00,', '04/09/2026,EXAMPLE PAY,,50.00'));
    expect([r.amounts, r.problems]).toEqual([[-30, -5, 50], []]);
  });

  it.each<[string, string, string, string[], number[]]>([
    ['money in, and nothing else in the file', 'Money In', 'Money Out,Money In', ['01/09/2026,EXAMPLE PAY RECALLED,,-40.00'], [40]],
    ['money in, beside payments out', 'Money In', 'Money Out,Money In', ['01/09/2026,EXAMPLE SHOP,30.00,', '02/09/2026,EXAMPLE PAY RECALLED,,-40.00', '03/09/2026,EXAMPLE CAFE,5.00,'], [-30, 40, -5]],
    ['money in, on the first row, before any balance', 'Money In', 'Money Out,Money In,Balance', ['01/09/2026,EXAMPLE PAY RECALLED,,-40.00,60.00', '02/09/2026,EXAMPLE SHOP,30.00,,30.00', '03/09/2026,EXAMPLE CAFE,5.00,,25.00'], [40, -30, -5]],
    ['money out, and nothing else in the file', 'Money Out', 'Money Out,Money In', ['01/09/2026,EXAMPLE SHOP BACK,-12.00,'], [-12]],
    ['money out, beside money in', 'Money Out', 'Money Out,Money In', ['01/09/2026,EXAMPLE PAY,,50.00', '02/09/2026,EXAMPLE SHOP BACK,-12.00,', '03/09/2026,EXAMPLE PAY,,5.00'], [50, -12, 5]],
    ['money out, on the first row, before any balance', 'Money Out', 'Money Out,Money In,Balance', ['01/09/2026,EXAMPLE SHOP BACK,-12.00,,112.00', '02/09/2026,EXAMPLE PAY,,50.00,162.00'], [-12, 50]],
    ['money out, beside a fee of nothing and an amount that says DR', 'Money Out', 'Money Out,Money In', ['01/09/2026,EXAMPLE FEE,0.00,0.00', '02/09/2026,EXAMPLE SHOP BACK,-12.00,', '03/09/2026,EXAMPLE RENT,50.00 DR,'], [0, -12, -50]],
  ])('one amount alone in its column with a minus is said, as nothing shows if it is a reversal: %s', (_what, column, header, lines, amounts) => {
    const { rows: cells } = readCsvRows(csv(`Date,Description,${header}`, ...lines));
    for (const type of [undefined, 'current'] as const) {
      const r = parseWithProfile(cells, { profile: sidesProfile(header.includes('Balance')), headerIndex: 0, headerless: false }, type);
      expect(r.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual(amounts);
      expect(r.problems).toEqual([expect.stringContaining(`The only amount in “${column}” has a minus`)]);
      expect(r.problems[0]).toContain(header.includes('Balance') ? 'its balances fit either way' : 'no balances');
      expect(r.problems[0]).toContain(column === 'Money In' ? 'taken as money in' : 'taken as money out');
    }
  });

  it('holds such an import back until it is looked at', async () => {
    const r = await upload('lone-reversal.csv', exported('lone-reversal.csv'));
    expect(r.status).toBe('review');
    expect(r.extraction.warnings).toEqual([expect.stringContaining('The only amount in “Paid in” has a minus')]);
    expect(reasons(r)).not.toEqual([]);
  });

  it.each<[string, string, string[], number[]]>([
    ['no signs', 'Money Out,Money In', ['EXAMPLE SHOP,30.00,', 'EXAMPLE PAY,,50.00', 'EXAMPLE CAFE,5.00,', 'EXAMPLE PAY,,8.00'], [-30, 50, -5, 8]],
    ['one amount in each, with no sign', 'Money Out,Money In', ['EXAMPLE SHOP,30.00,', 'EXAMPLE PAY,,50.00'], [-30, 50]],
    ['a minus on all money out', 'Money Out,Money In', ['EXAMPLE SHOP,-30.00,', 'EXAMPLE PAY,,50.00', 'EXAMPLE CAFE,-5.00,'], [-30, 50, -5]],
    ['a minus on all of both', 'Money Out,Money In', ['EXAMPLE SHOP,-30.00,', 'EXAMPLE PAY,,-50.00', 'EXAMPLE CAFE,-5.00,', 'EXAMPLE PAY,,-8.00'], [-30, 50, -5, 8]],
    ['one with a minus that says DR itself', 'Money Out,Money In', ['EXAMPLE SHOP,-30.00 DR,', 'EXAMPLE PAY,,50.00'], [-30, 50]],
    ['one with a minus, a payment by its balance', 'Money Out,Money In,Balance', ['EXAMPLE PAY,,50.00,150.00', 'EXAMPLE SHOP,-30.00,,120.00', 'EXAMPLE PAY,,8.00,128.00'], [50, -30, 8]],
    ['one with a minus, a reversal by its balance', 'Money Out,Money In,Balance', ['EXAMPLE SHOP,30.00,,70.00', 'EXAMPLE PAY RECALLED,,-40.00,30.00', 'EXAMPLE CAFE,5.00,,25.00'], [-30, -40, -5]],
    ['one with a minus on the first row, after a line of the opening balance', 'Money Out,Money In,Balance', ['Opening balance,,,100.00', 'EXAMPLE PAY RECALLED,,-40.00,60.00', 'EXAMPLE CAFE,5.00,,55.00'], [-40, -5]],
  ])('nothing is said when nothing is in doubt: %s', (_what, header, lines, amounts) => {
    const { rows: cells } = readCsvRows(csv(`Date,Description,${header}`, ...lines.map((l, i) => `0${i + 1}/09/2026,${l}`)));
    const r = parseWithProfile(cells, { profile: sidesProfile(header.includes('Balance')), headerIndex: 0, headerless: false }, 'current');
    expect([r.extraction.accounts[0]!.transactions.map((t) => t.amount), r.problems]).toEqual([amounts, []]);
  });

  it.each<[string, string[], number[]]>([
    ['one carried forward, before two reversals', ['01/09/2026,SHOP,30.00,,970.00', '01/09/2026,Balance carried forward,,,', '02/09/2026,CAFE,5.00,,965.00', '03/09/2026,RECALL A,,-40.00,925.00', '04/09/2026,RECALL B,,-20.00,905.00'], [-30, -5, -40, -20]],
    ['a closing one, before a lone reversal', ['01/09/2026,SHOP,5.00,,100.00', '01/09/2026,Closing balance,,,', '02/09/2026,RECALL,,-40.00,60.00', '03/09/2026,CAFE,5.00,,55.00'], [-5, -40, -5]],
    ['an opening one with nothing in it', ['01/09/2026,Opening balance,,,', '01/09/2026,SHOP,5.00,,100.00', '02/09/2026,RECALL,,-40.00,60.00', '03/09/2026,CAFE,5.00,,55.00'], [-5, -40, -5]],
    ['opening first and closing last, around payments newest first', ['01/09/2026,Opening balance,,,100.00', '03/09/2026,SHOP,40.00,,0.00', '02/09/2026,RECALL,,-40.00,40.00', '01/09/2026,SHOP,20.00,,80.00', '03/09/2026,Closing balance,,,0.00'], [-20, -40, -40]],
    ['one brought forward each month', ['01/09/2026,Balance brought forward,,,100.00', '02/09/2026,RECALL,,-40.00,60.00', '01/10/2026,Balance brought forward,,,60.00', '02/10/2026,CAFE,5.00,,55.00'], [-40, -5]],
  ])('a line of a balance never comes between the payments it is among: %s', (_what, lines, amounts) => {
    const { rows: cells } = readCsvRows(csv('Date,Description,Money Out,Money In,Balance', ...lines));
    const r = parseWithProfile(cells, { profile: sidesProfile(true), headerIndex: 0, headerless: false }, 'current');
    expect([r.extraction.accounts[0]!.transactions.map((t) => t.amount), r.problems]).toEqual([amounts, []]);
  });

  it.each<[string, AccountType | undefined, string[], string]>([
    ['what is owed, with no account chosen', undefined, ['100.00', '102.80', '105.60'], '-2.80'],
    ['money owed, below nothing, on a card', 'credit_card', ['-100.00', '-102.80', '-105.60'], '-2.80'],
    ['what is owed, on a card', 'credit_card', ['100.00', '102.80', '105.60'], '-2.80'],
    ['what it holds, on a current account', 'current', ['100.00', '97.20', '94.40'], '-2.80'],
    ['what it holds, with no minus on money out', 'current', ['100.00', '97.20', '94.40'], '2.80'],
  ])('equal payments on one day fit in either order, so the opening balance says which: %s', (_what, type, [opening, first, second], out) => {
    const payments = [`02/09/2026,TFL A,${out},,${first}`, `02/09/2026,TFL B,${out},,${second}`];
    for (const listed of [payments, [...payments].reverse()]) {
      const { rows: cells } = readCsvRows(csv('Date,Description,Money Out,Money In,Balance', `01/09/2026,Opening balance,,,${opening}`, ...listed));
      const r = parseWithProfile(cells, { profile: sidesProfile(true), headerIndex: 0, headerless: false }, type);
      expect([r.extraction.accounts[0]!.transactions.map((t) => t.amount), r.problems]).toEqual([[-2.8, -2.8], []]);
    }
  });

  it.each<[string, string[], number[]]>([
    ['among them', ['01/09/2026,SHOP A,2.80,,102.80', '01/09/2026,SHOP B,2.80,,105.60', '01/09/2026,RECALL A,,-2.80,108.40', '01/09/2026,PAY,,2.80,105.60', '01/09/2026,Balance brought forward,,,105.60', '01/09/2026,RECALL B,,-2.80,108.40', '01/09/2026,RECALL C,,-2.80,111.20'], [-2.8, -2.8, -2.8, 2.8, -2.8, -2.8]],
    ['after them', ['01/09/2026,SHOP,30.00,,970.00', '01/09/2026,PAY,,10.00,980.00', '01/09/2026,RECALL,,-40.00,940.00', '01/09/2026,Balance brought forward,,,940.00'], [-30, 10, -40]],
  ])('a balance brought forward on the payments’ own day, but %s, is not the one before them: never wrong unsaid', (_what, lines, amounts) => {
    const { rows: cells } = readCsvRows(csv('Date,Description,Money Out,Money In,Balance', ...lines));
    const r = parseWithProfile(cells, { profile: sidesProfile(true), headerIndex: 0, headerless: false }, 'current');
    if (!r.problems.length) expect(r.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual(amounts);
  });

  it('the opening balance under payments listed newest first is the one before them, on the first one’s day too', () => {
    const { rows: cells } = readCsvRows(csv('Date,Description,Money Out,Money In,Balance', '02/09/2026,CAFE,5.00,,55.00', '01/09/2026,RECALL,,-40.00,60.00', '01/09/2026,Opening balance,,,100.00'));
    const r = parseWithProfile(cells, { profile: sidesProfile(true), headerIndex: 0, headerless: false }, 'current');
    expect([r.extraction.accounts[0]!.transactions.map((t) => t.amount), r.problems]).toEqual([[-40, -5], []]);
  });

  it.each([['currency', { currency: 'Of' }, 'USD', 'GBP'], ['account', { splitBy: ['Of'] }, 'Pot', 'Main'], ['account number', { accountNumber: 'Of' }, '00001111', '00002222']] as const)('the opening balance of another %s settles nothing', (_what, more, other, own) => {
    const { rows: cells } = readCsvRows(csv('Date,Description,Money Out,Money In,Balance,Of', `01/09/2026,Opening balance,,,100.00,${other}`, `02/09/2026,EXAMPLE PAY,,-40.00,60.00,${own}`, `03/09/2026,EXAMPLE SHOP,5.00,,55.00,${own}`, `04/09/2026,EXAMPLE RENT,55.00,,45.00,${other}`));
    const base = sidesProfile(true);
    const profile = 'splitBy' in more ? { ...base, splitBy: [...more.splitBy] } : { ...base, columns: { ...base.columns, ...more } };
    const r = parseWithProfile(cells, { profile, headerIndex: 0, headerless: false }, 'current');
    expect(r.problems).toEqual([expect.stringContaining('The only amount in “Money In” has a minus')]);
  });

  it('a lone reversal is never read the wrong way unsaid, and ordinary rows are never questioned', () => {
    const minors = (minLength: number) => fc.array(fc.integer({ min: 1, max: 500_000 }), { minLength, maxLength: 6 });
    /** A column with one amount, which may be a reversal, or with ordinary ones only. */
    const column = fc.oneof(fc.record({ minors: fc.tuple(fc.integer({ min: 1, max: 500_000 })), back: fc.boolean() }), fc.record({ minors: minors(0), back: fc.constant(false) }));
    fc.assert(
      fc.property(column, column, fc.boolean(), fc.boolean(), fc.constantFrom<AccountType | undefined>(undefined, 'current', 'credit_card'), fc.array(fc.nat(), { minLength: 12, maxLength: 12 }), (paidOut, into, minus, balances, type, order) => {
        // Where payments out have a minus, one reversed and alone has none: it is an ordinary amount to anyone.
        const out = { ...paidOut, back: paidOut.back && !minus };
        const all = [...out.minors.map((minor) => ({ minor, side: 'out', back: out.back })), ...into.minors.map((minor) => ({ minor, side: 'in', back: into.back }))]
          .map((e, i) => ({ ...e, at: order[i]! }))
          .sort((a, b) => a.at - b.at);
        if (!all.length) return;
        let balance = 1_000_000;
        const amounts: number[] = [];
        const lines = all.map((e, i) => {
          const signed = (e.side === 'out' ? -1 : 1) * (e.back ? -1 : 1) * e.minor;
          balance += signed;
          amounts.push(fromMinor(signed));
          const printed = (((e.back ? -1 : 1) * (e.side === 'out' && minus ? -1 : 1) * e.minor) / 100).toFixed(2);
          return `${String(i + 1).padStart(2, '0')}/09/2026,EXAMPLE SHOP,${e.side === 'out' ? printed : ''},${e.side === 'in' ? printed : ''}${balances ? `,${(balance / 100).toFixed(2)}` : ''}`;
        });
        const { rows: cells } = readCsvRows(csv(`Date,Description,Money Out,Money In${balances ? ',Balance' : ''}`, ...lines));
        const r = parseWithProfile(cells, { profile: sidesProfile(balances), headerIndex: 0, headerless: false }, type);
        if (!r.problems.length) expect(r.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual(amounts);
        // Only a minus that is alone in its column is ever in doubt here.
        const alone = (c: { minors: number[] }, printed: boolean) => c.minors.length === 1 && printed;
        if (!alone(out, minus || out.back) && !alone(into, into.back)) expect(r.problems).toEqual([]);
      }),
      { numRuns: 1000 },
    );
  });

  it('is the right money for any rows, or says it may not be, whether payments out are printed with a minus or not', () => {
    const entry = fc.record({ minor: fc.integer({ min: 1, max: 500_000 }), side: fc.constantFrom('out', 'in'), back: fc.boolean() });
    fc.assert(
      fc.property(fc.array(entry, { minLength: 2, maxLength: 12 }), fc.boolean(), (entries, minus) => {
        // One ordinary payment each way, so that both columns have a sign of their own to go by.
        const all = [{ minor: 100, side: 'out', back: false }, { minor: 300, side: 'in', back: false }, ...entries];
        let balance = 1_000_000;
        const amounts: number[] = [];
        const lines = all.map((e, i) => {
          const signed = (e.side === 'out' ? -1 : 1) * (e.back ? -1 : 1) * e.minor;
          balance += signed;
          amounts.push(fromMinor(signed));
          const printed = ((e.back ? -1 : 1) * (e.side === 'out' && minus ? -1 : 1) * e.minor) / 100;
          return `${String(i + 1).padStart(2, '0')}/09/2026,EXAMPLE SHOP,${e.side === 'out' ? printed.toFixed(2) : ''},${e.side === 'in' ? printed.toFixed(2) : ''},${(balance / 100).toFixed(2)}`;
        });
        const r = read(csv('Date,Description,Money Out,Money In,Balance', ...lines));
        // Right whenever most of each column is ordinary payments; never wrong unsaid whatever is in it.
        const ordinary = (side: string) => all.filter((e) => e.side === side && !e.back).length > all.filter((e) => e.side === side && e.back).length;
        if ((ordinary('out') && ordinary('in')) || !r.problems.length) expect(r.amounts).toEqual(amounts);
      }),
      { numRuns: 300 },
    );
  });
});

describe('rows that say they have not moved any money', () => {
  it('are left out and said: a refund pending beside the same one posted, and a declined payment', async () => {
    const r = await upload('status-column.csv', exported('status-column.csv'));
    expect(rows(r)).toEqual([['2026-09-01', -25, 'EXAMPLE OUTFITTERS'], ['2026-09-02', 25, 'EXAMPLE OUTFITTERS REFUND'], ['2026-09-03', -4, 'EXAMPLE CAFE']]);
    expect([section(r).balance, reconciles(r)]).toEqual([96, 'ok']);
    expect(r.draft!.notes).toEqual(expect.arrayContaining([expect.stringMatching(/^1 row left out: Status is "Pending"/), expect.stringMatching(/^1 row left out: Status is "Declined"/)]));
  });

  it('the next export has the refund posted on another day: it is recorded once', async () => {
    const head = 'Date,Description,Amount,Status';
    const first = await upload('week 1.csv', csv(head, '01/09/2026,EXAMPLE OUTFITTERS,-25.00,Posted', '02/09/2026,EXAMPLE OUTFITTERS REFUND,25.00,Pending'));
    await app!.svc.commit(first.id);
    const second = await upload('week 2.csv', csv(head, '01/09/2026,EXAMPLE OUTFITTERS,-25.00,Posted', '04/09/2026,EXAMPLE OUTFITTERS REFUND,25.00,Posted'));
    expect(section(second).transactions.map((t) => t.status)).toEqual(['duplicate', 'new']);
    await app!.svc.commit(second.id);
    expect(app!.store.transactions('everyday').map((t) => [t.date, t.amount])).toEqual([['2026-09-01', -25], ['2026-09-04', 25]]);
  });

  it('a “State” that is a place does not hide a “Status” after it, nor the other way round', () => {
    const r = read(csv('Date,Description,Amount,State,Status', '01/09/2026,EXAMPLE SHOP,-25.00,NY,Posted', '02/09/2026,EXAMPLE SHOP REFUND,25.00,NY,Pending', '03/09/2026,EXAMPLE CAFE,-4.00,,Posted'));
    expect(r.amounts).toEqual([-25, -4]);
    expect(r.extraction.notes).toContainEqual(expect.stringMatching(/^1 row left out: Status is "Pending"/));
    expect(read(csv('Date,Description,Amount,Status,State', '01/09/2026,EXAMPLE SHOP,-25.00,Card,Completed', '02/09/2026,EXAMPLE CAFE,-4.00,Card,Declined')).amounts).toEqual([-25]);
  });

  it.each(['Posted', 'Completed', 'Settled', 'Reversed', 'Refunded', ''])('a status of “%s” leaves nothing out', (status) => {
    expect(read(csv('Date,Description,Amount,Status', `01/09/2026,EXAMPLE SHOP,-25.00,${status}`, '02/09/2026,EXAMPLE CAFE,-4.00,Posted')).amounts).toEqual([-25, -4]);
  });

  it('two equal refunds posted on one day are two, from each file and across them', async () => {
    const head = 'Date,Description,Amount,Balance';
    const lines = ['01/09/2026,EXAMPLE SHOP,-20.00,80.00', '02/09/2026,EXAMPLE SHOP REFUND,10.00,90.00', '02/09/2026,EXAMPLE SHOP REFUND,10.00,100.00'];
    await app?.close();
    app = undefined;
    const first = await upload('a.csv', csv(head, ...lines));
    await app!.svc.commit(first.id);
    const again = await upload('b.csv', csv(head, ...lines, '03/09/2026,EXAMPLE CAFE,-4.00,96.00'));
    expect(section(again).transactions.map((t) => t.status)).toEqual(['duplicate', 'duplicate', 'duplicate', 'new']);
    await app!.svc.commit(again.id);
    expect(sumMoney(app!.store.transactions('everyday').map((t) => t.amount))).toBe(-4);
  });
});

describe('rows that cannot be read', () => {
  it.each<[string, number, number]>([
    ['unread-rows.ofx', 3, 2],
    ['unread-rows.qif', 3, 1],
    ['unread-rows.txt', 2, 1],
  ])('%s: the rest are read, and the import waits for you to look', async (name, kept, lost) => {
    const r = await upload(name, exported(name));
    expect(section(r).transactions).toHaveLength(kept);
    expect(r.extraction.warnings).toEqual([expect.stringMatching(lost === 1 ? /^A row is not here/ : new RegExp(`^${lost} rows are not here`))]);
    expect(reasons(r)).toContain('warnings from reading the document');
    // "Commit all ready" leaves it.
    const all = await app!.svc.commitReady();
    expect([all.committed, all.skipped.map((s) => s.id)]).toEqual([[], [r.id]]);
    expect(app!.store.transactions('everyday')).toEqual([]);
  });

  it('a QIF record with no end mark is said, and the one after it is read, never lost inside it', async () => {
    const r = await upload('missing-end.qif', exported('missing-end.qif'));
    expect(rows(r)).toEqual([['2026-09-14', -600, 'EXAMPLE LETTINGS'], ['2026-09-15', -7, 'EXAMPLE GROCER']]);
    expect(r.extraction.warnings).toEqual(['A row is not here, as it could not be read (record 1, with no end mark (^)): check the file.']);
    expect((await app!.svc.commitReady()).committed).toEqual([]);
  });

  it('a QIF file with dates both ways round is read one way, and the others are said', async () => {
    const r = await upload('mixed-dates.qif', exported('mixed-dates.qif'));
    expect(rows(r)).toEqual([['2026-09-04', -2, 'EXAMPLE GROCER'], ['2026-09-13', -1, 'EXAMPLE CAFE'], ['2026-09-15', -4, 'EXAMPLE FLORIST']]);
    expect(r.extraction.warnings).toEqual([expect.stringContaining('record 3, dated month first in a day-first file')]);
    expect(r.draft!.notes).toContain('The file’s dates are day first, but one can only be month first: check the dates against the original.');
    expect((await app!.svc.commitReady()).committed).toEqual([]);
  });

  it('a CSV with a day that is none and an amount in words waits too', async () => {
    const r = await upload('bad.csv', csv('Date,Description,Amount,Balance', '31/02/2026,EXAMPLE CAFE,-1.00,99.00', '02/09/2026,EXAMPLE GROCER,ten,89.00', '03/09/2026,EXAMPLE CINEMA,-1.00,88.00'));
    expect(rows(r)).toEqual([['2026-09-03', -1, 'EXAMPLE CINEMA']]);
    expect(reasons(r)).toContain('warnings from reading the document');
  });

  it('files with every row read are ready as they are', async () => {
    const clean = [
      ['clean.ofx', exported('unread-rows.ofx').split('\n').filter((l) => !/EX2|EX3/.test(l)).join('\n')],
      ['clean.qif', exported('unread-rows.qif').replace('D31/09/2026', 'D14/09/2026')],
      ['clean.txt', exported('unread-rows.txt').replace('twenty', '-20.00')],
    ] as const;
    for (const [name, text] of clean) expect([name, (await upload(name, text)).extraction.warnings]).toEqual([name, []]);
  });
});

describe('an OFX file whose times say their zone', () => {
  const NEXT_YEAR = ['EXAMPLE TAXI', 'EXAMPLE DINER', 'EXAMPLE KIOSK'];

  it('dates each payment by the UK’s day, on the right side of 5 April', async () => {
    const r = await upload('zoned.ofx', exported('zoned-midnight.ofx'));
    const all = section(r).transactions;
    expect(all).toHaveLength(9);
    expect(all.filter((t) => t.date === '2026-04-06').map((t) => t.description)).toEqual(NEXT_YEAR);
    expect(all.filter((t) => t.date !== '2026-04-06').every((t) => t.date === '2026-04-05')).toBe(true);
    // What the file printed is kept as it was, and its last second is still the end of its own day.
    expect(all.find((t) => t.description === 'EXAMPLE TAXI')!.detail?.raw).toMatchObject({ DTPOSTED: '20260405233000[0:GMT]' });
    expect([section(r).periodStart, section(r).periodEnd, section(r).balanceDate]).toEqual(['2026-04-01', '2026-04-06', '2026-04-06']);
    expect(r.extraction.warnings).toEqual([]);
  });

  /** £99.00 at 00:59:59 on 6 April in the UK, with a £10 payment at each of these. */
  const taken = (...at: string[]) =>
    `OFXHEADER:100\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>GBP<BANKACCTFROM><ACCTID>00001234<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST>${at.map((d, i) => `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${d}<TRNAMT>-10.00<FITID>EX${i}<NAME>EXAMPLE CAFE ${i}</STMTTRN>`).join('')}</BANKTRANLIST><LEDGERBAL><BALAMT>99.00<DTASOF>20250405235959[0:GMT]</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

  it.each(['20250406120000[0:GMT]', '20250406', '20250410'])('counts a payment made after its balance was taken (%s)', async (at) => {
    const r = await upload('balance.ofx', taken(at));
    expect([section(r).balance, section(r).balanceDate]).toEqual([99, '2025-04-05']);
    await app!.svc.commit(r.id);
    expect(new BalanceEngine(app!.store).balanceOn('everyday', '2026-12-30')?.value).toBe(89);
  });

  it.each(['20250406120000[0:GMT]', '20250406'])('holds a file whose balance was taken between two payments of a day (the other: %s), and never records it', async (later) => {
    const r = await upload('split.ofx', taken('20250405233000[0:GMT]', later));
    expect(section(r).transactions.map((t) => [t.date, t.amount])).toEqual([['2025-04-06', -10], ['2025-04-06', -10]]);
    expect(section(r).balance).toBeUndefined();
    expect(r.extraction.warnings).toEqual([expect.stringContaining('The balance of £99.00 is not here')]);
    expect(reasons(r)).toContain('warnings from reading the document');
    // "Commit all ready" leaves it.
    const all = await app!.svc.commitReady();
    expect([all.committed, all.skipped.map((s) => s.id)]).toEqual([[], [r.id]]);
    expect([app!.store.transactions('everyday'), app!.store.balances('everyday')]).toEqual([[], []]);
    // Committed by you after a look, its payments go in and the balance still does not.
    await app!.svc.commit(r.id);
    expect(app!.store.transactions('everyday')).toHaveLength(2);
    expect(app!.store.balances('everyday')).toEqual([]);
  });

  it('finds its rows when they were recorded on the day printed, before ofx-8', async () => {
    await open();
    await app!.store.addTransactions(
      parseOfx(exported('zoned-midnight.ofx')).accounts[0]!.transactions.map((t, i) => ({
        id: `tx_${String(i).padStart(16, '0')}`, accountId: 'everyday', currency: 'GBP', amount: t.amount, description: t.description, createdAt: '2026-04-10T09:00:00+01:00',
        date: String(t.raw!.DTPOSTED).replace(/^(\d{4})(\d{2})(\d{2}).*$/, '$1-$2-$3'), raw: t.raw!, source: { importId: 'imp_20260410_090000_aaaa' },
      })),
      'test',
    );
    expect(app!.store.transactions('everyday').every((t) => t.date <= '2026-04-06')).toBe(true);
    expect(app!.store.transactions('everyday').find((t) => t.description === 'EXAMPLE TAXI')!.date).toBe('2026-04-05');
    const again = await upload('zoned again.ofx', exported('zoned-midnight.ofx'));
    expect(section(again).transactions.map((t) => t.status)).toEqual(Array(9).fill('duplicate'));
  });
});

describe('statements with nothing in them, and fees of nothing', () => {
  const EMPTY_OFX = 'OFXHEADER:100\r\n\r\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>GBP<BANKACCTFROM><ACCTID>00001234<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><DTSTART>20260901<DTEND>20260930</BANKTRANLIST><LEDGERBAL><BALAMT>100.00<DTASOF>20260930</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>';

  it.each<[string, string]>([
    ['headings.csv', '\uFEFFDate,Description,Amount,Balance\r\n'],
    ['nothing.qif', '!Type:Bank\r\n'],
  ])('%s gives no rows and no balance, and is never committed by itself', async (name, text) => {
    const r = await upload(name, text);
    expect([r.status, r.draft!.sections.flatMap((s) => s.transactions), r.draft!.sections[0]?.balance]).toEqual(['review', [], undefined]);
    expect((await app!.svc.commitReady()).committed).toEqual([]);
  });

  it('an OFX file with no transactions gives its balance, and its days are not taken as covered', async () => {
    const r = await upload('empty.ofx', EMPTY_OFX);
    expect([section(r).transactions, section(r).balance, section(r).balanceDate, section(r).periodStart]).toEqual([[], 100, '2026-09-30', undefined]);
  });

  it('a fee of £0.00 is kept as a row, moves no balance, and is not a second one the next time', async () => {
    const text = csv('Date,Description,Amount,Balance', '01/09/2026,EXAMPLE ACCOUNT FEE,0.00,100.00', '01/09/2026,EXAMPLE CAFE,-4.00,96.00', '02/09/2026,EXAMPLE ACCOUNT FEE,£0.00,96.00');
    const first = await upload('fees.csv', text);
    expect([rows(first).map((r) => r[1]), reconciles(first)]).toEqual([[0, -4, 0], 'ok']);
    await app!.svc.commit(first.id);
    const again = await upload('fees again.csv', `${text}03/09/2026,EXAMPLE CAFE,-6.00,90.00\n`);
    expect(section(again).transactions.map((t) => t.status)).toEqual(['duplicate', 'duplicate', 'duplicate', 'new']);
  });
});
