// A general investment account's interest: rows marked Interest and rows marked Investment income but
// worded as interest are both savings interest, each counted once, and an interest certificate stands for
// them all (docs/FORMULAS.md §11). Every name and amount is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, dividendsOf, interestOf } from '../src/server/analytics/allowances';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { Store } from '../src/server/store';
import type { Account, Figure, Transaction } from '../src/shared/schema';
import { parseTaxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const YEAR = '2025/26';
const ty = parseTaxYear(YEAR)!;
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, type: Account['type']): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp });
const row = (amount: number, category: string, description: string, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId: 'platform', date: '2025-07-01', amount, currency: 'GBP', description, category, source: {}, ...extra });
const certificate = (amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind: 'interest_paid', label: 'Interest certificate', amount, currency: 'GBP', accountId: 'platform', source: {}, createdAt: stamp, ...extra });

describe('a general investment account with interest under two categories', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-gia-interest-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct('platform', 'gia'), acct('isa', 'stocks_isa'), acct('saver', 'savings')]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const marked = () => row(30, 'interest', 'Interest on cash');
  const asIncome = () => row(20, 'investment-income', 'Share lending interest', { date: '2025-08-01' });
  const box2 = () => taxReturn(store, YEAR, undefined, '2026-11-25')!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:2')?.value;

  it('counts both, in the total, the allowance and the return', async () => {
    const rows = [marked(), asIncome()];
    await store.addTransactions(rows, 'test');
    const found = interestOf(store, ty);
    expect(found).toMatchObject({ minor: 5000, lines: [{ accountId: 'platform', amount: 50, source: 'transactions' }], unsure: [] });
    expect(found.counted.rows.map((t) => t.id).sort()).toEqual(rows.map((t) => t.id).sort());
    expect(allowances(store, YEAR, '2026-11-25').savings.interest).toBe(50);
    expect(box2()).toBe(50);
  });

  it('leaves out a dividend, other income, a charge, another year and an ISA', async () => {
    await store.addTransactions(
      [
        marked(),
        asIncome(),
        row(400, 'investment-income', 'Dividend · Example Holdings'),
        row(60, 'investment-income', 'Interest distribution · Example Bond Fund'),
        row(5, 'investment-income', 'Free share promotion'),
        row(-7, 'investment-income', 'Interest on cash'),
        row(90, 'investment-income', 'Interest on cash', { date: '2026-04-06' }),
        row(80, 'investment-income', 'Interest on cash', { accountId: 'isa' }),
        // Not an account of investments: only its Interest rows are interest.
        row(70, 'investment-income', 'Interest on cash', { accountId: 'saver' }),
      ],
      'test',
    );
    expect(interestOf(store, ty).minor).toBe(5000);
    // What is worded as a dividend is one, and in no interest.
    expect(dividendsOf(store, ty).minor).toBe(46_000);
  });

  it.each([
    ['the same as both together', 50],
    ['more than them, as the records are short', 55],
  ])('a certificate for the year, %s, stands for both', async (_, amount) => {
    await store.addTransactions([marked(), asIncome()], 'test');
    await store.addFigures([certificate(amount, { taxYear: YEAR })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: amount * 100, lines: [{ accountId: 'platform', amount, source: 'figure' }], counted: { rows: [] }, unsure: [] });
    expect(box2()).toBe(amount);
  });

  it('two certificates for the year, one for each, stand for both', async () => {
    await store.addTransactions([marked(), asIncome()], 'test');
    await store.addFigures([certificate(30, { taxYear: YEAR }), certificate(20, { taxYear: YEAR, label: 'Share lending interest' })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 5000, counted: { rows: [] }, unsure: [] });
  });

  it('a certificate with only the year’s days that comes to both together agrees, and leaves nothing to check', async () => {
    await store.addTransactions([marked(), asIncome()], 'test');
    await store.addFigures([certificate(50, { periodStart: ty.start, periodEnd: ty.end })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 5000, unsure: [] });
  });

  it('one that comes to only the rows marked Interest is said, and never added to them', async () => {
    await store.addTransactions([marked(), asIncome()], 'test');
    await store.addFigures([certificate(30, { periodStart: ty.start, periodEnd: ty.end })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 5000, unsure: [{ figure: { amount: 30 } }] });
  });

  it.each(['Interest', 'INTEREST', 'Gross interest', 'Bond interest', 'Bank interest', 'Interest on cash', 'Interest: July', 'Share-lending interest'])('counts investment income worded “%s”, on its own and beside a row marked Interest', async (description) => {
    await store.addTransactions([row(20, 'investment-income', description)], 'test');
    expect(interestOf(store, ty).minor).toBe(2000);
    await store.addTransactions([marked()], 'test');
    expect(interestOf(store, ty).minor).toBe(5000);
  });

  it.each(['Pinterest Inc', 'PINTEREST INC', 'Dividend', 'Distribution', 'Interest distribution', 'Rebate'])('does not count investment income worded “%s”, on its own or beside interest', async (description) => {
    await store.addTransactions([row(400, 'investment-income', description)], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 0, lines: [] });
    await store.addTransactions([marked(), asIncome()], 'test');
    expect(interestOf(store, ty).minor).toBe(5000);
    expect(box2()).toBe(50);
  });

  it('a company with “interest” inside its name is not in what a certificate is compared with', async () => {
    await store.addTransactions([marked(), asIncome(), row(400, 'investment-income', 'Pinterest Inc')], 'test');
    await store.addFigures([certificate(50, { periodStart: ty.start, periodEnd: ty.end })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 5000, unsure: [] });
    // One that names the year stands for the interest alone.
    await store.addFigures([certificate(55, { taxYear: YEAR })], 'test');
    expect(interestOf(store, ty)).toMatchObject({ minor: 5500, counted: { rows: [] } });
  });

  it('comes to the same whichever of the two each row is under', async () => {
    let year = 2010;
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ pence: fc.integer({ min: 1, max: 100_000 }), income: fc.boolean() }), { minLength: 1, maxLength: 8 }), async (list) => {
        const y = parseTaxYear(`${year}/${String((year + 1) % 100).padStart(2, '0')}`)!;
        year++;
        await store.addTransactions(list.map(({ pence, income }) => row(pence / 100, income ? 'investment-income' : 'interest', 'Interest on cash', { date: y.start })), 'test');
        expect(interestOf(store, y).minor).toBe(list.reduce((x, r) => x + r.pence, 0));
      }),
      { numRuns: 15 },
    );
  });
});
