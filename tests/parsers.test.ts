import { tradeOf } from '../src/shared/trades';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findProfile, parseWithProfile, readCsvRows, suggestMapping, withCardSigns } from '../src/server/ingest/csv';
import { decodeText, detectKind } from '../src/server/ingest/detect';
import { parseHoldingsCsv } from '../src/server/ingest/holdings-csv';
import { dateFromFileName } from '../src/server/ingest/images';
import { parseStatementText } from '../src/server/ingest/ocr';
import { parseOfx } from '../src/server/ingest/ofx';
import { parseQif } from '../src/server/ingest/qif';
import { parseSantanderTxt, SANTANDER_MAX_ROWS } from '../src/server/ingest/santander';
import { acct, importing } from './importing';

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, 'fixtures', name));

function parseCsvFixture(name: string) {
  const bytes = fixture(name);
  expect(detectKind(name, bytes)).toBe('csv');
  const { rows } = readCsvRows(decodeText(bytes));
  const match = findProfile(rows);
  expect(match, `profile for ${name}`).not.toBeNull();
  return { match: match!, result: parseWithProfile(rows, match!) };
}

const simple = (tx: { date: string; amount: number; description: string }[]) => tx.map((t) => [t.date, t.amount, t.description]);

describe('CSV bank formats', () => {
  it('Monzo: keeps time, id, merchant, bank category and FX detail', () => {
    const { match, result } = parseCsvFixture('monzo.csv');
    expect(match.profile.id).toBe('monzo');
    const [acc] = result.extraction.accounts;
    expect(acc!.transactions).toHaveLength(9);
    const pret = acc!.transactions[0]!;
    expect(pret).toMatchObject({ date: '2026-09-01', time: '08:12:44', amount: -4.5, description: 'PRET A MANGER LONDON GBR', sourceId: 'tx_0000A1', bankCategory: 'Eating out', payee: 'Pret A Manger' });
    expect(pret.raw?.['Transaction ID']).toBe('tx_0000A1');
    const paris = acc!.transactions.find((t) => t.description.startsWith('CAFE DE FLORE'))!;
    expect(paris.originalAmount).toBe(-14);
    expect(paris.originalCurrency).toBe('EUR');
    expect(acc!.institutionName).toBe('Monzo');
  });

  it('Starling: running balances, opening balance row becomes the opening balance', () => {
    const { match, result } = parseCsvFixture('starling.csv');
    expect(match.profile.id).toBe('starling');
    const [acc] = result.extraction.accounts;
    expect(simple(acc!.transactions)).toEqual([
      ['2026-09-02', -12.34, 'TESCO STORES 2231 LONDON'],
      ['2026-09-03', 2000, 'ACME LTD · SEPT SALARY'],
      ['2026-09-05', -60, 'British Gas · BG DD REF 1234'],
    ]);
    expect(acc!.openingBalance).toBe(1000);
    expect(acc!.closingBalance).toBe(2927.66);
    expect(acc!.balanceDate).toBe('2026-09-05');
    expect(acc!.transactions[1]!.counterpartyName).toBe('ACME LTD');
  });

  it('Barclays: newest-first export is stored oldest-first, last 4 of account kept', () => {
    const { result } = parseCsvFixture('barclays.csv');
    const [acc] = result.extraction.accounts;
    expect(acc!.transactions.map((t) => t.date)).toEqual(['2026-09-02', '2026-09-03', '2026-09-05']);
    expect(acc!.last4).toBe('5678');
    expect(acc!.transactions[0]!.type).toBe('PAYMENT');
  });

  it('Nationwide: Windows-1252 £ signs, preamble, paid in/out columns', () => {
    const { match, result } = parseCsvFixture('nationwide.csv');
    expect(match.profile.id).toBe('nationwide-current');
    const [acc] = result.extraction.accounts;
    expect(simple(acc!.transactions)).toEqual([
      ['2026-09-01', -12.34, 'TESCO STORES 3297'],
      ['2026-09-03', 2000, 'ACME LTD SALARY'],
      ['2026-09-05', -60, 'BRITISH GAS'],
    ]);
    expect(acc!.closingBalance).toBe(2940);
    expect(acc!.accountName).toBe('FlexDirect ****12345');
    expect(acc!.last4).toBe('2345');
  });

  it('Lloyds group: debit/credit columns, reversed order', () => {
    const { match, result } = parseCsvFixture('lloyds.csv');
    expect(match.profile.id).toBe('lloyds-group');
    const [acc] = result.extraction.accounts;
    expect(acc!.transactions.map((t) => t.amount)).toEqual([-12.34, 2000, -60]);
    expect(acc!.openingBalance).toBe(1012.34);
    expect(acc!.closingBalance).toBe(2940);
  });

  it('NatWest: spaced headers, blank first line, quoted account number', () => {
    const { match, result } = parseCsvFixture('natwest.csv');
    expect(match.profile.id).toBe('natwest-group');
    const [acc] = result.extraction.accounts;
    expect(acc!.transactions.map((t) => t.amount)).toEqual([-12.34, 2000]);
    expect(acc!.last4).toBe('5678');
  });

  it('Amex: inverted signs, merchant address and reference id', () => {
    const { result } = parseCsvFixture('amex.csv');
    const [acc] = result.extraction.accounts;
    expect(acc!.accountType).toBe('credit_card');
    expect(acc!.transactions.map((t) => t.amount)).toEqual([-12.34, 500]);
    expect(acc!.transactions[0]!.merchant).toMatchObject({ address: '1 HIGH ST', city: 'LONDON', postcode: 'SW1A 1AA' });
    expect(acc!.transactions[0]!.sourceId).toBe('AT262450001000010012345');
  });

  it('Aqua: inverted signs, and what the statement shows as the reference', () => {
    const { match, result } = parseCsvFixture('aqua.csv');
    expect(match.profile.id).toBe('aqua');
    const [acc] = result.extraction.accounts;
    expect(acc!.institutionName).toBe('Aqua (NewDay)');
    expect(acc!.accountType).toBe('credit_card');
    // Newest first in the file, oldest first once read: purchases out, the refund and payment in.
    expect(acc!.transactions.map((t) => [t.date, t.amount, t.description, t.reference])).toEqual([
      ['2026-09-01', -12.34, 'Tesco', 'TESCO STORES 3297      LONDON        GBR'],
      ['2026-09-03', -30, 'Trainline', 'TRAINLINE.COM          LONDON        GBR'],
      ['2026-09-05', 8.5, 'Trainline', 'TRAINLINE.COM          LONDON        GBR'],
      ['2026-09-21', 42.34, 'PAYMENT RECEIVED - THANK YOU', null],
    ]);
  });

  it('PayPal Credit: purchases positive and payments negative in the file, the other way round once read', () => {
    const { match, result } = parseCsvFixture('paypal-credit.csv');
    expect(match.profile.id).toBe('paypal-credit');
    const [acc] = result.extraction.accounts;
    expect(acc!.accountType).toBe('credit_card');
    expect(acc!.transactions.map((t) => [t.date, t.amount])).toEqual([
      ['2026-09-02', -3.49],
      ['2026-09-14', -12],
      ['2026-09-28', 15.49],
    ]);
  });

  it('Tesco Bank card: the Debit/Credit flag gives the sign, and the posting date is the date', () => {
    // Saved in Windows-1252, as the bank's export is ("£" is one byte).
    const { match, result } = parseCsvFixture('tesco-bank-card.csv');
    expect(match.profile.id).toBe('tesco-bank-card');
    const [acc] = result.extraction.accounts;
    expect(acc!.institutionName).toBe('Tesco Bank');
    expect(acc!.accountType).toBe('credit_card');
    expect(acc!.transactions.map((t) => [t.date, t.transactionDate, t.amount, t.description, t.merchant?.city ?? null])).toEqual([
      ['2026-09-04', '2026-09-03', -12.34, 'EXAMPLE BOOKSHOP', 'YORK'],
      ['2026-09-07', '2026-09-05', 5, 'EXAMPLE BOOKSHOP', 'YORK'],
      ['2026-09-15', '2026-09-14', 20, 'DIRECT DEBIT PAYMENT - TH', 'ANK YOU'],
    ]);
  });

  it('Tide: money in and out in two columns, its own row ids, the time from the date, cleared rows only', () => {
    const { match, result } = parseCsvFixture('tide.csv');
    expect(match.profile.id).toBe('tide');
    const [acc] = result.extraction.accounts;
    expect(acc!.institutionName).toBe('Tide');
    expect(acc!.accountType).toBe('current');
    // Newest first in the file, oldest first once read; the pending card payment is left out.
    expect(acc!.transactions.map((t) => [t.date, t.time, t.amount, t.description, t.type, t.sourceId])).toEqual([
      ['2026-09-01', '00:01:00', -9.99, 'Monthly plan fee · September', 'Fee', 'tide-txn-0001'],
      ['2026-09-02', '09:00:00', 500, 'Top up · From savings', 'TopUp', 'tide-txn-0002'],
      ['2026-09-05', '10:15:00', -24.99, 'Example Hosting Ltd', 'CardPaymentOut', 'tide-txn-0003'],
      ['2026-09-10', '12:00:00', 1200, 'Example Client Ltd · INV-0042', 'FasterPaymentIn', 'tide-txn-0004'],
      ['2026-09-15', '08:30:00', -32, 'Example Broadband · EXB-55120', 'DirectDebit', 'tide-txn-0005'],
      ['2026-09-20', '14:22:05', 4.99, 'Example Hosting Ltd · Refund', 'CardRefund', 'tide-txn-0006'],
      ['2026-09-22', '07:15:30', 1.2, 'Cashback · September', 'Reward', 'tide-txn-0007'],
      ['2026-09-26', '09:00:00', 312.45, 'Example Payments Ltd settlement · Batch 4471', 'AcquirerSettlement', 'tide-txn-0008'],
      ['2026-09-29', '16:02:11', -250, 'Capital on Tap · Card repayment', 'FasterPaymentOut', 'tide-txn-0010'],
    ]);
    expect(result.skipped).toBe(1);
    // The row left out is said, with why, in the notes the review page shows.
    expect(result.extraction.notes).toContain('1 row left out: Status is "Pending", and only "Cleared" rows are money that moved.');
    const fee = acc!.transactions[0]!;
    expect(fee).toMatchObject({ reference: 'September', bankCategory: 'Bank fees' });
    // The row as the file gave it, From and To and who started it included.
    expect(fee.raw).toMatchObject({ From: 'Example Studio Ltd', To: 'Tide', Status: 'Cleared' });
  });

  it('Capital on Tap: purchases positive and repayments negative in the file, the other way round once read; the clearance date is the date', () => {
    const { match, result } = parseCsvFixture('capital-on-tap.csv');
    expect(match.profile.id).toBe('capital-on-tap');
    const [acc] = result.extraction.accounts;
    expect(acc!.institutionName).toBe('Capital on Tap');
    expect(acc!.accountType).toBe('credit_card');
    // The card's last 4 digits, and never more.
    expect(acc!.last4).toBe('4321');
    expect(acc!.transactions.map((t) => [t.date, t.transactionDate, t.amount, t.description, t.payee, t.type])).toEqual([
      ['2026-09-04', '2026-09-03', -46.8, 'EXAMPLE TRAINS LTD', 'Example Trains Ltd', 'Online'],
      ['2026-09-12', '2026-09-10', 3, 'EXAMPLE STATIONERS', 'Example Stationers', 'Contactless'],
      ['2026-09-18', '2026-09-17', -12.5, 'EXAMPLE STATIONERS', 'Example Stationers', 'Contactless'],
      ['2026-09-25', '2026-09-24', -18.42, 'EXAMPLE CLOUD INC', 'Example Cloud Inc', 'Online'],
      ['2026-10-01', '2026-09-29', 250, 'PAYMENT RECEIVED - THANK YOU', null, 'Other'],
    ]);
    // A payment in another currency keeps what it was there ("USD", padded with a space in the file);
    // one in pounds, or with the currency left blank, has none.
    const cloud = acc!.transactions[3]!;
    expect([cloud.originalAmount, cloud.originalCurrency]).toEqual([21, 'USD']);
    expect(acc!.transactions.filter((t) => t.originalCurrency !== null)).toHaveLength(1);
    expect(cloud.bankCategory).toBe('Software');
  });

  it('Revolut: completed only, fee applied, split by product and currency', () => {
    const { result } = parseCsvFixture('revolut.csv');
    const accounts = result.extraction.accounts;
    expect(accounts).toHaveLength(3);
    const gbp = accounts.find((a) => a.accountName?.includes('Current · GBP'))!;
    expect(gbp.transactions.map((t) => t.amount)).toEqual([-12.34, 500, -100.5]);
    expect(gbp.transactions[2]!.fee).toBe(-0.5);
    expect(gbp.transactions[0]!.transactionDate).toBe('2026-09-01');
    expect(gbp.transactions[0]!.time).toBe('09:00:00');
    expect(accounts.find((a) => a.accountName?.includes('Savings'))!.accountType).toBe('savings');
    expect(accounts.find((a) => a.currency === 'EUR')!.transactions[0]!.amount).toBe(115);
    expect(result.skipped).toBe(1);
  });

  it('HSBC: header-less three-column export', () => {
    const { match, result } = parseCsvFixture('hsbc.csv');
    expect(match.profile.id).toBe('hsbc');
    expect(result.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-12.34, 2000]);
  });

  it('Trading 212: buys and withdrawals are money out', () => {
    const { result } = parseCsvFixture('trading212.csv');
    const [acc] = result.extraction.accounts;
    expect(acc!.transactions.map((t) => t.amount)).toEqual([500, -492, 1.23, 0.45]);
    expect(acc!.transactions[1]!.description).toBe('Market buy · Vanguard FTSE All-World');
  });

  it('reports an impossible leap day before converting UTC timestamps to UK dates', () => {
    const { result } = parseCsvFixture('leap-day.csv');
    expect(result.extraction.accounts[0]!.transactions.map((t) => t.date)).toEqual(['2024-02-29']);
    expect(result.extraction.notes).toContain('Row 3: no readable date ("2025-02-29 23:30:00+00:00"), skipped');
  });

  it('Trading 212 (UTC layout): UK dates, cash moved, a stock split at nothing, no account type', () => {
    const { match, result } = parseCsvFixture('trading212-utc.csv');
    expect(match.profile.id).toBe('trading-212-utc');
    const [acc] = result.extraction.accounts;
    expect(acc!.accountType).toBeNull();
    expect(acc!.institutionName).toBe('Trading 212');
    expect(acc!.transactions.map((t) => [t.date, t.time, t.amount])).toEqual([
      // 23:30 UTC on 1 July is 00:30 on 2 July in BST.
      ['2026-07-02', '00:30:00', 250],
      ['2026-07-02', '10:00:00', -50.25],
      ['2026-07-02', '15:30:00', -32.05],
      ['2026-07-03', '01:20:00', 0.12],
      ['2026-07-15', '13:00:00', 0.34],
      ['2026-07-16', '02:00:00', 0.01],
      // What the holding was worth is in the rows' Total: no money moved.
      ['2026-07-20', '07:00:00', 0],
      ['2026-07-20', '07:00:00', 0],
      ['2026-07-21', '16:00:00', 35.15],
      ['2026-07-22', '11:00:00', -100],
      // GMT in winter: the UK time is the UTC time.
      ['2027-01-10', '12:00:00', 0.02],
    ]);
    expect(acc!.transactions[1]!.description).toBe('Market buy · Example Holdings plc');
    expect(acc!.transactions[4]!.sourceId).toBeNull();
    expect(result.skipped).toBe(0);
    const [close, open] = acc!.transactions.filter((t) => t.type?.startsWith('Stock split'));
    // Each keeps its row, and not the id of the purchase it is of, which would make it a copy of that.
    expect(close).toMatchObject({ category: 'trade', type: 'Stock split close', sourceId: null, raw: { 'No. of shares': '1.0000000000', Total: '32.00', ID: 'EOF101' } });
    expect(tradeOf({ ...open!, currency: 'GBP', raw: open!.raw!, category: 'trade', type: open!.type!, payee: undefined, attributes: undefined })).toEqual({ side: 'split', isin: 'US00EXAMPLE2', symbol: 'EXUS', name: 'Example Widgets Inc', units: 4, unitPrice: 10, priceCurrency: 'USD', fxRate: 0.8 });
  });

  it('Chase UK: the description column, not the type column beside it', () => {
    const { match, result } = parseCsvFixture('chase.csv');
    expect(match.profile.id).toBe('chase');
    const [acc] = result.extraction.accounts;
    expect(acc!.transactions.map((t) => [t.date, t.time, t.amount, t.description, t.type, t.balanceAfter])).toEqual([
      ['2026-08-12', '12:07', -45.67, 'To Revolving Line Account', 'Transfer', 954.33],
      ['2026-09-03', '08:44', 500, 'From A N OTHER - CHASE-TOPUP', 'Payment', 1454.33],
      ['2026-09-17', '10:36', -34.48, 'Cash withdrawal, Bank, Faro', 'Cash withdrawal | EUR 40.00 | FX rate £1 = €1.1600', 1386.7],
    ]);
    // Worked out without the layout, the same columns.
    const { rows } = readCsvRows(decodeText(fixture('chase.csv')));
    expect(suggestMapping(rows)!.profile.columns).toMatchObject({ date: 'Date', time: 'Time', description: ['Transaction Description'], type: 'Transaction Type', amount: 'Amount', balance: 'Balance' });
  });

  it('suggests a mapping for unknown layouts', () => {
    const { rows } = readCsvRows(decodeText(fixture('unknown.csv')));
    expect(findProfile(rows)).toBeNull();
    const s = suggestMapping(rows)!;
    expect(s.profile.columns).toMatchObject({ date: 'Posted On', description: ['Details'], debit: 'Money Out', credit: 'Money In' });
    expect(s.confident).toBe(false);
    const parsed = parseWithProfile(rows, { profile: s.profile, headerIndex: s.headerIndex, headerless: false });
    expect(parsed.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-10, 100]);
    // Money out and money in columns say which way round the signs are, card or not.
    expect(suggestMapping(rows, { accountType: 'credit_card' })!.profile.amountSign).toBe('normal');
  });

  it('reads an unknown layout card style only for a card whose rows need it', () => {
    // A card's own export: purchases positive, the payment to the card negative.
    const { rows } = readCsvRows('Date,Merchant,Amount (GBP)\n01/09/2026,TESCO,12.34\n03/09/2026,TRAINLINE,30.00\n21/09/2026,PAYMENT RECEIVED - THANK YOU,-42.34\n');
    expect(findProfile(rows)).toBeNull();
    const card = suggestMapping(rows, { accountType: 'credit_card' })!;
    expect(card.confident).toBe(true);
    expect(card.profile.amountSign).toBe('inverted');
    const parsed = parseWithProfile(rows, { profile: card.profile, headerIndex: card.headerIndex, headerless: false });
    expect(parsed.extraction.accounts[0]!.transactions.map((t) => t.amount)).toEqual([-12.34, -30, 42.34]);
    // Not known to be a card: read as it stands.
    expect(suggestMapping(rows)!.profile.amountSign).toBe('normal');
    expect(suggestMapping(rows, { accountType: 'current' })!.profile.amountSign).toBe('normal');
    // Too few rows to tell.
    expect(suggestMapping(rows.slice(0, 3), { accountType: 'credit_card' })!.profile.amountSign).toBe('normal');
    // A card export already signed the app's way is left alone.
    const signed = readCsvRows('Date,Merchant,Amount (GBP)\n01/09/2026,TESCO,-12.34\n03/09/2026,TRAINLINE,-30.00\n21/09/2026,PAYMENT RECEIVED - THANK YOU,42.34\n').rows;
    expect(suggestMapping(signed, { accountType: 'credit_card' })!.profile.amountSign).toBe('normal');
    // Flipped, it would still fail the card-signs check: a payment to the card comes out as money out.
    const mixed = readCsvRows('Date,Merchant,Amount (GBP)\n01/09/2026,TESCO,-12.34\n03/09/2026,TRAINLINE,-30.00\n05/09/2026,PRET,-4.50\n21/09/2026,PAYMENT RECEIVED - THANK YOU,-42.34\n22/09/2026,DIRECT DEBIT PAYMENT,42.34\n').rows;
    expect(suggestMapping(mixed, { accountType: 'credit_card' })!.profile.amountSign).toBe('normal');
  });
});

