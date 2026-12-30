// What you usually pay on a credit card a month (docs/FORMULAS.md §4, "Debts"), from the card's own rows:
// its repayments, and never a refund or cashback put on it. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { debtPayment } from '../src/server/analytics/debts';
import { transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Account, Transaction } from '../src/shared/schema';

const NOW = '2026-12-15';
const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type']): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp });
let dir: string;
let store: Store;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-card-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('current', 'current'), acct('card', 'credit_card')]);
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

let n = 0;
const add = (accountId: string, rows: [date: string, amount: number, extra?: Partial<Transaction>][]) =>
  store.addTransactions(rows.map(([date, amount, extra]) => ({ id: transactionId(accountId, date, amount, 'EXAMPLE ROW', n++), accountId, date, amount, currency: 'GBP', description: 'EXAMPLE ROW', categorisedBy: 'user' as const, source: {}, createdAt: stamp, ...extra })), 'test');
const usual = () => debtPayment(store, store.account('card')!, NOW);
const PAID = { category: 'credit-card-payment' };

describe('what you usually pay on a credit card', () => {
  it('leaves out refunds and cashback on the card', async () => {
    await add('card', [
      ['2026-09-05', 200, PAID], ['2026-10-05', 200, PAID], ['2026-11-05', 200, PAID],
      ['2026-09-12', 340, { category: 'clothing' }], ['2026-10-12', 90, { category: 'refunds' }], ['2026-11-12', 15, { category: 'other-income' }],
    ]);
    expect(usual()).toMatchObject({ monthly: 200 });
    expect(usual()!.basis).toContain('3 months');
  });

  it('is not known from a refund alone', async () => {
    await add('card', [['2026-11-12', 340, { category: 'refunds' }]]);
    expect(usual()).toBeUndefined();
  });

  it('looks to your other accounts when the card’s own rows are only refunds', async () => {
    await add('card', [['2026-11-12', 340, { category: 'refunds' }]]);
    await add('current', [['2026-10-05', -120, { ...PAID, counterpartyAccountId: 'card' }], ['2026-11-05', -120, { ...PAID, counterpartyAccountId: 'card' }]]);
    expect(usual()).toMatchObject({ monthly: 120, outflow: 120 });
  });

  it('still counts a transfer to the card, and money in that nothing categorises', async () => {
    await add('card', [['2026-10-05', 150, { transferGroup: 'tg_example' }], ['2026-11-05', 150, { categorisedBy: undefined }]]);
    expect(usual()).toMatchObject({ monthly: 150 });
  });
});
