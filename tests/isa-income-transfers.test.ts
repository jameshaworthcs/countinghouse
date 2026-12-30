// Interest, dividends and ISAs moved from another provider use no ISA allowance, whatever words of a
// payment in their rows also have (docs/INGESTION.md, wrapper flows). Every name and amount is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { categoriseInputOf, categoriserFor } from '../src/server/categoriser';
import { transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { CategoryIndex, defaultCategories } from '../src/shared/categories';
import { Categoriser } from '../src/shared/categorise';
import type { Account, Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const wrappers = [acct('cash-isa', 'cash_isa'), acct('shares-isa', 'stocks_isa'), acct('gia', 'gia'), acct('sipp', 'sipp')];
const categoriser = (accounts: Account[]) => new Categoriser([], new CategoryIndex(defaultCategories()), accounts, []);

describe('interest and dividends paid inside an account', () => {
  const c = categoriser(wrappers);

  it.each([
    ['Interest paid on deposit'],
    ['Interest on your deposits'],
    ['Interest payment in'],
    ['Deposit interest'],
    ['Cash interest deposit'],
    ['Interest', 'Deposit'],
    ['Dividend payment in'],
    ['Dividend · Bank transfer'],
    ['Income distribution payment in'],
    ['Interest paid on ISA transfer'],
    ['Interest paid on your subscriptions'],
    ['Monthly interest on your contributions'],
    ['Monthly interest', 'Deposit'],
    ['Annual interest', 'Deposit'],
    ['ISA interest', 'Deposit'],
    ['Interest added', 'Deposit'],
    ['Monthly interest May 2026', 'Deposit'],
    ['Quarterly dividend', 'Deposit'],
    ['Fund distribution', 'Deposit'],
    ['Monthly interest', 'Bank transfer'],
  ])('%s (%s) is income, not money paid in', (description, type?: string) => {
    for (const a of wrappers) expect(c.categorise({ accountId: a.id, description, amount: 9.5, ...(type ? { type } : {}) }).category, a.id).toBe('investment-income');
  });

  it.each([
    ['Subscription - Fixed Interest Fund'],
    ['Contribution to Example Equity Income Fund'],
    ['Regular investment Example High Dividend Fund'],
    ['Fixed Interest Fund', 'Contribution'],
    ['Dividend-Growers Fund', 'Contribution'],
    ['Dividend - Growth Fund', 'Contribution'],
    ['Dividend Payment Fund', 'Contribution'],
    ['Dividend Payment Fund', 'Deposit'],
    ['Monthly interest', 'Subscription'],
    ['Dividend - Growth Fund', 'Direct debit'],
    ['Contribution to Fixed Interest on 5 May'],
    ['Contribution Fixed Interest payment'],
    ['Direct debit Fixed Interest deposit'],
    ['Deposit to Fixed Interest on 5 May'],
    ['Monthly Interest ISA', 'Deposit'],
    ['Deposit - interest paid monthly ISA'],
    ['Direct debit subscription'],
    ['Deposit'],
  ])('%s (%s) is still a contribution', (description, type?: string) => {
    for (const a of wrappers) expect(c.categorise({ accountId: a.id, description, amount: 200, ...(type ? { type } : {}) }).category, a.id).toBe('contribution');
  });
});

describe('an ISA moved from another provider', () => {
  const here = acct('cash-isa', 'cash_isa', { institutionId: 'nationwide' });
  const current = acct('current', 'current', { institutionId: 'santander' });
  const moved = ['Transfer of ISA from Santander', 'Transfer of your Cash ISA from Santander', 'ISA transfer from Santander'];

  it.each(moved)('%s is a transfer', (description) => {
    for (const accounts of [[here], [here, current], [acct('cash-isa', 'stocks_isa'), current]]) {
      const got = categoriser(accounts).categorise({ accountId: 'cash-isa', description, amount: 5000 });
      expect(got.category).toBe('transfer');
      expect(got.counterpartyAccountId).toBeUndefined();
    }
  });

  it.each([
    ['Transfer of ISA from Santander', 'Deposit'],
    ['ISA transfer from Santander', 'Deposit'],
    ['ISA Transfer In', 'Bank transfer'],
    ['ISA Transfer In - previous years’ subscriptions'],
  ])('%s (%s) is a transfer, whatever general type the bank gave it', (description, type?: string) => {
    for (const accounts of [[here], [here, current]]) expect(categoriser(accounts).categorise({ accountId: 'cash-isa', description, amount: 5000, ...(type ? { type } : {}) }).category).toBe('transfer');
  });

  it.each([
    ['Transfer of ISA subscription from Santander'],
    ['Transfer of monthly ISA subscription from Santander'],
    ['Transfer of monthly ISA payment from Santander'],
    ['Payment to ISA transfer from Santander'],
    ['Direct debit ISA transfer from Santander'],
    ['Transfer of ISA from Santander', 'Contribution'],
    ['ISA transfer from Santander', 'Subscription'],
  ])('%s (%s) is money paid in from your current account', (description, type?: string) => {
    expect(categoriser([here, current]).categorise({ accountId: 'cash-isa', description, amount: 5000, ...(type ? { type } : {}) })).toMatchObject({ category: 'contribution', counterpartyAccountId: 'current' });
  });

  it('a subscription is one with no current account of yours there', () => {
    for (const description of ['Transfer of ISA subscription from Santander', 'Payment to ISA transfer from Santander']) expect(categoriser([here]).categorise({ accountId: 'cash-isa', description, amount: 5000 }).category, description).toBe('contribution');
    expect(categoriser(wrappers).categorise({ accountId: 'sipp', description: 'Transfer of pension contribution from Example Bank', amount: 5000 }).category).toBe('contribution');
  });

  it('is linked to your own ISA there', () => {
    const old = acct('old-isa', 'cash_isa', { institutionId: 'santander' });
    for (const description of moved) expect(categoriser([here, current, old]).categorise({ accountId: 'cash-isa', description, amount: 5000 })).toMatchObject({ category: 'transfer', counterpartyAccountId: 'old-isa' });
  });

  it('money from your current account is still a contribution', () => {
    expect(categoriser([here, current]).categorise({ accountId: 'cash-isa', description: 'Transfer from Santander', amount: 500 })).toMatchObject({ category: 'contribution', counterpartyAccountId: 'current' });
    // Named by its alias, it is that account, whatever you called the payment.
    const named = { ...current, aliases: ['Everyday'] };
    expect(categoriser([here, named]).categorise({ accountId: 'cash-isa', description: 'ISA transfer from Everyday', amount: 500 })).toMatchObject({ category: 'contribution', counterpartyAccountId: 'current' });
    // A card is not an ISA.
    expect(categoriser([here]).categorise({ accountId: 'cash-isa', description: 'Deposit by Visa transfer', amount: 500 }).category).toBe('contribution');
  });

  it('money sent to your ISA is not an ISA moved', () => {
    expect(categoriser([here, current]).categorise({ accountId: 'cash-isa', description: 'Transfer of funds from Santander to ISA', amount: 500 })).toMatchObject({ category: 'contribution', counterpartyAccountId: 'current' });
  });

  it('moved away is a transfer, and money taken out is still a withdrawal', () => {
    const c = categoriser([here, current]);
    for (const description of ['Transfer of ISA to Santander', 'ISA Transfer Out', 'ISA transfer out to Santander']) expect(c.categorise({ accountId: 'cash-isa', description, amount: -5000 }).category, description).toBe('transfer');
    for (const description of ['Transfer to Santander', 'ISA transfer to Santander', 'Withdrawal', 'Transfer out', 'ISA transfer out to nominated account']) expect(c.categorise({ accountId: 'cash-isa', description, amount: -500 }).category, description).toBe('withdrawal');
    for (const description of ['ISA Transfer Out', 'Transfer of ISA to Santander']) expect(c.categorise({ accountId: 'cash-isa', description, type: 'Withdrawal', amount: -5000 }).category, description).toBe('transfer');
  });

  it('the fee for moving one is a fee', () => {
    for (const type of [undefined, 'Withdrawal', 'Fee'])
      for (const description of ['ISA transfer out fee', 'ISA transfer out fee Santander', 'Charge for transfer of ISA to Santander']) expect(categoriser([here, current]).categorise({ accountId: 'cash-isa', description, amount: -25, ...(type ? { type } : {}) }).category, `${description} (${type})`).toBe('investment-fee');
    expect(categoriser([here]).categorise({ accountId: 'cash-isa', description: 'ISA transfer out - no fee', amount: -5000 }).category).toBe('transfer');
  });

  it('a pension moved is a transfer too', () => {
    expect(categoriser(wrappers).categorise({ accountId: 'sipp', description: 'Transfer of pension from Example Provider', amount: 5000 }).category).toBe('transfer');
  });
});

describe('the year’s ISA allowance', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-isa-income-'));
    store = await Store.open(path.join(dir, 'data'));
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** The allowance used by these rows of a flexible cash ISA, with a current account at Santander. */
  async function used(rows: [date: string, amount: number, description: string, type?: string][]): Promise<number> {
    await store.setAccounts([acct('isa', 'cash_isa', { institutionId: 'nationwide', flexibleIsa: true }), acct('current', 'current', { institutionId: 'santander' })]);
    const c = categoriserFor(store);
    await store.addTransactions(
      rows.map(([date, amount, description, type], i) => {
        const t: Transaction = { id: transactionId('isa', date, amount, description, i), accountId: 'isa', date, amount, currency: 'GBP', description, ...(type ? { type } : {}), source: {} };
        const { category } = c.categorise(categoriseInputOf(t));
        return category ? { ...t, category } : t;
      }),
      't',
    );
    return allowances(store, '2026/27', '2026-09-29').isa.used;
  }

  // Flexible: money taken out gives its allowance back, but an ISA moved away does not.
  it('has only what you paid in', async () => {
    expect(
      await used([
        ['2026-04-20', 1000, 'Deposit'],
        ['2026-05-01', 9000, 'Transfer of ISA from Santander'],
        ['2026-06-01', 40, 'Interest paid on deposit'],
        ['2026-07-01', 60, 'Dividend payment in'],
        ['2026-08-01', -700, 'ISA Transfer Out'],
      ]),
    ).toBe(1000);
  });

  it('has only what you paid in when the bank gives every row a general type', async () => {
    expect(
      await used([
        ['2026-04-20', 10_000, 'Deposit', 'Deposit'],
        ['2026-05-01', 9000, 'Transfer of ISA from Santander', 'Deposit'],
        ['2026-05-02', 8000, 'ISA Transfer In', 'Bank transfer'],
        ['2026-06-01', 40, 'Monthly interest', 'Deposit'],
        ['2026-07-01', 60, 'Quarterly dividend', 'Deposit'],
        ['2026-08-01', -7000, 'ISA Transfer Out', 'Withdrawal'],
      ]),
    ).toBe(10_000);
  });

  it.each([
    ['Transfer of ISA subscription from Santander'],
    ['Transfer of monthly ISA subscription from Santander'],
    ['Payment to ISA transfer from Santander'],
    ['Contribution to Fixed Interest on 5 May'],
    ['Contribution Fixed Interest payment'],
    ['Direct debit Fixed Interest deposit'],
    ['Dividend - Growth Fund', 'Contribution'],
    ['Dividend Payment Fund', 'Contribution'],
  ])('counts %s (%s)', async (description, type?: string) => {
    expect(await used([['2026-05-05', 5000, description, type]])).toBe(5000);
  });
});
