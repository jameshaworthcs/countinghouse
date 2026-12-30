import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { cashflow } from '../src/server/analytics/cashflow';
import { detectRecurring } from '../src/server/analytics/recurring';
import { categoriseInvestmentRows, enrich } from '../src/server/enrich';
import { transactionId } from '../src/server/ids';
import { classifyDuplicates } from '../src/server/ingest/dedup';
import { matchAccount } from '../src/server/ingest/match';
import { Store } from '../src/server/store';
import { CategoryIndex, defaultCategories } from '../src/shared/categories';
import { addDays } from '../src/shared/dates';
import { Categoriser } from '../src/shared/categorise';
import { cleanPayee, matchMerchant } from '../src/shared/merchants';
import type { Account, Figure, Rule, Transaction } from '../src/shared/schema';

const stamp = '2026-09-01T00:00:00+01:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({
  id,
  name: id,
  type,
  currency: 'GBP',
  status: 'open',
  aliases: [],
  includeInNetWorth: true,
  createdAt: stamp,
  updatedAt: stamp,
  ...extra,
});
let seq = 0;
const tx = (accountId: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({
  id: transactionId(accountId, date, amount, description, seq++),
  accountId,
  date,
  amount,
  currency: 'GBP',
  description,
  source: {},
  ...extra,
});

describe('merchants and categorisation', () => {
  it('recognises UK merchants, direction-aware', () => {
    expect(matchMerchant('CARD PAYMENT TO TESCO STORES 2231 ON 12/09', -12)).toMatchObject({ payee: 'Tesco', category: 'groceries' });
    expect(matchMerchant('TESCO PFS 1234', -40)).toMatchObject({ category: 'fuel' });
    expect(matchMerchant('HMRC SELF ASSESSMENT', -500)).toMatchObject({ category: 'tax' });
    expect(matchMerchant('HMRC', 120)).toMatchObject({ category: 'tax-refund' });
    expect(matchMerchant('UBER *EATS', -20)).toMatchObject({ category: 'takeaway' });
    expect(matchMerchant('UBER *TRIP', -9)).toMatchObject({ category: 'taxis' });
    expect(matchMerchant('BOOKING.COM HOTEL', -200)).toMatchObject({ category: 'accommodation' });
    expect(matchMerchant('CAFÉ DE FLORE', -10)).toBeUndefined();
    expect(matchMerchant('LEON SMITH', -10)?.category).toBe('eating-out'); // known limitation: first names collide
  });

  it('knows a brand however a card spaces it, and Kraken by its company', () => {
    expect(matchMerchant('SPORTSDIRECT 164 01234567890', -48.99)).toMatchObject({ category: 'clothing' });
    // One name for a service however its card line reads.
    expect(matchMerchant('ANTHROPIC* CLAUDE SUB   SAN FRANCISCO', -18)).toMatchObject({ payee: 'Claude', category: 'software' });
    expect(matchMerchant('CLAUDE.AI SUBSCRIPTION  SAN FRANCISCO', -18)).toMatchObject({ payee: 'Claude' });
    expect(matchMerchant('AWS EMEA                AWS.AMAZON.CO', -3)).toMatchObject({ payee: 'AWS', category: 'software' });
    expect(matchMerchant('Lasiguanas York', -30.74)).toMatchObject({ category: 'eating-out' });
    expect(matchMerchant('FASTER PAYMENT TO PAYWARD SERVICES LTD', -100)).toMatchObject({ payee: 'Kraken', category: 'investment-transfer' });
  });

  it('cleans payees', () => {
    expect(cleanPayee('CARD PAYMENT TO SQ *THE COFFEE ROOM ON 12/09 LONDON GB')).toBe('The Coffee Room');
    expect(cleanPayee('DIRECT DEBIT PAYMENT TO BRITISH GAS REF 1234567')).toBe('British Gas');
    expect(cleanPayee('TFL TRAVEL CH')).toBe('TFL Travel Ch');
    expect(cleanPayee('ACME LTD')).toBe('Acme Ltd');
  });

  it('applies precedence: rule > own transfer > wrapper flows > merchant > bank > ai', () => {
    const accounts = [
      acct('monzo', 'current', { institutionId: 'monzo' }),
      acct('vanguard-isa', 'stocks_isa', { institutionId: 'vanguard' }),
      acct('amex', 'credit_card', { institutionId: 'amex' }),
      acct('sipp', 'sipp', { institutionId: 'aj-bell' }),
    ];
    const rules: Rule[] = [
      {
        id: 'rule_a',
        enabled: true,
        priority: 10,
        match: { field: 'description', op: 'contains', value: 'tesco', caseSensitive: false },
        set: { category: 'home-garden', payee: 'Tesco (house)' },
        createdAt: stamp,
        updatedAt: stamp,
      },
    ];
    const c = new Categoriser(rules, new CategoryIndex(defaultCategories()), accounts, []);
    expect(c.categorise({ accountId: 'monzo', description: 'TESCO STORES', amount: -5 })).toMatchObject({ category: 'home-garden', categorisedBy: 'rule', ruleId: 'rule_a' });
    expect(c.categorise({ accountId: 'monzo', description: 'VANGUARD INVESTOR', amount: -500 })).toMatchObject({ category: 'investment-transfer', counterpartyAccountId: 'vanguard-isa' });
    expect(c.categorise({ accountId: 'monzo', description: 'AMERICAN EXPRESS', amount: -300 })).toMatchObject({ category: 'credit-card-payment', counterpartyAccountId: 'amex' });
    // Chase's words for paying its card: the statement and app, and the export.
    expect(c.categorise({ accountId: 'monzo', description: 'To Credit Card', amount: -112.5 }).category).toBe('credit-card-payment');
    expect(c.categorise({ accountId: 'monzo', description: "Sam's Account to Credit card", amount: -112.5 }).category).toBe('credit-card-payment');
    expect(c.categorise({ accountId: 'monzo', description: 'To Revolving Line Account', amount: -112.5 }).category).toBe('credit-card-payment');
    expect(c.categorise({ accountId: 'sipp', description: 'Tax relief received', amount: 200 })).toMatchObject({ category: 'tax-relief' });
    expect(c.categorise({ accountId: 'vanguard-isa', description: 'Vanguard LifeStrategy 80% purchase', amount: -500 })).toMatchObject({ category: 'trade' });
    expect(c.categorise({ accountId: 'monzo', description: 'ACME LTD SALARY', amount: 2000, payee: 'ACME LTD' })).toMatchObject({ category: 'salary', payee: 'ACME LTD' });
    expect(c.categorise({ accountId: 'monzo', description: 'MYSTERY', amount: -5, bankCategory: 'groceries' })).toMatchObject({ category: 'groceries', categorisedBy: 'bank' });
    expect(c.categorise({ accountId: 'monzo', description: 'MYSTERY', amount: -5, aiCategory: 'pets' })).toMatchObject({ category: 'pets', categorisedBy: 'ai' });
    expect(c.categorise({ accountId: 'monzo', description: 'MYSTERY', amount: -5, aiCategory: 'not-a-category' }).category).toBeUndefined();
  });

  it('reads interactive investor’s wording: a settlement date is a trade, "Div" a dividend, each named after the investment', () => {
    const c = new Categoriser([], new CategoryIndex(defaultCategories()), [acct('current', 'current'), acct('ii-isa', 'stocks_isa', { institutionId: 'interactive-investor' })], []);
    const isa = (description: string, amount: number, extra: { payee?: string } = {}) => c.categorise({ accountId: 'ii-isa', description, amount, ...extra });
    expect(isa('12 VANGUARD FTSE GLOB  Del   105.20 S Date 03/02/25', -1262.4)).toMatchObject({ category: 'trade', payee: 'VANGUARD FTSE GLOB', categorisedBy: 'builtin' });
    expect(isa('3.5 LIFESTRATEGY 60  Del   250.00 S Date 3/2/2025', -875)).toMatchObject({ category: 'trade', payee: 'LIFESTRATEGY 60' });
    // Selling an income fund is a trade, not investment income.
    expect(isa('40 ABC EQUITY INCOME  Rec   2.50 S Date 04/03/25', 100)).toMatchObject({ category: 'trade', payee: 'ABC EQUITY INCOME' });
    expect(isa('Div 250   VANGUARD FUNDS PLC   FTSE ALL WLD UCITS ETF', 45.5)).toMatchObject({ category: 'investment-income', payee: 'VANGUARD FUNDS PLC FTSE ALL WLD UCITS ETF' });
    expect(isa('Div 250   VANGUARD FUNDS PLC', 45.5, { payee: 'Vanguard' }).payee).toBe('Vanguard');
    // An employer's payments into a pension, regular ("(E)") or one-off: no tax relief follows them.
    const sipp = new Categoriser([], new CategoryIndex(defaultCategories()), [acct('ii-sipp', 'sipp', { institutionId: 'interactive-investor' })], []);
    expect(sipp.categorise({ accountId: 'ii-sipp', description: 'Reg Contribution (E)', amount: 250 }).category).toBe('employer-contribution');
    expect(sipp.categorise({ accountId: 'ii-sipp', description: 'Employer Bank Credit Contribution', amount: 1000 }).category).toBe('employer-contribution');
    expect(sipp.categorise({ accountId: 'ii-sipp', description: 'Reg Contribution', amount: 250 }).category).toBe('contribution');
    // The rest of ii's wording as before.
    expect(isa('GROSS INTEREST', 0.8)).toMatchObject({ category: 'investment-income', payee: 'Gross Interest' });
    expect(isa('Monthly Subscription', 500).category).toBe('contribution');
    expect(isa('DIVERSIFIED GROWTH FUND', 10).category).toBeUndefined();
    // A platform's reward is growth, not a contribution; a deposit is still a contribution.
    expect(c.categorise({ accountId: 'ii-isa', description: 'Deposit · Free Shares Promotion', type: 'Deposit', amount: 20 }).category).toBe('investment-income');
    expect(isa('Deposit · Referral bonus', 10).category).toBe('investment-income');
    expect(isa('Deposit · Transaction ID: abc-123', 100).category).toBe('contribution');
    // Outside an investment account neither wording means anything.
    expect(c.categorise({ accountId: 'current', description: 'Div 250 VANGUARD FUNDS PLC', amount: 45.5 }).category).not.toBe('investment-income');
  });
});

describe('duplicate detection', () => {
  const existing = [
    tx('a', '2026-09-01', -3, 'PRET A MANGER'),
    tx('a', '2026-09-01', -3, 'PRET A MANGER'),
    tx('a', '2026-09-02', -20, 'AMAZON MKTPLACE PMTS', { sourceId: 'X1' }),
    tx('a', '2026-09-05', -45.5, 'TESCO STORES 3297 LONDON'),
  ];

  it('matches exact rows as a multiset', () => {
    const res = classifyDuplicates(
      [
        { date: '2026-09-01', amount: -3, description: 'PRET A MANGER' },
        { date: '2026-09-01', amount: -3, description: 'PRET A MANGER' },
        { date: '2026-09-01', amount: -3, description: 'PRET A MANGER' },
      ],
      existing,
    );
    expect(res.map((r) => r.status)).toEqual(['duplicate', 'duplicate', 'new']);
  });

  it('uses bank ids and fuzzy matching', () => {
    const res = classifyDuplicates(
      [
        { date: '2026-09-03', amount: -20, description: 'Amazon', sourceId: 'X1' },
        { date: '2026-09-06', amount: -45.5, description: 'Tesco Stores' },
        { date: '2026-09-06', amount: -45.5, description: 'Sainsburys' },
      ],
      existing,
    );
    expect(res.map((r) => r.status)).toEqual(['duplicate', 'possible_duplicate', 'new']);
  });

  it('never merges rows with different bank ids', () => {
    const res = classifyDuplicates([{ date: '2026-09-02', amount: -20, description: 'AMAZON MKTPLACE PMTS', sourceId: 'X2' }], existing);
    expect(res[0]!.status).toBe('new');
  });

  describe('a payment and its refund under one bank id', () => {
    const paid = tx('a', '2026-09-02', -20, 'EXAMPLE SHOP', { sourceId: 'CARD-1' });
    const refunded = tx('a', '2026-09-09', 20, 'EXAMPLE SHOP', { sourceId: 'CARD-1' });
    const rowOf = (t: typeof paid) => ({ date: t.date, amount: t.amount, description: t.description, sourceId: t.sourceId });

    it('a refund in a later file is new, not a copy of the payment', () => {
      expect(classifyDuplicates([rowOf(refunded)], [paid])).toEqual([{ status: 'new' }]);
      expect(classifyDuplicates([rowOf(paid)], [refunded])).toEqual([{ status: 'new' }]);
      expect(classifyDuplicates([rowOf(paid), rowOf(refunded)], [paid])).toMatchObject([{ status: 'duplicate', duplicateOf: paid.id }, { status: 'new' }]);
    });

    it.each([['oldest first', [paid, refunded]], ['newest first', [refunded, paid]]])('read again, each is matched to its own, %s', (_, rows) => {
      for (const stored of [[paid, refunded], [refunded, paid]]) expect(classifyDuplicates(rows.map(rowOf), stored)).toMatchObject(rows.map((t) => ({ status: 'duplicate', duplicateOf: t.id })));
    });

    it('two refunds of one payment are each matched by their amount', () => {
      const parts = [tx('a', '2026-09-09', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1' }), tx('a', '2026-09-12', 15, 'EXAMPLE SHOP', { sourceId: 'CARD-1' })];
      expect(classifyDuplicates([parts[1]!, paid, parts[0]!].map(rowOf), [paid, ...parts])).toMatchObject([parts[1]!, paid, parts[0]!].map((t) => ({ status: 'duplicate', duplicateOf: t.id })));
    });

    // Posted in the other order from the days they were made, as an app lists them.
    const early = tx('a', '2026-09-12', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', transactionDate: '2026-09-08' });
    const late = tx('a', '2026-09-11', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', transactionDate: '2026-09-10' });
    it.each([['oldest first', [early, late]], ['newest first', [late, early]]])('two equal refunds are each matched by the day they were made, %s', (_, rows) => {
      const made = rows.map((t) => ({ ...rowOf(t), date: t.transactionDate! }));
      for (const stored of [[early, late], [late, early]]) expect(classifyDuplicates(made, [paid, ...stored])).toMatchObject(rows.map((t) => ({ status: 'duplicate', duplicateOf: t.id })));
      // The other way about: a file gives both days, and what is recorded has the day it was made.
      const recorded = rows.map((t) => ({ ...t, date: t.transactionDate!, transactionDate: undefined }));
      const posted = [early, late].map((t) => ({ ...rowOf(t), transactionDate: t.transactionDate }));
      expect(classifyDuplicates(posted, [paid, ...recorded])).toMatchObject([early, late].map((t) => ({ status: 'duplicate', duplicateOf: t.id })));
    });

    // Posted in the order they were made, one on the day the next was made: a list by the day each was made
    // has a row dated as the other was posted.
    const first = tx('a', '2026-09-10', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', transactionDate: '2026-09-08' });
    const second = tx('a', '2026-09-12', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', transactionDate: '2026-09-10' });
    const third = tx('a', '2026-09-14', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', transactionDate: '2026-09-12' });
    it.each([['oldest first', [first, second]], ['newest first', [second, first]], ['three in a row', [second, third, first]]])('one made on the day an equal one was posted keeps to its own, %s', (_, rows) => {
      const made = rows.map((t) => ({ ...rowOf(t), date: t.transactionDate! }));
      for (const stored of [rows, rows.toReversed()]) expect(classifyDuplicates(made, [paid, ...stored])).toMatchObject(rows.map((t) => ({ status: 'duplicate', duplicateOf: t.id })));
    });

    it.each([
      ['the day each was made', { transactionDate: '2026-09-08' }, { transactionDate: '2026-09-10' }],
      ['its time', { time: '09:15' }, { time: '17:40:12' }],
      ['the balance after it', { balanceAfter: 105 }, { balanceAfter: 110 }],
      ['its reference', { reference: 'REF-A' }, { reference: 'REF-B' }],
    ])('two posted on one day are told apart by %s', (_, a, b) => {
      const rows = [tx('a', '2026-09-12', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', ...a }), tx('a', '2026-09-12', 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', ...b })];
      const listed = rows.map((t, i) => ({ ...rowOf(t), ...[a, b][i] }));
      for (const order of [[0, 1], [1, 0]]) for (const stored of [rows, rows.toReversed()]) expect(classifyDuplicates(order.map((i) => listed[i]!), stored)).toMatchObject(order.map((i) => ({ status: 'duplicate', duplicateOf: rows[i]!.id })));
      // One of them alone finds its own too.
      for (const i of [0, 1]) expect(classifyDuplicates([listed[i]!], rows)).toMatchObject([{ status: 'duplicate', duplicateOf: rows[i]!.id }]);
    });

    it('any number made on different days each keep to their own, in any order', () => {
      const day = (d: number) => addDays('2026-09-01', d);
      const refunds = fc.uniqueArray(fc.record({ made: fc.nat(20), wait: fc.nat(8) }), { selector: (r) => r.made, minLength: 1, maxLength: 7 });
      fc.assert(
        fc.property(
          refunds.chain((list) => fc.tuple(fc.shuffledSubarray(list, { minLength: list.length }), fc.shuffledSubarray(list, { minLength: list.length }))),
          ([listed, recorded]) => {
            const stored = new Map(recorded.map((r) => [r.made, tx('a', day(r.made + r.wait), 5, 'EXAMPLE SHOP', { sourceId: 'CARD-1', ...(r.wait ? { transactionDate: day(r.made) } : {}) })]));
            const res = classifyDuplicates(listed.map((r) => ({ date: day(r.made), amount: 5, description: 'EXAMPLE SHOP', sourceId: 'CARD-1' })), [...stored.values()]);
            expect(res.map((r) => r.duplicateOf)).toEqual(listed.map((r) => stored.get(r.made)!.id));
          },
        ),
      );
    });

    it('one whose amount settled differently is still the same payment', () => {
      expect(classifyDuplicates([{ ...rowOf(paid), date: '2026-09-03', amount: -20.4 }], [refunded, paid])).toMatchObject([{ status: 'duplicate', duplicateOf: paid.id }]);
    });
  });

  describe('equal refunds with no bank id', () => {
    // Each made on the 8th, 10th and 12th, and posted two days later: on the day the next was made.
    const refund = (date: string, extra: Partial<Transaction> = {}, amount = 5) => tx('a', date, amount, 'EXAMPLE SHOP', extra);
    const first = refund('2026-09-10', { transactionDate: '2026-09-08' });
    const second = refund('2026-09-12', { transactionDate: '2026-09-10' });
    const third = refund('2026-09-14', { transactionDate: '2026-09-12' });
    const rowOf = ({ date, amount, description, transactionDate, time, balanceAfter, reference }: Transaction) => ({ date, amount, description, transactionDate, time, balanceAfter, reference });
    const madeOn = (t: Transaction) => ({ date: t.transactionDate!, amount: t.amount, description: t.description });
    const own = (rows: readonly Transaction[]) => rows.map((t) => ({ status: 'duplicate', duplicateOf: t.id }));

    it.each([['oldest first', [first, second]], ['newest first', [second, first]], ['three in a row', [second, third, first]]])('one made on the day an equal one was posted is not offered again, %s', (_, rows) => {
      for (const stored of [rows, rows.toReversed()]) {
        // Listed by the day each was made, by the day it was posted, and with both.
        expect(classifyDuplicates(rows.map(madeOn), stored)).toMatchObject(own(rows));
        expect(classifyDuplicates(rows.map((t) => ({ ...rowOf(t), transactionDate: undefined })), stored)).toMatchObject(own(rows));
        expect(classifyDuplicates(rows.map(rowOf), stored)).toMatchObject(own(rows));
        // With an id on one side only, there is none to match by.
        expect(classifyDuplicates(rows.map((t, i) => ({ ...madeOn(t), sourceId: `CARD-${i}` })), stored)).toMatchObject(own(rows));
      }
      // The other way about: what is recorded has only the day each was made.
      const recorded = rows.map((t) => ({ ...t, date: t.transactionDate!, transactionDate: undefined }));
      expect(classifyDuplicates(rows.map(rowOf), recorded.toReversed())).toMatchObject(own(rows));
    });

    it('any number made on different days each keep to their own, in any order', () => {
      const day = (d: number) => addDays('2026-09-01', d);
      const refunds = fc.uniqueArray(fc.record({ made: fc.nat(20), wait: fc.nat(8) }), { selector: (r) => r.made, minLength: 1, maxLength: 7 });
      fc.assert(
        fc.property(
          refunds.chain((list) => fc.tuple(fc.shuffledSubarray(list, { minLength: list.length }), fc.shuffledSubarray(list, { minLength: list.length }))),
          ([listed, recorded]) => {
            const stored = new Map(recorded.map((r) => [r.made, refund(day(r.made + r.wait), r.wait ? { transactionDate: day(r.made) } : {})]));
            const res = classifyDuplicates(listed.map((r) => ({ date: day(r.made), amount: 5, description: 'EXAMPLE SHOP' })), [...stored.values()]);
            expect(res).toMatchObject(own(listed.map((r) => stored.get(r.made)!)));
          },
        ),
      );
    });

    it.each([
      ['time', { time: '09:15' }, { time: '17:40:12' }],
      ['balance after', { balanceAfter: 105 }, { balanceAfter: 110 }],
      ['reference', { reference: 'REF-A' }, { reference: 'REF-B' }],
    ])('two on one day are told apart by %s', (_, a, b) => {
      const rows = [refund('2026-09-12', a), refund('2026-09-12', b)];
      for (const listed of [rows, rows.toReversed(), [rows[1]!]]) for (const stored of [rows, rows.toReversed()]) expect(classifyDuplicates(listed.map(rowOf), stored)).toMatchObject(own(listed));
    });

    it('one more than is recorded is still offered', () => {
      const more = classifyDuplicates([first, second, first].map(madeOn), [first, second]);
      expect(more.filter((r) => r.status === 'duplicate').map((r) => r.duplicateOf).sort()).toEqual([first.id, second.id].sort());
      expect(more.filter((r) => r.status === 'new')).toHaveLength(1);
      // A row that gives both days as recorded is that refund, so an earlier one is not taken for it.
      const earlier = { ...rowOf(first), date: '2026-09-08', transactionDate: '2026-09-06' };
      for (const listed of [[earlier, rowOf(first)], [rowOf(first), earlier]]) {
        const res = classifyDuplicates(listed, [first, second]);
        expect(res[listed.indexOf(earlier)]!.status).not.toBe('duplicate');
        expect(res[1 - listed.indexOf(earlier)]).toMatchObject({ status: 'duplicate', duplicateOf: first.id });
      }
    });

    it('other balances after them, other words or another amount are not matched', () => {
      const stored = refund('2026-09-10', { transactionDate: '2026-09-08', balanceAfter: 105 });
      expect(classifyDuplicates([{ ...madeOn(stored), balanceAfter: 250 }], [stored])).toEqual([{ status: 'new' }]);
      expect(classifyDuplicates([{ ...madeOn(stored), description: 'ANOTHER CAFE' }], [stored])).toEqual([{ status: 'new' }]);
      expect(classifyDuplicates([{ ...madeOn(stored), amount: 6 }], [stored])).toEqual([{ status: 'new' }]);
    });

    describe('with another balance after it, one posted on the day of a recorded one is new', () => {
      const a = { ...first, balanceAfter: 105 };
      const b = { ...second, balanceAfter: 110 };
      const again = { ...madeOn(b), balanceAfter: 110 };
      const another = { ...madeOn(b), balanceAfter: 115 };
      const isB = { status: 'duplicate', duplicateOf: b.id };

      it.each([
        ['after the recorded one', [again, another], [isB, { status: 'new' }]],
        ['before the recorded one', [another, again], [{ status: 'new' }, isB]],
        ['on its own', [another], [{ status: 'new' }]],
      ])('%s', (_, listed, expected) => {
        for (const stored of [[a, b], [b, a]]) expect(classifyDuplicates(listed, stored)).toMatchObject(expected);
      });

      it('with both days given, or a date printed in its description', () => {
        expect(classifyDuplicates([{ ...rowOf(a), balanceAfter: 115 }], [a, b])).toEqual([{ status: 'new' }]);
        const sold = tx('a', '2026-09-10', 5, 'Example Fund S Date 08/09/26', { balanceAfter: 105 });
        expect(classifyDuplicates([{ ...rowOf(sold), balanceAfter: 115 }], [sold])).toEqual([{ status: 'new' }]);
        // Posted on another day, the balance after it is that day's: the printed date still says it is one sale.
        expect(classifyDuplicates([{ ...rowOf(sold), date: '2026-09-12', balanceAfter: 115 }], [sold])).toMatchObject(own([sold]));
      });

      it('not where the balance is the same but for its sign, or only one side gives it', () => {
        for (const balanceAfter of [-105, undefined]) expect(classifyDuplicates([{ ...rowOf(a), balanceAfter }], [a])).toMatchObject(own([a]));
      });

      it('a payment out posted on that day is matched whatever its balance, as before', () => {
        const paid = refund('2026-09-10', { balanceAfter: 105 }, -5);
        expect(classifyDuplicates([{ ...rowOf(paid), balanceAfter: 115 }], [paid])).toMatchObject(own([paid]));
      });
    });

    describe('references', () => {
      const a = { ...first, reference: 'REF-A' };
      const b = { ...second, reference: 'REF-B' };

      it('one that gives the reference of a recorded one is that one, so another is not hidden', () => {
        // Dated as the first was posted; the other was made on the day the first was.
        const again = { date: '2026-09-10', amount: 5, description: 'EXAMPLE SHOP', reference: 'ref-a ' };
        const another = { ...again, date: '2026-09-08', reference: 'REF-N' };
        for (const stored of [[a, b], [b, a]])
          for (const listed of [[again, another], [another, again]]) {
            const res = classifyDuplicates(listed, stored);
            expect(res[listed.indexOf(again)]).toMatchObject({ status: 'duplicate', duplicateOf: a.id });
            // Left for you to decide, as the second is two days from it.
            expect(res[listed.indexOf(another)]).toMatchObject({ status: 'possible_duplicate', duplicateOf: b.id });
          }
      });

      it('sources that print different references for one refund still match', () => {
        for (const stored of [[a, b], [b, a]]) expect(classifyDuplicates([a, b].map((t, i) => ({ ...madeOn(t), reference: `00${i}` })), stored)).toMatchObject(own([a, b]));
      });

      it('one reference on every refund says nothing', () => {
        // Only the first has it on record.
        const one = { ...first, reference: 'REFUND' };
        for (const stored of [[one, second], [second, one]])
          for (const rows of [[one, second], [second, one]]) expect(classifyDuplicates(rows.map((t) => ({ ...madeOn(t), reference: 'REFUND' })), stored)).toMatchObject(own(rows));
      });
    });

    it('equal payments out are matched in turn, as before', () => {
      const paid = [refund('2026-09-10', { transactionDate: '2026-09-08' }, -5), refund('2026-09-12', { transactionDate: '2026-09-10' }, -5)];
      // The one listed for the 10th is taken as posted then, and the other is left to check.
      expect(classifyDuplicates(paid.map(madeOn), paid)).toMatchObject([
        { status: 'possible_duplicate', duplicateOf: paid[1]!.id },
        { status: 'duplicate', duplicateOf: paid[0]!.id, reason: 'Same date, amount and description' },
      ]);
      // A payment is never matched to its refund.
      expect(classifyDuplicates([rowOf(paid[0]!)], [first])).toEqual([{ status: 'new' }]);
    });
  });

  it('a letter confirming a deposit made in two payments is the same money', () => {
    const saved = [tx('s', '2024-02-02', 400, 'Faster Payment Posted: 01/02/2024'), tx('s', '2024-02-02', 10100.5, 'Faster Payment'), tx('s', '2024-02-08', 250, 'Faster Payment')];
    const letter = [{ date: '2024-02-01', amount: 10500.5, description: 'Confirmation of deposit to your savings account' }];
    const [res] = classifyDuplicates(letter, saved, 3, { sums: true });
    expect(res).toMatchObject({ status: 'possible_duplicate', duplicateOf: saved[0]!.id, reason: 'The same money as 2 payments recorded within a few days: £400.00 + £10,100.50' });
    // A statement lists each payment, so its rows are never sums of others.
    expect(classifyDuplicates(letter, saved)[0]!.status).toBe('new');
    // Nor do rows a week away, or the other way, add up to it.
    expect(classifyDuplicates([{ date: '2024-02-12', amount: 10500.5, description: 'Deposit' }], saved, 3, { sums: true })[0]!.status).toBe('new');
    expect(classifyDuplicates([{ date: '2024-02-01', amount: -10500.5, description: 'Withdrawal' }], saved, 3, { sums: true })[0]!.status).toBe('new');
  });
});

describe('account matching', () => {
  const accounts = [acct('monzo-current', 'current', { institutionId: 'monzo', last4: '1234' }), acct('vanguard-isa', 'stocks_isa', { institutionId: 'vanguard' })];
  it('matches on institution, type and last 4 digits', () => {
    expect(matchAccount({ institutionName: 'Monzo Bank', accountType: 'current', last4: '1234' }, accounts, []).accountId).toBe('monzo-current');
    expect(matchAccount({ institutionName: 'Vanguard', accountType: 'stocks_isa' }, accounts, []).accountId).toBe('vanguard-isa');
    expect(matchAccount({ institutionName: 'Monzo', accountType: 'current', last4: '9999' }, accounts, []).accountId).toBeUndefined();
    expect(matchAccount({}, accounts, [], 'vanguard-isa').accountId).toBe('vanguard-isa');
  });

  it('counts being your only account of a type as evidence, never as enough on its own', () => {
    const mine = [...accounts, acct('lisa', 'lisa', { institutionId: 'moneybox' }), acct('saver-a', 'savings', { last4: '7733' }), acct('saver-b', 'savings')];
    // An app screenshot that names no provider: the type and product name point at your only LISA.
    expect(matchAccount({ accountType: 'lisa', accountName: 'Lifetime ISA' }, [...mine.slice(0, 2), { ...mine[2]!, name: 'Moneybox Lifetime ISA' }], []).accountId).toBe('lisa');
    // The type alone is only a suggestion to confirm.
    const typeOnly = matchAccount({ accountType: 'lisa' }, mine, []);
    expect(typeOnly.score).toBeLessThan(50);
    // With two accounts of the type, no bonus; a different number rules an account out.
    expect(matchAccount({ accountType: 'savings', last4: '3310' }, mine, []).accountId).toBeUndefined();
  });

  it('a closed account still takes its old statements, but an open one wins a tie', () => {
    const closed = acct('old-lloyds', 'current', { institutionId: 'lloyds', last4: '2201', status: 'closed', closedOn: '2026-03-03' });
    const open = acct('lloyds', 'current', { institutionId: 'lloyds' });
    expect(matchAccount({ institutionName: 'Lloyds Bank', accountType: 'current', last4: '2201' }, [open, closed], []).accountId).toBe('old-lloyds');
    expect(matchAccount({ institutionName: 'Lloyds Bank', accountType: 'current' }, [open, { ...closed, last4: undefined }] as Account[], []).accountId).toBe('lloyds');
  });

  it('another product at the same provider is not enough: a named product must share a word', () => {
    const bond = acct('bond', 'savings', { name: 'Fixed Rate Bond 2 Year', institutionId: 'lloyds' });
    const saver = acct('saver', 'savings', { name: 'Everyday Saver', institutionId: 'monzo' });
    const letter = { institutionName: 'Lloyds Bank', accountType: 'savings' as const, accountName: 'Easy Access Issue 7' };
    // Open, your only saver at the provider: still a suggestion to confirm, not a match.
    expect(matchAccount(letter, [bond], []).score).toBeLessThan(50);
    // Closed, it does not borrow "your only saver" from the open one.
    const closed = matchAccount(letter, [{ ...bond, status: 'closed', closedOn: '2026-02-28' }, saver], []);
    expect(closed.score).toBeLessThan(50);
    expect(closed.reason).not.toMatch(/your only/);
    // The bond's own letter still matches it.
    expect(matchAccount({ ...letter, accountName: '2 Year Fixed Rate Bond' }, [bond, saver], []).accountId).toBe('bond');
  });
});

describe('store, balances and analytics', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-test-'));
    store = await Store.open(dir);
    await store.setAccounts([acct('current', 'current', { institutionId: 'monzo' }), acct('isa', 'stocks_isa'), acct('savings', 'savings', { institutionId: 'marcus' })]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('rolls ledger balances forwards and backwards from anchors', async () => {
    await store.addTransactions(
      [
        tx('current', '2026-09-01', -10, 'A'),
        tx('current', '2026-09-02', -20, 'B', { balanceAfter: 970 }),
        tx('current', '2026-09-10', 500, 'C'),
      ],
      'test',
    );
    const engine = new BalanceEngine(store);
    expect(engine.balanceOn('current', '2026-08-31')).toBeNull();
    expect(engine.balanceOn('current', '2026-09-01')!.value).toBe(990);
    expect(engine.balanceOn('current', '2026-09-02')!.value).toBe(970);
    expect(engine.balanceOn('current', '2026-09-15')!.value).toBe(1470);
    expect(engine.gaps('current')).toEqual([]);
  });

  it('reports statement gaps between inconsistent anchors', async () => {
    await store.addTransactions([tx('current', '2026-09-01', -10, 'A', { balanceAfter: 90 }), tx('current', '2026-09-20', -10, 'B', { balanceAfter: 50 })], 'test');
    expect(new BalanceEngine(store).gaps('current')).toEqual([{ from: '2026-09-01', to: '2026-09-20', difference: -30 }]);
  });

  it('keeps your balance over a screenshot of the same day, and says what is unexplained around a day', async () => {
    const bal = (id: string, date: string, balance: number, kind: 'statement' | 'manual' | 'screenshot') => ({ id, accountId: 'current', date, balance, currency: 'GBP', kind, source: {}, createdAt: stamp });
    await store.addTransactions([tx('current', '2026-09-03', 1, 'EXAMPLE PAYER'), tx('current', '2026-09-03', 1, 'Holiday'), tx('current', '2026-09-04', -3, 'EXAMPLE SHOP')], 'test');
    // Your £0 and then a screenshot's £0, both on 30 Sep: the screenshot does not hide yours.
    await store.addBalances([bal('bal_00000000000000b1', '2026-08-31', 2, 'statement'), bal('bal_00000000000000b2', '2026-09-30', 0, 'manual'), bal('bal_00000000000000b3', '2026-09-30', 0, 'screenshot')], 'test');
    const engine = new BalanceEngine(store);
    expect(engine.gaps('current')).toEqual([{ from: '2026-08-31', to: '2026-09-30', difference: -1 }]);
    expect(engine.between('current', '2026-09-03')).toEqual({ from: { date: '2026-08-31', balance: 2 }, to: { date: '2026-09-30', balance: 0 }, difference: -1 });
    expect(engine.between('current', '2026-08-31')).toBeNull();
    expect(engine.between('current', '2026-10-01')).toBeNull();
  });

  it('closes a day where its printed balances end, whatever order two statements stored its rows in', async () => {
    // Two exports overlap on 30 Sep: the later one (stored first) has the day's last payment, the
    // earlier one its first. Stored order puts the first payment last: the day still closes at 495.
    await store.addTransactions([tx('current', '2026-09-29', -5, 'SHOP A', { balanceAfter: 500 })], 'test');
    await store.addTransactions([tx('current', '2026-09-30', -1.5, 'CAFE B', { balanceAfter: 495 }), tx('current', '2026-10-02', -2, 'SHOP C', { balanceAfter: 493 })], 'later export');
    await store.addTransactions([tx('current', '2026-09-30', -3.5, 'SHOP C', { balanceAfter: 496.5 })], 'earlier export');
    const engine = new BalanceEngine(store);
    expect(engine.gaps('current')).toEqual([]);
    expect(engine.balanceOn('current', '2026-09-30')!.value).toBe(495);
    // A real gap is still found.
    await store.addTransactions([tx('current', '2026-10-05', -1, 'SHOP A', { balanceAfter: 480 })], 'test');
    expect(new BalanceEngine(store).gaps('current')).toEqual([{ from: '2026-10-02', to: '2026-10-05', difference: -12 }]);
  });

  it('counts a payment printed on the next statement after the close it missed', async () => {
    await store.setAccounts([...store.accounts, acct('card', 'credit_card')]);
    const on = (importId: string) => ({ source: { importId } });
    const close = (id: string, importId: string, date: string, balance: number) => ({ id, accountId: 'card', date, balance, currency: 'GBP', kind: 'statement' as const, ...on(importId), createdAt: stamp });
    const [a, b, c] = ['imp_20260303_000000_aaaa', 'imp_20260403_000000_bbbb', 'imp_20260502_000000_cccc'];
    await store.addTransactions(
      [
        tx('card', '2026-02-10', -100, 'SHOP A', on(a)),
        // Made two days before A closed and on the day B closed, but printed on the next statement.
        tx('card', '2026-03-01', -5, 'CAFE B', on(b)),
        tx('card', '2026-03-20', 100, 'PAYMENT RECEIVED', on(b)),
        tx('card', '2026-04-03', -10, 'SHOP C', on(b)),
        tx('card', '2026-04-03', -6.41, 'CAFE D', on(c)),
        tx('card', '2026-04-20', -50, 'SHOP E', on(c)),
      ],
      'test',
    );
    await store.addBalances([close('bal_00000000000000a1', a, '2026-03-03', -100), close('bal_00000000000000a2', b, '2026-04-03', -15), close('bal_00000000000000a3', c, '2026-05-02', -71.41)], 'test');
    let engine = new BalanceEngine(store);
    expect(engine.gaps('card')).toEqual([]);
    // Each closing day's balance is the statement's.
    expect(engine.balanceOn('card', '2026-03-03')!.value).toBe(-100);
    expect(engine.balanceOn('card', '2026-04-03')!.value).toBe(-15);
    expect(engine.balanceOn('card', '2026-04-04')!.value).toBe(-21.41);

    // A document whose rows reach weeks before the previous close covers several periods: its rows
    // keep their dates, so what the statements do not explain still shows.
    const d = 'imp_20260630_000000_dddd';
    await store.addTransactions([tx('card', '2026-04-10', -20, 'SHOP F', on(d)), tx('card', '2026-06-15', -10, 'SHOP G', on(d))], 'test');
    await store.addBalances([close('bal_00000000000000a4', d, '2026-06-30', -81.41)], 'test');
    engine = new BalanceEngine(store);
    expect(engine.gaps('card')).toEqual([{ from: '2026-04-03', to: '2026-05-02', difference: 20 }]);
  });

  it('counts a late-posting row from a balance-less activity export after the statement close it missed', async () => {
    await store.setAccounts([...store.accounts, acct('card', 'credit_card')]);
    const on = (importId: string) => ({ source: { importId } });
    const snap = (id: string, importId: string, date: string, balance: number, kind: 'statement' | 'screenshot' = 'statement') => ({ id, accountId: 'card', date, balance, currency: 'GBP', kind, ...on(importId), createdAt: stamp });
    const [s1, shot, s2, csv, s3] = ['imp_20260416_000000_1111', 'imp_20260501_000000_2222', 'imp_20260516_000000_3333', 'imp_20260601_000000_4444', 'imp_20260616_000000_5555'];
    // Statements on 15 Apr (-400) and 15 May (-310), with a mid-cycle screenshot on 1 May (-120).
    await store.addTransactions(
      [
        tx('card', '2026-04-20', 400, 'CARD PAYMENT', on(s2)),
        tx('card', '2026-04-25', -120, 'EXAMPLE GROCER', on(s2)),
        tx('card', '2026-05-10', -190, 'EXAMPLE TRAVEL', on(s2)),
        // Activity CSV (no closing balance) imported after s2: a purchase made on 15 May that
        // posted in the next cycle, plus later purchases in May.
        tx('card', '2026-05-15', -33.4, 'EXAMPLE CAB', on(csv)),
        tx('card', '2026-05-18', -15, 'EXAMPLE CAFE', on(csv)),
        tx('card', '2026-05-22', -25, 'CORNER SHOP', on(csv)),
      ],
      'test',
    );
    await store.addBalances(
      [
        snap('bal_0000000000000e01', s1, '2026-04-15', -400),
        snap('bal_0000000000000e02', shot, '2026-05-01', -120, 'screenshot'),
        snap('bal_0000000000000e03', s2, '2026-05-15', -310),
      ],
      'test',
    );
    // Before the next statement arrives: no gap, 15 May closes at -310, and the -33.40 row is
    // counted from 16 May rather than dropped from the running balance.
    let engine = new BalanceEngine(store);
    expect(engine.gaps('card')).toEqual([]);
    expect(engine.balanceOn('card', '2026-05-15')!.value).toBe(-310);
    expect(engine.openingOn('card', '2026-05-16')!.value).toBe(-310);
    expect(engine.balanceOn('card', '2026-05-16')!.value).toBe(-343.4);
    expect(engine.balanceOn('card', '2026-05-22')!.value).toBe(-383.4);

    // Once the next statement arrives (deduplicating the CSV rows, so source.importId stays csv),
    // both periods still reconcile with no gap.
    await store.addBalances([snap('bal_0000000000000e04', s3, '2026-06-15', -383.4)], 'test');
    engine = new BalanceEngine(store);
    expect(engine.gaps('card')).toEqual([]);
    expect(engine.balanceOn('card', '2026-06-15')!.value).toBe(-383.4);
  });

  it('guards non-statement late-posting shifts against repairs, stray duplicates, older rows and ties', async () => {
    await store.setAccounts([...store.accounts, acct('card', 'credit_card')]);
    const on = (importId: string) => ({ source: { importId } });
    const close = (id: string, importId: string, date: string, balance: number) => ({ id, accountId: 'card', date, balance, currency: 'GBP', kind: 'statement' as const, ...on(importId), createdAt: stamp });
    const [s1, s2, csvA, csvB] = ['imp_20260416_000000_a111', 'imp_20260516_000000_a222', 'imp_20260601_000000_a333', 'imp_20260602_000000_a444'];

    // 1. Repair CSV: statement s2 was missing -30 on 13 May, so csvA adding it fixes the gap instead of shifting.
    await store.addBalances([close('bal_0000000000000f01', s1, '2026-04-15', -100), close('bal_0000000000000f02', s2, '2026-05-15', -150)], 'test');
    await store.addTransactions([tx('card', '2026-05-05', -20, 'SHOP A', on(s2)), tx('card', '2026-05-13', -30, 'SHOP B', on(csvA)), tx('card', '2026-05-20', -10, 'SHOP C', on(csvA))], 'test');
    let engine = new BalanceEngine(store);
    expect(engine.gaps('card')).toEqual([]);
    expect(engine.balanceOn('card', '2026-05-20')!.value).toBe(-160);

    // 2. An import with no rows after the close does not shift (e.g. an accidental duplicate screenshot).
    await store.setAccounts([...store.accounts, acct('card2', 'credit_card')]);
    await store.addBalances([
      { id: 'bal_0000000000000f03', accountId: 'card2', date: '2026-04-15', balance: -100, currency: 'GBP', kind: 'statement', ...on(s1), createdAt: stamp },
      { id: 'bal_0000000000000f04', accountId: 'card2', date: '2026-05-15', balance: -120, currency: 'GBP', kind: 'statement', ...on(s2), createdAt: stamp },
    ], 'test');
    await store.addTransactions([tx('card2', '2026-05-05', -20, 'SHOP A', on(s2)), tx('card2', '2026-05-14', -15, 'STRAY COPY', on(csvA))], 'test');
    expect(new BalanceEngine(store).gaps('card2')).toEqual([{ from: '2026-04-15', to: '2026-05-15', difference: 15 }]);

    // 3. A row more than LATE_POSTING_DAYS before the close does not shift even with rows after the close.
    await store.setAccounts([...store.accounts, acct('card3', 'credit_card')]);
    await store.addBalances([
      { id: 'bal_0000000000000f05', accountId: 'card3', date: '2026-04-15', balance: -100, currency: 'GBP', kind: 'statement', ...on(s1), createdAt: stamp },
      { id: 'bal_0000000000000f06', accountId: 'card3', date: '2026-05-15', balance: -120, currency: 'GBP', kind: 'statement', ...on(s2), createdAt: stamp },
    ], 'test');
    await store.addTransactions([tx('card3', '2026-05-05', -20, 'SHOP A', on(s2)), tx('card3', '2026-05-07', -15, 'OLDER ROW', on(csvA)), tx('card3', '2026-05-20', -10, 'LATER ROW', on(csvA))], 'test');
    expect(new BalanceEngine(store).gaps('card3')).toEqual([{ from: '2026-04-15', to: '2026-05-15', difference: 15 }]);

    // 4. Two post-close exports whose combined rows close the gap both shift; an ambiguous tie does not.
    await store.setAccounts([...store.accounts, acct('card4', 'credit_card')]);
    await store.addBalances([
      { id: 'bal_0000000000000f07', accountId: 'card4', date: '2026-04-15', balance: -100, currency: 'GBP', kind: 'statement', ...on(s1), createdAt: stamp },
      { id: 'bal_0000000000000f08', accountId: 'card4', date: '2026-05-15', balance: -120, currency: 'GBP', kind: 'statement', ...on(s2), createdAt: stamp },
    ], 'test');
    await store.addTransactions(
      [
        tx('card4', '2026-05-05', -20, 'SHOP A', on(s2)),
        tx('card4', '2026-05-15', -12, 'LATE A', on(csvA)),
        tx('card4', '2026-05-19', -5, 'NEXT A', on(csvA)),
        tx('card4', '2026-05-15', -8, 'LATE B', on(csvB)),
        tx('card4', '2026-05-20', -6, 'NEXT B', on(csvB)),
      ],
      'test',
    );
    engine = new BalanceEngine(store);
    expect(engine.gaps('card4')).toEqual([]);
    expect(engine.balanceOn('card4', '2026-05-20')!.value).toBe(-151);

    // Ambiguous tie: both exports add -10 while the statement itself is short by -10 (so gap is +10, matching either alone).
    await store.setAccounts([...store.accounts, acct('card5', 'credit_card')]);
    await store.addBalances([
      { id: 'bal_0000000000000f09', accountId: 'card5', date: '2026-04-15', balance: -100, currency: 'GBP', kind: 'statement', ...on(s1), createdAt: stamp },
      { id: 'bal_0000000000000f0a', accountId: 'card5', date: '2026-05-15', balance: -130, currency: 'GBP', kind: 'statement', ...on(s2), createdAt: stamp },
    ], 'test');
    await store.addTransactions(
      [
        tx('card5', '2026-05-05', -20, 'SHOP A', on(s2)),
        tx('card5', '2026-05-15', -10, 'TIE A', on(csvA)),
        tx('card5', '2026-05-19', -5, 'NEXT A', on(csvA)),
        tx('card5', '2026-05-15', -10, 'TIE B', on(csvB)),
        tx('card5', '2026-05-20', -6, 'NEXT B', on(csvB)),
      ],
      'test',
    );
    expect(new BalanceEngine(store).gaps('card5')).toEqual([{ from: '2026-04-15', to: '2026-05-15', difference: 10 }]);

    // 5. One multi-month export crossing two consecutive statement closes shifts each close's late row cleanly.
    await store.setAccounts([...store.accounts, acct('card6', 'credit_card')]);
    const s0 = 'imp_20260316_000000_a000';
    await store.addBalances([
      { id: 'bal_0000000000000f0b', accountId: 'card6', date: '2026-03-15', balance: -100, currency: 'GBP', kind: 'statement', ...on(s0), createdAt: stamp },
      { id: 'bal_0000000000000f0c', accountId: 'card6', date: '2026-04-15', balance: -120, currency: 'GBP', kind: 'statement', ...on(s1), createdAt: stamp },
      { id: 'bal_0000000000000f0d', accountId: 'card6', date: '2026-05-15', balance: -165, currency: 'GBP', kind: 'statement', ...on(s2), createdAt: stamp },
    ], 'test');
    await store.addTransactions(
      [
        tx('card6', '2026-04-01', -20, 'SHOP 1', on(s1)),
        tx('card6', '2026-04-15', -15, 'LATE 1', on(csvA)),
        tx('card6', '2026-05-01', -30, 'SHOP 2', on(s2)),
        tx('card6', '2026-05-15', -25, 'LATE 2', on(csvA)),
        tx('card6', '2026-05-20', -10, 'SHOP 3', on(csvA)),
      ],
      'test',
    );
    engine = new BalanceEngine(store);
    expect(engine.gaps('card6')).toEqual([]);
    expect(engine.balanceOn('card6', '2026-04-15')!.value).toBe(-120);
    expect(engine.balanceOn('card6', '2026-05-15')!.value).toBe(-165);
    expect(engine.balanceOn('card6', '2026-05-20')!.value).toBe(-200);
  });

  it('values market accounts from valuations plus contributions', async () => {
    await store.addBalances([{ id: 'bal_0000000000000001', accountId: 'isa', date: '2026-06-30', balance: 10_000, currency: 'GBP', kind: 'screenshot', source: {}, createdAt: stamp }], 'test');
    await store.addTransactions([tx('isa', '2026-07-15', 500, 'Contribution', { category: 'contribution' }), tx('isa', '2026-07-20', -4, 'Platform fee', { category: 'investment-fee' })], 'test');
    const engine = new BalanceEngine(store);
    expect(engine.balanceOn('isa', '2026-07-01')!.value).toBe(10_000);
    expect(engine.balanceOn('isa', '2026-08-01')!.value).toBe(10_500);
  });

  it('an approximate figure stands in only for what is newer than the real data', async () => {
    const snap = (id: string, accountId: string, date: string, balance: number, extra: object = {}) => ({ id, accountId, date, balance, currency: 'GBP', kind: 'manual' as const, source: {}, createdAt: stamp, ...extra });
    // On its own: it is the value, marked estimated, and not counted as data.
    await store.addBalances([snap('bal_00000000000000f1', 'isa', '2026-09-29', 110_000, { approximate: true })], 'test');
    let engine = new BalanceEngine(store);
    expect(engine.balanceOn('isa', '2026-09-29')).toMatchObject({ value: 110_000, estimated: true });
    expect(engine.lastDataDate('isa')).toBeNull();
    // An older real valuation shapes history; the newer approximate figure is still today's value.
    await store.addBalances([snap('bal_00000000000000f2', 'isa', '2026-04-22', 104_200, { kind: 'statement' })], 'test');
    engine = new BalanceEngine(store);
    expect(engine.balanceOn('isa', '2026-05-01')).toMatchObject({ value: 104_200, estimated: false });
    expect(engine.balanceOn('isa', '2026-09-29')).toMatchObject({ value: 110_000, estimated: true });
    // A real valuation newer than it replaces it: the day is an estimate between the two real ones.
    await store.addBalances([snap('bal_00000000000000f3', 'isa', '2026-10-05', 111_050.4, { kind: 'screenshot' })], 'test');
    engine = new BalanceEngine(store);
    const between = engine.balanceOn('isa', '2026-09-29')!;
    expect(between).toMatchObject({ estimated: true, basis: { date: '2026-04-22', to: '2026-10-05' } });
    expect(between.value).toBeGreaterThan(110_000);
    expect(between.value).toBeLessThan(111_050.4);
    // On a ledger account it never shows as an unexplained gap.
    await store.addTransactions([tx('current', '2026-09-10', -40, 'SHOP')], 'test');
    await store.addBalances([snap('bal_00000000000000f4', 'current', '2026-09-01', 1000, { kind: 'statement' }), snap('bal_00000000000000f5', 'current', '2026-09-29', 1500, { approximate: true })], 'test');
    engine = new BalanceEngine(store);
    expect(engine.gaps('current')).toEqual([]);
    expect(engine.balanceOn('current', '2026-09-29')).toMatchObject({ value: 1500, estimated: true });
  });

  it('keeps invalid lines verbatim and reloads external edits', async () => {
    const file = path.join(dir, 'transactions/current/2026.jsonl');
    await store.addTransactions([tx('current', '2026-09-01', -10, 'A')], 'test');
    await writeFile(file, `${await readFile(file, 'utf8')}{"id":"broken"}\n`);
    await store.load();
    expect(store.issues.some((i) => i.file.startsWith('transactions/current/2026.jsonl'))).toBe(true);
    await store.addTransactions([tx('current', '2026-09-02', -5, 'B')], 'test');
    const text = await readFile(file, 'utf8');
    expect(text).toContain('{"id":"broken"}');
    expect(store.transactions('current')).toHaveLength(2);
  });

  it('never writes over a file it cannot read, and saves to it again once it is put right', async () => {
    const rule = (id: string, value: string): Rule => ({ id, enabled: true, priority: 100, match: { field: 'description', op: 'contains', value, caseSensitive: false }, set: { category: 'groceries' }, createdAt: '2026-01-01T00:00:00+00:00', updatedAt: '2026-01-01T00:00:00+00:00' });
    const [first, second] = [rule('rule_00000001', 'EXAMPLE SHOP'), rule('rule_00000002', 'EXAMPLE CAFE')];
    await store.setRules([first], 'test');
    await store.setProfile({ ...store.profile, name: 'Alex Example', grossSalary: 41_000 });
    const damage = async (name: string, change: (text: string) => string) => {
      const file = path.join(dir, name);
      const whole = await readFile(file, 'utf8');
      const damaged = change(whole);
      expect(damaged).not.toBe(whole);
      await writeFile(file, damaged);
      await store.load();
      return { file, whole, damaged };
    };

    // A stray comma: not JSON, so no rule in it is loaded.
    const rules = await damage('rules.json', (t) => t.replace(/\]\s*\}\s*$/, ',]}'));
    await expect(store.setRules([...store.rules, second], 'test')).rejects.toThrow('rules.json cannot be read');
    expect(await readFile(rules.file, 'utf8')).toBe(rules.damaged);
    // The other files save as usual.
    await store.setBudgets([], 'test');
    await writeFile(rules.file, rules.whole);
    await store.load();
    await store.setRules([...store.rules, second], 'test');
    expect(store.rules.map((r) => r.id)).toEqual([first.id, second.id]);

    // One field that is not valid: the whole profile is left out.
    const profile = await damage('profile.json', (t) => t.replace('41000', '"41000"'));
    await expect(store.setProfile({ ...store.profile, retirementAge: 60 })).rejects.toThrow('profile.json cannot be read');
    expect(await readFile(profile.file, 'utf8')).toBe(profile.damaged);

    // Money set aside is taken away by removing its file, which would lose it too.
    await writeFile(path.join(dir, 'earmarks.json'), '{"everyday": [');
    await store.load();
    await expect(store.setEarmarks(null)).rejects.toThrow('earmarks.json cannot be read');
    expect(await readFile(path.join(dir, 'earmarks.json'), 'utf8')).toBe('{"everyday": [');
  });

  it('saves to a damaged file again once the edit is undone, back to exactly what the app wrote', async () => {
    const watched = store as unknown as { pendingPaths: Set<string>; checkExternalChanges(): Promise<void> };
    const edit = async (name: string, text: string) => {
      await writeFile(path.join(dir, name), text);
      watched.pendingPaths.add(name);
      await watched.checkExternalChanges();
    };
    const rule: Rule = { id: 'rule_00000001', enabled: true, priority: 100, match: { field: 'description', op: 'contains', value: 'EXAMPLE SHOP', caseSensitive: false }, set: { category: 'groceries' }, createdAt: '2026-01-01T00:00:00+00:00', updatedAt: '2026-01-01T00:00:00+00:00' };
    await store.setRules([rule], 'test');
    const [rules, goals] = await Promise.all(['rules.json', 'goals.json'].map((f) => readFile(path.join(dir, f), 'utf8')));
    const damaged = rules!.replace(/\]\s*\}\s*$/, ',]}');

    await edit('rules.json', damaged);
    await expect(store.setRules([], 'test')).rejects.toThrow('rules.json cannot be read');
    await edit('rules.json', rules!);
    expect(store.rules).toEqual([rule]);
    await store.setRules([{ ...rule, priority: 50 }], 'test');
    expect(store.rules[0]!.priority).toBe(50);

    // Two files changed at once, neither of them damaged: undoing either one is seen too.
    const saved = await readFile(path.join(dir, 'rules.json'), 'utf8');
    watched.pendingPaths.add('goals.json');
    await writeFile(path.join(dir, 'goals.json'), `${goals}\n`);
    await edit('rules.json', saved.replace('EXAMPLE SHOP', 'EXAMPLE CAFE'));
    expect(store.rules[0]!.match).toMatchObject({ value: 'EXAMPLE CAFE' });
    await edit('rules.json', saved);
    expect(store.rules[0]!.match).toMatchObject({ value: 'EXAMPLE SHOP' });

    // Read again for another reason before its own change is looked at: undoing it is still seen.
    await writeFile(path.join(dir, 'rules.json'), damaged);
    await store.load();
    await edit('rules.json', saved);
    await store.setRules([rule], 'test');
    expect(store.rules).toEqual([rule]);
  });

  it.each(['null', '5', '"text"', '{}'])('reports a list file that holds only %s, and never writes over it', async (text) => {
    await writeFile(path.join(dir, 'rules.json'), text);
    await store.load();
    expect(store.issues).toContainEqual({ file: 'rules.json', severity: 'error', message: 'Expected an object with a "rules" array' });
    await expect(store.setRules([], 'test')).rejects.toThrow('rules.json cannot be read');
    expect(await readFile(path.join(dir, 'rules.json'), 'utf8')).toBe(text);
  });

  it('computes cash flow excluding transfers, with refunds reducing spending', async () => {
    await store.setCategories(defaultCategories());
    await store.addTransactions(
      [
        tx('current', '2026-09-01', 2000, 'SALARY', { category: 'salary' }),
        tx('current', '2026-09-02', -100, 'TESCO', { category: 'groceries' }),
        tx('current', '2026-09-03', 20, 'TESCO REFUND', { category: 'refunds' }),
        tx('current', '2026-09-04', -500, 'TO SAVINGS', { category: 'savings-transfer' }),
      ],
      'test',
    );
    const cf = cashflow(store, '2026-09-01', '2026-09-30');
    expect(cf.totals).toMatchObject({ income: 2000, spending: 80, net: 1920 });
  });

  it('links transfers between own accounts on enrich', async () => {
    await store.setCategories(defaultCategories());
    await store.addTransactions([tx('current', '2026-09-05', -300, 'MARCUS SAVINGS'), tx('savings', '2026-09-06', 300, 'DEPOSIT FROM MONZO')], 'test');
    const res = await enrich(store);
    expect(res.transfersLinked).toBe(1);
    const [a] = store.transactions('current');
    const [b] = store.transactions('savings');
    expect(a!.transferGroup).toBe(b!.transferGroup);
    expect(a!.category).toBe('savings-transfer');
    expect(a!.counterpartyAccountId).toBe('savings');
  });

  it('detects monthly subscriptions and price rises', async () => {
    await store.setCategories(defaultCategories());
    const dates = ['2026-04-10', '2026-05-10', '2026-06-10', '2026-07-10', '2026-08-10', '2026-09-10'];
    await store.addTransactions(
      dates.map((d, i) => tx('current', d, i < 3 ? -10.99 : -12.99, 'NETFLIX.COM', { payee: 'Netflix', category: 'streaming' })),
      'test',
    );
    const [sub] = detectRecurring(store, '2026-09-20');
    expect(sub).toMatchObject({ payee: 'Netflix', cadence: 'monthly', typicalAmount: 12.99, active: true });
    expect(sub!.priceChange).toMatchObject({ from: 10.99, to: 12.99 });
  });

  it.each([
    ['on the 1st, over a short month', ['2025-11-01', '2025-12-01', '2026-01-01', '2026-02-01'], '2026-03-01'],
    ['on the 31st, before a short month', ['2025-10-31', '2025-12-01', '2025-12-31', '2026-01-31'], '2026-02-28'],
    ['on the 31st, before February in a leap year', ['2027-10-31', '2027-12-01', '2027-12-31', '2028-01-31'], '2028-02-29'],
    ['at each month’s end, after a short month', ['2025-12-31', '2026-01-31', '2026-02-28'], '2026-03-31'],
    ['on the 28th, after February', ['2025-12-28', '2026-01-28', '2026-02-28'], '2026-03-28'],
    ['each quarter', ['2025-08-31', '2025-11-30', '2026-02-28'], '2026-05-31'],
    ['each quarter, through a leap year', ['2024-01-01', '2024-04-01', '2024-07-01', '2024-10-01'], '2025-01-01'],
    ['each quarter, through a later leap year', ['2028-01-01', '2028-04-01', '2028-07-01', '2028-10-01'], '2029-01-01'],
    ['each quarter, 91 days apart both times', ['2024-01-01', '2024-04-01', '2024-07-01'], '2024-10-01'],
    ['each quarter, at the month’s end up to a leap day', ['2023-08-31', '2023-11-30', '2024-02-29'], '2024-05-31'],
    ['each quarter, at the month’s end up to a later leap day', ['2027-08-31', '2027-11-30', '2028-02-29'], '2028-05-31'],
    ['each quarter, in the middle of the month', ['2023-09-15', '2023-12-15', '2024-03-15', '2024-06-15'], '2024-09-15'],
    ['each year', ['2024-03-01', '2025-03-01', '2026-03-01'], '2027-03-01'],
    ['every four weeks', ['2025-12-05', '2026-01-02', '2026-01-30', '2026-02-27'], '2026-03-27'],
    ['every four weeks, once a day early for a bank holiday', ['2026-03-06', '2026-04-02', '2026-05-01', '2026-05-29'], '2026-06-26'],
    ['every week', ['2026-02-06', '2026-02-13', '2026-02-20', '2026-02-27'], '2026-03-06'],
  ])('expects the next payment of a bill paid %s on its day', async (_when, dates, next) => {
    await store.setCategories(defaultCategories());
    await store.addTransactions(dates.map((d) => tx('current', d, -40, 'EXAMPLE BROADBAND', { payee: 'Example Broadband', category: 'broadband' })), 'test');
    const [bill] = detectRecurring(store, dates.at(-1));
    expect(bill).toMatchObject({ lastDate: dates.at(-1), nextDate: next, active: true });
  });

  it('costs a four-weekly bill at thirteen payments a year', async () => {
    await store.setCategories(defaultCategories());
    const dates = ['2025-12-05', '2026-01-02', '2026-01-30', '2026-02-27'];
    await store.addTransactions(dates.map((d) => tx('current', d, -40, 'EXAMPLE BROADBAND', { payee: 'Example Broadband', category: 'broadband' })), 'test');
    expect(detectRecurring(store, dates.at(-1))[0]).toMatchObject({ nextDate: '2026-03-27', annualCost: 520, monthlyCost: 43.33 });
  });

  it.each([
    ['the last Friday of each month', ['2025-01-31', '2025-02-28', '2025-03-28', '2025-04-25', '2025-05-30', '2025-06-27', '2025-07-25', '2025-08-29', '2025-09-26', '2025-10-31', '2025-11-28', '2025-12-26'], 480],
    ['the first Monday of each month', ['2025-01-06', '2025-02-03', '2025-03-03', '2025-04-07', '2025-05-05', '2025-06-02', '2025-07-07', '2025-08-04', '2025-09-01', '2025-10-06', '2025-11-03', '2025-12-01'], 480],
    ['the first Monday of each month, a day late for bank holidays', ['2026-02-02', '2026-03-02', '2026-04-07', '2026-05-05', '2026-06-01', '2026-07-06'], 480],
    ['the last Friday of each month, mostly five weeks apart', ['2026-04-24', '2026-05-29', '2026-06-26', '2026-07-31'], 480],
    ['every four weeks, one missed', ['2026-01-02', '2026-01-30', '2026-03-27', '2026-04-24', '2026-05-22'], 520],
    ['every four weeks, one four days late for Easter', ['2026-02-06', '2026-03-06', '2026-04-07', '2026-05-01', '2026-05-29', '2026-06-26'], 520],
    ['every four weeks, one a week late', ['2026-01-02', '2026-01-30', '2026-03-06', '2026-03-27', '2026-04-24', '2026-05-22'], 520],
    ['every four weeks, moved back a week once', ['2025-01-03', '2025-01-31', '2025-02-28', '2025-03-28', '2025-04-25', '2025-05-30', '2025-06-27', '2025-07-25', '2025-08-22', '2025-09-19'], 520],
  ])('costs a bill paid %s by how many there are a year', async (_when, dates, annualCost) => {
    await store.setCategories(defaultCategories());
    await store.addTransactions(dates.map((d) => tx('current', d, -40, 'EXAMPLE BROADBAND', { payee: 'Example Broadband', category: 'broadband' })), 'test');
    expect(detectRecurring(store, dates.at(-1))[0]).toMatchObject({ cadence: 'monthly', annualCost });
  });

  it('keeps a yearly payment among the regular ones all year, not only on the day of its third', async () => {
    await store.setCategories(defaultCategories());
    const paid = (payee: string, amount: number, dates: string[]) => dates.map((d) => tx('current', d, -amount, payee.toUpperCase(), { payee, category: 'broadband' }));
    await store.addTransactions(
      [
        ...paid('Example Breakdown Cover', 120, ['2024-03-01', '2025-03-01', '2026-03-01']),
        // Paid each month, and stopped before the last two years: not brought back by looking further for yearly ones.
        ...paid('Example Gym', 30, ['2023-10-05', '2023-11-05', '2023-12-05', '2024-01-05']),
        // Yearly, and last paid more than two years ago.
        ...paid('Example Magazine', 45, ['2022-03-10', '2023-03-10', '2024-03-10']),
        ...paid('Example Mobile', 15, ['2026-01-10', '2026-02-10', '2026-03-10']),
      ],
      'test',
    );
    const yearly = (on: string) => detectRecurring(store, on).filter((r) => r.cadence === 'annual');
    for (const on of ['2026-03-01', '2026-03-02', '2026-09-20', '2027-02-28']) {
      expect(yearly(on).find((r) => r.payee === 'Example Breakdown Cover'), on).toMatchObject({ typicalAmount: 120, monthlyCost: 10, annualCost: 120, count: 3, nextDate: '2027-03-01', active: true });
    }
    expect(detectRecurring(store, '2026-04-01').map((r) => [r.payee, r.cadence])).toEqual([
      ['Example Mobile', 'monthly'],
      ['Example Breakdown Cover', 'annual'],
    ]);
  });

  describe('a bill that comes as several payments on one day', () => {
    const MONTHS = ['2026-02-10', '2026-03-10', '2026-04-10', '2026-05-10', '2026-06-10', '2026-07-10', '2026-08-10', '2026-09-10'];
    /** What is found for one payee, from what was paid on the 10th of each month to September. */
    const found = async (...days: number[][]) => {
      await store.setCategories(defaultCategories());
      const rows = days.flatMap((amounts, i) => amounts.map((amount) => tx('current', MONTHS[MONTHS.length - days.length + i]!, -amount, 'EXAMPLE MOBILE', { payee: 'Example Mobile', category: 'phone' })));
      await store.addTransactions(rows, 'test');
      const [item, ...others] = detectRecurring(store, '2026-09-20');
      expect(others).toEqual([]);
      return { typical: item!.typicalAmount, monthly: item!.monthlyCost, change: item!.priceChange ?? null, count: item!.count };
    };
    const times = (n: number, ...amounts: number[]) => Array.from({ length: n }, () => amounts);
    const steady = (amount: number, count: number) => ({ typical: amount, monthly: amount, change: null, count });

    it('is priced by the day’s total', async () => {
      expect(await found(...times(8, 12, 18))).toEqual(steady(30, 16));
    });

    it.each([
      ['a line taken twice', [12, 18, 18]],
      ['the whole bill taken twice', [12, 18, 12, 18]],
      ['something bought the same day', [65, 12, 18]],
      ['the same, after the bill', [12, 18, 65]],
    ])('is not changed in price by %s, in the first month or the last', async (_what, odd) => {
      expect(await found(odd, ...times(7, 12, 18))).toEqual(steady(30, 14 + odd.length));
      await store.deleteTransactions(store.transactions().map((t) => t.id), 'test');
      expect(await found(...times(7, 12, 18), odd)).toEqual(steady(30, 14 + odd.length));
    });

    it('shows a rise as a rise and a fall as a fall, however large', async () => {
      expect(await found(...times(4, 12, 18), ...times(3, 20, 20))).toMatchObject({ typical: 40, change: { from: 30, to: 40, date: '2026-06-11' } });
      await store.deleteTransactions(store.transactions().map((t) => t.id), 'test');
      expect(await found(...times(4, 20, 20), ...times(3, 12, 12))).toMatchObject({ typical: 24, change: { from: 40, to: 24, date: '2026-06-11' } });
    });

    it('counts a second line from when it was added', async () => {
      expect(await found(...times(3, 15), ...times(3, 15, 15))).toEqual(steady(30, 9));
    });

    it('leaves a bill of one payment as it is, with one taken twice or something bought besides', async () => {
      for (const odd of [[40, 40], [65, 40], [40, 65]]) {
        expect(await found(odd, ...times(7, 40)), odd.join()).toMatchObject({ typical: 40, monthly: 40 });
        await store.deleteTransactions(store.transactions().map((t) => t.id), 'test');
      }
      expect(await found([40, 40], ...times(7, 40))).toEqual(steady(40, 9));
    });
  });

  it('follows a subscription moved to another account, and keeps concurrent ones apart', async () => {
    await store.setCategories(defaultCategories());
    await store.setAccounts([...store.accounts, acct('card', 'credit_card')]);
    // Spotify: two payments from the current account, then three from the card. Neither run alone
    // has the three payments a subscription needs.
    const spotify = [
      ['current', '2026-05-03'],
      ['current', '2026-06-03'],
      ['card', '2026-07-03'],
      ['card', '2026-08-03'],
      ['card', '2026-09-03'],
    ] as const;
    // A gym paid monthly from both accounts at once: two memberships, not one fortnightly payment.
    const gym = ['2026-06-01', '2026-07-01', '2026-08-01', '2026-09-01'].flatMap((d) => [
      tx('current', d, -30, 'PUREGYM', { payee: 'PureGym', category: 'fitness' }),
      tx('card', addDays(d, 14), -30, 'PUREGYM', { payee: 'PureGym', category: 'fitness' }),
    ]);
    await store.addTransactions([...spotify.map(([a, d]) => tx(a, d, -11.99, 'SPOTIFY', { payee: 'Spotify', category: 'streaming' })), ...gym], 'test');
    const found = detectRecurring(store, '2026-09-20');
    const music = found.filter((r) => r.payee === 'Spotify');
    expect(music).toHaveLength(1);
    expect(music[0]).toMatchObject({ cadence: 'monthly', count: 5, accountId: 'card', active: true });
    const gyms = found.filter((r) => r.payee === 'PureGym');
    expect(gyms.map((g) => [g.accountId, g.cadence]).sort()).toEqual([
      ['card', 'monthly'],
      ['current', 'monthly'],
    ]);
  });

  it('works out the tax band from P60s, salary, net pay, interest and dividends', async () => {
    await store.setCategories(defaultCategories());
    const fig = (id: string, kind: Figure['kind'], amount: number, taxYear: string): Figure => ({ id: `fig_${id.padStart(16, '0')}`, kind, label: kind, amount, currency: 'GBP', taxYear, source: {}, createdAt: stamp });
    // Nothing known: only what is found counts, as a minimum.
    let a = allowances(store, '2026/27', '2026-09-29');
    expect(a.taxBand).toMatchObject({ band: 'none', basis: 'minimum' });
    expect(a.savings.allowance).toBe(1_000);
    // Net pay received is a floor.
    await store.addTransactions([tx('current', '2026-05-28', 2500, 'ACME PAYROLL', { category: 'salary' })], 'test');
    expect(allowances(store, '2026/27', '2026-09-29').taxBand).toMatchObject({ band: 'none', basis: 'minimum', total: 2500 });
    // Last year's P60 stands in for the year in progress…
    await store.addFigures([fig('1', 'gross_pay', 30_000, '2025/26')], 'test');
    a = allowances(store, '2026/27', '2026-09-29');
    expect(a.taxBand).toMatchObject({ band: 'basic', basis: 'estimate' });
    expect(allowances(store, '2025/26', '2026-09-29').taxBand).toMatchObject({ band: 'basic', basis: 'documents' });
    // …your salary in Settings is preferred over it…
    await store.setProfile({ ...store.profile, grossSalary: 52_000 });
    expect(allowances(store, '2026/27', '2026-09-29').taxBand).toMatchObject({ band: 'higher', basis: 'estimate' });
    // …a payslip's pay to date below it does not replace it…
    await store.addFigures([fig('4', 'gross_pay', 20_000, '2026/27')], 'test');
    expect(allowances(store, '2026/27', '2026-09-29').taxBand).toMatchObject({ band: 'higher', basis: 'estimate' });
    await store.setProfile({ ...store.profile, grossSalary: undefined });
    // …and this year's own P60 or payslip figures settle it, with interest and dividends on top.
    await store.addFigures([fig('2', 'gross_pay', 25_000, '2026/27'), fig('3', 'dividends_paid', 6_000, '2026/27')], 'test');
    a = allowances(store, '2026/27', '2026-09-29');
    expect(a.taxBand).toMatchObject({ band: 'higher', basis: 'documents', total: 51_000 });
    expect(a.savings).toMatchObject({ band: 'higher', bandBasis: 'documents', allowance: 500 });
    // A past year with no P60 and no pay found is not estimated from today's salary.
    expect(allowances(store, '2024/25', '2026-09-29').taxBand).toMatchObject({ band: 'none', basis: 'minimum' });
  });

  it('on start, gives investment rows nothing categorised the category their wording now has, and touches nothing else', async () => {
    await store.setCategories(defaultCategories());
    const rows = {
      trade: tx('isa', '2025-02-03', -1262.4, '12 VANGUARD FTSE GLOB  Del   105.20 S Date 03/02/25'),
      dividend: tx('isa', '2025-04-02', 45.5, 'Div 250   VANGUARD FUNDS PLC'),
      yourPayee: tx('isa', '2025-04-03', 30, 'Div 120   ACME FUND', { payee: 'Acme dividends', payeeSetBy: 'user' }),
      claudes: tx('isa', '2025-04-04', 12, 'Div 250   VANGUARD FUNDS PLC', { category: 'other-income', categorisedBy: 'ai' }),
      unexplained: tx('isa', '2025-05-01', -2, 'MYSTERY'),
      leftByYou: tx('isa', '2025-05-02', -3, '5 ABC FUND  Del  0.60 S Date 02/05/25', { categorisedBy: 'user' }),
      notInvestments: tx('current', '2025-05-03', -3, '5 ABC FUND  Del  0.60 S Date 02/05/25'),
    };
    await store.addTransactions(Object.values(rows), 'test');
    expect(await categoriseInvestmentRows(store)).toBe(3);
    const now = (k: keyof typeof rows) => {
      const t = store.transaction(rows[k].id)!;
      return [t.category, t.categorisedBy, t.payee];
    };
    expect(now('trade')).toEqual(['trade', 'builtin', 'VANGUARD FTSE GLOB']);
    expect(now('dividend')).toEqual(['investment-income', 'builtin', 'VANGUARD FUNDS PLC']);
    expect(now('yourPayee')).toEqual(['investment-income', 'builtin', 'Acme dividends']);
    expect(now('claudes')).toEqual(['other-income', 'ai', undefined]);
    for (const k of ['unexplained', 'leftByYou', 'notInvestments'] as const) expect(now(k)[0]).toBeUndefined();
    expect(await categoriseInvestmentRows(store)).toBe(0);
  });

  it('counts a general investment account’s dividends in any provider’s wording, and none from an ISA', async () => {
    await store.setCategories(defaultCategories());
    await store.setAccounts([...store.accounts, acct('gia', 'gia')]);
    await store.addTransactions(
      [
        tx('gia', '2026-07-02', 45.5, 'Div 250   VANGUARD FUNDS PLC   FTSE ALL WLD UCITS ETF', { category: 'investment-income' }),
        tx('gia', '2026-08-01', 12.25, 'DIVIDEND ACME PLC', { category: 'investment-income' }),
        tx('gia', '2026-08-25', 0.8, 'GROSS INTEREST', { category: 'investment-income' }),
        tx('isa', '2026-07-02', 30, 'Div 250   VANGUARD FUNDS PLC', { category: 'investment-income' }),
      ],
      'test',
    );
    expect(allowances(store, '2026/27', '2026-09-29').dividends.amount).toBe(57.75);
  });

  it('nets flexible ISA withdrawals against replacements recorded only at the bank', async () => {
    await store.setCategories(defaultCategories());
    await store.setAccounts([...store.accounts, acct('flex', 'cash_isa', { flexibleIsa: true })]);
    await store.addTransactions(
      [
        tx('flex', '2026-04-06', -800, 'Withdrawal', { category: 'withdrawal' }),
        tx('current', '2026-06-01', -1000, 'To flexible ISA', { category: 'savings-transfer', counterpartyAccountId: 'flex' }),
        tx('flex', '2026-04-05', -500, 'Earlier withdrawal', { category: 'withdrawal' }),
      ],
      'test',
    );
    expect(allowances(store, '2026/27', '2026-09-29').isa).toMatchObject({ used: 200, remaining: 19_800, cashUsed: 200 });
  });

  it('counts ISA subscriptions, provider figures and one-sided transfers', async () => {
    await store.setCategories(defaultCategories());
    await store.setAccounts([...store.accounts, acct('lisa', 'lisa'), acct('cash-isa', 'cash_isa')]);
    await store.addTransactions(
      [
        tx('isa', '2026-05-01', 5000, 'Subscription', { category: 'contribution' }),
        tx('isa', '2026-03-01', 9999, 'Previous tax year', { category: 'contribution' }),
        tx('current', '2026-06-01', -3000, 'TO CASH ISA', { category: 'savings-transfer', counterpartyAccountId: 'cash-isa' }),
      ],
      'test',
    );
    await store.addBalances([{ id: 'bal_0000000000000002', accountId: 'lisa', date: '2026-09-01', balance: 5000, currency: 'GBP', kind: 'screenshot', taxYearContributions: 2000, taxYear: '2026/27', source: {}, createdAt: stamp }], 'test');
    const a = allowances(store, '2026/27', '2026-09-29');
    expect(a.isa.used).toBe(10_000);
    expect(a.isa.remaining).toBe(10_000);
    expect(a.isa.cashUsed).toBe(3000);
    expect(a.lisa).toMatchObject({ contributed: 2000, remaining: 2000, bonusEarned: 500, bonusReceived: 0, bonusStillDue: 500 });
  });
});
