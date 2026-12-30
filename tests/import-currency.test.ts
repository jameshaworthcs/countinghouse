// What currency a file's money is in, from upload to what is recorded: one the file states has to be
// its account's, and a file that states none is in its account's. All data here is invented.

import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseHoldingsCsv } from '../src/server/ingest/holdings-csv';
import { parseStatementText, readingOfText } from '../src/server/ingest/ocr';
import { parseOfx } from '../src/server/ingest/ofx';
import { parseQif } from '../src/server/ingest/qif';
import { readCsvRows } from '../src/server/ingest/csv';
import { acct, importing, type Importing } from './importing';

const csv = (mark = '', heading = 'Amount') => Buffer.from(`Date,Description,${heading}\n01/09/2026,EXAMPLE PAY,${mark}10000.00\n02/09/2026,EXAMPLE SHOP,-${mark}20.00\n`);
const withColumn = (code: string) => Buffer.from(`Date,Description,Amount,Currency\n01/09/2026,EXAMPLE PAY,10000.00,${code}\n02/09/2026,EXAMPLE SHOP,-20.00,${code}\n`);
const qif = (mark = '') => Buffer.from(`!Type:Bank\nD01/09/2026\nT${mark}10,000.00\nPEXAMPLE PAY\n^\nD02/09/2026\nT-${mark}20.00\nPEXAMPLE SHOP\n^\n`);
const ofx = (currency = '') =>
  Buffer.from(
    `OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>${currency && `<CURDEF>${currency}`}<BANKACCTFROM><ACCTID>00001234<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260901<TRNAMT>10000.00<FITID>a1<NAME>EXAMPLE PAY</STMTTRN><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260902<TRNAMT>-20.00<FITID>a2<NAME>EXAMPLE SHOP</STMTTRN></BANKTRANLIST><LEDGERBAL><BALAMT>9980.00<DTASOF>20260902</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`,
  );
// The text of a page, as the offline reader has it from pdftotext or tesseract (CI has neither).
const page = (mark = '') => Buffer.from(['%PDF-1.4 Example statement of your account', `31/08/2026   EXAMPLE CAFE   ${mark}5.00   ${mark}0.00`, `01/09/2026   EXAMPLE PAY   ${mark}10,000.00   ${mark}10,000.00`, `02/09/2026   EXAMPLE SHOP   ${mark}20.00   ${mark}9,980.00`].join('\n'));

