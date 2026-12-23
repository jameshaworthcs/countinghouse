// The CSV engine on files that are damaged or say things only as a whole: malformed quotes, one
// day's rows newest first, US dates, several currencies, a stray byte. All data here is invented.

import { afterEach, describe, expect, it } from 'vitest';
import { csvProblemNotes, findProfile, parseWithProfile, readCsvRows, suggestMapping } from '../src/server/ingest/csv';
import { decodeText, decodeTextFile } from '../src/server/ingest/detect';
import { oldestFirst } from '../src/server/ingest/order';
import { parseSantanderTxt } from '../src/server/ingest/santander';
import { detectDateOrder } from '../src/shared/dates';
import { acct, importing, type Importing } from './importing';

const parse = (text: string) => {
  const { rows, problems } = readCsvRows(text);
  const match = findProfile(rows);
  if (match) return { ...parseWithProfile(rows, match), fileProblems: problems, profile: match.profile.id };
  const s = suggestMapping(rows)!;
  return { ...parseWithProfile(rows, { profile: s.profile, headerIndex: s.headerIndex, headerless: false }), fileProblems: problems, profile: s.profile.id };
};
const simple = (text: string) => parse(text).extraction.accounts.map((a) => a.transactions.map((t) => [t.date, t.description, t.amount]));

let app: Importing | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('malformed quotes', () => {
  // Read whole, the unclosed quote takes the rest of the file into one cell.
  const unclosed = 'Date,Description,Amount\n01/09/2026,"SHOP A,-1.00\n02/09/2026,SHOP B,-2.00\n03/09/2026,SHOP C,-3.00\n';

  it('an unclosed quote loses no row after it, and its line is named', () => {
    expect(simple(unclosed)).toEqual([[['2026-09-01', 'SHOP A', -1], ['2026-09-02', 'SHOP B', -2], ['2026-09-03', 'SHOP C', -3]]]);
    const { problems } = readCsvRows(unclosed);
    expect(problems).toEqual([{ line: 2, kept: true }]);
    expect(csvProblemNotes(problems)).toEqual([expect.stringMatching(/^A row has malformed quotes in the file \(line 2\)/)]);
  });

  it('does not join two rows into one with the second’s amount', () => {
    expect(simple('Date,Description,Amount\n01/09/2026,"SHOP A,-1.00\n02/09/2026,"SHOP B",-2.00\n03/09/2026,SHOP C,-3.00\n')[0]).toEqual([['2026-09-01', 'SHOP A', -1], ['2026-09-02', 'SHOP B', -2], ['2026-09-03', 'SHOP C', -3]]);
  });

  it('a line whose columns cannot be told apart is counted as not here', () => {
    const { rows, problems } = readCsvRows('Date,Description,Amount\n01/09/2026,"SHOP A, 5 HIGH ST, LEEDS,-1.00\n02/09/2026,SHOP B,-2.00\n');
    expect(rows).toHaveLength(2);
    expect(problems).toEqual([{ line: 2, kept: false }]);
    expect(csvProblemNotes(problems)[0]).toMatch(/^A row could not be read.*\(line 2\), and is not here/);
  });

  it('a sound file has no problems: quoted commas, quotes inside, cells over two lines', () => {
    const { rows, problems } = readCsvRows('Date,Description,Amount\n01/09/2026,"SHOP, ""THE"" A",-1.00\n02/09/2026,"SHOP\nB",-2.00\n');
    expect(rows.slice(1)).toEqual([['01/09/2026', 'SHOP, "THE" A', '-1.00'], ['02/09/2026', 'SHOP\nB', '-2.00']]);
    expect(problems).toEqual([]);
    // Beside a damaged line, a cell over two lines is still one cell.
    expect(readCsvRows('Date,Description,Amount\n01/09/2026,"SHOP\nA",-1.00\n02/09/2026,"SHOP B,-2.00\n').rows.slice(1)).toEqual([['01/09/2026', 'SHOP\nA', '-1.00'], ['02/09/2026', 'SHOP B', '-2.00']]);
  });

  it('holds the import back from “Commit all ready”, where the same file undamaged is ready', async () => {
    app = await importing([acct('everyday', 'current')]);
    const sound = await app.upload('sound.csv', Buffer.from(unclosed.replace('"', '')), 'everyday');
    expect(app.svc.readiness(sound)).toEqual({ ready: true, reasons: [] });
    const damaged = await app.upload('damaged.csv', Buffer.from(unclosed.replace(/SHOP/g, 'STALL').replace(/-/g, '-9')), 'everyday');
    expect(damaged.extraction.warnings).toEqual([expect.stringMatching(/line 2/)]);
    expect(app.svc.readiness(damaged)).toEqual({ ready: false, reasons: ['warnings from reading the document'] });
    expect((await app.svc.commitReady()).committed).toEqual([sound.id]);
  });

  it('says when a row has more values than there are columns', () => {
    const { problems, extraction } = parse('Date,Description,Amount\n01/09/2026,SHOP A, LEEDS,-1.00\n02/09/2026,SHOP B,-2.00\n');
    expect(problems).toEqual([expect.stringMatching(/^A row has more values than the file has columns \(row 2\)/)]);
    expect(extraction.accounts[0]!.transactions).toHaveLength(1);
    // Empty cells after the last column are only how some banks end a line.
    expect(parse('Date,Description,Amount\n01/09/2026,SHOP A,-1.00,,\n').problems).toEqual([]);
  });
});

