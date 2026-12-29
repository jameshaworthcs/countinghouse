// Investment platforms' own exports: lists of transactions (Freetrade, Vanguard, AJ Bell) and
// Hargreaves Lansdown's holdings (docs/INGESTION.md). All data here is invented.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findProfile, readCsvRows } from '../src/server/ingest/csv';
import { decodeText } from '../src/server/ingest/detect';
import { parseHoldingsCsv } from '../src/server/ingest/holdings-csv';
import { parseInvestmentCsv } from '../src/server/ingest/investment-csv';
import { readTrade } from '../src/shared/trades';
import { acct, importing, type Importing } from './importing';

const read = (text: string) => {
  const { rows } = readCsvRows(text);
  // No bank's layout takes it first.
  expect(findProfile(rows)).toBeNull();
  return parseInvestmentCsv(rows);
};
const rowsOf = (text: string) => read(text)?.extraction.accounts[0]!.transactions.map((t) => [t.date, t.description, t.amount]);

const UNSIGNED = (says: RegExp) => expect.stringMatching(new RegExp(`^The file prints no signs.*${says.source}.*[cC]heck them against the platform\\.$`)) as unknown;

const FREETRADE = ['Title', 'Type', 'Timestamp', 'Account Currency', 'Total Amount', 'Buy / Sell', 'Ticker', 'ISIN', 'Price per Share in Account Currency', 'Stamp Duty', 'Quantity', 'Venue', 'Order ID', 'Order Type', 'Instrument Currency', 'Total Shares Amount', 'Price per Share', 'FX Rate', 'Base FX Rate', 'FX Fee (BPS)', 'FX Fee Amount', 'Dividend Ex Date', 'Dividend Pay Date', 'Dividend Eligible Quantity', 'Dividend Amount Per Share', 'Dividend Gross Distribution Amount', 'Dividend Net Distribution Amount', 'Dividend Withheld Tax Percentage', 'Dividend Withheld Tax Amount'];
const feed = (...rows: Record<string, string>[]) => [FREETRADE.join(','), ...rows.map((r) => FREETRADE.map((h) => r[h] ?? '').join(','))].join('\n');
const gbp = (r: Record<string, string>): Record<string, string> => ({ 'Account Currency': 'GBP', ...r });
const FEED = [
  gbp({ Title: 'Monthly statement', Type: 'MONTHLY_STATEMENT', Timestamp: '2026-08-01T00:00:00.000Z' }),
  gbp({ Title: 'Example Foods', Type: 'ORDER', Timestamp: '2026-07-20T09:00:00.000Z', 'Total Amount': '60.00', 'Buy / Sell': 'SELL', Ticker: 'EXF', ISIN: 'GB00B0ZZZ014', 'Price per Share in Account Currency': '12.00', Quantity: '5', 'Order ID': 'ord-3', 'Instrument Currency': 'GBP' }),
  gbp({ Title: 'Example Foods', Type: 'DIVIDEND', Timestamp: '2026-07-10T09:00:00.000Z', 'Total Amount': '1.70', Ticker: 'EXF', ISIN: 'GB00B0ZZZ014', 'Dividend Eligible Quantity': '10', 'Dividend Withheld Tax Amount': '0.30' }),
  // 23:30 in UTC is the next day here in summer.
  gbp({ Title: 'Example Foods', Type: 'ORDER', Timestamp: '2026-07-01T23:30:00.000Z', 'Total Amount': '101.05', 'Buy / Sell': 'BUY', Ticker: 'EXF', ISIN: 'GB00B0ZZZ014', 'Price per Share in Account Currency': '10.00', 'Stamp Duty': '0.50', 'FX Fee Amount': '0.55', Quantity: '10', 'Order ID': 'ord-2', 'Instrument Currency': 'GBP' }),
  gbp({ Title: 'Example Gift', Type: 'FREESHARE_ORDER', Timestamp: '2026-06-02T10:00:00.000Z', 'Total Amount': '7.50', 'Buy / Sell': 'BUY', Ticker: 'GFT', 'Price per Share in Account Currency': '7.50', Quantity: '1', 'Order ID': 'ord-1' }),
  gbp({ Title: 'Top up', Type: 'TOP_UP', Timestamp: '2026-06-01T10:00:00.000Z', 'Total Amount': '200.00' }),
];