describe('the currency of an import', () => {
  let app: Importing;
  beforeEach(async () => {
    // The reader is the offline one: no model is asked.
    app = await importing([acct('pounds', 'current'), acct('dollars', 'current', { currency: 'USD' })], async (record) => readingOfText(await readFile(app.work.filePath(record.document), 'utf8'), { mediaType: 'application/pdf', year: 2026 }));
  });
  afterEach(() => app.close());

  const recorded = (id: string) => app.store.transactions(id).filter((t) => t.date >= '2026-09-01').map((t) => [t.amount, t.currency]);
  const nothingRecorded = () => expect([app.store.transactions(), app.store.balances(), app.store.imports]).toEqual([[], [], []]);

  it.each<[string, () => Buffer]>([
    ['plain.csv', csv],
    ['plain.qif', qif],
    ['plain.ofx', ofx],
    ['plain.pdf', page],
  ])('is its account’s when the file states none: %s', async (name, bytes) => {
    for (const [id, currency] of [['dollars', 'USD'], ['pounds', 'GBP']] as const) {
      // Neither the same document twice, nor one account's number.
      const r = await app.upload(`${id}-${name}`, id === 'pounds' ? Buffer.from(`${bytes().toString().replace('00001234', '00005678')}\n`) : bytes(), id);
      const [section] = r.draft!.sections;
      expect(section).toMatchObject({ currency, target: { mode: 'existing', accountId: id } });
      expect(section!.detected.currency).toBeUndefined();
      await app.svc.commit(r.id, r.draft);
      expect(recorded(id)).toEqual([[10000, currency], [-20, currency]]);
      expect(app.store.balances(id).every((b) => b.currency === currency)).toBe(true);
    }
  });

  it('is the account’s you choose at review, though the draft was made with none', async () => {
    const r = await app.upload('plain.csv', csv());
    const draft = structuredClone(r.draft!);
    draft.sections[0]!.target = { mode: 'existing', accountId: 'dollars' };
    await app.svc.commit(r.id, draft);
    expect(recorded('dollars')).toEqual([[10000, 'USD'], [-20, 'USD']]);
    expect(app.store.transactions('pounds')).toEqual([]);
  });

  it('leaves you to say which of two accounts alike it is of, when the file states none', async () => {
    const r = await app.upload('plain.ofx', ofx());
    expect(r.draft!.sections[0]!.target.mode).not.toBe('existing');
  });

  it.each<[string, (currency: 'USD' | 'GBP') => Buffer]>([
    ['column.csv', withColumn],
    ['marked.csv', (c) => csv(c === 'USD' ? '$' : '£')],
    ['headed.csv', (c) => csv('', `Amount (${c})`)],
    ['marked.qif', (c) => qif(c === 'USD' ? '$' : '£')],
    ['curdef.ofx', ofx],
    ['marked.pdf', (c) => page(c === 'USD' ? '$' : '£')],
  ])('is refused by an account in another when the file states it: %s', async (name, bytes) => {
    for (const [stated, own, other] of [['USD', 'dollars', 'pounds'], ['GBP', 'pounds', 'dollars']] as const) {
      const r = await app.upload(`${stated}-${name}`, bytes(stated), other);
      const draft = structuredClone(r.draft!);
      const [section] = draft.sections;
      expect(section).toMatchObject({ currency: stated, detected: { currency: stated } });
      expect(section!.target).not.toEqual({ mode: 'existing', accountId: other });
      section!.target = { mode: 'existing', accountId: other };
      await expect(app.svc.commit(r.id, draft)).rejects.toThrow(new RegExp(`in ${stated} and ${other} is in`));
      nothingRecorded();
      expect(own).not.toBe(other);
    }
  });

  it('is its account’s for a list of holdings that states none, and what the list says when it does', async () => {
    await app.store.setAccounts([acct('isa', 'stocks_isa'), acct('shares', 'gia', { currency: 'USD' })]);
    const holdings = (mark = '') => Buffer.from(`Name,Units,Price,Value\nExample Fund,100,${mark}2.00,${mark}200.00\n`);
    const r = await app.upload('holdings.csv', holdings(), 'shares');
    expect(r.draft!.sections[0]).toMatchObject({ currency: 'USD', holdings: [{ currency: 'USD', value: 200, price: 2 }] });
    const chosen = structuredClone((await app.upload('later.csv', Buffer.concat([holdings(), Buffer.from('\n')]))).draft!);
    expect(chosen.sections[0]!.currency).toBe('GBP');
    await app.svc.commit(r.id, r.draft);
    expect(app.store.holdings('shares')[0]!.holdings).toMatchObject([{ currency: 'USD', value: 200 }]);
    const sterling = await app.upload('sterling.csv', holdings('£'), 'shares');
    expect(sterling.draft!.sections[0]).toMatchObject({ currency: 'GBP', detected: { currency: 'GBP' } });
    expect(sterling.draft!.sections[0]!.target).not.toEqual({ mode: 'existing', accountId: 'shares' });
    expect(parseHoldingsCsv(readCsvRows(holdings('$').toString()).rows, 'h.csv')!.accounts[0]).toMatchObject({ currency: 'USD' });
  });

  it('takes holdings with it when you choose the account at review', async () => {
    await app.store.setAccounts([acct('isa', 'stocks_isa'), acct('shares', 'gia', { currency: 'USD' })]);
    const r = await app.upload('holdings.csv', Buffer.from('Name,Units,Price,Value\nExample Fund,100,2.00,200.00\n'));
    const draft = structuredClone(r.draft!);
    draft.sections[0]!.target = { mode: 'existing', accountId: 'shares' };
    await app.svc.commit(r.id, draft);
    expect(app.store.holdings('shares')[0]!.holdings).toMatchObject([{ currency: 'USD', value: 200 }]);
    expect(app.store.balances('shares')).toMatchObject([{ currency: 'USD', balance: 200 }]);
  });
});