describe('one day’s rows', () => {
  const head = 'Date,Description,Amount,Balance';
  const newestFirst = [head, '05/09/2026,LUNCH,-8.00,82.00', '05/09/2026,TRAIN,-5.00,90.00', '05/09/2026,REFUND,15.00,95.00'].join('\n');

  it('are put in order by their running balances: the closing balance is the last one’s', () => {
    const [a] = parse(newestFirst).extraction.accounts;
    expect(a).toMatchObject({ openingBalance: 80, closingBalance: 82, balanceDate: '2026-09-05' });
    expect(a!.transactions.map((t) => t.description)).toEqual(['REFUND', 'TRAIN', 'LUNCH']);
    const oldest = [head, ...newestFirst.split('\n').slice(1).reverse()].join('\n');
    expect(parse(oldest).extraction.accounts[0]).toMatchObject({ openingBalance: 80, closingBalance: 82 });
  });

  it('also within a longer file listed oldest day first', () => {
    const rows = [
      { date: '2026-09-04', amount: 80, balanceAfter: 80, n: 1 },
      { date: '2026-09-05', amount: -5, balanceAfter: 90, n: 3 },
      { date: '2026-09-05', amount: 15, balanceAfter: 95, n: 2 },
      { date: '2026-09-06', amount: -8, balanceAfter: 82, n: 4 },
    ];
    expect(oldestFirst(rows, (r) => r).map((r) => r.n)).toEqual([1, 2, 3, 4]);
    expect(oldestFirst([...rows].reverse(), (r) => r).map((r) => r.n)).toEqual([1, 2, 3, 4]);
  });

  it('with no balances go by their times, else stay as listed', () => {
    const at = (time?: string) => ({ date: '2026-09-05', amount: -1, time });
    expect(oldestFirst([at('18:00'), at('09:00')], (r) => r).map((r) => r.time)).toEqual(['09:00', '18:00']);
    const plain = [{ date: '2026-09-05', amount: -1 }, { date: '2026-09-05', amount: -2 }];
    expect(oldestFirst(plain, (r) => r)).toEqual(plain);
    // In and out again: the balances fit both ways round, so they say nothing.
    const both = [{ date: '2026-09-05', amount: 10, balanceAfter: 10 }, { date: '2026-09-05', amount: -10, balanceAfter: 0 }];
    expect(oldestFirst(both, (r) => r)).toEqual(both);
  });

  it('in Santander’s text export too', () => {
    const rec = (amount: string, balance: string, what: string) => `Date: 05/09/2026\nDescription: ${what}\nAmount: ${amount}\nBalance: ${balance}\n`;
    const [a] = parseSantanderTxt(`From: 05/09/2026 to 05/09/2026\n\nAccount: XXXX XXXX XXXX 1234\n\n${rec('-8.00', '82.00', 'LUNCH')}\n${rec('-5.00', '90.00', 'TRAIN')}`).accounts;
    expect(a).toMatchObject({ openingBalance: 95, closingBalance: 82 });
  });
});

