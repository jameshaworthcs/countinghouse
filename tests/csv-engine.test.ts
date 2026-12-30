// The CSV engine on files that are damaged or say things only as a whole: malformed quotes, one
// day's rows newest first, US dates, several currencies, a stray byte. All data here is invented.

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { csvProblemNotes, findProfile, parseWithProfile, readCsvRows, suggestMapping, withCardSigns } from '../src/server/ingest/csv';
import { decodeText, decodeTextFile } from '../src/server/ingest/detect';
import { oldestFirst } from '../src/server/ingest/order';
import { parseSantanderTxt } from '../src/server/ingest/santander';
import { detectDateOrder } from '../src/shared/dates';
import type { CsvProfile } from '../src/shared/schema';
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

  describe('two strays that pair up, which a reader takes for one quoted cell', () => {
    const FOUR = 'Date,Description,Amount,Balance\n01/09/2026,SHOP A,-1.00,99.00\n02/09/2026,"SHOP B,-2.00,97.00\n03/09/2026,SHOP C",-3.00,94.00\n04/09/2026,SHOP D,-4.00,90.00\n';
    it('do not make two payments one, with the second’s amount', () => {
      expect(simple(FOUR)[0]).toEqual([['2026-09-01', 'SHOP A', -1], ['2026-09-02', 'SHOP B', -2], ['2026-09-03', 'SHOP C', -3], ['2026-09-04', 'SHOP D', -4]]);
      expect(readCsvRows(FOUR).problems).toEqual([{ line: 3, kept: true }, { line: 4, kept: true }]);
      // Nor three, nor the only two there are, nor two whole lines.
      expect(simple(FOUR.replace('SHOP C"', 'SHOP C').replace('SHOP D', 'SHOP D"'))[0]!.map((r) => r[2])).toEqual([-1, -2, -3, -4]);
      expect(simple('Date,Description,Amount\n02/09/2026,"SHOP B,-2.00\n03/09/2026,SHOP C",-3.00\n')[0]!.map((r) => r[2])).toEqual([-2, -3]);
      expect(simple('Date,Description,Amount\n01/09/2026,SHOP A,-1.00\n"02/09/2026,SHOP B,-2.00\n03/09/2026,SHOP C,-3.00"\n04/09/2026,SHOP D,-4.00\n')[0]!.map((r) => r[2])).toEqual([-1, -2, -3, -4]);
    });

    it('do not take the balance for the amount, round two cells of one row', () => {
      const text = FOUR.replace('"SHOP B,-2.00,97.00', '"SHOP B,-2.00",97.00').replace('SHOP C"', 'SHOP C');
      expect(simple(text)[0]!.map((r) => r[2])).toEqual([-1, -2, -3, -4]);
      expect(readCsvRows(text).problems).toEqual([{ line: 3, kept: true }]);
    });

    it.each([['9/9/2026', '10/9/2026', '11/9/2026'], ['9 Sep 2026', '10 Sep 2026', '11 Sep 2026'], ['30/9/2026', '1/10/2026', '2/10/2026']])('are found however many digits a day has: %s, %s', (first, second, third) => {
      const { extraction, fileProblems } = parse(`Date,Description,Amount\n${first},"SHOP B,-2.00\n${second},SHOP C",-3.00\n${third},SHOP D,-4.00\n`);
      expect(extraction.accounts[0]!.transactions.map((t) => [t.description, t.amount])).toEqual([['SHOP B', -2], ['SHOP C', -3], ['SHOP D', -4]]);
      expect(fileProblems).toHaveLength(2);
    });

    it('are said when their lines cannot be told apart', () => {
      const { extraction, fileProblems } = parse(FOUR.replace('"SHOP B,', '"SMITH, J,'));
      expect(extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-1, -3, -4]);
      expect(fileProblems).toEqual([{ line: 3, kept: false }, { line: 4, kept: true }]);
    });

    it('hold the import', async () => {
      app = await importing([acct('everyday', 'current')]);
      expect(app.svc.readiness(await app.upload('strays.csv', Buffer.from(FOUR), 'everyday'))).toEqual({ ready: false, reasons: ['warnings from reading the document'] });
    });

    it('are not what a sound cell over several lines is, with commas, days or amounts in it', () => {
      for (const cell of ['SMITH, J\nLEEDS, UK', 'FLAT, 5\nHIGH ST', 'BOOKED\n03/09/2026 DINNER', 'REF 1,234.00\nPAID']) {
        const { rows, problems } = readCsvRows(`Date,Description,Amount\n01/09/2026,SHOP A,-1.00\n02/09/2026,"${cell}",-2.00\n03/09/2026,SHOP C,-3.00\n`);
        expect([cell, rows[2], problems]).toEqual([cell, ['02/09/2026', cell, '-2.00'], []]);
      }
    });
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
    expect(problems).toEqual([expect.stringMatching(/^A row has more values than the file has columns \(row 2\)/), expect.stringMatching(/^A row is not here, as its date or amount could not be read \(row 2: “LEEDS”\)/)]);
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

  it('of a card whose balance is what is owed, which goes up as it is spent on', () => {
    const owed = [head, '05/09/2026,LUNCH,-3.00,106.00', '05/09/2026,TRAIN,-2.00,103.00', '05/09/2026,COFFEE,-1.00,101.00'];
    const read = (lines: string[]) => parse(lines.join('\n')).extraction.accounts[0]!;
    expect(read(owed)).toMatchObject({ openingBalance: 100, closingBalance: 106 });
    expect(read(owed).transactions.map((t) => t.description)).toEqual(['COFFEE', 'TRAIN', 'LUNCH']);
    // Oldest first already, and with a payment to the card among them.
    expect(read([head, ...owed.slice(1).reverse()])).toMatchObject({ openingBalance: 100, closingBalance: 106 });
    expect(read([head, '05/09/2026,THANK YOU,50.00,56.00', ...owed.slice(1)])).toMatchObject({ openingBalance: 100, closingBalance: 56 });
  });

  it('of one amount twice fit both ways: the account it goes to says which', () => {
    const { rows } = readCsvRows([head, '05/09/2026,LUNCH,-5.00,110.00', '05/09/2026,TRAIN,-5.00,105.00'].join('\n'));
    const closing = (type?: 'credit_card' | 'current') => parseWithProfile(rows, findProfile(rows)!, type).extraction.accounts[0]!;
    expect(closing('credit_card')).toMatchObject({ openingBalance: 100, closingBalance: 110 });
    expect(closing('current')).toMatchObject({ openingBalance: 115, closingBalance: 105 });
    expect(closing()).toMatchObject({ closingBalance: 105 });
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
    expect(problems).toEqual([expect.stringMatching(/^The file’s dates are day first, but one can only be month first/), expect.stringMatching(/not here.*\(row 4: “01\/15\/2026”\)/)]);
  });

  it('is told from the file in the plain Date, Description, Amount layout too', () => {
    const us = 'Date,Description,Amount\n03/04/2026,SHOP A,-1.00\n03/13/2026,SHOP B,-2.00\n';
    expect(parse(us).profile).toBe('date-description-amount');
    expect(simple(us)[0]).toEqual([['2026-03-04', 'SHOP A', -1], ['2026-03-13', 'SHOP B', -2]]);
    expect(parse(us).problems).toEqual([]);
    expect(simple('Date,Description,Amount\n03/04/2026,SHOP A,-1.00\n04/04/2026,SHOP B,-2.00\n')[0]!.map((r) => r[0])).toEqual(['2026-04-03', '2026-04-04']);
  });
});