describe('a layout that names no bank, for a card', () => {
  // A card's own export in the plain Date / Description / Amount layout: purchases positive.
  const amounts = (text: string, accountType?: 'credit_card' | 'current') => {
    const { rows } = readCsvRows(text);
    const match = findProfile(rows)!;
    expect(match.profile.id).toBe('date-description-amount');
    return parseWithProfile(rows, withCardSigns(rows, match, accountType)).extraction.accounts[0]!.transactions.map((t) => t.amount);
  };
  const cardStyle = 'Date,Description,Amount\n01/09/2026,BOOKSHOP,12.34\n03/09/2026,TRAINLINE,30.00\n21/09/2026,PAYMENT RECEIVED - THANK YOU,-42.34\n';

  it('reads it card style when its rows need it, as for columns worked out', () => {
    expect(amounts(cardStyle, 'credit_card')).toEqual([-12.34, -30, 42.34]);
    expect(amounts(cardStyle, 'current')).toEqual([12.34, 30, -42.34]);
    expect(amounts(cardStyle)).toEqual([12.34, 30, -42.34]);
    // Already the app's way round: left alone.
    expect(amounts('Date,Description,Amount\n01/09/2026,BOOKSHOP,-12.34\n03/09/2026,TRAINLINE,-30.00\n21/09/2026,PAYMENT RECEIVED - THANK YOU,42.34\n', 'credit_card')).toEqual([-12.34, -30, 42.34]);
  });

  it('tells from a single payment to the card in a short file', () => {
    expect(amounts('Date,Description,Amount\n07/09/2026,SOFTWARE CO,3.49\n29/09/2026,Payment,-3.49\n', 'credit_card')).toEqual([-3.49, 3.49]);
    expect(amounts('Date,Description,Amount\n29/09/2026,Payment,-20.00\n', 'credit_card')).toEqual([20]);
    // One purchase alone cannot say: read as it stands.
    expect(amounts('Date,Description,Amount\n07/09/2026,SOFTWARE CO,3.49\n', 'credit_card')).toEqual([3.49]);
  });

  it('keeps a layout you saved as it is', () => {
    const { rows } = readCsvRows(cardStyle);
    const saved = { ...findProfile(rows)!, profile: { ...findProfile(rows)!.profile, builtin: false, id: 'mine' } };
    expect(withCardSigns(rows, saved, 'credit_card')).toBe(saved);
  });
});

