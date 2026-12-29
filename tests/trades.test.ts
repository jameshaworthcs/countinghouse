// Trades in their parts (docs/DATA_FORMAT.md, "Trades"): read from a platform's export row or from what a
// reader kept of a statement's columns, and written onto the rows already recorded by the format v13
// migration. Every name, code and figure here is invented.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findProfile, parseWithProfile, readCsvRows } from '../src/server/ingest/csv';
import { runMigrations } from '../src/server/migrations';
import { FORMAT_VERSION, Store } from '../src/server/store';
import { fromMinor, toMinor } from '../src/shared/money';
import { TradeSchema, TransactionSchema, type Transaction } from '../src/shared/schema';
import { holdsInvestments, readTrade, taxWithheld, tradeOf, type TradeRow } from '../src/shared/trades';

const row = (amount: number, extra: Partial<TradeRow> = {}): TradeRow => ({ amount, currency: 'GBP', description: 'A row', ...extra });
const t212 = (amount: number, raw: Record<string, string>, extra: Partial<TradeRow> = {}): TradeRow => row(amount, { raw: { Total: String(Math.abs(amount)), 'Currency (Total)': 'GBP', ...raw }, ...extra });

/** Rows as the platform's current export prints them (tests/fixtures/trading212-utc.csv). */
const PENCE_BUY = { Action: 'Market buy', ISIN: 'GB00EXAMPLE1', Ticker: 'EXA', Name: 'Example Holdings plc', 'No. of shares': '10.0000000000', 'Price / share': '500.0000000000', 'Currency (Price / share)': 'GBX', 'Exchange rate': '100.00000000', 'Stamp duty reserve tax': '0.25', 'Currency (Stamp duty reserve tax)': 'GBP' };
const DOLLAR_BUY = { Action: 'Market buy', ISIN: 'US00EXAMPLE2', Ticker: 'EXUS', Name: 'Example Widgets Inc', 'No. of shares': '1.0000000000', 'Price / share': '40.0000000000', 'Currency (Price / share)': 'USD', 'Exchange rate': '1.25000000', 'Currency conversion fee': '0.05', 'Currency (Currency conversion fee)': 'GBP' };

