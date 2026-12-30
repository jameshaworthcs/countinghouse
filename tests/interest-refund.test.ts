// Interest you were charged, paid back to you, is a refund: not savings interest, which is taxed
// (docs/DECISIONS.md, "Interest paid back"). Every name and amount is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { interestOf } from '../src/server/analytics/allowances';
import { categoriseInputOf, categoriserFor } from '../src/server/categoriser';
import { transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { matchMerchant } from '../src/shared/merchants';
import type { Account, Transaction } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type']): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp });

describe('interest paid back to you', () => {
  it.each(['INTEREST REFUND', 'OVERDRAFT INTEREST REFUND', 'MORTGAGE INTEREST REFUNDED', 'PURCHASE INTEREST REFUND', 'LOAN INTEREST REBATE', 'REFUND OF INTEREST', 'REFUND OF OVERDRAFT INTEREST', 'REFUND MORTGAGE INTEREST', 'INTEREST REVERSAL'])('%s is a refund', (description) => {
    expect(matchMerchant(description, 12)?.category).toBe('refunds');
  });

  it.each([
    'INTEREST FEE REFUND',
    'INTEREST CHARGE REVERSAL',
    'INTEREST CHARGED REFUND',
    'REFUND OF CREDIT CARD INTEREST',
    'REFUND CREDIT CARD INTEREST',
    'REFUND OF YOUR OVERDRAFT INTEREST',
    'INTEREST REFUNDS',
    'REVERSAL OF INTEREST',
    'REBATE OF INTEREST',
  ])('%s is a refund too', (description) => {
    expect(matchMerchant(description, 12)?.category).toBe('refunds');
  });

  // Paid to you on top of a refund, or earned by your savings: taxable, whatever way round it is said.
  it.each([
    'PPI INTEREST REFUND',
    'REFUND OF PPI INTEREST',
    'STATUTORY INTEREST REFUND',
    'COMPENSATION INTEREST REFUND',
    'SAVINGS INTEREST REVERSAL',
    'REVERSAL OF SAVINGS INTEREST',
    'GROSS INTEREST REVERSAL',
    'CREDIT INTEREST REVERSAL',
    'REFUND OF FEES PLUS INTEREST',
    'SAVINGS INTEREST',
    'REFUNDABLE DEPOSIT INTEREST',
    'INTEREST ON TAX REFUND',
  ])('%s is taxable interest', (description) => {
    expect(matchMerchant(description, 12)?.category).toBe('interest');
  });

  it.each(['INTEREST', 'GROSS INTEREST', 'INTEREST PAID', 'INTEREST EARNED', 'CREDIT INTEREST', 'INTEREST ON REFUND', 'PPI REFUND INTEREST'])('%s is still interest', (description) => {
    expect(matchMerchant(description, 12)?.category).toBe('interest');
  });

  it('HMRC’s own refund is still a tax refund, and interest charged is still a charge', () => {
    for (const description of ['HMRC INTEREST REFUND', 'HMRC REPAYMENT INTEREST']) expect(matchMerchant(description, 12)?.category).toBe('tax-refund');
    expect(matchMerchant('PURCHASE INTEREST', -12)?.category).toBe('interest-charges');
  });
});

describe('the year’s taxable interest', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-interest-refund-'));
    store = await Store.open(path.join(dir, 'data'));
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** The year's taxable interest from these rows, categorised as an import does. */
  async function taxable(rows: [accountId: string, amount: number, description: string][]): Promise<number> {
    await store.setAccounts([acct('current', 'current'), acct('card', 'credit_card')]);
    const c = categoriserFor(store);
    await store.addTransactions(
      rows.map(([accountId, amount, description], i) => {
        const t: Transaction = { id: transactionId(accountId, '2026-06-01', amount, description, i), accountId, date: '2026-06-01', amount, currency: 'GBP', description, source: {} };
        const { category } = c.categorise(categoriseInputOf(t));
        return category ? { ...t, category } : t;
      }),
      't',
    );
    return interestOf(store, taxYear(2026)).minor;
  }

  it('has only what your savings earned', async () => {
    expect(
      await taxable([
        ['current', 30, 'GROSS INTEREST'],
        ['current', 500, 'MORTGAGE INTEREST REFUND'],
        ['current', 50, 'INTEREST FEE REFUND'],
        ['card', 20, 'PURCHASE INTEREST REFUND'],
        ['card', 40, 'REFUND OF CREDIT CARD INTEREST'],
      ]),
    ).toBe(3000);
  });

  it('keeps interest added to compensation', async () => {
    expect(
      await taxable([
        ['current', 50, 'PPI INTEREST REFUND'],
        ['current', 50, 'STATUTORY INTEREST REFUND'],
      ]),
    ).toBe(10_000);
  });
});
