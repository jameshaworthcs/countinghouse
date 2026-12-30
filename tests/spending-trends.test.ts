// Which category trends the Spending page gives (docs/FORMULAS.md §10): the ones that moved most, with a
// category you stopped spending in among them. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spending } from '../src/server/analytics/spending';
import { transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { addMonths, endOfMonth } from '../src/shared/dates';
import type { Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-trends-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts(['current', 'card'].map((id) => ({ id, name: id, type: id === 'card' ? ('credit_card' as const) : ('current' as const), currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp })));
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const spent = (accountId: string, date: string, amount: number, category: string, description = category.toUpperCase()): Transaction => ({ id: transactionId(accountId, date, -amount, description, 0), accountId, date, amount: -amount, currency: 'GBP', description, category, categorisedBy: 'user', source: {}, createdAt: stamp });

async function trendsOf(rows: Transaction[], to = '2026-08-31') {
  await store.addTransactions(rows, 'test');
  return spending(store, '2026-06-01', to).signals.filter((s) => s.id.startsWith('trend-'));
}

/** A year to August 2026: each category's spending a month in its first 9 months, then in its last 3. */
async function trends(monthly: Record<string, [before: number, after: number]>) {
  const rows: Transaction[] = [];
  for (let m = 0; m < 12; m++) {
    const first = addMonths('2025-09-01', m);
    for (const [category, [before, after]] of Object.entries({ rent: [1, 1] as [number, number], ...monthly })) {
      const each = m < 9 ? before : after;
      // The 1st and the last day, so every day of the month is covered.
      for (const date of each ? [first, endOfMonth(first)] : []) rows.push(spent('current', date, each / 2, category));
    }
  }
  return trendsOf(rows);
}

describe('category trends', () => {
  it('are the four that moved most, the most first', async () => {
    const found = await trends({ clothing: [100, 700], groceries: [300, 900], takeaway: [40, 70], trains: [40, 75], 'eating-out': [200, 80], coffee: [40, 80] });
    expect(found.map((s) => s.id)).toEqual(['trend-clothing', 'trend-groceries', 'trend-eating-out', 'trend-coffee']);
  });

  it('say so when spending in a category has stopped', async () => {
    const found = await trends({ gym: [45, 0], groceries: [300, 300] });
    expect(found.map((x) => [x.id, x.tone])).toEqual([['trend-gym', 'good']]);
    expect(found[0]!.title).toMatch(/down 100%$/);
    expect(found[0]!.detail).toMatch(/^£0 a month over the last 3 months, against £4\d before\.$/);
  });

  it('leave out what moved too little, or was too small to trend', async () => {
    expect(await trends({ groceries: [300, 330], coffee: [20, 200], parking: [31, 42] })).toEqual([]);
  });

  it.each(['2026-06-28', '2026-06-29'])('do not say a bill stopped when a card with data only to %s leaves its days uncovered', async (cardTo) => {
    const rows = [spent('card', '2025-09-01', 10, 'groceries'), spent('card', cardTo, 10, 'groceries')];
    for (let m = 0; m < 12; m++) {
      const first = addMonths('2025-09-01', m);
      const paid = first === '2026-02-01' ? '2026-02-28' : `${first.slice(0, 8)}30`;
      rows.push(spent('current', first, 1, 'coffee'), spent('current', paid, 900, 'rent'));
      // The gym really did stop: nothing on any day since May.
      if (m < 9) rows.push(spent('current', first, 45, 'gym'));
    }
    const found = await trendsOf(rows);
    expect(found.map((s) => s.id)).toEqual(['trend-gym']);
    expect(found[0]!.title).toMatch(/down 100%$/);
  });

  /** The current account has data on every day of the year to `to`; the card only to 28 June, 28 days of the last 3 months. */
  const cardBehind = (to = '2026-08-31') => [
    spent('current', '2025-09-01', 1, 'coffee'),
    spent('current', to, 1, 'coffee'),
    spent('card', '2025-09-01', 10, 'groceries'),
    spent('card', '2026-06-28', 10, 'groceries'),
  ];
  const monthly = (accountId: string, category: string, amount: number, day: string, months = 9) => Array.from({ length: months }, (_, m) => spent(accountId, `${addMonths('2025-09-01', m).slice(0, 8)}${addMonths('2025-09-01', m).slice(5, 7) === '02' ? '28' : day}`, amount, category));

  it('do not say a bill stopped when the account that paid it is behind', async () => {
    // The card's rent for June to August is not in the data at all. The gym, on the account that is up to date, did stop.
    const found = await trendsOf([...cardBehind(), ...monthly('card', 'rent', 900, '30'), ...monthly('current', 'gym', 45, '10')]);
    expect(found.map((s) => s.id)).toEqual(['trend-gym']);
  });

  it('say a bill stopped when the account that paid it has closed', async () => {
    await store.setAccounts(store.accounts.map((a) => (a.id === 'card' ? { ...a, status: 'closed' as const, closedOn: '2026-06-28' } : a)));
    const found = await trendsOf([...cardBehind(), ...monthly('card', 'gym', 45, '10')]);
    expect(found.map((s) => s.id)).toEqual(['trend-gym']);
  });

  it('count refunds larger than what was spent lately', async () => {
    const found = await trendsOf([spent('current', '2025-09-01', 1, 'coffee'), spent('current', '2026-08-31', 1, 'coffee'), ...monthly('current', 'gifts', 100, '10'), spent('current', '2026-07-05', 50, 'gifts'), spent('current', '2026-07-20', -80, 'gifts')]);
    expect(found.map((s) => s.id)).toEqual(['trend-gifts']);
    expect(found[0]!.title).toMatch(/down 110%$/);
  });

  it('do not take a refund on a covered day for a bill that stopped, when it was paid on a day not covered', async () => {
    expect(await trendsOf([...cardBehind(), ...monthly('current', 'rent', 900, '30', 12), spent('current', '2026-06-15', -20, 'rent')])).toEqual([]);
  });

  it.each([
    ['a yearly bill', ['2025-10-10'], '2026-08-31'],
    ['two yearly bills', ['2025-10-10', '2025-11-12'], '2026-08-31'],
    ['a quarterly bill not due yet', ['2025-11-20', '2026-02-20', '2026-05-20'], '2026-08-05'],
    ['a quarterly bill a few days late', ['2025-11-20', '2026-02-20', '2026-05-20'], '2026-08-31'],
    ['a quarterly bill in four months of the nine', ['2025-09-01', '2025-12-01', '2026-03-02', '2026-05-31'], '2026-08-31'],
  ])('do not say %s stopped', async (_what, dates, to) => {
    const rows = dates.map((d) => spent('current', d, 600, 'insurance'));
    expect(await trendsOf([spent('current', '2025-09-01', 1, 'coffee'), spent('current', to, 1, 'coffee'), ...rows], to)).toEqual([]);
  });

  it.each([
    ['a monthly bill, early in the month', ['2025-12-10', '2026-01-10', '2026-02-10', '2026-03-10', '2026-04-10', '2026-05-10'], '2026-08-05'],
    ['a monthly bill begun in March', ['2026-03-10', '2026-04-10', '2026-05-10'], '2026-08-31'],
    ['a quarterly bill, its next one long overdue', ['2025-09-05', '2025-12-05', '2026-03-05'], '2026-08-31'],
  ])('say %s stopped', async (_what, dates, to) => {
    const rows = dates.map((d) => spent('current', d, 120, 'insurance'));
    const found = await trendsOf([spent('current', '2025-09-01', 1, 'coffee'), spent('current', to, 1, 'coffee'), ...rows], to);
    expect(found.map((s) => s.id)).toEqual(['trend-insurance']);
    expect(found[0]!.title).toMatch(/down 100%$/);
  });

  /** Three policies in one category, each paid once a year. */
  const policies: [date: string, payee: string][] = [
    ['2025-10-10', 'Example Car Cover'],
    ['2026-01-10', 'Example Home Cover'],
    ['2026-03-10', 'Example Pet Cover'],
  ];
  const covered = [spent('current', '2025-09-01', 1, 'coffee'), spent('current', '2026-08-31', 1, 'coffee')];

  it.each(['payee', 'description'])('do not take yearly bills to different payees for one that stopped, told apart by %s', async (by) => {
    const rows = policies.map(([date, payee]) => (by === 'payee' ? { ...spent('current', date, 400, 'insurance'), payee } : spent('current', date, 400, 'insurance', payee.toUpperCase())));
    expect(await trendsOf([...covered, ...rows])).toEqual([]);
  });

  it('do not take payments that name no one for one bill', async () => {
    expect(await trendsOf([...covered, ...policies.map(([date]) => spent('current', date, 400, 'insurance', 'Outgoing transaction'))])).toEqual([]);
  });

  it('say a monthly bill stopped when yearly ones share its category, however its payee is written', async () => {
    const yearly = policies.map(([date, payee]) => ({ ...spent('current', date, 400, 'insurance'), payee }));
    const cancelled = ['2026-03-20', '2026-04-20', '2026-05-20'].map((date, i) => (i === 1 ? spent('current', date, 45, 'insurance', 'EXAMPLE PHONE COVER') : { ...spent('current', date, 45, 'insurance'), payee: 'Example phone cover' }));
    const found = await trendsOf([...covered, ...yearly, ...cancelled]);
    expect(found.map((s) => s.id)).toEqual(['trend-insurance']);
    expect(found[0]!.title).toMatch(/down 100%$/);
  });

  it.each(['as listed', 'reversed'])('are the same four when five moved equally, with the rows %s', async (order) => {
    const five = ['clothing', 'coffee', 'eating-out', 'groceries', 'takeaway'].map((c): [string, [number, number]] => [c, [100, 200]]);
    const found = await trends(Object.fromEntries(order === 'reversed' ? five.reverse() : five));
    expect(found.map((s) => s.id)).toEqual(['trend-clothing', 'trend-coffee', 'trend-eating-out', 'trend-groceries']);
  });
});
