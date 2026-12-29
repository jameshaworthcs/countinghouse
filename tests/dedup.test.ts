// One payment from several sources (docs/INGESTION.md, "Duplicates" and "Recorded twice"): a
// statement, an export and a screenshot each date and describe it their own way. All data here is
// invented.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitDraft } from '../src/server/ingest/commit';
import { classifyDuplicates, storedTwice } from '../src/server/ingest/dedup';
import { buildDraft } from '../src/server/ingest/draft';
import { Store } from '../src/server/store';
import { ExtractionSchema, type ImportRecord, type Transaction } from '../src/shared/schema';

const stamp = '2026-09-01T00:00:00+01:00';
const tx = (id: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({ id, accountId: 'current', date, amount, currency: 'GBP', description, source: { importId: 'imp_20260901_120000_aaaa' }, createdAt: stamp, ...extra });

describe('the same payment from another source', () => {
  const stored = [
    tx('tx_statement', '2026-08-12', -45.67, 'To Credit Card', { balanceAfter: 954.33 }),
    tx('tx_topup', '2026-09-03', 500, 'From A N OTHER - CHASE-TOPUP', { balanceAfter: 1454.33 }),
    tx('tx_cash', '2026-09-17', -34.48, 'Cash withdrawal, Bank, Faro', { balanceAfter: 1386.7 }),
    tx('tx_shop', '2026-09-20', -40, 'CORNER SHOP'),
    tx('tx_cafe', '2026-09-10', -3.5, 'COSTA COFFEE'),
  ];

  it('a trade posted on the day it was made and on the day it settled is one trade, by the date printed in it', () => {
    const trades = [tx('tx_buy', '2026-06-12', -694.04, '27 EXAMPLE ETF  Del   25.69 S Date 16/06/26'), tx('tx_buy2', '2026-06-17', -694.04, '27 EXAMPLE ETF  Del   25.69 S Date 19/06/26')];
    const [a, b] = classifyDuplicates(
      [
        { date: '2026-06-16', amount: -694.04, description: '27 EXAMPLE ETF Del 25.69 S Date 16/06/26' },
        { date: '2026-06-19', amount: -694.04, description: '27 EXAMPLE ETF Del 25.69 S Date 19/06/26' },
      ],
      trades,
    );
    expect(a).toMatchObject({ status: 'duplicate', duplicateOf: 'tx_buy' });
    expect(b).toMatchObject({ status: 'duplicate', duplicateOf: 'tx_buy2' });
    // Another date printed: not that trade by this rule.
    const [c] = classifyDuplicates([{ date: '2026-06-16', amount: -694.04, description: '27 EXAMPLE ETF Del 25.69 S Date 01/07/26' }], [trades[0]!]);
    expect(c!.status).not.toBe('duplicate');
  });

  it('the same balance after it makes it the same payment, however it is described', () => {
    const [r] = classifyDuplicates([{ date: '2026-08-12', amount: -45.67, description: 'To Revolving Line Account', balanceAfter: 954.33 }], stored);
    expect(r).toEqual({ status: 'duplicate', duplicateOf: 'tx_statement', reason: 'Same date, amount and balance after it' });
    // Another balance after it: not that payment by this rule.
    expect(classifyDuplicates([{ date: '2026-08-12', amount: -45.67, description: 'To Revolving Line Account', balanceAfter: 900 }], stored)[0]!.status).not.toBe('duplicate');
  });

  it('a second identical payment that day, on the next statement, is a payment of its own when its balance follows from the first', () => {
    // One statement ends part-way through the day, after the first of two £3.50 coffees; the next begins with the second.
    const first = tx('tx_first', '2026-09-15', -3.5, 'EXAMPLE CAFE', { balanceAfter: 96.5 });
    const second = { date: '2026-09-15', amount: -3.5, description: 'EXAMPLE CAFE', balanceAfter: 93 };
    expect(classifyDuplicates([second], [first])).toEqual([{ status: 'new' }]);
    // The other way about: the later statement was imported first.
    expect(classifyDuplicates([{ ...second, balanceAfter: 96.5 }], [{ ...first, balanceAfter: 93 }])).toEqual([{ status: 'new' }]);
    // A card's balance is what is owed, and goes up.
    expect(classifyDuplicates([{ ...second, balanceAfter: 103.5 }], [{ ...first, balanceAfter: 100 }])).toEqual([{ status: 'new' }]);
    // A list with both, newest first: the one recorded is the one with its balance.
    expect(classifyDuplicates([second, { ...second, balanceAfter: 96.5 }], [first]).map((r) => r.status)).toEqual(['new', 'duplicate']);
    // Imported again, neither is new.
    const both = [first, { ...first, id: 'tx_second', balanceAfter: 93 }];
    expect(classifyDuplicates([second], both)[0]!.status).toBe('duplicate');
    expect(classifyDuplicates([{ ...second, balanceAfter: 96.5 }, second], both).map((r) => r.status)).toEqual(['duplicate', 'duplicate']);
    // The same date printed in both makes them no more one payment.
    const trade = '1 EXAMPLE ETF S Date 17/09/26';
    expect(classifyDuplicates([{ ...second, description: trade }], [{ ...first, description: trade }])[0]!.status).toBe('new');
  });

  it('balances that differ because two sources order a day differently are still one payment', () => {
    const shop = tx('tx_shop1', '2026-09-15', -3.5, 'EXAMPLE CAFE', { balanceAfter: 96.5 });
    const row = { date: '2026-09-15', amount: -3.5, description: 'EXAMPLE CAFE', balanceAfter: 90 };
    // Another payment between them in one list: the balances do not follow one from the other.
    expect(classifyDuplicates([row], [shop])[0]!.status).toBe('duplicate');
    // They would, but for another payment of the same amount that takes its place in the other list.
    const kiosk = tx('tx_kiosk', '2026-09-15', -3.5, 'EXAMPLE KIOSK', { balanceAfter: 93 });
    const other = [{ ...row, description: 'EXAMPLE KIOSK', balanceAfter: 96.5 }, { ...row, balanceAfter: 93 }];
    expect(classifyDuplicates(other, [shop, kiosk]).map((r) => r.status)).toEqual(['duplicate', 'duplicate']);
    expect(classifyDuplicates(other, [shop])[1]!.status).toBe('duplicate');
  });

  it('described differently, from £20 it is yours to check on the same day, or a few days apart for an amount with pence', () => {
    const res = classifyDuplicates(
      [
        { date: '2026-09-15', amount: -34.48, description: 'ATM' },
        { date: '2026-09-20', amount: -40, description: 'Transfer' },
      ],
      stored,
    );
    expect(res).toEqual([
      { status: 'possible_duplicate', duplicateOf: 'tx_cash', reason: 'Same amount within a few days, described differently' },
      { status: 'possible_duplicate', duplicateOf: 'tx_shop', reason: 'Same amount on the same day, described differently' },
    ]);
    const alone = (c: Parameters<typeof classifyDuplicates>[0][number]) => classifyDuplicates([c], stored)[0]!.status;
    // Whole pounds on another day, described differently: a payment of its own.
    expect(alone({ date: '2026-09-22', amount: -40, description: 'NEWSAGENT' })).toBe('new');
    // An everyday price at another café, the next day or the same day: another coffee.
    expect(alone({ date: '2026-09-11', amount: -3.5, description: 'PRET A MANGER' })).toBe('new');
    expect(alone({ date: '2026-09-10', amount: -3.5, description: 'PRET A MANGER' })).toBe('new');
    // Both show a balance after them, and they differ: two payments.
    expect(alone({ date: '2026-09-15', amount: -34.48, description: 'ATM', balanceAfter: 1000 })).toBe('new');
  });

  it('a statement row that names no one is the same money as the payment the app names, however small', () => {
    // A card statement prints "Outgoing transaction" on the day the payment posted; the card's app
    // names the merchant, on the day it was made.
    const statement = [tx('tx_unnamed', '2026-07-29', -4.08, 'Outgoing transaction'), tx('tx_unnamed2', '2026-08-01', -6.3, 'Outgoing transaction')];
    const res = classifyDuplicates(
      [
        { date: '2026-07-28', amount: -4.08, description: 'EXAMPLE SUPERMARKET' },
        { date: '2026-07-31', amount: -6.3, description: 'EXAMPLE TRANSPORT' },
      ],
      statement,
    );
    expect(res.map((r) => [r.status, r.duplicateOf])).toEqual([
      ['possible_duplicate', 'tx_unnamed'],
      ['possible_duplicate', 'tx_unnamed2'],
    ]);
    expect(res[0]!.reason).toMatch(/names no one/);
    expect(res.every((r) => r.similar)).toBe(true);
    // Named both sides, small and unlike: still two payments.
    expect(classifyDuplicates([{ date: '2026-07-28', amount: -4.08, description: 'GREENGROCER' }], [tx('tx_cafe2', '2026-07-29', -4.08, 'CORNER CAFE')])[0]!.status).toBe('new');
  });
});

describe('one payment from an app and an export, worded and timed differently', () => {
  // An app's screen recorded these; the bank's export lists them the same day with its own words,
  // a time a minute or more apart and a balance after each.
  const app = [
    tx('tx_rent', '2026-10-27', -812.34, 'To Example Lettings', { time: '01:06' }),
    tx('tx_interest', '2026-11-01', 31.27, 'Interest earned on Example Saver', { time: '01:27' }),
  ];

  it('is the same payment when it is the only one of that day and amount on each side, alike in words', () => {
    const res = classifyDuplicates(
      [
        { date: '2026-10-27', amount: -812.34, description: 'Example Lettings - REF123', time: '01:07', balanceAfter: 4000.12 },
        { date: '2026-11-01', amount: 31.27, description: 'Interest earned', time: '01:49', balanceAfter: 4031.39 },
      ],
      app,
    );
    expect(res.map((r) => [r.status, r.duplicateOf])).toEqual([
      ['duplicate', 'tx_rent'],
      ['duplicate', 'tx_interest'],
    ]);
  });

  it('is still yours to check when either side has two of that day and amount, or the words, pence or size differ', () => {
    const status = (c: Parameters<typeof classifyDuplicates>[0], stored = app) => classifyDuplicates(c, stored).map((r) => r.status);
    const rent = { date: '2026-10-27', amount: -812.34, description: 'Example Lettings - REF123' };
    // Two in the document, one recorded: which is which is yours to say.
    expect(status([rent, { ...rent, description: 'Example Lettings - REF124' }])).toEqual(['possible_duplicate', 'new']);
    // One in the document, two recorded.
    expect(status([rent], [...app, tx('tx_rent2', '2026-10-27', -812.34, 'To Example Lettings Ltd')])[0]).toBe('possible_duplicate');
    // Another day, unlike words, whole pounds or under £20: not by this rule.
    expect(status([{ ...rent, date: '2026-10-28' }])[0]).toBe('possible_duplicate');
    expect(status([{ ...rent, description: 'Corner Garage' }])[0]).toBe('possible_duplicate');
    expect(status([{ date: '2026-10-27', amount: -800, description: 'Example Lettings' }], [tx('tx_round', '2026-10-27', -800, 'To Example Lettings')])[0]).toBe('possible_duplicate');
    expect(status([{ date: '2026-10-27', amount: -12.34, description: 'Cafe at Example Ltd' }], [tx('tx_small', '2026-10-27', -12.34, 'Example Cafe')])[0]).toBe('possible_duplicate');
    // Balances after both that differ: two payments.
    expect(status([{ ...rent, balanceAfter: 1 }], [tx('tx_bal', '2026-10-27', -812.34, 'To Example Lettings', { balanceAfter: 2 })])[0]).toBe('new');
  });

  it('tells apart two timestamped payments on the same clock more than 3 hours apart while keeping timezone drift and cross-source clearing', () => {
    const bus = tx('tx_bus', '2026-10-09', -2.6, 'Example Bus Co', { time: '08:45' });
    // Another day with its own timestamp (> 3 hours apart) on the same clock (two app screenshots): a separate journey.
    expect(classifyDuplicates([{ date: '2026-10-12', amount: -2.6, description: 'Example Bus Co', time: '18:20' }], [bus], 3, { sameClock: true })[0]!.status).toBe('new');
    // Same day, morning vs evening (> 3 hours apart) on the same clock: two separate journeys.
    expect(classifyDuplicates([{ date: '2026-10-09', amount: -2.6, description: 'Example Bus Co', time: '17:30' }], [bus], 3, { sameClock: true })[0]!.status).toBe('new');
    // UTC vs BST across midnight (1 hour apart): still flagged to check.
    const late = tx('tx_late', '2026-07-01', -14.5, 'Example Cafe', { time: '23:45' });
    expect(classifyDuplicates([{ date: '2026-07-02', amount: -14.5, description: 'Example Cafe', time: '00:45' }], [late], 3, { sameClock: true })[0]!.status).toBe('possible_duplicate');
    // Different source clocks (e.g. CSV clearing timestamp vs app purchase timestamp): still flagged to check.
    expect(classifyDuplicates([{ date: '2026-10-12', amount: -2.6, description: 'Example Bus Co', time: '18:20' }], [bus])[0]!.status).toBe('possible_duplicate');
    // Undated statement posting 3 days after a timestamped app row: still flagged to check.
    expect(classifyDuplicates([{ date: '2026-10-12', amount: -2.6, description: 'Example Bus Co' }], [bus], 3, { sameClock: true })[0]!.status).toBe('possible_duplicate');
    // Posting timestamp with a separate made-on day (e.g. Revolut Completed Date vs Started Date): still matched.
    const rev = tx('tx_rev', '2026-10-11', -2.6, 'Example Bus Co', { time: '19:10', transactionDate: '2026-10-09' });
    expect(classifyDuplicates([{ date: '2026-10-09', amount: -2.6, description: 'Example Bus Co', time: '08:45' }], [rev], 3, { sameClock: true })[0]!.status).toBe('duplicate');
  });
});

describe('a card statement and an app, each dating and naming a payment its own way', () => {
  // The app listed these on the day the card was used, with the merchant's name; the statement
  // posts them on the day they were processed, gives the day they were made, and adds the town.
  const app = [
    tx('tx_shop', '2026-10-07', -127.44, 'EXAMPLE STORE*XY98ZT'),
    tx('tx_grocer', '2026-10-03', -13.26, "EXAMPLE GROCER'S TOWN"),
    tx('tx_adjust', '2026-06-12', -150, 'DEBIT ADJUSTMENT'),
    tx('tx_bonus', '2026-09-28', 5, 'EXAMPLE FOOD'),
  ];

  it('is the same payment on the day it was made, and when the statement adds words to the name', () => {
    const res = classifyDuplicates(
      [
        { date: '2026-10-08', transactionDate: '2026-10-07', amount: -127.44, description: 'EXAMPLE STORE*XY98ZT EXAMPLE.CO.UK' },
        { date: '2026-10-03', amount: -13.26, description: "EXAMPLE GROCER'S TOWN GOODS" },
        // Posted months after it was made: the same row by its made-on day.
        { date: '2026-09-30', transactionDate: '2026-06-12', amount: -150, description: 'DEBIT ADJUSTMENT' },
        { date: '2026-09-28', amount: 5, description: 'EXAMPLE FOOD ExampleFoodBenefit' },
      ],
      app,
    );
    expect(res.map((r) => [r.status, r.duplicateOf])).toEqual([
      ['duplicate', 'tx_shop'],
      ['duplicate', 'tx_grocer'],
      ['duplicate', 'tx_adjust'],
      ['duplicate', 'tx_bonus'],
    ]);
  });

  it('is still yours to check with two of that day and amount on either side, another name, or no made-on day', () => {
    const status = (c: Parameters<typeof classifyDuplicates>[0], stored = app) => classifyDuplicates(c, stored).map((r) => r.status);
    const grocer = { date: '2026-10-03', amount: -13.26, description: "EXAMPLE GROCER'S TOWN GOODS" };
    // Two in the document: which is which is yours to say.
    expect(status([grocer, { ...grocer, description: "EXAMPLE GROCER'S TOWN FOOD" }])).toEqual(['possible_duplicate', 'new']);
    // Two recorded that day.
    expect(status([grocer], [...app, tx('tx_grocer2', '2026-10-03', -13.26, "EXAMPLE GROCER'S")])[0]).toBe('possible_duplicate');
    // Words added in front, or another name: not by this rule.
    expect(status([{ ...grocer, description: "SUPERSTORE EXAMPLE GROCER'S TOWN" }])[0]).toBe('possible_duplicate');
    expect(status([{ ...grocer, description: 'CORNER CAFE' }])[0]).toBe('new');
    // No day it was made: months apart is another payment.
    expect(status([{ date: '2026-09-30', amount: -150, description: 'DEBIT ADJUSTMENT' }])[0]).toBe('new');
    // Balances after both that differ: two payments.
    expect(status([{ ...grocer, balanceAfter: 1 }], [tx('tx_bal', '2026-10-03', -13.26, "EXAMPLE GROCER'S TOWN", { balanceAfter: 2 })])[0]).toBe('new');
  });
});

describe('recorded twice', () => {
  const pdf = tx('tx_pdf', '2026-08-12', -45.67, 'To Credit Card', { balanceAfter: 954.33, transferGroup: 'tg_0000000000000001', source: { importId: 'imp_20260829_100000_pdf1' } });
  const csv = tx('tx_csv', '2026-08-12', -45.67, 'Transfer', { balanceAfter: 954.33, source: { importId: 'imp_20260830_100000_csv1' } });
  const row = (duplicateOf: string, status: 'duplicate' | 'possible_duplicate' = 'possible_duplicate') => ({ date: '2026-08-12', amount: -45.67, status, duplicateOf });

  it('a document showing a payment once offers the copy with nothing of yours on it', () => {
    const fileOf = (t: Transaction) => (t.id === 'tx_csv' ? 'export.csv' : 'statement.pdf');
    expect(storedTwice([row('tx_pdf')], [pdf, csv], { fileOf })).toEqual([{ transactionId: 'tx_csv', keepId: 'tx_pdf', accountId: 'current', date: '2026-08-12', amount: -45.67, description: 'Transfer', fromFile: 'export.csv', sameBalance: true, remove: true }]);
    // Matched to the clean copy, the linked copy still stays.
    expect(storedTwice([row('tx_csv')], [pdf, csv])).toEqual([expect.objectContaining({ transactionId: 'tx_csv', keepId: 'tx_pdf' })]);
  });

  it('without the same balance it is for you to judge; nothing when the document shows it as often, or both copies are yours', () => {
    const a = tx('tx_a', '2026-09-01', -3.5, 'COFFEE');
    const b = tx('tx_b', '2026-09-01', -3.5, 'COFFEE HOUSE', { source: { importId: 'imp_20260902_120000_bbbb' } });
    expect(storedTwice([{ date: '2026-09-01', amount: -3.5, status: 'duplicate', duplicateOf: 'tx_a' }], [a, b])).toEqual([expect.objectContaining({ transactionId: 'tx_b', keepId: 'tx_a', accountId: 'current', sameBalance: false, remove: false })]);
    // One document listed both: two coffees, whatever this one shows.
    expect(storedTwice([{ date: '2026-09-01', amount: -3.5, status: 'duplicate', duplicateOf: 'tx_a' }], [a, { ...b, source: a.source }])).toEqual([]);
    // Balances after them that differ: two coffees.
    expect(storedTwice([{ date: '2026-09-01', amount: -3.5, status: 'duplicate', duplicateOf: 'tx_a' }], [{ ...a, balanceAfter: 96.5 }, { ...b, balanceAfter: 93 }])).toEqual([]);
    // Two coffees on the document, two recorded.
    expect(storedTwice([{ date: '2026-09-01', amount: -3.5, status: 'duplicate', duplicateOf: 'tx_a' }, { date: '2026-09-01', amount: -3.5, status: 'new' }], [a, b])).toEqual([]);
    // A category you chose on one, a note on the other.
    expect(storedTwice([{ date: '2026-09-01', amount: -3.5, status: 'duplicate', duplicateOf: 'tx_a' }], [{ ...a, category: 'coffee', categorisedBy: 'user' }, { ...b, notes: 'with Sam' }])).toEqual([]);
  });

  it('a day the document does not show says nothing about how often it is recorded', () => {
    // A statement row made months before it was posted matches a record on a day the statement does not list.
    const adjust = tx('tx_adjust', '2026-06-12', -150, 'DEBIT ADJUSTMENT');
    const sub = tx('tx_sub', '2026-06-12', -150, 'EXAMPLE SUBSCRIPTION', { source: { importId: 'imp_20260902_120000_bbbb' } });
    const rows = [
      { date: '2026-09-30', amount: -150, status: 'duplicate' as const, duplicateOf: 'tx_adjust' },
      { date: '2026-10-20', amount: -9.99, status: 'new' as const },
    ];
    expect(storedTwice(rows, [adjust, sub])).toEqual([]);
    expect(storedTwice(rows, [adjust, sub], { statement: { from: '2026-09-25', to: '2026-10-24' } })).toEqual([]);
  });

  describe('a few days apart, found by a statement that accounts for its whole period', () => {
    // A screenshot dated a row by the heading above it, its own having scrolled out of view.
    const kept = tx('tx_kept', '2026-10-10', -6.35, 'EXAMPLE GROCER 0123');
    const copy = tx('tx_copy', '2026-10-14', -6.35, 'EXAMPLE GROCER 0123', { source: { importId: 'imp_20261015_120000_cccc' } });
    const rows = [
      { date: '2026-10-10', amount: -6.35, status: 'duplicate' as const, duplicateOf: 'tx_kept' },
      { date: '2026-10-20', amount: -20, status: 'new' as const },
    ];
    const statement = { from: '2026-09-25', to: '2026-10-24' };

    it('offers the unmatched copy, ticked', () => {
      expect(storedTwice(rows, [kept, copy], { statement })).toEqual([{ transactionId: 'tx_copy', keepId: 'tx_kept', accountId: 'current', date: '2026-10-14', amount: -6.35, description: 'EXAMPLE GROCER 0123', sameBalance: false, nearby: true, remove: true }]);
    });

    it('offers nothing without such a statement, or when anything says it may be another payment', () => {
      expect(storedTwice(rows, [kept, copy])).toEqual([]);
      // The statement shows it twice.
      expect(storedTwice([...rows, { date: '2026-10-14', amount: -6.35, status: 'new' as const }], [kept, copy], { statement })).toEqual([]);
      // Another name, more than a week apart, one import's both, or something of yours on it.
      expect(storedTwice(rows, [kept, { ...copy, description: 'CORNER CAFE' }], { statement })).toEqual([]);
      expect(storedTwice(rows, [kept, { ...copy, date: '2026-10-18' }], { statement })).toEqual([]);
      expect(storedTwice(rows, [kept, { ...copy, source: kept.source }], { statement })).toEqual([]);
      expect(storedTwice(rows, [kept, { ...copy, notes: 'a second shop' }], { statement })).toEqual([]);
      // Too near the end of the period to be sure the statement would show it.
      expect(storedTwice(rows, [kept, { ...copy, date: '2026-10-22' }], { statement: { from: '2026-09-25', to: '2026-10-24' } })).toEqual([]);
      // Balances after them that differ.
      expect(storedTwice(rows, [{ ...kept, balanceAfter: 10 }, { ...copy, balanceAfter: 20 }], { statement })).toEqual([]);
    });
  });
});

describe('an import that corrects the record', () => {
  const PDF = 'tx_00000000000000a1';
  const CSV = 'tx_00000000000000a2';
  let dir: string;
  let store: Store;
  let workFile: string;
  const record: ImportRecord = {
    id: 'imp_20260930_073000_0b01',
    status: 'review',
    createdAt: '2026-09-30T07:30:00+01:00',
    updatedAt: '2026-09-30T07:30:00+01:00',
    origin: 'upload',
    hintAccountId: 'current',
    document: { id: 'doc_00000000000000cd', sha256: 'cd'.repeat(32), fileName: 'IMG_0001.png', mediaType: 'image/png', size: 1 },
    extraction: { warnings: [] },
  };
  const screen = ExtractionSchema.parse({ documentType: 'transactions_screenshot', accounts: [{ accountName: 'Current', transactions: [{ date: '2026-08-12', description: "Sam's Account to Credit card", amount: -45.67 }] }] });
  const draftNow = () => buildDraft(screen, { store, document: record.document, hintAccountId: 'current', uploadedOn: '2026-09-30' });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-dedup-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([{ id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
    await store.addTransactions(
      [
        tx(PDF, '2026-08-12', -45.67, 'To Credit Card', { balanceAfter: 954.33, category: 'credit-card-payment', categorisedBy: 'transfer', source: { importId: 'imp_20260829_100000_0a01' } }),
        tx(CSV, '2026-08-12', -45.67, 'Transfer', { balanceAfter: 954.33, source: { importId: 'imp_20260830_100000_0c01' } }),
      ],
      'test: one payment recorded twice',
    );
    workFile = path.join(dir, 'IMG_0001.png');
    await writeFile(workFile, 'x');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('takes the second copy away on commit, and says so on the import', async () => {
    const draft = draftNow();
    expect(draft.sections[0]!.transactions[0]).toMatchObject({ status: 'possible_duplicate', duplicateOf: PDF, include: false });
    expect(draft.sections[0]!.extraCopies).toEqual([expect.objectContaining({ transactionId: CSV, keepId: PDF, sameBalance: true, remove: true })]);
    const done = await commitDraft(store, { record, draft, workFile });
    expect(store.transactions('current').map((t) => t.id)).toEqual([PDF]);
    expect(done.result).toMatchObject({ transactionsAdded: 0, transactionsRemoved: [{ id: CSV, date: '2026-08-12', amount: -45.67, description: 'Transfer', importId: 'imp_20260830_100000_0c01' }] });
  });

  it('keeps it when it is unticked, when you have since changed it, or when you count the row as another payment', async () => {
    const unticked = draftNow();
    unticked.sections[0]!.extraCopies![0]!.remove = false;
    await commitDraft(store, { record, draft: unticked, workFile });
    expect(store.transactions('current')).toHaveLength(2);

    const counted = draftNow();
    counted.sections[0]!.transactions[0]!.include = true;
    await commitDraft(store, { record: { ...record, id: 'imp_20260930_073000_0b02' }, draft: counted, workFile });
    expect(store.transactions('current').filter((t) => t.date === '2026-08-12' && t.description !== "Sam's Account to Credit card")).toHaveLength(2);

    const draft = draftNow();
    await store.updateTransactions([{ id: CSV, patch: { notes: 'the card payment' } }], 'test: a note');
    await commitDraft(store, { record: { ...record, id: 'imp_20260930_073000_0b03' }, draft, workFile });
    expect(store.transaction(CSV)).toBeDefined();
  });

  it('a close match fills in what the record lacks by itself; one described differently waits for you', async () => {
    await store.addTransactions(
      [
        tx('tx_00000000000000a4', '2026-07-06', -9.5, 'EXAMPLE SPORT PURCHASE', { source: { importId: 'imp_20260829_100000_0a01' } }),
        tx('tx_00000000000000a5', '2026-07-27', 653.27, 'From A N Other Repayment', { source: { importId: 'imp_20260829_100000_0a01' } }),
      ],
      'test: two payments a statement recorded',
    );
    const app = ExtractionSchema.parse({
      documentType: 'transactions_screenshot',
      accounts: [
        {
          accountName: 'Current',
          transactions: [
            { date: '2026-07-03', description: 'EXAMPLE SPORT', amount: -9.5, time: '19:37', type: 'Purchase' },
            { date: '2026-07-27', description: "A N Other's Account to Credit card", amount: 653.27, time: '12:23' },
          ],
        },
      ],
    });
    const [sport, repay] = buildDraft(app, { store, document: record.document, hintAccountId: 'current', uploadedOn: '2026-09-30' }).sections[0]!.transactions;
    // Made on the 3rd, posted on the 6th: when it was made, ticked to fill in.
    expect(sport).toMatchObject({ status: 'possible_duplicate', duplicateOf: 'tx_00000000000000a4', include: false, adds: { include: true, fields: { transactionDate: '2026-07-03', transactionTime: '19:37' } } });
    // The same money, worded differently: yours to look at.
    expect(repay).toMatchObject({ status: 'possible_duplicate', duplicateOf: 'tx_00000000000000a5', adds: { include: false } });
  });

  it('a cancelled row is shown, not recorded; a row that names no one takes the app’s name, and its category', async () => {
    const UNNAMED = 'tx_00000000000000a3';
    await store.addTransactions([tx(UNNAMED, '2026-07-29', -4.08, 'Outgoing transaction', { source: { importId: 'imp_20260829_100000_0a01' } })], 'test: a payment a statement names no one for');
    const app = ExtractionSchema.parse({
      documentType: 'transactions_screenshot',
      accounts: [
        {
          accountName: 'Current',
          transactions: [
            { date: '2026-07-24', description: 'EXAMPLE BUSES', amount: -0.1, uncertain: 'Marked Cancelled with the amount struck through' },
            { date: '2026-07-28', description: 'ALDI', amount: -4.08, time: '11:55', type: 'Purchase' },
          ],
        },
      ],
    });
    const draft = buildDraft(app, { store, document: record.document, hintAccountId: 'current', uploadedOn: '2026-09-30' });
    const [gone, named] = draft.sections[0]!.transactions;
    expect(gone).toMatchObject({ status: 'new', include: false });
    expect(named).toMatchObject({ status: 'possible_duplicate', duplicateOf: UNNAMED, include: false, adds: { include: true, category: { to: 'groceries' } } });
    await commitDraft(store, { record: { ...record, id: 'imp_20260930_073000_0b05' }, draft, workFile });
    expect(store.transactions('current').filter((t) => t.date < '2026-08-01').map((t) => t.id)).toEqual([UNNAMED]);
    expect(store.transaction(UNNAMED)).toMatchObject({ description: 'Outgoing transaction', category: 'groceries', categorisedBy: 'builtin' });
    expect(store.transaction(UNNAMED)?.seenIn?.[0]?.said?.description).toBe('ALDI');
  });
});