describe('Freetrade’s activity feed', () => {
  it('is the cash each entry moved, on the UK’s day, with the trade beside it', () => {
    const l = read(feed(...FEED))!;
    expect(l.extraction).toMatchObject({ institutionName: 'Freetrade', documentType: 'csv_export' });
    // It prints no signs: which way each entry went is its type's word, for you to look at.
    expect(l.problems).toEqual([UNSIGNED(/one is taken as money out \(Buy\)/)]);
    expect(rowsOf(feed(...FEED))).toEqual([
      ['2026-06-01', 'Top up', 200],
      ['2026-06-02', 'Free share · Example Gift', 0],
      ['2026-07-02', 'Buy · Example Foods', -101.05],
      ['2026-07-10', 'Dividend · Example Foods', 1.7],
      ['2026-07-20', 'Sell · Example Foods', 60],
    ]);
    const [, gift, bought, dividend, sold] = l.extraction.accounts[0]!.transactions;
    expect(bought).toMatchObject({ time: '00:30:00', sourceId: 'ord-2', type: 'ORDER', payee: 'Example Foods', attributes: { tradeType: 'buy', symbol: 'EXF', isin: 'GB00B0ZZZ014', units: 10, unitPrice: 10, fee: 1.05 } });
    expect(gift!.attributes).toEqual({ tradeType: 'free-share', symbol: 'GFT', units: 1, unitPrice: 7.5 });
    expect(dividend!.attributes).toMatchObject({ tradeType: 'dividend', units: 10, taxWithheld: 0.3 });
    expect(sold!.attributes).toMatchObject({ tradeType: 'sell', units: 5, unitPrice: 12 });
    expect(l.extraction.notes).toEqual([expect.stringMatching(/^An entry of the feed is a document/), l.problems[0]]);
  });

  it('gives the tax withheld in the account’s currency, whatever the share is priced in', () => {
    const withheld = (r: Record<string, string>) => read(feed(gbp({ Title: 'Example Widgets', Type: 'DIVIDEND', Timestamp: '2026-07-10T09:00:00.000Z', Ticker: 'EXW', ISIN: 'US0000000002', 'Dividend Eligible Quantity': '100', ...r })))!.extraction.accounts[0]!.transactions[0]!.attributes!.taxWithheld;
    // $10.00 less $1.50 is $8.50, paid in as £6.80.
    const dollars = { 'Total Amount': '6.80', 'Instrument Currency': 'USD', 'Dividend Withheld Tax Amount': '1.50' };
    expect(withheld({ ...dollars, 'Dividend Gross Distribution Amount': '10.00', 'Dividend Net Distribution Amount': '8.50' })).toBe(1.2);
    expect(withheld({ ...dollars, 'Dividend Withheld Tax Amount': '$1.50', 'Dividend Net Distribution Amount': '$8.50' })).toBe(1.2);
    // With nothing to say what a dollar came to, it is not known in pounds.
    expect(withheld(dollars)).toBeUndefined();
    for (const pence of ['GBX', 'GBp', 'GBx']) expect(withheld({ 'Total Amount': '1.70', 'Instrument Currency': pence, 'Dividend Withheld Tax Amount': '30' }), pence).toBe(0.3);
    expect(withheld({ 'Total Amount': '1.70', 'Instrument Currency': 'GBp', 'Dividend Withheld Tax Amount': '30', 'Dividend Net Distribution Amount': '170' })).toBe(0.3);
    expect(withheld({ 'Total Amount': '170.00', 'Instrument Currency': 'GBP', 'Dividend Withheld Tax Amount': '30' })).toBe(30);
    expect(withheld({ 'Total Amount': '1.70', 'Instrument Currency': 'GBP', 'Dividend Withheld Tax Amount': '0.30', 'Dividend Net Distribution Amount': '1.70' })).toBe(0.3);
  });

  it('reads tax with a currency’s mark or in brackets, under headers with a space too many', async () => {
    const rows = read(await readFile(path.join(import.meta.dirname, 'fixtures', 'freetrade-withheld-tax.csv'), 'utf8'))!.extraction.accounts[0]!.transactions;
    expect(rows.map((t) => [t.date, t.amount, t.attributes!.taxWithheld])).toEqual([
      // "1 2" is no amount: never 12.
      ['2025-07-01', 680, undefined],
      ['2025-07-02', 85, 15],
      ['2025-07-03', 85, 15],
      ['2025-07-04', 85, 15],
      ['2025-07-05', 42.5, 7.5],
      ['2025-07-06', 680, 120],
      ['2025-07-07', 680, 120],
      ['2025-07-08', 680, 120],
    ]);
    const before = rows.map((t) => readTrade({ amount: t.amount, currency: 'GBP', description: t.description, attributes: t.attributes! })?.grossAmount);
    expect(before).toEqual([680, 100, 100, 100, 50, 800, 800, 800]);
  });

  it.each([['$150', 120], ['US$150', 120], ['(150)', 120], ['($150)', 120], ['(US$150)', 120], ['-US$150', 120], ['USD 150', 120], ['150 USD', 120], ['1 2', undefined], ['US$1 2', undefined], ['(1 2)', undefined], ['Not available', undefined]])('reads tax printed as "%s"', (printed, tax) => {
    const l = read(feed(gbp({ Title: 'Example Widgets', Type: 'DIVIDEND', Timestamp: '2026-07-10T09:00:00.000Z', 'Total Amount': '680.00', Ticker: 'EXW', ISIN: 'US0000000002', 'Instrument Currency': 'USD', 'Dividend Net Distribution Amount': '$850', 'Dividend Withheld Tax Amount': printed })))!;
    expect(l.extraction.accounts[0]!.transactions[0]!.attributes!.taxWithheld).toBe(tax);
  });

  it('reads its newer names for two columns', () => {
    expect(rowsOf(feed(...FEED).replace('Total Amount,', 'Total Amount in Account Currency,').replace('Total Shares Amount', 'Total Amount in Instrument Currency'))).toHaveLength(5);
  });

  it('holds a trade that does not come to what it moved, and reads nothing with a kind of entry it does not know', () => {
    const wrong = FEED.map((r) => (r['Order ID'] === 'ord-3' ? { ...r, Quantity: '50' } : r));
    expect(read(feed(...wrong))!.problems).toEqual([UNSIGNED(/./), expect.stringMatching(/^A trade’s units and price do not come to the cash it moved \(2026-07-20 Sell · Example Foods, £60\.00\)/)]);
    expect(read(feed(...FEED, gbp({ Title: 'Split', Type: 'STOCK_SPLIT', Timestamp: '2026-06-01T10:00:00.000Z', 'Total Amount': '0' })))).toBeNull();
    expect(read(feed(...FEED).replace('Buy / Sell', 'Side'))).toBeNull();
  });

  it('never makes a minus a payment to you: a sign its kind does not have leaves the file to be mapped', () => {
    const minus = (what: string) => read(feed(...FEED.map((r) => (r.Type === what || r['Order ID'] === what ? { ...r, 'Total Amount': `-${r['Total Amount']!}` } : r))));
    for (const what of ['DIVIDEND', 'TOP_UP', 'ord-3']) expect([what, minus(what)]).toEqual([what, null]);
    expect(read(feed(gbp({ Title: 'Interest', Type: 'INTEREST_FROM_CASH', Timestamp: '2026-07-10T09:00:00.000Z', 'Total Amount': '-0.50' })))).toBeNull();
    // Money out printed as such is what it says.
    expect(minus('ord-2')!.extraction.accounts[0]!.transactions[2]!.amount).toBe(-101.05);
    expect(minus('ord-2')!.problems).toEqual([]);
    expect(rowsOf(feed(...FEED, gbp({ Title: 'Withdrawal', Type: 'WITHDRAWAL', Timestamp: '2026-08-02T09:00:00.000Z', 'Total Amount': '-10.00' })))).toBeUndefined();
  });
});