describe('a file that says its currency some other way than by a code', () => {
  let app: Importing;
  beforeEach(async () => {
    app = await importing(['GBP', 'USD', 'EUR', 'CAD', 'AUD', 'JPY', 'CNY'].map((c) => acct(c.toLowerCase(), 'current', { currency: c })));
  });
  afterEach(() => app.close());
  const file = (amount: string, currency?: string, heading = 'Amount') => Buffer.from(`Date,Description,${heading}${currency === undefined ? '' : ',Currency'}\n01/09/2026,EXAMPLE PAY,${amount}${currency === undefined ? '' : `,${currency}`}\n`);
  const refused = async (bytes: Buffer, stated: string, other: string) => {
    const r = await app.upload('statement.csv', bytes, other.toLowerCase());
    expect(r.draft!.sections[0]).toMatchObject({ currency: stated, detected: { currency: stated } });
    const draft = structuredClone(r.draft!);
    draft.sections[0]!.target = { mode: 'existing', accountId: other.toLowerCase() };
    await expect(app.svc.commit(r.id, draft)).rejects.toThrow(`in ${stated} and ${other.toLowerCase()} is in ${other}`);
    expect([app.store.transactions(), app.store.balances(), app.store.imports]).toEqual([[], [], []]);
  };
  const taken = async (bytes: Buffer, currency: string) => {
    const r = await app.upload('statement.csv', bytes, currency.toLowerCase());
    expect(r.draft!.sections).toMatchObject([{ currency, target: { mode: 'existing', accountId: currency.toLowerCase() } }]);
    await app.svc.commit(r.id, r.draft);
    expect(app.store.transactions(currency.toLowerCase()).map((t) => [t.amount, t.currency])).toEqual([[10000, currency]]);
  };

  it.each([['£', 'GBP'], ['$', 'USD'], ['US$', 'USD'], ['€', 'EUR'], ['US Dollar', 'USD'], ['US Dollars', 'USD'], ['usd', 'USD'], ['USD ($)', 'USD'], ['Pounds Sterling', 'GBP'], ['Euro', 'EUR'], ['C$', 'CAD'], ['A$', 'AUD'], ['Canadian Dollar', 'CAD'], ['U.S. Dollars', 'USD']])('is held to a currency column of “%s”', async (cell, stated) => {
    await refused(file('10000.00', cell), stated, stated === 'GBP' ? 'USD' : 'GBP');
    await taken(file('10000.00 ', cell), stated);
  });

  it('warns of a currency column that says no currency known here, and holds the import back', async () => {
    const r = await app.upload('statement.csv', file('10000.00', 'Doubloons'), 'usd');
    expect(r.extraction.warnings).toContainEqual(expect.stringMatching(/currency column says “Doubloons” on a row/));
    expect(app.svc.readiness(r).ready).toBe(false);
    const blank = await app.upload('blank.csv', file('10000.00', '-'), 'usd');
    expect(blank.extraction.warnings.filter((w) => /currency column/.test(w))).toEqual([]);
  });

  it.each([
    ['Amount (CAD)', '$10000.00', 'CAD'],
    ['Amount (C$)', '$10000.00', 'CAD'],
    ['Amount (C$)', '10000.00', 'CAD'],
    ['Amount (A$)', '$10000.00', 'AUD'],
    ['Amount (CNY)', '¥10000.00', 'CNY'],
    ['Amount', '¥10000.00', 'JPY'],
    ['Amount', 'C$10000.00', 'CAD'],
    ['Amount CAD', '$10000.00', 'CAD'],
    ['Amount in USD', '10000.00', 'USD'],
  ])('headed “%s” with %s is in %s', async (heading, amount, currency) => {
    await refused(file(amount, undefined, heading), currency, 'GBP');
    await taken(file(`${amount} `, undefined, heading), currency);
  });

  it('is not in the pounds of its heading when its amounts are in dollars', () => refused(file('$10000.00', undefined, 'Amount (GBP)'), 'USD', 'GBP'));

  it('takes a “$” for the dollars another row names', async () => {
    const r = await app.upload('two.csv', Buffer.from('Date,Description,Amount,Currency\n01/09/2026,EXAMPLE PAY,$10.00,CAD\n02/09/2026,EXAMPLE SHOP,-$2.00,\n'), 'cad');
    expect(r.draft!.sections).toMatchObject([{ currency: 'CAD', transactions: [{ amount: 10 }, { amount: -2 }] }]);
  });

  it('says to read it again when an earlier reader took it to be in pounds', async () => {
    const r = await app.upload('plain.csv', file('10000.00', 'GBP'), 'gbp');
    const draft = structuredClone(r.draft!);
    draft.sections[0]!.target = { mode: 'existing', accountId: 'usd' };
    await expect(app.svc.commit(r.id, draft)).rejects.toThrow(/skip the section\.$/);
    app.svc.getPending(r.id)!.extraction.engineVersion = 'csv-6';
    await expect(app.svc.commit(r.id, draft)).rejects.toThrow(/read it again if it names none/);
  });
});