describe('a row that cannot be read', () => {
  const HEAD = 'Date,Description,Amount,Balance\n01/09/2026,SHOP A,-1.00,99.00\n';
  const dropped = (row: string) => parse(`${HEAD}${row}\n`).problems;
  it.each<[string, string, RegExp]>([
    ['its day', '99/99/2026,SHOP B,-2.00,97.00', /row 3: “99\/99\/2026”/],
    ['no day', ',SHOP B,-2.00,97.00', /\(row 3\)/],
    ['its amount', '02/09/2026,SHOP B,two pounds,97.00', /row 3: “two pounds”/],
    ['no amount', '02/09/2026,SHOP B,,97.00', /\(row 3\)/],
  ])('for %s is said, by its row and what it has there', (_what, row, said) => {
    expect(dropped(row)).toEqual([expect.stringMatching(/^A row is not here, as its date or amount could not be read/)]);
    expect(dropped(row)[0]).toMatch(said);
  });

  it('is not a total, a balance or a line of words', () => {
    for (const row of ['Total,,-1.00,', ',Totals:,-1.00,', ',Subtotal,-1.00,', ',Total paid out,-1.00,', ',Closing balance,,99.00', ',Opening balance,,100.00', ',Balance carried forward,,99.00', '01/09/2026,Balance brought forward,,100.00', 'Exported from Example Bank', ',,,']) expect([row, dropped(row)]).toEqual([row, []]);
    // An opening balance with its amount left out is still the balance it opens on.
    expect(parse('Date,Description,Amount,Balance\n01/09/2026,Balance brought forward,,100.00\n01/09/2026,SHOP A,-1.00,\n').extraction.accounts[0]!.openingBalance).toBe(100);
  });

  it('is one whose shop is called “Total”, or whose fee is for a balance', () => {
    for (const what of ['TOTAL FITNESS LTD', 'TOTAL', 'BALANCE TRANSFER FEE', 'BALANCE STUDIOS', 'CLOSING BALANCE CORRECTION', 'TOTAL PAID PARKING']) {
      const said = dropped(`,${what},-35.00,64.00`);
      // The word alone is the row's own total.
      expect([what, said.length]).toEqual([what, what === 'TOTAL' ? 0 : 1]);
    }
  });

  it('holds the import, whichever list it is in, and never lets it go by itself', async () => {
    app = await importing([acct('everyday', 'current'), acct('pension', 'workplace_pension'), acct('isa', 'stocks_isa')]);
    const held = async (name: string, text: string, accountId: string) => {
      const r = await app!.upload(name, Buffer.from(text), accountId);
      return [app!.svc.readiness(r).ready, r.extraction.warnings.filter((w) => /not here/.test(w)).length];
    };
    expect(await held('own.csv', `${HEAD}99/99/2026,SHOP B,-2.00,97.00\n`, 'everyday')).toEqual([false, 1]);
    expect(await held('mixed.csv', 'Date,Description,Amount\n13/01/2026,SHOP A,-1.00\n14/01/2026,SHOP B,-2.00\n01/15/2026,SHOP C,-3.00\n', 'everyday')).toEqual([false, 1]);
    expect(await held('trades.csv', 'Trade Date,Transaction Type,Fund name,Value,Traded Units,Trade Price\n01/09/2026,Contribution,Example Fund,100.00,50.0000,2.0000\n02/09/2026,Contribution,Example Fund,n/a,50.0000,2.0000\n', 'pension')).toEqual([false, 1]);
    expect(await held('holdings.csv', 'Name,Units,Price,Value\nExample Fund,100,£1.00,100.00\nAnother Fund,10,£1.00,unavailable\n', 'isa')).toEqual([false, 1]);
    expect((await app.svc.commitReady()).committed).toEqual([]);
  });
});