const VANGUARD = [
  'Cash Transactions',
  'Date,Details,Amount,Balance',
  '01/06/2026,Regular Deposit,511.37,511.37',
  '03/06/2026,Bought 4 Example World ETF (EXWD),-393.40,117.97',
  '10/06/2026,DIV: EXWD.XLON.GB @ GBP 0.25,1.23,119.20',
  '20/06/2026,Account Fee for the period 1 to 30 June,-4.00,115.20',
  '25/06/2026,Sold 1 Example World ETF (EXWD),101.00,216.20',
  '30/06/2026,Cash Account Interest,0.12,216.32',
  'Balance,216.32',
  '',
  'Investment Transactions',
  'Date,InvestmentName,TransactionDetails,Quantity,Price,Cost',
  '03/06/2026,Example World ETF (EXWD),Bought 4 Example World ETF (EXWD),4,98.3500,393.40',
  '25/06/2026,Example World ETF (EXWD),Sold 1 Example World ETF (EXWD),-1,101.0000,-101.00',
  'Cost,292.40',
].join('\n');

describe('Vanguard’s transactions', () => {
  it('are its cash, each balance following from the last, with units and prices from the table under it', () => {
    const l = read(VANGUARD)!;
    const [a] = l.extraction.accounts;
    expect(l.problems).toEqual([]);
    expect(a).toMatchObject({ institutionName: 'Vanguard Investor', openingBalance: 0, cashBalance: 216.32, closingBalance: null, runningBalanceOf: 'cash', periodStart: '2026-06-01', periodEnd: '2026-06-30' });
    expect(a!.transactions.map((t) => [t.date, t.amount, t.attributes!.tradeType])).toEqual([['2026-06-01', 511.37, 'deposit'], ['2026-06-03', -393.4, 'buy'], ['2026-06-10', 1.23, 'dividend'], ['2026-06-20', -4, 'fee'], ['2026-06-25', 101, 'sell'], ['2026-06-30', 0.12, 'interest']]);
    expect(a!.transactions[1]!.attributes).toEqual({ tradeType: 'buy', symbol: 'EXWD', units: 4, unitPrice: 98.35 });
    expect(a!.transactions[2]!.attributes).toEqual({ tradeType: 'dividend', symbol: 'EXWD' });
    expect(a!.transactions[4]!.attributes).toMatchObject({ units: 1, unitPrice: 101 });
  });

  it('are told by their own words when the file has no title; another bank’s four columns are not taken', () => {
    const cash = VANGUARD.split('\n').slice(1, 8).join('\n');
    expect(rowsOf(cash)).toHaveLength(6);
    expect(read('Date,Details,Amount,Balance\n01/06/2026,SALARY,500.00,500.00\n03/06/2026,SHOP,-5.00,495.00\n')).toBeNull();
  });

  it('are left to be mapped with a kind of row not known, or money going the wrong way for its kind', () => {
    // Every balance still follows: only the words, or the sign, are not what they should be.
    expect(read(VANGUARD.replace('Cash Account Interest', 'Something new'))).toBeNull();
    expect(read(VANGUARD.replace('30/06/2026,Cash Account Interest,0.12,216.32', '30/06/2026,Cash Account Interest,-0.12,216.08').replace('Balance,216.32', 'Balance,216.08'))).toBeNull();
    expect(read(VANGUARD.replace('30/06/2026,Cash Account Interest,0.12,216.32', '30/06/2026,Reversal of Account Fee,0.12,216.32'))!.extraction.accounts[0]!.transactions.at(-1)!.attributes).toMatchObject({ tradeType: 'reversal' });
    expect(read('Cash Transactions\nDate,Details,Amount,Balance\n01/06/2026,Something new,-10.00,90.00\n02/06/2026,Regular Deposit,20.00,110.00\n')).toBeNull();
    expect(read('Date,Details,Amount,Balance\n01/06/2026,CASH WITHDRAWAL,-10.00,90.00\n02/06/2026,DEPOSIT FOR RENT,20.00,110.00\n')).toBeNull();
  });

  it('are left to be mapped when a balance does not follow, or the last is not the one under them', () => {
    expect(read(VANGUARD.replace('-4.00,115.20', '-4.01,115.20'))).toBeNull();
    expect(read(VANGUARD.replace('Balance,216.32', 'Balance,216.33'))).toBeNull();
  });
});