describe('a Trading 212 export row', () => {
  it('reads GBp as pence, in a column of its own or in a column’s name', () => {
    const pounds = readTrade(t212(-50.25, PENCE_BUY));
    expect(readTrade(t212(-50.25, { ...PENCE_BUY, 'Currency (Price / share)': 'GBp' }))).toEqual(pounds);
    const { 'Currency (Price / share)': _, 'Price / share': price, ...rest } = PENCE_BUY;
    expect(readTrade(t212(-50.25, { ...rest, 'Price / share (GBp)': price }))).toEqual(pounds);
    expect(readTrade(t212(-50.25, { ...PENCE_BUY, 'Price / share': '5', 'Currency (Price / share)': 'GBP' }))).toMatchObject({ priceCurrency: 'GBP', unitPrice: 5 });
  });

  it('reads an export whose amounts have a currency’s mark or brackets, and whose headers have a space too many', async () => {
    const { rows } = readCsvRows(await readFile(path.join(import.meta.dirname, 'fixtures', 'trading212-withheld-tax.csv'), 'utf8'));
    const paid = parseWithProfile(rows, findProfile(rows)!).extraction.accounts[0]!.transactions.map((t) => ({ ...t, currency: 'GBP' }) as TradeRow);
    expect(paid.map((t) => [readTrade(t)?.unitPrice, readTrade(t)?.grossAmount, readTrade(t)?.tax, readTrade(t)?.fxRate])).toEqual([
      [1, 800, 120, 0.8],
      [1, 800, 120, 0.8],
      [1, 50, 7.5, 0.5],
      [1, 80, 8, 0.8],
      [10, 100, 15, 0.01],
      // With no price, nothing says which way round its rate is.
      [undefined, undefined, undefined, undefined],
      [undefined, 680, undefined, undefined],
    ]);
    expect(paid.map((t) => taxWithheld(t))).toEqual([
      { amount: 150, currency: 'USD', rate: 0.8 },
      { amount: 150, currency: 'USD', rate: 0.8 },
      { amount: 15, currency: 'CAD', rate: 0.5 },
      { amount: 10, currency: 'EUR', rate: 0.8 },
      { amount: 15, currency: 'GBP' },
      { amount: 150, currency: 'USD' },
      // Two numbers in one cell are never made into one.
      undefined,
    ]);
  });

  it.each(['150', '$150', 'US$150', 'US$ 150.00', '-US$150', 'US$-150', '−$150', '(150)', '($150)', '(US$150)', '-(150)', '$(150)', '(-150)', '150 $', 'USD 150', '150 USD', ' 150 '])('reads tax printed as "%s"', (printed) => {
    expect(taxWithheld(t212(680, { Action: 'Dividend (Dividend)', ISIN: 'US00EXAMPLE2', 'Withholding tax': printed, 'Currency (Withholding tax)': 'USD' }))).toEqual({ amount: 150, currency: 'USD' });
  });

  it.each(['1 2', '$1 2', '(1 2)', '1$2', '(150', '150)', 'US$', '()', 'Not available', '1,2', '--150', '((150))'])('reads no tax in "%s"', (printed) => {
    expect(taxWithheld(t212(680, { Action: 'Dividend (Dividend)', ISIN: 'US00EXAMPLE2', 'Withholding tax': printed, 'Currency (Withholding tax)': 'USD' }))).toBeUndefined();
  });

  it('a purchase priced in pence, with stamp duty', () => {
    expect(readTrade(t212(-50.25, PENCE_BUY))).toEqual({ side: 'buy', isin: 'GB00EXAMPLE1', symbol: 'EXA', name: 'Example Holdings plc', units: 10, unitPrice: 500, priceCurrency: 'GBX', grossAmount: 50, tax: 0.25, fxRate: 0.01 });
  });

  it('a purchase and a sale in dollars: the rate is pounds for a dollar, and the conversion fee is on the right side', () => {
    expect(readTrade(t212(-32.05, DOLLAR_BUY))).toMatchObject({ side: 'buy', units: 1, unitPrice: 40, priceCurrency: 'USD', grossAmount: 32, fee: 0.05, fxRate: 0.8 });
    expect(readTrade(t212(31.95, { ...DOLLAR_BUY, Action: 'Limit sell' }))).toMatchObject({ side: 'sell', grossAmount: 32, fee: 0.05, fxRate: 0.8 });
  });

  it('a dividend, with the tax withheld from it at the row’s own rate, printed the other way round', () => {
    const paid = readTrade(t212(6.8, { Action: 'Dividend (Dividend)', ISIN: 'US00EXAMPLE2', Ticker: 'EXUS', Name: 'Example Widgets Inc', 'No. of shares': '20', 'Price / share': '0.5', 'Currency (Price / share)': 'USD', 'Exchange rate': '0.80', 'Withholding tax': '1.50', 'Currency (Withholding tax)': 'USD' }));
    expect(paid).toEqual({ side: 'dividend', isin: 'US00EXAMPLE2', symbol: 'EXUS', name: 'Example Widgets Inc', units: 20, unitPrice: 0.5, priceCurrency: 'USD', fxRate: 0.8, grossAmount: 8, tax: 1.2 });
  });

  it('with no units to tell by, a dividend has no rate, whichever way round it is printed, and a trade’s is turned over', () => {
    const base = { ISIN: 'US00EXAMPLE2', 'Currency (Price / share)': 'USD', 'Exchange rate': '0.8' };
    for (const printed of ['0.8', '1.25']) expect(readTrade(t212(10, { ...base, 'Exchange rate': printed, Action: 'Dividend (Ordinary)' }))?.fxRate, printed).toBeUndefined();
    expect(readTrade(t212(-10, { ...base, Action: 'Market buy' }))?.fxRate).toBe(1.25);
  });

  it('a dividend on an account in dollars keeps its rate’s way round, however much tax was withheld', () => {
    const dividend = (cash: number, currency: string, price: string, rate: string, tax: string, extra: Record<string, string> = {}) =>
      readTrade(t212(cash, { Action: 'Dividend (Dividend)', ISIN: 'DE000EXAMPL1', 'No. of shares': '10', 'Price / share': '1', 'Currency (Price / share)': price, 'Exchange rate': rate, 'Withholding tax': tax, 'Currency (Withholding tax)': price, ...extra }, { currency }));
    // €10 less 26.375%, at 1.17 dollars to the euro.
    expect(dividend(8.61, 'USD', 'EUR', '1.17', '2.6375')).toMatchObject({ fxRate: 1.17, grossAmount: 11.7, tax: 3.09 });
    expect(dividend(9.36, 'EUR', 'GBP', '1.17', '2')).toMatchObject({ fxRate: 1.17, grossAmount: 11.7, tax: 2.34 });
    expect(dividend(5.72, 'GBP', 'CHF', '0.88', '3.5')).toMatchObject({ fxRate: 0.88, grossAmount: 8.8, tax: 3.08 });
    // Printed the other way round, as trades are.
    expect(dividend(8.61, 'USD', 'EUR', String(1 / 1.17), '2.6375')?.fxRate).toBeCloseTo(1.17, 6);
  });

  describe('a dividend with tax withheld in a currency the row gives no rate for', () => {
    const dividend = (cash: number, currency: string, price: Record<string, string>, tax: [string, string], rate = '1.17') =>
      readTrade(t212(cash, { Action: 'Dividend (Dividend)', ISIN: 'DE000EXAMPL1', 'No. of shares': '10', 'Exchange rate': rate, 'Withholding tax': tax[0], 'Currency (Withholding tax)': tax[1], ...price }, { currency }));
    const euro = { 'Price / share': '1', 'Currency (Price / share)': 'EUR' };
    const pence = { 'Price / share': '100', 'Currency (Price / share)': 'GBX' };

    it('in euros on an account in dollars, keeps its rate as it is printed', () => {
      // €10 is $11.70, less 26.375% given in pounds: the $8.61 paid is nearer to €10 at the rate turned over.
      const trade = dividend(8.61, 'USD', euro, ['2.43', 'GBP']);
      expect(trade).toMatchObject({ fxRate: 1.17, units: 10, unitPrice: 1 });
      // How much was withheld is not known in the row's money, so nor is what there was before it.
      expect([trade?.tax, trade?.grossAmount]).toEqual([undefined, undefined]);
      // None withheld is nothing to wonder about: the money still says which way round a rate is.
      expect(dividend(11.7, 'USD', euro, ['0', 'GBP'], String(1 / 1.17))?.fxRate).toBeCloseTo(1.17, 6);
    });

    it('in pence on an account in euros, keeps it too, for a penny', () => {
      // £10 is €11.70, less a fifth given in pounds. The rate printed may be for a pound, or for a penny.
      expect(dividend(9.36, 'EUR', pence, ['2', 'GBP'])?.fxRate).toBeCloseTo(0.0117, 8);
      expect(dividend(9.36, 'EUR', pence, ['2', 'GBP'], '0.0117')?.fxRate).toBeCloseTo(0.0117, 8);
    });

    it('in pence on an account in pounds, is at a hundredth of one', () => {
      expect(dividend(8, 'GBP', pence, ['2.5', 'USD'])?.fxRate).toBe(0.01);
    });
  });

  it('a rate that comes to the money with the tax off is taken before one that does only when the tax is left out', () => {
    // €5.59 less 20% is £5.01 at 1.12 pounds to the euro. Read the other way round, €5.59 with no tax off is £4.99: near, and wrong.
    const dividend = (rate: string, tax = '1.118', cash = 5.01) => readTrade(t212(cash, { Action: 'Dividend (Dividend)', ISIN: 'DE000EXAMPL1', 'No. of shares': '1', 'Price / share': '5.59', 'Currency (Price / share)': 'EUR', 'Exchange rate': rate, 'Withholding tax': tax, 'Currency (Withholding tax)': 'EUR' }));
    expect(dividend(String(1 / 1.12))).toMatchObject({ fxRate: 1.12, tax: 1.25, grossAmount: 6.26 });
    expect(dividend('1.12')).toMatchObject({ fxRate: 1.12, tax: 1.25, grossAmount: 6.26 });
    // A price given after its tax is still read so, when nothing else comes to the money: €5.59 at 0.8 is the £4.47 paid.
    expect(dividend('0.8', '1.5', 4.47)?.fxRate).toBe(0.8);
    // And when something else comes near it: of $100 less 30%, 250 shares' $17,500 at 0.756 is the £13,230 paid, to the
    // penny. Turned over, 1.32 a dollar with the tax taken off again is £13,227.51.
    const after = readTrade(t212(13_230, { Action: 'Dividend (Dividend)', ISIN: 'US00EXAMPLE2', 'No. of shares': '250', 'Price / share': '70', 'Currency (Price / share)': 'USD', 'Exchange rate': '0.756', 'Withholding tax': '7500', 'Currency (Withholding tax)': 'USD' }));
    expect(after?.fxRate).toBe(0.756);
  });

  it('finds the rate whichever way it is printed, whatever tax was withheld or fee charged', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5000 }), fc.integer({ min: 100, max: 90_000 }), fc.integer({ min: 30, max: 300 }).filter((r) => Math.abs(r - 100) > 8), fc.integer({ min: 0, max: 35 }), fc.constantFrom('Market buy', 'Market sell', 'Dividend (Dividend)'), fc.boolean(), fc.boolean(), (units, pence, percent, off, Action, asPrinted, own) => {
        const [price, rate] = [pence / 100, percent / 100];
        const value = units * price * rate;
        const taken = Action.startsWith('Dividend') ? off / 100 : off / 2000;
        const tax = own ? Math.round(value * taken * 100) / 100 : (value * taken) / rate;
        const cash = Math.round((value + (Action === 'Market buy' ? 1 : -1) * (own ? tax : tax * rate)) * 100) / 100;
        fc.pre(cash > 5);
        const name = Action.startsWith('Dividend') ? 'Withholding tax' : 'Transaction fee';
        const trade = readTrade(t212(Action === 'Market buy' ? -cash : cash, { Action, ISIN: 'DE000EXAMPL1', 'No. of shares': String(units), 'Price / share': String(price), 'Currency (Price / share)': 'EUR', 'Exchange rate': String(asPrinted ? rate : 1 / rate), [name]: String(tax), [`Currency (${name})`]: own ? 'GBP' : 'EUR' }));
        expect(trade?.fxRate).toBeCloseTo(rate, 6);
      }),
      { numRuns: 400 },
    );
  });

  it('pence are a hundredth of a pound whatever rate is printed, and a rate that fits neither way is left out', () => {
    for (const printed of ['100', '0.01', '1.00', 'Not available', '']) expect(readTrade(t212(-50.25, { ...PENCE_BUY, 'Exchange rate': printed })), printed).toMatchObject({ fxRate: 0.01, grossAmount: 50 });
    // Pence on an account in dollars, at dollars for a pound.
    expect(readTrade(t212(-63.5, { ...PENCE_BUY, 'Stamp duty reserve tax': '', 'Exchange rate': '1.27' }, { currency: 'USD' }))?.fxRate).toBeCloseTo(0.0127, 6);
    const odd = readTrade(t212(-32.05, { ...DOLLAR_BUY, 'Exchange rate': '7.5' }));
    expect(odd).not.toHaveProperty('fxRate');
    expect(odd).toMatchObject({ units: 1, unitPrice: 40, grossAmount: 32 });
  });

  it('a split moves units and no money', () => {
    expect(readTrade(t212(0, { Action: 'Stock split open', ISIN: 'US00EXAMPLE2', Ticker: 'EXUS', 'No. of shares': '40' }))).toEqual({ side: 'split', isin: 'US00EXAMPLE2', symbol: 'EXUS', units: 40 });
  });

  it('an older export’s columns, with the currency in their names', () => {
    expect(readTrade(row(-50.25, { raw: { Action: 'Market buy', ISIN: 'GB00EXAMPLE1', 'No. of shares': '10', 'Price / share': '5', 'Currency (Price / share)': 'GBP', 'Total (GBP)': '50.25', 'Stamp duty reserve tax (GBP)': '0.25' } }))).toMatchObject({ side: 'buy', grossAmount: 50, tax: 0.25 });
  });

  it('cash alone is no trade', () => {
    for (const Action of ['Deposit', 'Withdrawal', 'Interest on cash', 'Card debit', 'Currency conversion', 'Currency conversion fee', 'Spending cashback']) expect(readTrade(t212(5, { Action })), Action).toBeUndefined();
  });

  it('leaves out what it cannot read, and a gross it would have to guess', () => {
    const odd = readTrade(t212(-50, { Action: 'Market buy', Ticker: 'EXA', 'No. of shares': 'Not available', 'Price / share': '', 'Exchange rate': 'Not available', 'Currency (Price / share)': 'pounds' }));
    expect(odd).toEqual({ side: 'buy', symbol: 'EXA', grossAmount: 50 });
    // A fee in a currency the row gives no rate for: what came before it is not known.
    const fee = readTrade(t212(-50, { ...PENCE_BUY, 'Transaction fee': '1.00', 'Currency (Transaction fee)': 'EUR' }));
    expect(fee).not.toHaveProperty('grossAmount');
    expect(fee).not.toHaveProperty('fee');
    expect(fee).toMatchObject({ side: 'buy', units: 10, tax: 0.25 });
  });
});