describe('several currencies in one file', () => {
  it('ignores balances in another currency even when only one currency has transactions', () => {
    const csv = readFileSync(new URL('./fixtures/currency-balances.csv', import.meta.url), 'utf8');
    expect(parse(csv).extraction.accounts).toMatchObject([{ currency: 'GBP', openingBalance: null, closingBalance: 90 }]);
  });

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

  it('Wise’s statement: a refund under its payment’s id is recorded, and once', async () => {
    const head = '"TransferWise ID",Date,Amount,Currency,Description,"Payment Reference","Running Balance"';
    const paid = '"CARD-3",04-09-2026,-12.50,GBP,"Card transaction of 12.50 GBP issued by Example Shop","",87.50';
    const refund = '"CARD-3",09-09-2026,12.50,GBP,"Card transaction of 12.50 GBP issued by Example Shop","",100.00';
    const amounts = () => app!.store.transactions('wise').map((t) => t.amount);
    app = await importing([acct('wise', 'current')]);
    const first = await app.upload('september-1.csv', Buffer.from([head, paid].join('\n')), 'wise');
    await app.svc.commit(first.id, first.draft);
    const second = await app.upload('september-2.csv', Buffer.from([head, refund, paid].join('\n')), 'wise');
    expect(second.draft!.sections[0]!.transactions.map((t) => [t.amount, t.status])).toEqual([[-12.5, 'duplicate'], [12.5, 'new']]);
    await app.svc.commit(second.id, second.draft);
    expect(amounts()).toEqual([-12.5, 12.5]);
    // The same rows in another file add nothing.
    const third = await app.upload('september-3.csv', Buffer.from([head, refund, paid, ''].join('\n')), 'wise');
    expect(third.draft!.sections[0]!.transactions.map((t) => t.status)).toEqual(['duplicate', 'duplicate']);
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

  it.each<[string, number[]]>([
    ['its first byte', [0x3f, 0x82, 0xac]],
    ['its first byte, for one that is no text', [0xff, 0x82, 0xac]],
    ['its middle byte', [0xe2, 0x3f, 0xac]],
    ['its last byte', [0xe2, 0x82, 0x3f]],
    ['its first byte (gone)', [0x82, 0xac]],
    ['its middle byte (gone)', [0xe2, 0xac]],
    ['its last byte (gone)', [0xe2, 0x82]],
  ])('a “€” with %s damaged garbles nothing else, and is said', (_what, euro) => {
    const damaged = (before: string) => decodeTextFile(Buffer.concat([Buffer.from(before, 'utf8'), Buffer.from(euro), Buffer.from('5 SHOP,-2.00\n')]));
    const { text: read, note } = damaged('01/09/2026,CAFÉ,-1.00\n02/09/2026,');
    expect(read).toMatch(/^01\/09\/2026,CAFÉ,-1\.00\n02\/09\/2026,.*�.*5 SHOP,-2\.00\n$/);
    expect(note).toMatch(/^A character in the file could not be read \(on line 2\)/);
    // The only character in the file that is not plain: still said, and never “â‚¬”.
    const alone = damaged('01/09/2026,CAFE,-1.00\n02/09/2026,');
    expect(alone.text).toMatch(/�/);
    expect(alone.text).not.toMatch(/[â‚¬]/);
    expect(alone.note).toMatch(/on line 2/);
  });

  it('a file in the older Windows encoding stays so, whatever its letters come to together', () => {
    const windows = (s: string) => Buffer.from([...s].map((c) => ({ '€': 0x80, '’': 0x92, '“': 0x93, '”': 0x94, '–': 0x96 })[c] ?? c.charCodeAt(0)));
    // “É£” are the bytes of one UTF-8 character: the other “£”s outvote it.
    for (const s of ['01/09/2026,CAFÉ£5,£1.00\n02/09/2026,SHOP,£2.00\n', 'CAFÉ’S “£5” DEAL €3, É', '££5', 'Niccolò’s Cafe £5', 'Niccolò’s Cafe', 'Mañana – señó’s £5', 'Voilà’s “£5”']) expect(decodeTextFile(windows(s))).toEqual({ text: s });
    // A byte it has no character for is shown and said, not passed on unseen.
    const { text: read, note } = decodeTextFile(Buffer.from([0xa3, 0x35, 0x0a, 0x41, 0x81, 0x42]));
    expect(read).toBe('£5\nA�B');
    expect(note).toMatch(/^A character in the file could not be read \(on line 2\)/);
  });

  it('older Windows and Latin-1 files are still read as such, and sound ones say nothing', () => {
    expect(decodeTextFile(Buffer.from(text, 'latin1'))).toEqual({ text });
    expect(decodeTextFile(Buffer.from([0x80, 0x31, 0x32]))).toEqual({ text: '€12' });
    expect(decodeTextFile(Buffer.from(text, 'utf8'))).toEqual({ text });
    expect(decodeTextFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]))).toEqual({ text });
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('é£', 'utf16le')]))).toBe('é£');
  });
});