const AJ = [
  'Date,Transaction,Description,Quantity,Price,Amount (GBP),Reference',
  '25/06/2026,Sale,Example Foods plc,50,310.00,150.05,S-2',
  '10/06/2026,Dividend,Example Foods plc,,,4.20,D-1',
  '03/06/2026,Purchase,Example Foods plc,100,250.00,258.70,P-1',
  '01/06/2026,Subscription,Card payment,,,500.00,C-1',
].join('\n');

describe('AJ Bell’s transaction history', () => {
  it('unsigned, goes the way each row says, with its price in pounds whichever it is printed in', () => {
    const l = read(AJ)!;
    expect(rowsOf(AJ)).toEqual([['2026-06-01', 'Subscription · Card payment', 500], ['2026-06-03', 'Purchase · Example Foods plc', -258.7], ['2026-06-10', 'Dividend · Example Foods plc', 4.2], ['2026-06-25', 'Sale · Example Foods plc', 150.05]]);
    expect(l.extraction.accounts[0]!.transactions[1]).toMatchObject({ reference: 'P-1', attributes: { tradeType: 'buy', units: 100, unitPrice: 2.5 } });
    expect(read(AJ.replace(',250.00,', ',2.50,'))!.extraction.accounts[0]!.transactions[1]!.attributes).toMatchObject({ unitPrice: 2.5 });
  });

  it('signed, is kept as signed; anything it cannot be sure of is left to be mapped', () => {
    expect(rowsOf(AJ.replace('258.70', '-258.70'))![1]![2]).toBe(-258.7);
    expect(read(AJ.replace('258.70', '-258.70').replace('150.05', '-150.05'))).toBeNull();
    expect(read(AJ.replace('Dividend', 'Corporate action'))).toBeNull();
    expect(read(AJ.replace('258.70', '458.70'))).toBeNull();
    expect(read(AJ.replace('Reference', 'Ref'))).toBeNull();
  });

  const also = (type: string, amount: string, signed = false, name = 'Example Foods plc') => read(`${signed ? AJ.replace('258.70', '-258.70') : AJ}\n26/06/2026,${type},${name},,,${amount},X-1`);
  const kindOf = (l: ReturnType<typeof read>) => [l?.extraction.accounts[0]!.transactions.at(-1)!.amount, l?.extraction.accounts[0]!.transactions.at(-1)!.attributes!.tradeType];
  it.each<[string, string, number, string]>([
    ['Dividend reinvestment', '-12.00', -12, 'buy'],
    ['Interest charged', '-1.50', -1.5, 'interest'],
    ['Interest charge', '-1.50', -1.5, 'interest'],
    ['Withholding tax on dividend', '-1.80', -1.8, 'other'],
    ['Refund of charge', '3.00', 3, 'reversal'],
    ['Dividend reversal', '-4.20', -4.2, 'reversal'],
  ])('“%s” could be money in or out: with no sign it is not guessed, and with one it is what it says', (type, printed, amount, tradeType) => {
    expect(also(type, printed.replace('-', ''))).toBeNull();
    expect(kindOf(also(type, printed, true))).toEqual([amount, tradeType]);
  });

  it('a sign against its kind leaves the file to be mapped, for every kind', () => {
    for (const [type, amount] of [['Subscription', '-500.00'], ['Dividend', '-4.20'], ['Interest', '-0.10'], ['Charge', '3.00'], ['Withdrawal', '20.00'], ['Interest charged', '1.50'], ['Dividend reinvestment', '12.00'], ['Withholding tax on dividend', '1.80']]) expect([type, also(type!, amount!, true)]).toEqual([type, null]);
    // Words in what it was for turn it round too; a fund's name does not.
    expect(also('Dividend', '1.80', false, 'Withholding tax: Example Foods')).toBeNull();
    expect(kindOf(also('Dividend', '1.80', false, 'Example Absolute Return Fund'))).toEqual([1.8, 'dividend']);
    // An income payment from a pension is not a fund's income.
    expect(also('Income drawdown payment', '100.00')).toBeNull();
  });

  it('says when it worked the signs out, so the import waits for a look', () => {
    expect(read(AJ)!.problems).toEqual([UNSIGNED(/one is taken as money out \(Purchase\), and the rest as money in/)]);
    expect(read(AJ.replace('258.70', '-258.70'))!.problems).toEqual([]);
    // All money in too: with no sign in the file, that is only what the words say.
    expect(read(AJ.split('\n').filter((l) => !/Purchase/.test(l)).join('\n'))!.problems).toEqual([UNSIGNED(/all of it is taken as money in/)]);
  });

  it.each<[string, string?]>([['Overdraft interest', 'Cash'], ['Debit interest'], ['Interest', 'Debit interest on overdrawn cash'], ['Loan interest'], ['Interest payable'], ['Interest paid', 'Overdrawn balance'], ['Interest', 'Tax deducted'], ['Dividend clawback'], ['Dividend', 'Example Foods plc clawed back'], ['Dividend recall'], ['Dividend', 'Reinvested in Example Foods plc'], ['Distribution', 'less tax'], ['Unpaid subscription'], ['Subscription bounced'], ['Charge', 'Refund of custody charge'], ['Dividend equalisation adjustment']])(
    'unsigned “%s · %s” is never money in: the file is left to be mapped',
    (type, name) => {
      expect(also(type, '1.50', false, name ?? '')).toBeNull();
    },
  );

  it('money in is known by its whole words, however they are put', () => {
    for (const type of ['Cash dividend', 'Gross interest', 'Interest received', 'Regular subscription', 'SIPP contribution', 'Employer contribution', 'Tax relief', 'Cash in']) expect([type, kindOf(also(type, '1.50', false, 'Example Absolute Return Fund'))[0]]).toEqual([type, 1.5]);
    // Signed, those that take money are held to it.
    for (const type of ['Overdraft interest', 'Loan interest', 'Dividend clawback']) expect([type, also(type, '1.50', true, ''), kindOf(also(type, '-1.50', true, ''))[0]]).toEqual([type, null, -1.5]);
    // Signed deposits whose description mentions a direct debit or debit card stay money in.
    for (const name of ['Subscription · Direct Debit', 'Debit card']) expect([name, kindOf(also('Subscription', '250.00', true, name))[0]]).toEqual([name, 250]);
  });
});