describe('what a reader kept of a statement’s columns', () => {
  const ii = { symbol: 'XMPL', sedol: 'B3X7QG6', quantity: '1,200.5', price: '2.50', settlementDate: '04/09/2026' };
  it('a purchase, a sale and a dividend on an interactive investor statement', () => {
    expect(readTrade(row(-3009.25, { category: 'trade', description: 'Example World ETF Del 2.50 S Date 04/09/26', attributes: ii }))).toEqual({ side: 'buy', symbol: 'XMPL', sedol: 'B3X7QG6', units: 1200.5, unitPrice: 2.5, priceCurrency: 'GBP', settlementDate: '2026-09-04' });
    expect(readTrade(row(2993.25, { category: 'trade', attributes: { ...ii, price: 250 } }))).toMatchObject({ side: 'sell', unitPrice: 250, priceCurrency: 'GBX' });
    expect(readTrade(row(31.2, { category: 'investment-income', description: 'Div 1200.5 XMPL', attributes: { symbol: 'XMPL', quantity: 1200.5 } }))).toEqual({ side: 'dividend', symbol: 'XMPL', units: 1200.5 });
  });

  it('tells a dividend from the sale of a fund with the word in its name, when neither has a category', () => {
    const attributes = { symbol: 'XHDV', quantity: 100, price: 25 };
    expect(readTrade(row(2500, { description: 'Example High Dividend ETF', attributes }))?.side).toBe('sell');
    expect(readTrade(row(25, { description: 'Div 100 Example High Dividend ETF', attributes: { symbol: 'XHDV', quantity: 100 } }))?.side).toBe('dividend');
  });

  it('says which currency a price is in only when the money shows it', () => {
    expect(readTrade(row(-3000, { category: 'trade', attributes: { ...ii, price: 7 } }))).not.toHaveProperty('priceCurrency');
  });

  it('a pension’s fund trades go by the sign of their units', () => {
    const fund = 'Example Lifestyle Fund';
    expect(readTrade(row(500, { type: 'Contribution', attributes: { units: 50, price: 10, fund } }))).toMatchObject({ side: 'buy', units: 50, name: fund });
    expect(readTrade(row(-612, { type: 'Switch Out', attributes: { units: -60, price: 10.2, fund } }))).toMatchObject({ side: 'sell', units: 60 });
  });

  it('a platform’s list says what each row was, with its fee and the tax withheld (Freetrade, Vanguard, AJ Bell)', () => {
    const buy = { tradeType: 'buy', units: 100, unitPrice: 10 };
    expect(readTrade(row(-1006.5, { category: 'trade', description: 'Buy · Example', payee: 'Example', attributes: { ...buy, symbol: 'EXA', isin: 'GB00EXAMPLE1', fee: 6.5 } }))).toEqual({ side: 'buy', symbol: 'EXA', isin: 'GB00EXAMPLE1', name: 'Example', units: 100, unitPrice: 10, priceCurrency: 'GBP', grossAmount: 1000, fee: 6.5 });
    expect(readTrade(row(8.5, { category: 'investment-income', description: 'Dividend · Example', attributes: { tradeType: 'dividend', symbol: 'EXUS', units: 10, taxWithheld: 1.5 } }))).toEqual({ side: 'dividend', symbol: 'EXUS', name: 'Example', units: 10, grossAmount: 10, tax: 1.5 });
    // No code for the fund: its name, from the row or who it was with.
    expect(readTrade(row(-1000, { category: 'trade', description: 'Bought 100 Example Fund', payee: 'Example Fund', attributes: buy }))).toMatchObject({ side: 'buy', name: 'Example Fund', grossAmount: 1000 });
    // A charge the list does not give: what the units cost before it is not known.
    const hidden = readTrade(row(-1010, { category: 'trade', description: 'Purchase · Example Fund', attributes: buy }));
    expect(hidden).toMatchObject({ side: 'buy', name: 'Example Fund', units: 100 });
    expect(hidden).not.toHaveProperty('grossAmount');
    // The type is what the row was, whatever its money: a share given to you is bought for nothing.
    expect(readTrade(row(0, { category: 'trade', description: 'Free share · Example', attributes: { tradeType: 'free-share', symbol: 'EXA', units: 1, unitPrice: 10 } }))).toMatchObject({ side: 'buy', units: 1, unitPrice: 10 });
    for (const tradeType of ['interest', 'deposit', 'withdrawal', 'transfer', 'tax-relief', 'reversal', 'other', 'constructor']) expect(readTrade(row(10, { category: 'trade', description: 'Row · Example', attributes: { tradeType, symbol: 'EXA', units: 1 } })), tradeType).toBeUndefined();
  });

  it('a platform’s monthly fee, and a card payment with details of its own, are no trades', () => {
    expect(readTrade(row(-5.99, { category: 'investment-fee', description: 'Total Monthly Fee', attributes: { reference: 'ABC' } }))).toBeUndefined();
    expect(readTrade(row(-20, { description: 'EXAMPLE SHOP', attributes: { quantity: 2 } }))).toBeUndefined();
  });
});