describe('OFX, QIF, Santander TXT', () => {
  it('parses SGML OFX with ledger balance and FITIDs', () => {
    const bytes = fixture('statement.ofx');
    expect(detectKind('statement.ofx', bytes)).toBe('ofx');
    const ex = parseOfx(decodeText(bytes));
    const [acc] = ex.accounts;
    expect(ex.institutionName).toBe('Santander UK');
    expect(acc!.last4).toBe('9876');
    expect(acc!.closingBalance).toBe(2940);
    expect(acc!.availableBalance).toBe(2900);
    expect(acc!.periodStart).toBe('2026-09-01');
    expect(acc!.transactions.map((t) => [t.date, t.amount, t.description, t.sourceId])).toEqual([
      ['2026-09-01', -12.34, 'TESCO STORES 3297 · CARD PAYMENT', 'F1'],
      ['2026-09-03', 2000, 'ACME LTD · SALARY & BONUS', 'F2'],
    ]);
  });

  it('signs investment cash by action and leaves ordinary cheque numbers alone', () => {
    const out = ['Buy', 'BuyX', 'XOut', 'MiscExp', 'MiscExpX', 'MargInt', 'CvrShrt', 'WithDrwX'];
    const income = ['Sell', 'SellX', 'Div', 'DivX', 'IntInc', 'IntIncX', 'CGLong', 'CGShort', 'CGMidX', 'XIn', 'MiscInc', 'RtrnCap', 'ShtSell'];
    const row = (action: string, amount: number) => `D24/05/2025\nN${action}\nT${amount}\n^\n`;
    const rows = [...out.map((a) => row(a, 10)), ...income.map((a) => row(a, -10)), row('bUy', -5), row('Other', -3)];
    const [fund, bank] = parseQif(`!Type:Invst\n${rows.join('')}!Type:Bank\n${row('Buy', 7)}`).accounts;
    expect(fund!.transactions.map((t) => t.amount)).toEqual([...out.map(() => -10), ...income.map(() => 10), -5, -3]);
    expect(bank!.transactions[0]?.amount).toBe(7);
  });

  it('leaves reinvestments and changes in shares out of investment cash', () => {
    const actions = ['ReinvDiv', 'ReinvInt', 'ReinvLG', 'ReinvSh', 'ShrsIn', 'ShrsOut', 'StkSplit'];
    const rows = actions.map((a) => `D24/05/2025\nN${a}\nT100\n^\n`);
    expect(parseQif(`!Type:Port\n${rows.join('')}`).accounts[0]).toMatchObject({ accountType: 'gia', transactions: [] });
  });

  it('parses QIF with day-first dates', () => {
    const bytes = fixture('statement.qif');
    expect(detectKind('statement.qif', bytes)).toBe('qif');
    const ex = parseQif(decodeText(bytes));
    expect(ex.accounts[0]!.transactions.map((t) => [t.date, t.amount])).toEqual([
      ['2026-09-01', -12.34],
      ['2026-09-13', 2000],
    ]);
  });

  it.each(['\n', '\r\n', '\r'])('keeps month-first QIF dates when a record is unreadable (line ending %j)', (ending) => {
    const text = decodeText(fixture('month-first.qif')).replace(/\r?\n/g, ending);
    const ex = parseQif(text);
    expect(ex.accounts[0]!.transactions.map((t) => [t.date, t.amount])).toEqual([
      ['2026-09-04', -5],
      ['2026-09-13', -12.34],
    ]);
    expect(ex.notes).toContain('Record 2: no readable date or amount; skipped');
  });

  it('keeps each account of a QIF file apart, and takes no list for transactions', () => {
    const ex = parseQif(decodeText(fixture('several-accounts.qif')));
    expect(ex.accounts.map((a) => [a.accountName, a.accountType, a.periodStart, a.periodEnd, simple(a.transactions)])).toEqual([
      ['Everyday', 'current', '2026-09-01', '2026-09-14', [['2026-09-01', -12.34, 'EXAMPLE SHOP'], ['2026-09-14', 2000, 'EXAMPLE LTD']]],
      ['Example Card', 'credit_card', '2026-09-03', '2026-09-03', [['2026-09-03', -7, 'EXAMPLE CAFE']]],
    ]);
    expect(ex.documentType).toBe('bank_statement');
    expect(ex.notes).toEqual([]);
  });

  it('keeps accounts apart that a QIF file tells only by their type, and joins one written in two parts', () => {
    const row = (day: string, amount: string) => `D${day}/09/2026\nT${amount}\nPEXAMPLE\n^\n`;
    const ex = parseQif(`!Type:Bank\n${row('01', '-1.00')}!Type:CCard\n${row('02', '-2.00')}!Type:Bank\n${row('15', '-3.00')}`);
    expect(ex.accounts.map((a) => [a.accountType, a.transactions.map((t) => t.amount)])).toEqual([['current', [-1, -3]], ['credit_card', [-2]]]);
  });

  it('takes a QIF account’s "Opening Balance" as what it opened with, not money paid in', () => {
    const [a, ...rest] = parseQif(decodeText(fixture('opening-balance.qif'))).accounts;
    expect(rest).toEqual([]);
    expect(simple(a!.transactions)).toEqual([['2026-09-14', -12.34, 'EXAMPLE SHOP'], ['2026-09-15', 20, 'EXAMPLE LTD']]);
    expect(a).toMatchObject({ openingBalance: 500, closingBalance: 507.66, balanceDate: '2026-09-15', periodStart: '2026-09-13', periodEnd: '2026-09-15' });
  });

  it('reads the opening balance of each QIF account, owed or held, and one with nothing after it', () => {
    const opening = (amount: string) => `D13/09/2026\nT${amount}\nPOpening Balance\nL[Example]\n^\n`;
    const ex = parseQif(`!Type:CCard\n${opening('-80.00')}D14/09/2026\nT-5.00\nPEXAMPLE\n^\n!Type:Bank\n${opening('1,250.10')}`);
    expect(ex.accounts.map((a) => [a.accountType, a.openingBalance, a.closingBalance, a.balanceDate, a.transactions.length])).toEqual([['credit_card', -80, -85, '2026-09-14', 1], ['current', 1250.1, 1250.1, '2026-09-13', 0]]);
  });

  it('works out no closing balance for a QIF account with a row it could not read', () => {
    const text = decodeText(fixture('opening-balance.qif')).replace('T-12.34', 'T12.3x');
    expect(parseQif(text).accounts[0]).toMatchObject({ openingBalance: 500, closingBalance: null, balanceDate: null });
  });

  it('records a QIF account’s opening balance in its balance, and not as a payment', async () => {
    const app = await importing([acct('everyday', 'current')]);
    try {
      const r = await app.upload('everyday.qif', fixture('opening-balance.qif'), 'everyday');
      expect(r.draft!.sections).toMatchObject([{ openingBalance: 500, balance: 507.66, recordBalance: true, balanceDate: '2026-09-15' }]);
      await app.svc.commit(r.id, r.draft);
      expect(app.store.transactions('everyday').map((t) => t.amount)).toEqual([-12.34, 20]);
      expect(app.store.balances('everyday')).toMatchObject([{ date: '2026-09-15', balance: 507.66 }]);
    } finally {
      await app.close();
    }
  });

  it('keeps a QIF payment that only sounds like an opening balance', () => {
    const row = (payee: string, category: string) => `D13/09/2026\nT10.00\nP${payee}\n${category}^\n`;
    const ex = parseQif(`!Type:Bank\n${row('Opening Balance Books', '')}${row('Opening Balance', 'L[Example]\n')}!Type:Cash\n${row('Opening Balance', 'LGifts\n')}`);
    expect(ex.accounts.map((a) => [a.transactions.length, a.openingBalance, a.closingBalance])).toEqual([[2, null, null], [1, null, null]]);
  });

  it('reads a QIF file with no header, no last mark or no transactions as one account', () => {
    expect(parseQif('D13/09/2026\nT-1.00\nPEXAMPLE\n').accounts.map((a) => [a.accountType, a.transactions.length])).toEqual([['current', 1]]);
    expect(parseQif('!Account\nNExample Card\nTCCard\n^\nD13/09/2026\nT-1.00\nPEXAMPLE\n^\n').accounts.map((a) => [a.accountName, a.accountType, a.transactions.length])).toEqual([['Example Card', 'credit_card', 1]]);
    expect(parseQif('!Type:CCard\n').accounts.map((a) => [a.accountType, a.transactions.length])).toEqual([['credit_card', 0]]);
  });

  describe('a QIF record with no end mark before the next', () => {
    const read = (text: string) => {
      const left: string[] = [];
      const ex = parseQif(`!Type:Bank\n${text}`, left);
      return { rows: ex.accounts.flatMap((a) => a.transactions.map((t) => [t.amount, t.description])), left, ex };
    };

    it.each([
      ['date first', 'D13/09/2026\nT-5.00\nPEXAMPLE A\nD14/09/2026\nT-600.00\nPEXAMPLE B\n^\n'],
      ['amount first', 'T-5.00\nPEXAMPLE A\nD13/09/2026\nT-600.00\nPEXAMPLE B\nD14/09/2026\n^\n'],
      ['payee first', 'PEXAMPLE A\nD13/09/2026\nT-5.00\nPEXAMPLE B\nD14/09/2026\nT-600.00\n^\n'],
      ['no amount on the first', 'D13/09/2026\nPEXAMPLE A\nD14/09/2026\nT-600.00\nPEXAMPLE B\n^\n'],
    ])('is left out and said, and the next is read (%s)', (_name, text) => {
      const { rows, left, ex } = read(text);
      expect(rows).toEqual([[-600, 'EXAMPLE B']]);
      expect(left).toEqual(['record 1, with no end mark (^)']);
      expect(ex.notes).toContain('Record 1 has no end mark (^) before the next one starts; skipped');
    });

    it('accounts for every record, however many marks are missing', () => {
      const n = 500;
      const { rows, left } = read(Array.from({ length: n }, (_, i) => `D13/09/2026\nT-${i + 1}.00\nPEXAMPLE ${i}\n${i % 3 ? '^\n' : ''}`).join(''));
      expect([rows.length, left.length]).toEqual([n - Math.ceil(n / 3), Math.ceil(n / 3)]);
    });

    it('works out no closing balance without it', () => {
      const text = decodeText(fixture('opening-balance.qif'));
      const at = text.lastIndexOf('^', text.lastIndexOf('^') - 1);
      expect(parseQif(text.slice(0, at) + text.slice(at + 1)).accounts[0]).toMatchObject({ openingBalance: 500, closingBalance: null });
    });

    it('is not seen in a split or an address, whose fields repeat', () => {
      const { rows, left, ex } = read('D13/09/2026\nT-9.00\nPEXAMPLE\nA1 Example Road\nAExample Town\nSGroceries\nEFood\n$-4.00\nSEating out\nELunch\n$-5.00\n^\n');
      expect([rows, left]).toEqual([[[-9, 'EXAMPLE']], []]);
      expect(ex.accounts[0]!.transactions[0]!.raw).toEqual({ D: '13/09/2026', T: '-9.00', P: 'EXAMPLE', A: '1 Example Road', A2: 'Example Town', S: 'Groceries', E: 'Food', $: '-4.00', S2: 'Eating out', E2: 'Lunch', $2: '-5.00' });
    });

    it('keeps an account whose record has none, and says the payment run into it', () => {
      const left: string[] = [];
      const ex = parseQif('!Account\nNExample Card\nTCCard\nD13/09/2026\nT-5.00\n^\nD14/09/2026\nT-6.00\nPEXAMPLE\n^\n', left);
      expect(ex.accounts.map((a) => [a.accountName, a.transactions.map((t) => t.amount)])).toEqual([['Example Card', [-6]]]);
      expect(left).toEqual(['record 2']);
    });
  });

  it('reads a QIF record of 20,000 splits in under a second', () => {
    const splits = Array.from({ length: 20_000 }, (_, i) => `SExample ${i}\n$-0.01\n`).join('');
    const from = performance.now();
    const [row] = parseQif(`!Type:Bank\nD13/09/2026\nT-200.00\nPEXAMPLE\n${splits}^\n`).accounts[0]!.transactions;
    expect(performance.now() - from).toBeLessThan(1_000);
    expect(Object.keys(row!.raw!)).toHaveLength(40_003);
    expect(row!.raw).toMatchObject({ S: 'Example 0', S2: 'Example 1', S20000: 'Example 19999' });
  });

  it('reads a QIF file with dates both ways round the way most of them say', () => {
    const file = (...dates: string[]) => {
      const left: string[] = [];
      const ex = parseQif(`!Type:Bank\n${dates.map((d) => `D${d}\nT-1.00\nPEXAMPLE\n^\n`).join('')}`, left);
      return [ex.accounts[0]!.transactions.map((t) => t.date), left.length, ex.confidence, ex.notes.filter((n) => n.startsWith('The file’s dates'))];
    };
    expect(file('09/13/2026', '09/14/2026', '15/09/2026', '04/09/2026')).toEqual([['2026-04-09', '2026-09-13', '2026-09-14'], 1, 'medium', ['The file’s dates are month first, but one can only be day first: check the dates against the original.']]);
    expect(file('13/09/2026', '14/09/2026')).toEqual([['2026-09-13', '2026-09-14'], 0, 'high', []]);
  });

  describe('which account of a QIF file a row is in', () => {
    const list = '!Option:AutoSwitch\n!Account\nNEveryday\nTBank\n^\nNExample Card\nTCCard\n^\n';
    const row = (amount: string, more = '') => `D13/09/2026\nT${amount}\nPEXAMPLE\n${more}^\n`;
    const read = (text: string) => parseQif(text).accounts.map((a) => [a.accountName, a.accountType, a.transactions.map((t) => t.amount)]);

    it('tells other assets from other liabilities', () => {
      expect(read(`!Type:Oth A\n${row('500.00')}!Type:Oth L\n${row('-200.00')}`)).toEqual([[null, 'current', [500]], [null, 'current', [-200]]]);
    });

    it.each(['N1042\nTBAD_AMOUNT\n^\n', 'D14/09/2026\nN1042\nTBAD_AMOUNT\n^\n'])('takes no unreadable row for an account, where there is no !Type (%j)', (bad) => {
      const ex = parseQif(`!Account\nNExample Card\nTCCard\n^\n${row('-1.00')}${bad}${row('-2.00')}`);
      expect(ex.accounts.map((a) => [a.accountName, a.accountType, a.transactions.map((t) => t.amount)])).toEqual([['Example Card', 'credit_card', [-1, -2]]]);
      expect(ex.notes).toContain('Record 3: no readable date or amount; skipped');
    });

    it('takes an unreadable first row with a date for a row too', () => {
      const ex = parseQif(`!Account\nNExample Card\nTCCard\n^\nD13/09/2026\nTBAD_AMOUNT\n^\n${row('-2.00')}`);
      expect(ex.accounts.map((a) => [a.accountName, a.transactions.map((t) => t.amount)])).toEqual([['Example Card', [-2]]]);
      expect(ex.notes).toContain('Record 2: no readable date or amount; skipped');
    });

    it.each(['!Clear:AutoSwitch\n', ''])('gives rows no name from the list of accounts before them (%j)', (clear) => {
      expect(read(`${list}${clear}!Type:Bank\n${row('-1.00')}`)).toEqual([[null, 'current', [-1]]]);
    });

    it('gives an account’s name to its own type only', () => {
      const account = '!Account\nNEveryday\nTBank\n^\n';
      expect(read(`${account}!Type:Bank\n${row('-1.00')}!Type:CCard\n${row('-2.00')}`)).toEqual([['Everyday', 'current', [-1]], [null, 'credit_card', [-2]]]);
      expect(read(`${account}${row('-1.00')}!Type:CCard\n${row('-2.00')}`)).toEqual([['Everyday', 'current', [-1]], [null, 'credit_card', [-2]]]);
      // The same type again, or a list between the two, is still that account.
      expect(read(`${account}!Type:Cat\nNGroceries\n^\n!Type:Bank\n${row('-1.00')}!Type:Bank\n${row('-3.00')}`)).toEqual([['Everyday', 'current', [-1, -3]]]);
    });

    it.each(['D2026-01-01', 'D01/09/2026'])('takes an account described by a date for an account (%s)', (description) => {
      const ex = parseQif(`!Account\nNMain Bank\n${description}\nTBank\n^\nNExample Card\n${description}\nTCCard\n^\n!Account\nNMain Bank\n${description}\nTBank\n^\n!Type:Bank\n${row('-10.00')}`);
      expect(ex.accounts.map((a) => [a.accountName, a.accountType, a.transactions.map((t) => t.amount)])).toEqual([['Main Bank', 'current', [-10]]]);
      expect(ex.notes.filter((n) => n.startsWith('Record'))).toEqual([]);
    });

    it.each(['Dnot-a-date\nTBAD_AMOUNT\nN1042\nPEXAMPLE\n', 'N1042\nTBAD_AMOUNT\n', 'D14/09/2026\nN1042\n', 'N1042\nMEXAMPLE\n'])('takes no unreadable first row for an account (%j)', (bad) => {
      const ex = parseQif(`!Account\nNExample Card\nTCCard\n^\n${bad}^\n${row('-2.00')}`);
      expect(ex.accounts.map((a) => [a.accountName, a.accountType, a.transactions.map((t) => t.amount)])).toEqual([['Example Card', 'credit_card', [-2]]]);
      expect(ex.notes).toContain('Record 2: no readable date or amount; skipped');
    });

    it('gives an account’s name to no rows of another type, even the next ones', () => {
      const after = (type: string, header: string) => read(`!Account\nNExample\n${type}^\n!Type:${header}\n${row('-2.00')}`)[0]!.slice(0, 2);
      expect(after('TBank\n', 'CCard')).toEqual([null, 'credit_card']);
      expect(after('TOth A\n', 'Oth L')).toEqual([null, 'current']);
      // No type of its own, one no program is known to use, and the kinds of account whose rows are all “Invst”.
      expect(after('', 'CCard')).toEqual(['Example', 'credit_card']);
      expect(after('TSavings\n', 'Bank')).toEqual(['Example', 'current']);
      for (const kind of ['Invst', 'Port', '401(k)/403(b)']) expect(after(`T${kind}\n`, 'Invst')).toEqual(['Example', 'gia']);
    });

    it('leaves out an account with no readable row, and still says the row was skipped', () => {
      const ex = parseQif(`!Account\nNEmpty Card\nTCCard\n^\n!Type:CCard\nDnot-a-date\nTBAD\n^\n!Account\nNEveryday\nTBank\n^\n!Type:Bank\n${row('-1.00')}`);
      expect(ex.accounts.map((a) => a.accountName)).toEqual(['Everyday']);
      expect(ex.documentType).toBe('bank_statement');
      expect(ex.notes).toContain('Record 2: no readable date or amount; skipped');
      const invst = parseQif(`!Type:Invst\nDnot-a-date\nTBAD\n^\n!Type:CCard\n${row('-1.00')}`);
      expect(invst.documentType).toBe('credit_card_statement');
      expect(invst.notes).not.toContain('Investment QIF files are imported as cash movements only.');
      expect(read('!Type:CCard\nDnot-a-date\nTBAD\n^\n!Type:Bank\nDnot-a-date\nTBAD\n^\n')).toEqual([[null, 'credit_card', []]]);
    });

    it('keeps the name and type of an account with nothing in it', () => {
      expect(read('!Account\nNEmpty Card\nTCCard\n^\n')).toEqual([['Empty Card', 'credit_card', []]]);
    });
  });

  it('parses the Santander text export', () => {
    const bytes = fixture('santander.txt');
    expect(detectKind('santander.txt', bytes)).toBe('santander-txt');
    const ex = parseSantanderTxt(decodeText(bytes));
    const [acc] = ex.accounts;
    expect(acc!.last4).toBe('9876');
    expect(acc!.transactions.map((t) => t.amount)).toEqual([-12.34, 2000, -60]);
    expect(acc!.closingBalance).toBe(2940);
    expect(acc!.openingBalance).toBe(1012.34);
    expect(acc!.periodStart).toBe('2026-09-01');
  });

  it('a full Santander export starts at its oldest row, whatever its header says', () => {
    // 600 transactions, one a day back from 30 Jun 2026, under a header asking for 2020 onwards.
    const rows: string[] = [];
    let balance = 5000;
    for (let i = 0; i < SANTANDER_MAX_ROWS; i++) {
      const d = new Date(Date.UTC(2026, 5, 30 - i));
      const date = `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
      rows.push(`Date: ${date}\nDescription: CARD PAYMENT TO EXAMPLE SHOP ${i}\nAmount: -1.00\nBalance: ${balance.toFixed(2)}\n`);
      balance += 1;
    }
    const full = parseSantanderTxt(`From: 01/01/2020 to 30/06/2026\n\nAccount: XXXX XXXX XXXX 9876\n\n${rows.join('\n')}`);
    const [acc] = full.accounts;
    expect(acc!.transactions).toHaveLength(600);
    expect(acc!.periodStart).toBe('2024-11-08');
    expect(acc!.periodEnd).toBe('2026-06-30');
    expect(full.notes.join(' ')).toMatch(/at most 600 transactions.*starts on 8 Nov 2024, not 1 Jan 2020/);
    // One fewer is the whole period asked for, quiet days and all.
    const [part] = parseSantanderTxt(`From: 01/01/2020 to 30/06/2026\n\n${rows.slice(0, 599).join('\n')}`).accounts;
    expect(part!.periodStart).toBe('2020-01-01');
  });
});

describe('screenshots and OCR helpers', () => {
  it.each([
    ['Screenshot_20260926-143012.png', '2026-09-26'],
    ['Screenshot 2026-09-26 at 14.30.12.png', '2026-09-26'],
    ['PXL_20260926_143012345.jpg', '2026-09-26'],
    ['IMG_4471.PNG', null],
    ['Screenshot from 2026-09-26 14-30-12.png', '2026-09-26'],
  ])('dateFromFileName(%j)', (name, expected) => {
    expect(dateFromFileName(name)).toBe(expected);
  });

  it('infers signs from running balances in text statements', () => {
    const text = [
      '01/09/2026  TESCO STORES 3297              12.34        987.66',
      '03/09/2026  ACME LTD SALARY             2,000.00      2,987.66',
      '05/09/2026  BRITISH GAS                    60.00      2,927.66',
    ].join('\n');
    const rows = parseStatementText(text, 2026);
    expect(rows.map((r) => r.amount)).toEqual([12.34, 2000, -60]);
  });
});

describe('holdings exports', () => {
  it('reads interactive investor’s portfolio export: prices in pence or pounds, SEDOL or ticker, the totals line', () => {
    const { rows } = readCsvRows(decodeText(fixture('ii-holdings.csv')));
    // Several byte-order marks in front of the header do not hide it.
    expect(rows[0]![0]).toBe('Symbol');
    const ex = parseHoldingsCsv(rows, 'ii-29-09-2026-ISA.csv')!;
    const [acc] = ex.accounts;
    expect(acc).toMatchObject({ institutionName: 'interactive investor', accountType: 'stocks_isa', closingBalance: 8978.1, gainLoss: 1478.1 });
    expect(acc!.holdings).toEqual([
      expect.objectContaining({ name: 'Example Global Index Fund Acc', sedol: 'B3X7QG6', ticker: null, units: 1200.5, price: 2.501, value: 3002.45, costBasis: 2500, gain: 502.45 }),
      expect.objectContaining({ name: 'Example World ETF USD Acc GBP', sedol: null, ticker: 'XMPL', units: 40, price: 123.45, value: 4938 }),
      expect.objectContaining({ name: 'Example Income Fund £ Inc', sedol: 'B0000C4', price: 101.2345, value: 1037.65 }),
    ]);
    expect(dateFromFileName('ii-29-09-2026-ISA.csv')).toBe('2026-09-29');
  });

  it('leaves transaction exports to the transaction profiles', () => {
    const { rows } = readCsvRows(decodeText(fixture('trading212.csv')));
    expect(parseHoldingsCsv(rows, 'trading212.csv')).toBeNull();
    expect(parseHoldingsCsv(readCsvRows(decodeText(fixture('monzo.csv'))).rows, 'monzo.csv')).toBeNull();
  });
});

describe('OFX statement values', () => {
  const statement = (amount: string, name = 'Shop', memo = '') =>
    parseOfx(`<OFX><STMTRS><STMTTRN><DTPOSTED>20260115<TRNAMT>${amount}<NAME>${name}<MEMO>${memo}</STMTTRN>
      <LEDGERBAL><BALAMT>${amount}</LEDGERBAL><AVAILBAL><BALAMT>${amount}</AVAILBAL></STMTRS></OFX>`).accounts[0]!;

  it.each([
    ['-1.234,56', -1234.56],
    ['-1000,5', -1000.5],
    ['1,234.56', 1234.56],
    ['-1234.56', -1234.56],
    ['1,234', 1234],
    ['0,125', 0.13],
    [',50', 0.5],
    ['-,50', -0.5],
    ['1.234,567', 1234.57],
    ['12,3456', 12.35],
    ['−1.234,56', -1234.56],
    ['&nbsp;-1.234,56&nbsp;', -1234.56],
  ] as const)('reads %s in transactions and balances', (input, amount) => {
    expect(statement(input)).toMatchObject({ closingBalance: amount, availableBalance: amount, transactions: [{ amount }] });
  });

  it.each([
    ['0,85', 0.85, -1020],
    ['1,25', 1.25, -1500],
    ['1.234,5678', 1234.5678, -1481481.36],
    ['1,234.5678', 1234.5678, -1481481.36],
    ['1,234,567', 1234567, -1481480400],
    ['1.234.567', 1234567, -1481480400],
    ['1,234', 1.234, -1480.8],
    ['1.234', 1.234, -1480.8],
    ['1,185', 1.185, -1422],
    ['1.185', 1.185, -1422],
    ['0,125', 0.125, -150],
    ['0.125', 0.125, -150],
    ['0,85371', 0.85371, -1024.45],
  ] as const)('converts foreign amounts at %s before rounding', (input, exchangeRate, amount) => {
    const text = fixture('foreign.ofx').toString('utf8').replace('0,85', input);
    expect(parseOfx(text).accounts[0]?.transactions[0]).toMatchObject({
      amount, exchangeRate, originalAmount: -1200, originalCurrency: 'EUR',
    });
  });

  it('decodes each reference once and leaves invalid characters as written', () => {
    const name = 'A &#38; B &#X26; C &amp; &apos;&quot;&lt;&gt;';
    const memo = '&amp;amp; &amp;lt; &#x1F33F; &#0; &#xD800; &#1114112; &#xZZ;';
    expect(statement('1', name, memo).transactions[0]?.description).toBe(
      'A & B & C & \'"<> · &amp; &lt; 🌿 &#0; &#xD800; &#1114112; &#xZZ;',
    );
  });
});