describe('Hargreaves Lansdown’s holdings', () => {
  const HL = (price = 'Price (pence)') =>
    [
      'HL Stocks & Shares ISA',
      'Client Name:,Jo Bloggs',
      'Spreadsheet created at:,24-09-2026 10:15',
      'Total cash:,"1,000.50"',
      'Total value:,"4,002.95"',
      '',
      `Code,Stock,Units held,${price},Value (£),Cost (£),Gain/loss (£),Gain/loss (%),`,
      'B3X7QG6,Example Global Index Fund Acc,"1,200.5",250.10,"3,002.45","2,500.00",502.45,20.10,',
      ',Totals,,,"3,002.45","2,500.00",502.45,20.10,',
    ].join('\n');
  const parse = (text: string, name = 'account-summary.csv') => parseHoldingsCsv(readCsvRows(decodeText(Buffer.from(text, 'latin1'))).rows, name)!;

  it('have their prices in pence made pounds, once', () => {
    const [a] = parse(HL()).accounts;
    expect(a!.holdings).toEqual([expect.objectContaining({ name: 'Example Global Index Fund Acc', sedol: 'B3X7QG6', units: 1200.5, price: 2.501, value: 3002.45, costBasis: 2500, gain: 502.45 })]);
    // The value is what the units come to at that price: pence read as pounds would be a hundred times it.
    expect(a!.holdings[0]!.units! * a!.holdings[0]!.price!).toBeCloseTo(3002.45, 1);
    expect(parse(HL().replace(',250.10,', ',250.10p,')).accounts[0]!.holdings[0]!.price).toBe(2.501);
    expect(parse(HL('Price (£)').replace(',250.10,', ',2.501,')).accounts[0]!.holdings[0]!.price).toBe(2.501);
    expect(parse(HL('Price').replace(',250.10,', ',£2.501,')).accounts[0]!.holdings[0]!.price).toBe(2.501);
    // A price that says it is in pounds is, whatever its column is headed.
    expect(parse(HL().replace(',250.10,', ',£2.501,')).accounts[0]!.holdings[0]!.price).toBe(2.501);
  });

  it('are the account’s, with the cash, total and day given above them when they add up', () => {
    const e = parse(HL());
    expect(e.institutionName).toBe('Hargreaves Lansdown');
    expect(e.accounts[0]).toMatchObject({ accountType: 'stocks_isa', closingBalance: 4002.95, cashBalance: 1000.5, balanceDate: '2026-09-24' });
    // Nothing of who you are is kept.
    expect(JSON.stringify(e)).not.toMatch(/Bloggs/);
    const off = parse(HL().replace('4,002.95', '4,100.00')).accounts[0]!;
    expect([off.closingBalance, off.cashBalance]).toEqual([3002.45, null]);
  });
});