describe('a list of holdings where only some say their currency', () => {
  it.each([
    ['a mark', 'Name,Units,Value\nF,10,$100.00\nG,10,300.00\n', 'USD'],
    ['a mark, further down', 'Name,Units,Value\nG,10,300.00\nF,10,$100.00\n', 'USD'],
    ['a column', 'Name,Units,Value,Currency\nF,10,100.00,USD\nG,10,300.00,\n', 'USD'],
    ['a sign in the column', 'Name,Units,Value,Currency\nF,10,100.00,US$\nG,10,300.00,\n', 'USD'],
    ['a code, and a “$” for the same', 'Name,Units,Value,Currency\nF,10,$100.00,CAD\nG,10,$300.00,\n', 'CAD'],
    ['a heading, over a “$”', 'Name,Units,Value (CAD)\nF,10,$100.00\nG,10,300.00\n', 'CAD'],
    ['a sign in the heading', 'Name,Units,Value (C$)\nF,10,$100.00\nG,10,300.00\n', 'CAD'],
  ])('is one account in that currency: %s', async (_, text, currency) => {
    const app = await importing([acct('pounds', 'gia'), acct('shares', 'gia', { currency })]);
    try {
      const r = await app.upload('holdings.csv', Buffer.from(text), 'shares');
      expect(r.draft!.sections).toMatchObject([{ currency, balance: 400, target: { mode: 'existing', accountId: 'shares' } }]);
      await app.svc.commit(r.id, r.draft);
      expect(app.store.balances('shares').map((b) => [b.balance, b.currency])).toEqual([[400, currency]]);
      expect(app.store.holdings('shares')[0]!.holdings.map((h) => h.currency)).toEqual([currency, currency]);
    } finally {
      await app.close();
    }
  });

  it('keeps several apart, and says which was taken to be in pounds', () => {
    const read = parseHoldingsCsv(readCsvRows('Name,Units,Value,Currency\nF,10,100.00,USD\nG,10,300.00,EUR\nH,10,50.00,\n').rows, 'h.csv')!;
    expect(read.accounts.map((a) => [a.currency, a.closingBalance])).toEqual([['USD', 100], ['EUR', 300], ['GBP', 50]]);
    expect(read.notes).toContainEqual(expect.stringMatching(/"H" names no currency/));
  });
});

describe('what a file says its money is in', () => {
  const currencies = (x: { accounts: { currency: string | null; transactions: { currency: string | null }[] }[] }) => x.accounts.flatMap((a) => [a.currency, ...a.transactions.map((t) => t.currency)]);

  it('is nothing when it names none, and never a guess', () => {
    expect(currencies(parseQif(qif().toString()))).toEqual([null, null, null]);
    expect(currencies(parseOfx(ofx().toString()))).toEqual([null, null, null]);
  });

  it('is the mark on some of its amounts, for the rest too', () => {
    expect(currencies(parseQif('!Type:Bank\nD01/09/2026\nT€10.00\nPEXAMPLE\n^\nD02/09/2026\nT-2.00\nPEXAMPLE\n^\n'))).toEqual(['EUR', 'EUR', 'EUR']);
    expect(parseStatementText('01/09/2026 EXAMPLE PAY $10.00 $10.00\n02/09/2026 EXAMPLE SHOP 2.00 8.00', 2026).map((t) => [t.amount, t.currency])).toEqual([[10, 'USD'], [-2, 'USD']]);
  });

  it('is not the mark on an amount in a payment’s description', () => {
    expect(parseStatementText('01/09/2026 EXAMPLE HOTEL $12.00 £9.50 £90.50', 2026)).toMatchObject([{ description: 'EXAMPLE HOTEL $12.00', amount: 9.5, balanceAfter: 90.5, currency: 'GBP' }]);
  });

  it('is said to be unclear when its amounts carry several marks', () => {
    const read = parseQif('!Type:Bank\nD01/09/2026\nT$10.00\nPEXAMPLE\n^\nD02/09/2026\nT£2.00\nPEXAMPLE\n^\n');
    expect(read.accounts[0]!.currency).toBeNull();
    expect(read.notes).toContainEqual(expect.stringMatching(/several currencies \(USD, GBP\)/));
    expect(readingOfText('01/09/2026 EXAMPLE PAY $10.00 $10.00\n02/09/2026 EXAMPLE SHOP £2.00 £8.00', { mediaType: 'application/pdf', year: 2026 })).toMatchObject({ accounts: [{ currency: null }], notes: [/statement-style/, /several currencies/].map((x): unknown => expect.stringMatching(x)) });
    expect(readingOfText('Balance $1,250.00', { mediaType: 'image/png', year: 2026, headline: '$1,250.00' }).accounts[0]).toMatchObject({ currency: 'USD', closingBalance: 1250 });
    expect(readingOfText('', { mediaType: 'image/png', year: 2026, headline: 'C$1,250.00' }).accounts[0]).toMatchObject({ currency: 'CAD', closingBalance: 1250 });
    expect(parseStatementText('01/09/2026 EXAMPLE PAY A$10.00 A$10.00', 2026)).toMatchObject([{ amount: 10, currency: 'AUD' }]);
  });

  it('leaves an OFX rate of 1 alone, and converts any other, with no account currency given', () => {
    const at = (rate: string) => parseOfx(`<OFX><STMTRS><BANKTRANLIST><STMTTRN><DTPOSTED>20260901<TRNAMT>-10.00<CURRENCY><CURSYM>EUR<CURRATE>${rate}</CURRENCY></STMTTRN></BANKTRANLIST></STMTRS></OFX>`).accounts[0]!.transactions[0]!;
    expect(at('1')).toMatchObject({ amount: -10, originalCurrency: null });
    expect(at('0.8')).toMatchObject({ amount: -8, originalAmount: -10, originalCurrency: 'EUR' });
  });
});