describe('unsigned amounts beside a column that says debit or credit', () => {
  const file = (header: string, rows: [amount: string, way: string][]) => `${header}\n${rows.map(([amount, way], i) => `0${i + 1}/09/2026,EXAMPLE ${i + 1},${amount},${way}`).join('\n')}\n`;
  const amounts = (text: string) => simple(text)[0]!.map((t) => t[2]);

  it('takes the way the money went from the column, so the balances follow', () => {
    const { profile, extraction, problems } = parse(readFileSync(new URL('./fixtures/direction-column.csv', import.meta.url), 'utf8'));
    expect(profile).toBe('date-description-amount');
    expect(extraction.accounts[0]).toMatchObject({ openingBalance: 100, closingBalance: 1550 });
    expect(extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([1500, -45.2, -4.8]);
    expect(problems).toEqual([]);
  });

  it.each([
    ['Dr/Cr', 'DR', 'CR'],
    ['Debit or Credit', 'DBIT', 'CRDT'],
    ['Transaction Type', 'Debit', 'Credit'],
    ['Credit/Debit Indicator', 'D', 'C'],
    ['Acct Dr/Cr', 'DR', 'CR'],
    ['A/C Dr/Cr', 'DR', 'CR'],
    ['Acct. Debit/Credit', 'Debit', 'Credit'],
    ['Account Dr/Cr', 'DR', 'CR'],
    ['Account (Debit or Credit)', 'Debit', 'Credit'],
  ])('%s: %s is money out and %s money in, in a known layout and one worked out', (header, out, into) => {
    for (const words of ['Description', 'Narrative']) expect(amounts(file(`Date,${words},Amount,${header}`, [['12.00', out], ['100.00', into]]))).toEqual([-12, 100]);
  });

  it('a card’s refund, negative beside "Credit", is money in', () => {
    expect(amounts(file('Date,Description,Amount,Debit/Credit', [['12.00', 'Debit'], ['-5.00', 'Credit']]))).toEqual([-12, 5]);
  });

  it.each(['Card Type', 'Account Type', 'Type'])('%s: "Credit" on every row is the kind of card or account, and the signs stand', (header) => {
    const spent: [string, string][] = [['-12.00', 'Credit'], ['-7.00', 'Credit'], ['-3.10', 'Credit']];
    for (const words of ['Description', 'Narrative']) expect(amounts(file(`Date,${words},Amount,${header}`, spent))).toEqual([-12, -7, -3.1]);
    // With a running balance, which follows from the signs as printed.
    const { extraction, problems } = parse(file(`Date,Description,Amount,Balance,${header}`, [['-12.00,88.00', 'Credit'], ['-7.00,81.00', 'Credit'], ['-3.10,77.90', 'Credit']]));
    expect(extraction.accounts[0]).toMatchObject({ openingBalance: 100, closingBalance: 77.9 });
    expect(extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-12, -7, -3.1]);
    expect(problems).toEqual([]);
  });

  it.each(['Account Type', 'Card Type', 'Acct Type', 'Acct. Type', 'A/C Type', 'a/c type', 'Acc Type', 'Debit/Credit Card', 'Account Type (Debit/Credit)'])('%s: a file of a debit and a credit one keeps its signs', (header) => {
    for (const words of ['Description', 'Narrative']) {
      expect(amounts(file(`Date,${words},Amount,${header}`, [['1500.00', 'Debit'], ['-12.00', 'Credit'], ['20.00', 'Debit']]))).toEqual([1500, -12, 20]);
      expect(amounts(file(`Date,${words},Amount,${header}`, [['1500.00', 'Debit'], ['20.00', 'Debit']]))).toEqual([1500, 20]);
    }
  });

  it.each(['Type', 'Transaction Type', 'Debit/Credit'])('%s: a card’s own export, purchases positive and money back negative, is turned round', (header) => {
    for (const words of ['Description', 'Narrative']) expect(amounts(file(`Date,${words},Amount,${header}`, [['12.00', 'Debit'], ['7.00', 'Debit'], ['-19.00', 'Credit']]))).toEqual([-12, -7, 19]);
    // What is owed goes up as it is spent on, so the balances follow the printed signs too.
    expect(amounts(file(`Date,Description,Amount,Balance,${header}`, [['12.00,112.00', 'Debit'], ['7.00,119.00', 'Debit'], ['-19.00,100.00', 'Credit']]))).toEqual([-12, -7, 19]);
  });

  it('leaves signs the file gives as they are, and a column that does not say for every row', () => {
    expect(amounts(file('Date,Description,Amount,Type', [['-12.00', 'Debit'], ['5.00', 'Debit'], ['100.00', 'Credit']]))).toEqual([-12, 5, 100]);
    expect(amounts(file('Date,Description,Amount,Type', [['12.00', 'Debit'], ['5.00', 'Transfer']]))).toEqual([12, 5]);
    expect(amounts(file('Date,Description,Amount,Class', [['12.00', 'D'], ['5.00', 'C']]))).toEqual([12, 5]);
  });

  describe('columns saved from an unsigned file, on a later one', () => {
    const UNSIGNED: [string, string][] = [['12.00', 'Debit'], ['7.00', 'Debit'], ['30.00', 'Credit']];
    /** The later file's amounts, after the first one's columns were saved from the review page. */
    const later = async (rows: [string, string][], { type = 'current', header = 'Date,Narrative,Amount,Type', uploadedTo = 'mine' }: { type?: 'current' | 'credit_card'; header?: string; uploadedTo?: string | null } = {}) => {
      await app?.close();
      app = await importing([acct('mine', type)]);
      const first = await app.upload('first.csv', Buffer.from(file(header, UNSIGNED)), 'mine');
      const saved = await app.svc.applyMapping(first.id, first.mapping!.profile, 'My bank');
      expect(saved.draft!.sections[0]!.transactions.map((t) => t.amount)).toEqual([-12, -7, 30]);
      const r = await app.upload('later.csv', Buffer.from(file(header, rows)), uploadedTo ?? undefined);
      expect(r.extraction.detail).toBe('my-bank');
      return { id: r.id, mapping: r.mapping, amounts: r.draft!.sections[0]!.transactions.map((t) => t.amount), warnings: r.extraction.warnings, ready: app.svc.readiness(r).ready };
    };

    it('leave the signs of one that prints them as they are', async () => {
      expect((await later([['-12.00', 'Credit'], ['-7.00', 'Credit']])).amounts).toEqual([-12, -7]);
      expect((await later([['-12.00', 'Debit'], ['5.00', 'Debit'], ['100.00', 'Credit']])).amounts).toEqual([-12, 5, 100]);
    });

    it('hold the import for a look when the column is not followed, and say so', async () => {
      const r = await later([['20.00', 'Debit'], ['45.00', 'Debit'], ['-45.00', 'Debit'], ['900.00', 'Credit']]);
      expect(r).toMatchObject({ amounts: [20, 45, -45, 900], ready: false });
      expect(r.warnings).toEqual([expect.stringMatching(/“Type”.*signs as printed/)]);
      expect((await later([['-12.00', 'Credit']])).ready).toBe(false);
      // The columns as saved are there to apply: the column is then followed, and nothing is left to ask.
      const held = await later([['20.00', 'Debit'], ['-45.00', 'Debit'], ['900.00', 'Credit']]);
      const applied = await app!.svc.applyMapping(held.id, held.mapping!.profile);
      expect(applied.draft!.sections[0]!.transactions.map((t) => t.amount)).toEqual([-20, -45, 900]);
      expect(applied.extraction.warnings).toEqual([]);
    });

    it('say nothing when the column and the printed signs agree', async () => {
      expect(await later([['-12.00', 'Debit'], ['-5.00', 'Debit'], ['100.00', 'Credit']])).toMatchObject({ amounts: [-12, -5, 100], warnings: [], ready: true });
      expect(await later([['20.00', 'Debit'], ['4.00', 'Credit']])).toMatchObject({ amounts: [-20, 4], warnings: [], ready: true });
    });

    it.each(['A/C Dr/Cr', 'Acct Dr/Cr', 'Acct Debit/Credit', 'Account Dr/Cr'])('are kept under %s, which says the way and not the kind of account', (heading) => {
      const { rows } = readCsvRows(file(`Date,Narrative,Amount,${heading}`, [['20.00', 'DR'], ['5.00', 'DR'], ['900.00', 'CR']]));
      const profile = { ...suggestMapping(rows)!.profile, id: 'mine', negativeWhen: { column: heading, values: ['Debit', 'DR'] }, positiveWhen: { column: heading, values: ['Credit', 'CR'] } };
      const match = withCardSigns(rows, findProfile(rows, [profile])!, 'current');
      expect(parseWithProfile(rows, match).extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-20, -5, 900]);
    });

    it('hold a card’s payment uploaded with no account, and take it as money in once applied to the card', async () => {
      const r = await later([['-19.00', 'Credit']], { type: 'credit_card', uploadedTo: null });
      expect(r).toMatchObject({ amounts: [-19], ready: false });
      expect(r.warnings).toEqual([expect.stringMatching(/credit card.*payment to it/)]);
      const onCard = await app!.svc.setHint(r.id, 'mine');
      // Still held with the card chosen, until the signs are settled.
      expect(app!.svc.readiness(onCard).ready).toBe(false);
      const applied = await app!.svc.applyMapping(r.id, onCard.mapping!.profile);
      expect(applied.draft!.sections[0]).toMatchObject({ target: { mode: 'existing', accountId: 'mine' }, transactions: [{ amount: 19 }] });
      expect(applied.extraction.warnings).toEqual([]);
    });

    it('still take the way the money went from the column when it is not signed', async () => {
      expect((await later([['20.00', 'Debit'], ['4.00', 'Credit']])).amounts).toEqual([-20, 4]);
      expect((await later([['20.00', 'Credit']])).amounts).toEqual([20]);
      // A refund, negative beside "Credit", is money in beside a debit; and a word it does not know changes no other row.
      expect((await later([['20.00', 'Debit'], ['-4.00', 'Credit']])).amounts).toEqual([-20, 4]);
      expect((await later([['20.00', 'Debit'], ['5.00', 'Transfer']])).amounts).toEqual([-20, 5]);
    });

    it('take a card’s payments, all negative credits, as money in', async () => {
      expect((await later([['-19.00', 'Credit']], { type: 'credit_card' })).amounts).toEqual([19]);
      expect((await later([['-12.00', 'Debit'], ['19.00', 'Credit'], ['-3.00', 'Debit']], { type: 'credit_card' })).amounts).toEqual([-12, 19, -3]);
    });

    it('are not read by a column of the kind of account, saved before that was known', () => {
      const { rows } = readCsvRows(file('Date,Narrative,Amount,Acct Type', [['1500.00', 'Debit'], ['-12.00', 'Credit'], ['20.00', 'Debit']]));
      const profile = { ...suggestMapping(rows)!.profile, id: 'mine', negativeWhen: { column: 'Acct Type', values: ['Debit', 'DBIT', 'DR', 'DB'] }, positiveWhen: { column: 'Acct Type', values: ['Credit', 'CRDT', 'CR'] } };
      const match = withCardSigns(rows, findProfile(rows, [profile])!, 'current');
      expect(parseWithProfile(rows, match).extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([1500, -12, 20]);
    });
  });

  describe('columns saved from a file that prints its signs, on a later one with none', () => {
    const SIGNED: [string, string][] = [['-12.00', 'Debit'], ['-7.00', 'Debit'], ['30.00', 'Credit']];
    /** The first file saved from the review page, with any change you make to its columns there; then the later one. */
    const later = async (first: [string, string][], rows: [string, string][], { heading = 'Type', chosen = {} }: { heading?: string; chosen?: Partial<CsvProfile> } = {}) => {
      await app?.close();
      app = await importing([acct('mine', 'current')]);
      const header = `Date,Narrative,Amount,${heading}`;
      const from = await app.upload('first.csv', Buffer.from(file(header, first)), 'mine');
      const saved = await app.svc.applyMapping(from.id, { ...from.mapping!.profile, ...chosen }, 'My bank');
      const r = await app.upload('later.csv', Buffer.from(file(header, rows)), 'mine');
      expect(r.extraction.detail).toBe('my-bank');
      const amountsOf = (x: typeof r) => x.draft!.sections[0]!.transactions.map((t) => t.amount);
      return { first: amountsOf(saved), later: amountsOf(r), warnings: r.extraction.warnings, ready: app.svc.readiness(r).ready };
    };
    const UNSIGNED: [string, string][] = [['20.00', 'Debit'], ['4.00', 'Credit']];

    const DECIDES = expect.stringMatching(/^The file you saved these columns from printed a minus.*“Type” decides/) as string;

    it('take the way the money went from the column', async () => {
      expect(await later(SIGNED, UNSIGNED)).toEqual({ first: [-12, -7, 30], later: [-20, 4], warnings: [DECIDES], ready: false });
      expect((await later([['-12.00', 'DR'], ['30.00', 'CR']], [['20.00', 'DR'], ['4.00', 'CR']], { heading: 'A/C Dr/Cr' })).later).toEqual([-20, 4]);
      expect((await later([['-12.00', 'D'], ['30.00', 'C']], [['20.00', 'D'], ['4.00', 'C']], { heading: 'Direction' })).later).toEqual([-20, 4]);
    });

    it('take it from payments out alone only under a heading that says both ways', async () => {
      const out: [string, string][] = [['-12.00', 'Debit'], ['-7.00', 'Debit']];
      expect((await later(out, UNSIGNED, { heading: 'Debit/Credit' })).later).toEqual([-20, 4]);
      expect((await later(out, UNSIGNED)).later).toEqual([20, 4]);
    });

    it('still keep the signs of a later file that prints its own', async () => {
      expect(await later(SIGNED, [['-20.00', 'Debit'], ['4.00', 'Credit']])).toMatchObject({ later: [-20, 4], warnings: [], ready: true });
      const refund = await later(SIGNED, [['-12.00', 'Debit'], ['5.00', 'Debit'], ['100.00', 'Credit']]);
      expect(refund).toMatchObject({ later: [-12, 5, 100], ready: false });
      expect(refund.warnings).toEqual([expect.stringMatching(/“Type”.*signs as printed/)]);
    });

    it.each(['Acct Type', 'A/C Type', 'Card Type', 'Account Type'])('learn nothing from %s, the kind of card or account', async (heading) => {
      expect((await later(SIGNED, UNSIGNED, { heading })).later).toEqual([20, 4]);
    });

    it('learn nothing from a column that does not go with the signs, or does not say for every payment', async () => {
      expect((await later([['-12.00', 'Debit'], ['5.00', 'Debit'], ['30.00', 'Credit']], UNSIGNED)).later).toEqual([20, 4]);
      expect((await later([['-12.00', 'Debit'], ['-5.00', 'Credit'], ['30.00', 'Credit']], UNSIGNED)).later).toEqual([20, 4]);
      expect((await later([['-12.00', 'Debit'], ['-5.00', 'Transfer'], ['30.00', 'Credit']], UNSIGNED)).later).toEqual([20, 4]);
    });

    it('hold a later file for a look when the column decides a sign, as a refund can be marked debit', async () => {
      expect(await later([['-20.00', 'Debit'], ['50.00', 'Credit']], [['5.00', 'Debit'], ['9.00', 'Credit']])).toMatchObject({ later: [-5, 9], warnings: [DECIDES], ready: false });
      // One with a minus only on a credit too; with only money in, there is nothing it changes.
      expect(await later(SIGNED, [['20.00', 'Debit'], ['-4.00', 'Credit']])).toMatchObject({ later: [-20, 4], warnings: [DECIDES], ready: false });
      expect(await later(SIGNED, [['4.00', 'Credit']])).toMatchObject({ later: [4], warnings: [], ready: true });
    });

    it('are read without asking once saved again from a file with none, in place of the ones before', async () => {
      await later(SIGNED, UNSIGNED);
      const held = app!.svc.listPending().find((r) => r.document.fileName === 'later.csv')!;
      await app!.svc.applyMapping(held.id, held.mapping!.profile, 'My bank');
      expect(app!.store.csvProfiles.map((p) => p.id)).toEqual(['my-bank']);
      const next = await app!.upload('next.csv', Buffer.from(file('Date,Narrative,Amount,Type', [['23.00', 'Debit'], ['53.00', 'Credit']])), 'mine');
      expect(next.draft!.sections[0]!.transactions.map((t) => t.amount)).toEqual([-23, 53]);
      expect(next.extraction.warnings).toEqual([]);
    });

    it('take the place of columns saved before this for the same headings, whether deleted first or not', async () => {
      for (const deleted of [true, false]) {
        await app?.close();
        app = await importing([acct('mine', 'current')]);
        const text = file('Date,Narrative,Amount,Type', SIGNED);
        const waiting = await app.upload('first.csv', Buffer.from(text), 'mine');
        // As saved before: no debit or credit column. A file it fits offers no columns to save.
        const old = { ...waiting.mapping!.profile, id: 'my-bank', name: 'My bank' };
        const elsewhere = { ...old, id: 'other-bank', name: 'Other bank', headerSignature: ['date', 'narrative', 'amount', 'type', 'branch'] };
        await app.store.setCsvProfiles([old, elsewhere]);
        const fits = await app.upload('fits.csv', Buffer.from(file('Date,Narrative,Amount,Type', [['-1.00', 'Debit'], ['2.00', 'Credit']])), 'mine');
        expect(fits.mapping).toBeUndefined();
        if (deleted) await app.store.setCsvProfiles([elsewhere]);
        await app.svc.applyMapping(waiting.id, waiting.mapping!.profile, 'My bank');
        expect(app.store.csvProfiles.map((p) => p.id)).toEqual(['other-bank', 'my-bank']);
        const r = await app.upload('later.csv', Buffer.from(file('Date,Narrative,Amount,Type', [['23.00', 'Debit'], ['53.00', 'Credit']])), 'mine');
        expect(r.draft!.sections[0]!.transactions.map((t) => t.amount)).toEqual([-23, 53]);
      }
    });

    it('keep the signs you chose', async () => {
      expect(await later(SIGNED, UNSIGNED, { chosen: { amountSign: 'inverted' } })).toMatchObject({ first: [12, 7, -30], later: [-20, -4] });
    });
  });

  it('is drafted that way for a current account and for a card', async () => {
    app = await importing([acct('everyday', 'current'), acct('card', 'credit_card')]);
    const text = file('Date,Description,Amount,Debit/Credit', [['12.00', 'Debit'], ['7.00', 'Debit'], ['30.00', 'Credit']]);
    for (const [id, name] of [['everyday', 'a.csv'], ['card', 'b.csv']] as const) {
      const r = await app.upload(name, Buffer.from(id === 'card' ? `${text}\n` : text), id);
      expect(r.draft!.sections[0]!.transactions.map((t) => t.amount)).toEqual([-12, -7, 30]);
    }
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

  describe('money out and money in, each in a column of its own', () => {
    const read = (header: string, rows: string[]) => {
      const { rows: cells } = readCsvRows(`${header}\n${rows.join('\n')}\n`);
      const s = suggestMapping(cells)!;
      const { extraction, problems } = parseWithProfile(cells, { profile: s.profile, headerIndex: s.headerIndex, headerless: false });
      return { columns: s.profile.columns, confident: s.confident, amounts: extraction.accounts.flatMap((a) => a.transactions.map((t) => t.amount)), problems };
    };

    // Most rows are money out, so that column alone is full enough to pass for the file's one amount.
    it.each([
      ['Debit Amount', 'Credit Amount'],
      ['Amount Out', 'Amount In'],
      ['Withdrawal Amount', 'Deposit Amount'],
      ['Debit Amount (GBP)', 'Credit Amount (GBP)'],
      ['Amount (Out)', 'Amount (In)'],
      ['Amount Out - GBP', 'Amount In - GBP'],
    ])('%s and %s are read as two columns, blank or 0.00 where they do not apply', (out, into) => {
      for (const none of ['', '0.00']) {
        const rows = [`01/09/2026,EXAMPLE SHOP,12.00,${none},88.00`, `02/09/2026,EXAMPLE CAFE,3.00,${none},85.00`, `03/09/2026,EXAMPLE PAY,${none},100.00,185.00`];
        expect(read(`Date,Description,${out},${into},Balance`, rows)).toEqual({ columns: expect.objectContaining({ debit: out, credit: into }) as unknown, confident: true, amounts: [-12, -3, 100], problems: [] });
      }
    });

    it('whichever comes first, and when nothing came in', () => {
      expect(read('Date,Description,Payments In,Payments Out', ['01/09/2026,EXAMPLE SHOP,,12.00', '02/09/2026,EXAMPLE PAY,100.00,'])).toMatchObject({ columns: { debit: 'Payments Out', credit: 'Payments In' }, confident: true, amounts: [-12, 100] });
      expect(read('Date,Description,Credit Amount,Debit Amount', ['01/09/2026,EXAMPLE SHOP,,12.00', '02/09/2026,EXAMPLE CAFE,,3.00'])).toMatchObject({ confident: true, amounts: [-12, -3] });
    });

    it.each(['-', '—', '–', '--', '£-', 'N/A'])('when the unused column says %s', (none) => {
      const spent = (n: number) => Array.from({ length: n }, (_, i) => `${String(i + 1).padStart(2, '0')}/09/2026,EXAMPLE SHOP ${i},12.00,${none}`);
      // Nothing came in at all, then one payment in among many out: too few to fill the column.
      expect(read('Date,Description,Debit Amount,Credit Amount', spent(2))).toMatchObject({ columns: { debit: 'Debit Amount', credit: 'Credit Amount' }, confident: true, amounts: [-12, -12] });
      expect(read('Date,Description,Debit Amount,Credit Amount', [...spent(27), `28/09/2026,EXAMPLE PAY,${none},100.00`])).toMatchObject({ confident: true, amounts: [...Array<number>(27).fill(-12), 100], problems: [] });
    });

    // Named for money in or out, and numeric, but not money. "Branch" is no word the app knows: it is on the same rows as the amounts.
    it.each(['Reference', 'Indicator', 'Code', 'ID', 'Status', 'Score', 'Rating', 'Memo', 'Note', 'Currency Code', 'Branch'])('a numeric %s column is not the other side of a signed amount', (word) => {
      for (const [amount, other] of [['Debit Amount', `Credit ${word}`], ['Credit Amount', `Debit ${word}`]] as const) {
        expect(read(`Date,Description,${amount},${other}`, ['01/09/2026,EXAMPLE SHOP,-12.00,123456', '02/09/2026,EXAMPLE PAY,100.00,123457'])).toMatchObject({ columns: { amount }, amounts: [-12, 100] });
        expect(read(`Date,Description,${other},${amount}`, ['01/09/2026,EXAMPLE SHOP,1,-12.00'])).toMatchObject({ columns: { amount }, amounts: [-12] });
      }
    });

    it('nor does one come between the two columns that are', () => {
      expect(read('Date,Description,Debit Reference,Debit Amount,Credit Indicator,Credit Amount', ['01/09/2026,EXAMPLE SHOP,123456,12.00,0,', '02/09/2026,EXAMPLE PAY,123457,,1,100.00'])).toMatchObject({ columns: { debit: 'Debit Amount', credit: 'Credit Amount' }, confident: true, amounts: [-12, 100] });
    });

    it('an amount beside the accounts it went between is still the amount', () => {
      expect(read('Date,Description,Debit Account,Credit Account,Amount', ['01/09/2026,EXAMPLE SHOP,10000001,10000002,-12.00', '02/09/2026,EXAMPLE PAY,10000002,10000001,100.00'])).toMatchObject({ columns: { amount: 'Amount' }, amounts: [-12, 100] });
    });

    // Nothing else says which way the money went, so you are asked for the columns.
    it.each(['Reference', 'Limit', 'Code', 'ID', 'Card Number', 'Account', 'Branch'])('a numeric %s column does not stand in for a missing one', (word) => {
      for (const [out, into] of [['Debit', `Credit ${word}`], [`Debit ${word}`, 'Credit'], ['Paid Out', `Credit ${word}`], [`Payment ${word}`, 'Paid In']] as const) {
        expect(read(`Date,Description,${out},${into}`, ['01/09/2026,EXAMPLE SHOP,12.00,123456', '02/09/2026,EXAMPLE CAFE,3.00,123457'])).toMatchObject({ confident: false });
      }
      // "Branch" is no word the app knows, so it can only be told by its rows.
      if (word === 'Branch') return;
      expect(read(`Date,Description,Payment ${word},Paid Out,Credit ${word},Paid In`, ['01/09/2026,EXAMPLE SHOP,123,12.00,456,', '02/09/2026,EXAMPLE PAY,124,,457,100.00'])).toMatchObject({ columns: { debit: 'Paid Out', credit: 'Paid In' }, confident: true, amounts: [-12, 100] });
    });

    it.each([['Paid out of account', 'Paid into account'], ['Card payments', 'Receipts'], ['Payments', 'Receipts']])('%s and %s are still money', (out, into) => {
      expect(read(`Date,Description,${out},${into}`, ['01/09/2026,EXAMPLE SHOP,12.00,', '02/09/2026,EXAMPLE PAY,,100.00'])).toMatchObject({ columns: { debit: out, credit: into }, confident: true, amounts: [-12, 100] });
    });
  });

  describe('more than one amount on a row', () => {
    const suggest = (text: string) => {
      const { rows } = readCsvRows(text);
      const s = suggestMapping(rows)!;
      const { extraction } = parseWithProfile(rows, { profile: s.profile, headerIndex: s.headerIndex, headerless: false });
      return { columns: s.profile.columns, confident: s.confident, amounts: extraction.accounts.flatMap((a) => a.transactions.map((t) => [t.amount, t.currency])) };
    };

    it.each([
      ['Original Amount', 'Amount'],
      ['Foreign Amount', 'Amount'],
      ['Local Amount', 'Amount'],
      ['Amount in Foreign Currency', 'Amount (GBP)'],
      ['Original Amount', 'Value'],
      ['Original Amount', 'Billing Amount'],
      ['Transaction Amount', 'Billing Amount'],
      ['Transaction Amount', 'Settlement Amount'],
      ['Amount', 'Billing Amount'],
      ['Fee Amount', 'Amount'],
    ])('beside %s, %s is what the account paid, whichever comes first', (other, own) => {
      const currency = own.includes('GBP') ? 'GBP' : null;
      const want = { columns: { amount: own }, confident: true, amounts: [[-17, currency], [-8.5, currency]] };
      expect(suggest(`Date,Details,${other},${own}\n01/09/2026,EXAMPLE SHOP,-20.00,-17.00\n02/09/2026,EXAMPLE CAFE,-10.00,-8.50\n`)).toMatchObject(want);
      expect(suggest(`Date,Details,${own},${other}\n01/09/2026,EXAMPLE SHOP,-17.00,-20.00\n02/09/2026,EXAMPLE CAFE,-8.50,-10.00\n`)).toMatchObject(want);
    });

    it('money out and money in come before an amount in another currency', () => {
      expect(suggest('Date,Details,Original Amount,Debit,Credit\n01/09/2026,EXAMPLE SHOP,20.00,17.00,\n02/09/2026,EXAMPLE REFUND,10.00,,8.50\n')).toMatchObject({ columns: { debit: 'Debit', credit: 'Credit' }, confident: true, amounts: [[-17, null], [8.5, null]] });
    });

    it('the currency is the one of the amount that is read', () => {
      expect(suggest('Date,Details,Original Amount,Original CCY,Amount,CCY\n01/09/2026,EXAMPLE SHOP,-20.00,EUR,-17.00,GBP\n')).toMatchObject({ confident: true, amounts: [[-17, 'GBP']] });
      expect(suggest('Date,Details,Amount,Currency,Billing Amount,Billing Currency\n01/09/2026,EXAMPLE SHOP,-20.00,EUR,-17.00,GBP\n')).toMatchObject({ confident: true, amounts: [[-17, 'GBP']] });
      // It may be either amount's.
      const unsure = suggest('Date,Details,Amount,Currency,Billing Amount\n01/09/2026,EXAMPLE SHOP,-20.00,EUR,-17.00\n');
      expect(unsure).toMatchObject({ columns: { amount: 'Billing Amount' }, confident: false });
      expect(unsure.columns.currency).toBeUndefined();
    });

    it('an amount in another currency with nothing beside it is offered, not taken', () => {
      expect(suggest('Date,Details,Original Amount\n01/09/2026,EXAMPLE SHOP,-20.00\n')).toMatchObject({ columns: { amount: 'Original Amount' }, confident: false });
    });

    it('an import waits for its columns when a reference is all there is beside the money out', async () => {
      app = await importing([acct('everyday', 'current')]);
      const record = await app.upload('statement.csv', Buffer.from('Date,Details,Debit,Credit Reference\n01/09/2026,EXAMPLE SHOP,12.00,123456\n'), 'everyday');
      expect(record.status).toBe('needs_mapping');
    });
  });
});

it('keeps debits negative when two markers agree on the sign', () => {
  const csv = readFileSync(new URL('./fixtures/debit-markers.csv', import.meta.url), 'utf8');
  expect(simple(csv)[0]?.map((row) => row[2])).toEqual([-12.34, -5, -7.5]);
});

it('reports a damaged amount even when the other column contains a number', () => {
  const result = parse([
    'Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance',
    '13/09/2026,DEB,,,SHOP,12.3x,0.00,',
    '14/09/2026,CR,,,REFUND,0.00,8x.40,',
    '15/09/2026,DEB,,,FARE,3.10,—,',
    '16/09/2026,CR,,,PAY,,20.00,',
    '17/09/2026,DEB,,,BOOK,5.00,0.00,',
  ].join('\n'));
  expect(result.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-3.1, 20, -5]);
  expect(result.problems).toEqual([expect.stringContaining('rows 2: “12.3x”, 3: “8x.40”')]);
});

it.each(['nil', 'NIL', 'none', 'NA'])('accepts %s in either unused amount column and on an opening balance', (marker) => {
  const result = parse([
    'Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance',
    `12/09/2026,,,,Opening balance,${marker},0.00,100.00`,
    `13/09/2026,DEB,,,SHOP,5.00,${marker},`,
    `14/09/2026,CR,,,REFUND,${marker},5.00,`,
    '15/09/2026,DEB,,,FARE,3.10,,',
  ].join('\n'));
  const account = result.extraction.accounts[0]!;
  expect.soft(account.openingBalance).toBe(100);
  expect.soft(account.transactions.map((t) => t.amount)).toEqual([-5, 5, -3.1]);
  expect(result.problems).toEqual([]);
});

it.each(['abc', '1,2', '12.34 CAD'])('reports an unreadable debit of %s beside a zero credit', (value) => {
  const result = parse([
    'Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance',
    `13/09/2026,DEB,,,SHOP,"${value}",0.00,`,
    '14/09/2026,CR,,,REFUND,,5.00,',
  ].join('\n'));
  expect(result.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([5]);
  expect(result.problems).toEqual([expect.stringContaining(value)]);
});