describe('uploaded', () => {
  let app: Importing | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  it('go to the platform’s account, with the trade on each row for working out gains', async () => {
    app = await importing([acct('ft', 'gia', { name: 'Freetrade', institutionId: 'freetrade' }), acct('van', 'stocks_isa', { name: 'Vanguard ISA', institutionId: 'vanguard' })]);
    const r = await app.upload('activity-feed-export.csv', Buffer.from(feed(...FEED)));
    expect(r.extraction).toMatchObject({ engine: 'csv', engineVersion: 'investment-csv-2', detail: 'Freetrade activity', warnings: [UNSIGNED(/Buy/)] });
    // With no signs in it, never by itself.
    expect(app.svc.readiness(r)).toEqual({ ready: false, reasons: ['warnings from reading the document'] });
    expect(r.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'ft' });
    await app.svc.commit(r.id);
    expect(app.store.transactions('ft').find((t) => t.sourceId === 'ord-2')).toMatchObject({ amount: -101.05, attributes: { tradeType: 'buy', units: 10, unitPrice: 10, fee: 1.05 } });
    const aj = await app.upload('aj-bell.csv', Buffer.from(AJ));
    expect(app.svc.readiness(aj).reasons).toContain('warnings from reading the document');
    const v = await app.upload('transactions.csv', Buffer.from(VANGUARD));
    expect(v.draft!.sections[0]).toMatchObject({ target: { mode: 'existing', accountId: 'van' }, cashLedger: true, cash: 216.32 });
    expect(app.svc.readiness(v)).toEqual({ ready: true, reasons: [] });
  });
});