describe('day first or month first', () => {
  it('is one answer for the whole file', () => {
    expect(detectDateOrder(['03/04/2026', '01/13/2026'])).toEqual({ order: 'MDY', ambiguous: false, conflicts: 0 });
    expect(detectDateOrder(['03/04/2026', '13/01/2026 10:15'])).toEqual({ order: 'DMY', ambiguous: false, conflicts: 0 });
    expect(detectDateOrder(['03/04/2026', '', undefined, '2026-04-13'])).toEqual({ order: 'DMY', ambiguous: true, conflicts: 0 });
    expect(detectDateOrder(['13/01/2026', '14/01/2026', '01/15/2026'])).toEqual({ order: 'DMY', ambiguous: false, conflicts: 1 });
  });

  it('reads “03/04/2026” as 4 March beside a date that can only be month first', () => {
    const us = 'Txn Date,Merchant,Amount\n03/04/2026,SHOP A,-1.00\n03/13/2026,SHOP B,-2.00\n';
    expect(simple(us)[0]!.map((r) => r[0])).toEqual(['2026-03-04', '2026-03-13']);
    expect(simple(us.replace('03/13/2026', '13/04/2026'))[0]!.map((r) => r[0])).toEqual(['2026-04-03', '2026-04-13']);
    expect(simple(us.replace('03/13/2026', '05/04/2026'))[0]!.map((r) => r[0])).toEqual(['2026-04-03', '2026-04-05']);
  });

  it('a file with both leaves out what cannot be read the file’s way, and says so', () => {
    const { extraction, problems, skipped } = parse('Txn Date,Merchant,Amount\n13/01/2026,SHOP A,-1.00\n14/01/2026,SHOP B,-2.00\n01/15/2026,SHOP C,-3.00\n');
    expect(extraction.accounts[0]!.transactions.map((t) => t.date)).toEqual(['2026-01-13', '2026-01-14']);
    expect(skipped).toBe(1);
    expect(problems).toEqual([expect.stringMatching(/^The file’s dates are day first, but one can only be month first/)]);
  });
});

describe('several currencies in one file', () => {
  const mixed = 'When,Details,Amount,Balance,Currency\n01/09/2026,PAY IN,100.00,100.00,GBP\n02/09/2026,HOTEL,-40.00,60.00,EUR\n03/09/2026,SHOP,-10.00,90.00,GBP\n';

  it('give an account for each, with its own balances', () => {
    const text = mixed.replace('When', 'Date');
    expect(parse(text).extraction.accounts.map((a) => [a.currency, a.accountName, a.openingBalance, a.closingBalance, a.transactions.map((t) => t.amount)])).toEqual([
      ['GBP', 'GBP account', 0, 90, [100, -10]],
      ['EUR', 'EUR account', 100, 60, [-40]],
    ]);
  });

  it('Wise’s statement: an account per currency, with its ids and references', () => {
    const head = '"TransferWise ID",Date,Amount,Currency,Description,"Payment Reference","Running Balance","Exchange From","Exchange To","Exchange Rate","Payer Name","Payee Name","Payee Account Number",Merchant,"Card Last Four Digits","Card Holder Full Name",Attachment,Note,"Total fees"';
    const row = (id: string, date: string, amount: string, cur: string, what: string, ref: string, bal: string) => `"${id}",${date},${amount},${cur},"${what}","${ref}",${bal},,,,,,,,,,,,0.00`;
    const text = [head, row('CARD-3', '04-09-2026', '-12.50', 'EUR', 'Card transaction of 12.50 EUR', '', '87.50'), row('TRANSFER-2', '03-09-2026', '100.00', 'EUR', 'Converted 86.00 GBP', '', '100.00'), row('TRANSFER-2', '03-09-2026', '-86.00', 'GBP', 'Converted 86.00 GBP', '', '414.00'), row('TRANSFER-1', '01-09-2026', '500.00', 'GBP', 'Received money', 'HOLIDAY', '500.00')].join('\n');
    const { profile, extraction, problems } = parse(text);
    expect(profile).toBe('wise');
    expect(extraction.accounts.map((a) => [a.institutionName, a.accountName, a.currency, a.openingBalance, a.closingBalance])).toEqual([
      ['Wise', 'Wise EUR', 'EUR', 0, 87.5],
      ['Wise', 'Wise GBP', 'GBP', 0, 414],
    ]);
    expect(extraction.accounts[1]!.transactions[0]).toMatchObject({ sourceId: 'TRANSFER-1', reference: 'HOLIDAY', date: '2026-09-01', amount: 500 });
    expect(problems).toEqual([]);
  });

  it('one currency, on some rows only, is the file’s', () => {
    expect(parse('Date,Details,Amount,Currency\n01/09/2026,SHOP A,1.00,EUR\n02/09/2026,SHOP B,2.00,\n').extraction.accounts.map((a) => [a.currency, a.transactions.map((t) => t.currency)])).toEqual([['EUR', ['EUR', 'EUR']]]);
    expect(parse('Date,Details,Amount,Currency\n01/09/2026,SHOP A,1.00,EUR\n02/09/2026,SHOP B,2.00,USD\n03/09/2026,SHOP C,3.00,\n').problems).toEqual([expect.stringMatching(/several currencies \(EUR, USD\), and a row names none/)]);
  });

  it('dropped onto an account, its own currency’s rows go there', async () => {
    app = await importing([acct('everyday', 'current'), acct('euros', 'current', { currency: 'EUR' })]);
    const r = await app.upload('mixed.csv', Buffer.from(mixed.replace('When', 'Date')), 'everyday');
    expect(r.draft!.sections.map((s) => [s.currency, s.target.mode === 'existing' ? s.target.accountId : s.target.mode])).toEqual([['GBP', 'everyday'], ['EUR', expect.not.stringMatching('everyday') as string]]);
  });
});