describe('any row', () => {
  const cell = fc.oneof(fc.string({ maxLength: 12 }), fc.constantFrom('', '-', 'Not available', '1,234.50', '-3', '0', '1e400', '£5.00', 'NaN', 'GBP', 'GBX', 'Market buy', 'Dividend (Dividend)', '2026-02-31'));
  const columns = fc.constantFrom('Action', 'ISIN', 'Ticker', 'Name', 'No. of shares', 'Price / share', 'Currency (Price / share)', 'Exchange rate', 'Withholding tax', 'Currency (Withholding tax)', 'Stamp duty reserve tax', 'Transaction fee', 'Total');
  const keys = fc.constantFrom('symbol', 'sedol', 'isin', 'quantity', 'units', 'price', 'fund', 'settlementDate', 'commission');
  it('gives a valid trade or none, whatever its source text says, and never throws or changes the row', () => {
    fc.assert(
      fc.property(fc.integer({ min: -10_000_000, max: 10_000_000 }), fc.dictionary(columns, cell), fc.dictionary(keys, fc.oneof(cell, fc.double(), fc.boolean(), fc.constant(null))), fc.constantFrom('trade', 'investment-income', 'investment-fee', undefined), (minor, raw, attributes, category) => {
        const t = row(fromMinor(minor), { raw, attributes: attributes, ...(category ? { category } : {}) });
        const before = structuredClone(t);
        const trade = readTrade(t);
        expect(t).toEqual(before);
        if (trade) expect(TradeSchema.parse(trade)).toEqual(trade);
      }),
      { numRuns: 500 },
    );
  });

  it('what a purchase cost is its gross, fee and tax to the penny; a sale raised its gross less them', () => {
    fc.assert(
      fc.property(fc.integer({ min: 100, max: 5_000_000 }), fc.integer({ min: 0, max: 40 }), fc.integer({ min: 0, max: 40 }), fc.boolean(), (cash, fee, tax, buy) => {
        const trade = readTrade(t212(fromMinor(buy ? -cash : cash), { Action: buy ? 'Market buy' : 'Market sell', ISIN: 'GB00EXAMPLE1', 'Transaction fee': String(fromMinor(fee)), 'Stamp duty reserve tax': String(fromMinor(tax)) }))!;
        const of = (v: number | undefined) => toMinor(v ?? 0);
        expect(buy ? of(trade.grossAmount) + of(trade.fee) + of(trade.tax) : of(trade.grossAmount) - of(trade.fee) - of(trade.tax)).toBe(cash);
      }),
    );
  });

  it('only an account that holds investments has any', () => {
    expect((['gia', 'stocks_isa', 'lisa', 'sipp', 'workplace_pension', 'crypto'] as const).every((type) => holdsInvestments({ type }))).toBe(true);
    expect((['current', 'savings', 'cash_isa', 'credit_card', 'property', 'other_asset', 'state_pension', 'db_pension'] as const).some((type) => holdsInvestments({ type }))).toBe(false);
  });

  it('the trade recorded on a row is the one, over what its source says', () => {
    const recorded = { side: 'sell' as const, units: 3 };
    expect(tradeOf(t212(-50.25, PENCE_BUY, { trade: recorded }))).toBe(recorded);
    expect(tradeOf(t212(-50.25, PENCE_BUY))?.side).toBe('buy');
  });
});