describe('text encodings', () => {
  const text = 'Date,Description,Amount\n01/09/2026,CAFÉ ZOË £5,-1.00\n02/09/2026,NAÏVE,-2.00\n';

  it('one stray byte leaves every other character of a UTF-8 file as it is', () => {
    const bytes = Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from('03/09/2026,B'), Buffer.from([0xe9]), Buffer.from('B,-3.00\n')]);
    const { text: read, note } = decodeTextFile(bytes);
    expect(read).toBe(`${text}03/09/2026,B�B,-3.00\n`);
    expect(note).toMatch(/^A character in the file could not be read \(on line 4\)/);
  });

  it('older Windows and Latin-1 files are still read as such, and sound ones say nothing', () => {
    expect(decodeTextFile(Buffer.from(text, 'latin1'))).toEqual({ text });
    expect(decodeTextFile(Buffer.from([0x80, 0x31, 0x32]))).toEqual({ text: '€12' });
    expect(decodeTextFile(Buffer.from(text, 'utf8'))).toEqual({ text });
    expect(decodeTextFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]))).toEqual({ text });
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('é£', 'utf16le')]))).toBe('é£');
  });
});

describe('other banks’ columns', () => {
  it('Virgin Money’s card: the flag gives the sign, in the older Windows encoding', () => {
    const text = 'Transaction Date,Posting Date,Billing Amount,Merchant,Merchant City,Merchant State,Merchant Postal Code,Reference Number,Debit/Credit Flag,SICMCC Code\n03/09/2026,04/09/2026,£12.34,EXAMPLE BOOKSHOP,YORK,,,7000000123,Debit,5942\n14/09/2026,15/09/2026,-£20.00,PAYMENT RECEIVED,,,,,Credit,\n';
    const { profile, extraction } = parse(decodeText(Buffer.from(text, 'latin1')));
    expect(profile).toBe('virgin-money-card');
    expect(extraction.institutionName).toBe('Virgin Money');
    expect(extraction.accounts[0]!.transactions.map((t) => [t.date, t.transactionDate, t.amount])).toEqual([['2026-09-04', '2026-09-03', -12.34], ['2026-09-15', '2026-09-14', 20]]);
  });

  it('Virgin Money’s current account: money out and in, with £ signs in the older Windows encoding', () => {
    const { rows } = readCsvRows(decodeText(Buffer.from('Date,Description,Money Out,Money In,Balance\n01/09/2026,SHOP,£10.00,,£90.00\n02/09/2026,PAY,,£5.00,£95.00\n', 'latin1')));
    const s = suggestMapping(rows)!;
    expect(s.confident).toBe(true);
    expect(parseWithProfile(rows, { profile: s.profile, headerIndex: 0, headerless: false }).extraction.accounts[0]).toMatchObject({ openingBalance: 100, closingBalance: 95 });
  });

  it('the banks’ midata export (Santander’s, with semicolons): one signed column headed Debit/Credit', () => {
    const { profile, extraction } = parse('Date;Type;Merchant/Description;Debit/Credit;Balance\n02/09/2026;CR;**** ****;+£500.00;+£588.00\n01/09/2026;DEB;SHOP;-£12.00;+£88.00\n');
    expect(profile).toBe('midata');
    expect(extraction.accounts[0]).toMatchObject({ institutionName: null, openingBalance: 100, closingBalance: 588 });
    expect(extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-12, 500]);
    // In a layout of its own, such a column is an amount, not money out.
    expect(suggestMapping(readCsvRows('Date,Details,Debit/Credit\n01/09/2026,SHOP,-12.00\n').rows)!.profile.columns).toMatchObject({ amount: 'Debit/Credit' });
  });
});