describe('format v13 migration', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-v13-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let n = 0;
  const tx = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}) => ({ id: `tx_${(n++).toString(16).padStart(16, '0')}`, accountId, date, amount, currency: 'GBP', description: 'A row', source: {}, ...extra });
  const stamp = '2026-01-01T00:00:00+00:00';

  /** A store as format v12 left it: made by the app, then put back to that version with rows written under it. */
  const v12 = async (rows: Record<string, unknown[]>) => {
    const store = await Store.open(dir);
    await store.setAccounts([
      { id: 'broker', name: 'Example Broker', type: 'gia', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp },
      { id: 'current', name: 'Example Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp },
    ]);
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({ ...store.meta, version: 12 }));
    for (const [account, list] of Object.entries(rows)) {
      await mkdir(path.join(dir, 'transactions', account), { recursive: true });
      await writeFile(path.join(dir, 'transactions', account, '2026.jsonl'), `${list.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`);
    }
  };
  const linesOf = async (account: string) => (await readFile(path.join(dir, 'transactions', account, '2026.jsonl'), 'utf8')).trim().split('\n');

  it('fills in the trades of a v12 store from their own rows, touching nothing else, and once', async () => {
    const mine = { side: 'sell', units: 7 };
    const broker = [
      tx('broker', '2026-02-02', -50.25, { category: 'trade', raw: { ...PENCE_BUY, Total: '50.25' } }),
      tx('broker', '2026-02-03', 31.95, { category: 'trade', raw: { ...DOLLAR_BUY, Action: 'Market sell', Total: '31.95' } }),
      tx('broker', '2026-02-04', 6.8, { category: 'investment-income', raw: { Action: 'Dividend (Dividend)', ISIN: 'US00EXAMPLE2', 'Withholding tax': '0' } }),
      tx('broker', '2026-02-05', -3009.25, { category: 'trade', attributes: { symbol: 'XMPL', sedol: 'B3X7QG6', quantity: 1200.5, price: 2.5, settlementDate: '2026-02-09' } }),
      tx('broker', '2026-02-06', 100, { raw: { Action: 'Deposit', Total: '100.00' } }),
      tx('broker', '2026-02-07', -10, { raw: { ...PENCE_BUY }, trade: mine as Transaction['trade'] }),
      tx('broker', '2026-02-08', -10, { raw: { Action: 'Market buy', Ticker: 'EXA', 'No. of shares': '∞', 'Price / share': '{}' } }),
    ];
    const current = [
      tx('current', '2026-02-02', -4.2, { description: 'EXAMPLE CAFE', category: 'coffee' }),
      // A receipt's lines read off a card statement are no trades, filed as shopping or as nothing yet.
      tx('current', '2026-02-03', -20, { category: 'shopping', attributes: { symbol: 'SKU1', quantity: 2, price: 10 } }),
      tx('current', '2026-02-04', -20, { attributes: { symbol: 'SKU1', quantity: 2, price: 10 } }),
    ];
    // A line that is not JSON stays as it is, as it always has.
    await v12({ broker: [...broker, 'not json'], current });
    const before = { broker: await linesOf('broker'), current: await linesOf('current') };
    const said: string[] = [];
    expect(await runMigrations(dir, (m) => said.push(m))).toMatchObject({ from: 12, to: FORMAT_VERSION });
    expect(said.join('\n')).toContain('trade details filled in on 5 transactions (buy 3, sell 1, dividend 1); 1 already had theirs');

    const after = await linesOf('broker');
    expect(after.at(-1)).toBe('not json');
    // Every other field is as it was, word for word: the trade is all that is added.
    for (const [i, line] of after.slice(0, -1).entries()) {
      const { trade, ...rest } = JSON.parse(line) as Transaction;
      const { trade: had, ...was } = JSON.parse(before.broker[i]!) as Transaction;
      expect(JSON.stringify(rest)).toBe(JSON.stringify(was));
      if (had) expect(trade).toEqual(had);
    }
    expect(await linesOf('current')).toEqual(before.current);

    await writeFile(path.join(dir, 'transactions', 'broker', '2026.jsonl'), `${after.slice(0, -1).join('\n')}\n`);
    const store = await Store.open(dir);
    expect(store.meta.version).toBe(13);
    expect(store.issues).toEqual([]);
    expect(store.transactions('broker').map((t) => t.trade)).toEqual([
      { side: 'buy', isin: 'GB00EXAMPLE1', symbol: 'EXA', name: 'Example Holdings plc', units: 10, unitPrice: 500, priceCurrency: 'GBX', grossAmount: 50, tax: 0.25, fxRate: 0.01 },
      { side: 'sell', isin: 'US00EXAMPLE2', symbol: 'EXUS', name: 'Example Widgets Inc', units: 1, unitPrice: 40, priceCurrency: 'USD', grossAmount: 32, fee: 0.05, fxRate: 0.8 },
      { side: 'dividend', isin: 'US00EXAMPLE2', grossAmount: 6.8 },
      { side: 'buy', symbol: 'XMPL', sedol: 'B3X7QG6', units: 1200.5, unitPrice: 2.5, priceCurrency: 'GBP', settlementDate: '2026-02-09' },
      undefined,
      mine,
      { side: 'buy', symbol: 'EXA', grossAmount: 10 },
    ]);
    for (const t of store.transactions('current')) expect(t).not.toHaveProperty('trade');

    // Again: nothing to do, whether the version says so or not.
    const settled = await linesOf('broker');
    expect(await runMigrations(dir, () => undefined)).toBeNull();
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({ ...store.meta, version: 12 }));
    await runMigrations(dir, () => undefined);
    expect(await linesOf('broker')).toEqual(settled);
  });

  it('a store with no transactions is only moved on', async () => {
    await v12({});
    expect(await runMigrations(dir, () => undefined)).toMatchObject({ from: 12, to: FORMAT_VERSION });
    expect((await Store.open(dir)).issues).toEqual([]);
  });

  it('a row with no trade is still a valid row, and a wrong part is refused', () => {
    const base = tx('broker', '2026-02-02', -1);
    expect(TransactionSchema.safeParse(base).success).toBe(true);
    for (const trade of [{ side: 'swap' }, { side: 'buy', units: 0 }, { side: 'buy', units: -1 }, { side: 'buy', units: Number.POSITIVE_INFINITY }, { side: 'buy', fee: -1 }, { side: 'split', splitRatio: 'four' }]) expect(TransactionSchema.safeParse({ ...base, trade }).success, JSON.stringify(trade)).toBe(false);
    expect(TransactionSchema.safeParse({ ...base, trade: { side: 'split', splitRatio: '4:1' } }).success).toBe(true);
  });
});
