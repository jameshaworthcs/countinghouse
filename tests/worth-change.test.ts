// Why the total changed (docs/FORMULAS.md §9; analytics/worth-change.ts): the parts add up to the change
// to the penny whatever the data, nothing on record is called unexplained, and what is unexplained is
// said with its account and days. Every name, rate and amount here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { isMoneyField, moneyIn } from '../src/server/agents/known-figures';
import { Analytics } from '../src/server/analytics';
import { BalanceEngine } from '../src/server/analytics/balances';
import { estateOn } from '../src/server/analytics/estate';
import { changePeriods, worthChange } from '../src/server/analytics/worth-change';
import { createApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { Store } from '../src/server/store';
import type { WorthChangePartId } from '../src/shared/api';
import { defaultCategories } from '../src/shared/categories';
import { addDays, formatDate, today } from '../src/shared/dates';
import { fromMinor, toMinor } from '../src/shared/money';
import { ResearchSchema, type Account, type BalanceSnapshot, type HoldingsSnapshot, type Research, type Transaction } from '../src/shared/schema';
import { needsCheck } from '../src/web/lib/worth-change';

const stamp = '2026-01-01T00:00:00+00:00';
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: `Example ${id}`, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const tx = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount, currency: 'GBP', description: 'EXAMPLE PAYMENT', source: {}, ...extra });
const bal = (accountId: string, date: string, balance: number, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: `bal_${hex()}`, accountId, date, balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp, ...extra });
const rates = (points: [string, number][]): Research =>
  ResearchSchema.parse({ id: `res_${hex()}`, kind: 'fx.rates', subject: { topic: 'fx:USD' }, asOf: '2026-01-01', sources: [{ title: 'Example published rates' }], confidence: 'high', data: { base: 'USD', quote: 'GBP', points: points.map(([date, rate]) => ({ date, rate })) }, provenance: { setBy: 'agent' }, createdAt: stamp });

interface Data {
  accounts: Account[];
  rows?: Transaction[];
  balances?: BalanceSnapshot[];
  research?: Research[];
  holdings?: HoldingsSnapshot[];
  fx?: Record<string, number>;
}

/** What the figures read of a store, in memory: the property runs hundreds. */
function memory(d: Data): Store {
  const by = <T extends { accountId: string; date: string }>(list: T[] = []) => {
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
    return (id?: string) => (id ? sorted.filter((x) => x.accountId === id) : sorted);
  };
  const rows = by(d.rows);
  return {
    accounts: d.accounts,
    account: (id: string) => d.accounts.find((a) => a.id === id),
    transactions: rows,
    transaction: (id: string) => rows().find((t) => t.id === id),
    balances: by(d.balances),
    holdings: by(d.holdings),
    settings: { fx: d.fx ?? {} },
    research: d.research ?? [],
    instruments: [],
    figures: [],
    coverageConfirmations: [],
    companies: [],
    company: () => undefined,
    imports: [],
    categories: defaultCategories(),
  } as unknown as Store;
}

/** The change, with what must hold of every one checked. */
function change(d: Data, since: string, to: string, live?: Parameters<typeof worthChange>[4]) {
  const store = memory(d);
  const engine = new BalanceEngine(store);
  const r = worthChange(store, engine, since, to, live);
  // The totals are the estate's own, worked out apart from the parts.
  expect(r.start).toBe(estateOn(store, engine, since).total);
  expect(r.end).toBe(estateOn(store, engine, to, live).total);
  expect(toMinor(r.change)).toBe(toMinor(r.end) - toMinor(r.start));
  // The parts add up to the change, and each part's items to it, to the penny.
  expect(r.parts.reduce((s, p) => s + toMinor(p.amount), 0)).toBe(toMinor(r.change));
  for (const p of r.parts) expect(p.items.reduce((s, i) => s + toMinor(i.amount), 0), p.id).toBe(toMinor(p.amount));
  // Never by the last resort: every account's pence went somewhere for a reason.
  expect(r.parts.flatMap((p) => p.items).filter((i) => i.reason === 'other')).toEqual([]);
  const part = (id: WorthChangePartId) => r.parts.find((p) => p.id === id)!;
  expect(toMinor(part('saved').amount)).toBe(toMinor(r.income) - toMinor(r.spending));
  return { ...r, part, amounts: Object.fromEntries(r.parts.filter((p) => p.amount).map((p) => [p.id, p.amount])) };
}

const SINCE = '2026-05-31';
const TO = '2026-06-30';

describe('ordinary money', () => {
  it('is income less spending, with transfers between accounts nothing', () => {
    const r = change(
      {
        accounts: [acct('bank', 'current'), acct('saver', 'savings'), acct('card', 'credit_card')],
        balances: [bal('bank', SINCE, 1000), bal('saver', SINCE, 500), bal('card', SINCE, -100)],
        rows: [
          tx('bank', '2026-05-31', -5, { category: 'groceries' }), // in the start total already
          tx('bank', '2026-06-01', 2000, { category: 'salary' }),
          tx('bank', '2026-06-05', -300, { category: 'transfer', transferGroup: 'tg_a' }),
          tx('saver', '2026-06-06', 300, { category: 'transfer', transferGroup: 'tg_a' }),
          tx('card', '2026-06-10', -40.25, { category: 'groceries' }),
          tx('card', '2026-06-12', 10, { category: 'refunds' }),
          tx('bank', '2026-06-20', -100, { category: 'credit-card-payment', counterpartyAccountId: 'card' }),
          tx('card', '2026-06-22', 100, { category: 'credit-card-payment' }),
          tx('bank', '2026-06-30', -20, { category: 'groceries' }), // the last day counts
        ],
      },
      SINCE,
      TO,
    );
    expect(r).toMatchObject({ income: 2000, spending: 50.25, complete: true });
    expect(r.amounts).toEqual({ saved: 1949.75 });
    expect(r.part('saved').items.map((i) => [i.accountId, i.amount, i.count])).toEqual([['bank', 1980, 2], ['card', -30.25, 2]]);
    expect(r.part('saved').items[0]!.rows!.map((x) => x.amount)).toEqual([2000, -20]);
  });

  it('puts each line of a split payment where it belongs', () => {
    const splits = [{ amount: -30.01, category: 'groceries' }, { amount: -50, category: 'savings-transfer' }];
    const r = change({ accounts: [acct('bank', 'current')], balances: [bal('bank', SINCE, 1000)], rows: [tx('bank', '2026-06-05', -100, { category: 'eating-out', splits })] }, SINCE, TO);
    expect(r.amounts).toEqual({ saved: -50, transfers: -50 });
  });
});

describe('transfers that do not cancel out', () => {
  const accounts = [acct('bank', 'current'), acct('saver', 'savings'), acct('loan', 'student_loan', { includeInNetWorth: false }), acct('isa', 'stocks_isa')];
  const balances = [bal('bank', SINCE, 1000), bal('saver', SINCE, 500)];
  const pair = (out: string, back: string) => [tx('bank', out, -300, { category: 'transfer', transferGroup: 'tg_x' }), tx('saver', back, 300, { category: 'transfer', transferGroup: 'tg_x' })];

  it('says when the other side is after the period, or was before it', () => {
    const late = change({ accounts, balances, rows: pair('2026-06-30', '2026-07-01') }, SINCE, TO);
    expect(late.part('transfers')).toMatchObject({ amount: -300, items: [{ reason: 'other-side-later', accountId: 'bank', other: { accountId: 'saver', name: 'Example saver' } }] });
    const early = change({ accounts, balances, rows: pair('2026-05-31', '2026-06-01') }, SINCE, TO);
    expect(early.part('transfers')).toMatchObject({ amount: 300, items: [{ reason: 'other-side-earlier', accountId: 'saver', other: { accountId: 'bank' } }] });
  });

  it('says when the other account is not in the total, or there is none', () => {
    const r = change({ accounts, balances, rows: [tx('bank', '2026-06-03', 1500, { category: 'transfer', counterpartyAccountId: 'loan' }), tx('bank', '2026-06-09', -80, { category: 'transfer', payee: 'Example Elsewhere' })] }, SINCE, TO);
    expect(r.amounts).toEqual({ transfers: 1420 });
    expect(r.part('transfers').items).toMatchObject([
      { reason: 'other-side-not-counted', amount: 1500, other: { accountId: 'loan' } },
      { reason: 'other-side-missing', amount: -80, other: { name: 'Example Elsewhere' } },
    ]);
  });

  it('takes what an investment’s value took in for a transfer, not growth, and says when it has not yet', () => {
    const sent = tx('bank', '2026-06-10', -200, { category: 'investment-transfer', counterpartyAccountId: 'isa' });
    const held = change({ accounts, balances: [...balances, bal('isa', '2026-05-30', 5000), bal('isa', '2026-06-28', 5260)], rows: [sent] }, SINCE, TO);
    // Between two valuations the start is an estimate, so growth is the rest, whatever it is.
    expect(held.part('transfers').amount).toBe(0);
    const exact = change({ accounts, balances: [...balances, bal('isa', SINCE, 5000), bal('isa', TO, 5260)], rows: [sent] }, SINCE, TO);
    expect(exact.amounts).toEqual({ market: 60 });
    const notYet = change({ accounts, balances: [...balances, bal('isa', SINCE, 5000)], rows: [sent] }, SINCE, TO);
    expect(notYet.amounts).toEqual({ transfers: -200 });
    expect(notYet.part('transfers').items[0]).toMatchObject({ reason: 'other-side-not-in-value', other: { accountId: 'isa' } });
    expect(notYet.part('market').items).toMatchObject([{ reason: 'not-valued', accountId: 'isa', amount: 0, from: SINCE }]);
  });

  it('takes a savings balance that rose by just what was sent for the other side', () => {
    const sent = tx('bank', '2026-06-10', -200, { category: 'savings-transfer', counterpartyAccountId: 'saver' });
    expect(change({ accounts, balances: [...balances, bal('saver', '2026-06-20', 700)], rows: [sent] }, SINCE, TO).amounts).toEqual({});
    // A penny out, and it is not known to be that.
    expect(change({ accounts, balances: [...balances, bal('saver', '2026-06-20', 700.01)], rows: [sent] }, SINCE, TO).amounts).toEqual({ transfers: -200, unexplained: 200.01 });
  });

  it('says when the two sides are owned in different shares, or are not one amount', () => {
    const joint = acct('joint', 'savings', { ownershipShare: 0.5 });
    const sides = (back: number, to: string) => [tx('bank', '2026-06-05', -300, { category: 'transfer', transferGroup: 'tg_j' }), tx(to, '2026-06-05', back, { category: 'transfer', transferGroup: 'tg_j' })];
    const shared = change({ accounts: [...accounts, joint], balances: [...balances, bal('joint', SINCE, 0)], rows: sides(300, 'joint') }, SINCE, TO);
    expect(shared.part('transfers')).toMatchObject({ amount: -150, items: [{ reason: 'shares-differ' }] });
    const fee = change({ accounts, balances, rows: sides(298.5, 'saver') }, SINCE, TO);
    expect(fee.part('transfers')).toMatchObject({ amount: -1.5, items: [{ reason: 'amounts-differ' }] });
  });
});

describe('investments and exchange rates', () => {
  it('growth is what a value moved by beyond what was paid in, an employer’s part apart', () => {
    const r = change(
      {
        accounts: [acct('pension', 'workplace_pension')],
        balances: [bal('pension', SINCE, 10_000), bal('pension', TO, 10_700)],
        rows: [tx('pension', '2026-06-15', 200, { category: 'employer-contribution' }), tx('pension', '2026-06-15', 100, { category: 'contribution' }), tx('pension', '2026-06-16', -5, { category: 'investment-fee' })],
      },
      SINCE,
      TO,
    );
    expect(r.amounts).toEqual({ fromOutside: 200, transfers: 100, market: 400 });
    expect(r.part('market').items).toMatchObject([{ reason: 'valued', from: SINCE, to: TO }]);
    expect(r.part('market').estimated).toBeUndefined();
  });

  it('says when a value is stale, or an estimate between two', () => {
    const accounts = [acct('isa', 'stocks_isa')];
    const stale = change({ accounts, balances: [bal('isa', '2025-12-31', 8000)] }, SINCE, TO);
    expect(stale.change).toBe(0);
    expect(stale.part('market').items).toMatchObject([{ reason: 'not-valued', amount: 0, from: '2025-12-31' }]);
    const between = change({ accounts, balances: [bal('isa', '2025-12-31', 8000), bal('isa', '2026-12-31', 9000)] }, SINCE, TO);
    expect(between.part('market')).toMatchObject({ estimated: true, items: [{ reason: 'between-valuations', from: '2025-12-31', to: '2026-12-31', estimated: true }] });
    expect(between.part('market').amount).toBe(between.change);
  });

  it('a live reading is today’s value, and its move is the investment’s', () => {
    const now = today();
    const r = change({ accounts: [acct('isa', 'stocks_isa')], balances: [bal('isa', addDays(now, -10), 8000)] }, addDays(now, -5), now, { accountId: 'isa', value: 8123.45, at: `${now}T10:00:00+00:00`, feed: 'Example feed' });
    expect(r.amounts).toEqual({ market: 123.45 });
    expect(r.part('market').items[0]!.reason).toBe('live');
  });

  it('cash in another currency moves with the rate, apart from what was spent', () => {
    const r = change(
      {
        accounts: [acct('usd', 'current', { currency: 'USD' })],
        balances: [bal('usd', SINCE, 1000)],
        rows: [tx('usd', '2026-06-15', -100, { category: 'groceries' })],
        research: [rates([[SINCE, 0.8], ['2026-06-15', 0.75], [TO, 0.7]])],
      },
      SINCE,
      TO,
    );
    // £800 to £630; £75 spent; the rest is the rate.
    expect(r.amounts).toEqual({ saved: -75, currency: -95 });
  });

  it('a foreign investment’s own growth is apart from the rate’s', () => {
    const r = change({ accounts: [acct('gia', 'gia', { currency: 'USD' })], balances: [bal('gia', SINCE, 1000), bal('gia', TO, 1200)], research: [rates([[SINCE, 0.8], [TO, 0.75]])] }, SINCE, TO);
    expect(r.amounts).toEqual({ market: 160, currency: -60 });
  });

  it('a transfer between currencies leaves what the rates and the exchange cost', () => {
    const r = change(
      {
        accounts: [acct('bank', 'current'), acct('usd', 'savings', { currency: 'USD' })],
        balances: [bal('bank', SINCE, 1000), bal('usd', SINCE, 0)],
        rows: [tx('bank', '2026-06-10', -400, { category: 'transfer', transferGroup: 'tg_fx' }), tx('usd', '2026-06-10', 520, { category: 'transfer', transferGroup: 'tg_fx' })],
        research: [rates([[SINCE, 0.75], [TO, 0.7]])],
      },
      SINCE,
      TO,
    );
    // $520 at 0.75 is £390 when it lands, and £364 at the end.
    expect(r.amounts).toEqual({ transfers: -10, currency: -26 });
    expect(r.part('transfers').items).toMatchObject([{ reason: 'rates-differ' }]);
  });

  it('an account with no exchange rate is named, never counted as pounds', () => {
    const r = change({ accounts: [acct('usd', 'current', { currency: 'USD' })], balances: [bal('usd', SINCE, 1000), bal('usd', TO, 4000)] }, SINCE, TO);
    expect(r).toMatchObject({ change: 0, complete: false });
    expect(r.part('coverage').items).toMatchObject([{ reason: 'no-rate', accountId: 'usd', noRate: 'USD', amount: 0 }]);
  });
});

describe('accounts joining or leaving the total', () => {
  it('an account whose data starts in the period brings what it held, never growth or income', () => {
    const r = change(
      { accounts: [acct('bank', 'current'), acct('isa', 'stocks_isa')], balances: [bal('bank', '2026-06-10', 750), bal('isa', '2026-06-12', 5000), bal('isa', TO, 5100)], rows: [tx('bank', '2026-06-10', -50, { category: 'groceries' }), tx('bank', '2026-06-11', -20, { category: 'groceries' })] },
      SINCE,
      TO,
    );
    expect(r.complete).toBe(false);
    expect(r.amounts).toEqual({ coverage: 5800, saved: -70, market: 100 });
    expect(r.part('coverage').items).toMatchObject([{ reason: 'data-starts', accountId: 'isa', amount: 5000, to: '2026-06-12' }, { reason: 'data-starts', accountId: 'bank', amount: 800, to: '2026-06-10' }]);
  });

  it('an account opened with money sent from another is a transfer', () => {
    const accounts = [acct('bank', 'current'), acct('new', 'savings', { openedOn: '2026-06-09' })];
    const rows = [tx('bank', '2026-06-10', -600, { category: 'transfer', counterpartyAccountId: 'new' })];
    expect(change({ accounts, balances: [bal('bank', SINCE, 1000), bal('new', '2026-06-10', 600)], rows }, SINCE, TO).amounts).toEqual({});
    const other = change({ accounts, balances: [bal('bank', SINCE, 1000), bal('new', '2026-06-10', 650)], rows }, SINCE, TO);
    expect(other.amounts).toEqual({ transfers: -600, coverage: 650 });
    expect(other.part('coverage').items[0]).toMatchObject({ reason: 'opened' });
  });

  it('one with no data until later is named', () => {
    const r = change({ accounts: [acct('isa', 'stocks_isa')], balances: [bal('isa', '2026-09-01', 5000)] }, SINCE, TO);
    // Data from September says nothing of June.
    expect(r.part('coverage').items).toMatchObject([{ reason: 'no-data', accountId: 'isa', amount: 0, to: '2026-09-01' }]);
  });

  it('one closed with money in it takes it out of the total, and says where from', () => {
    const old = acct('old', 'savings', { status: 'closed', closedOn: '2026-06-15' });
    const held = change({ accounts: [old], balances: [bal('old', SINCE, 400)], rows: [tx('old', '2026-06-10', 1.5, { category: 'interest' }), tx('old', '2026-06-20', 9, { category: 'interest' })] }, SINCE, TO);
    expect(held.amounts).toEqual({ saved: 1.5, coverage: -401.5 });
    expect(held.part('coverage').items).toMatchObject([{ reason: 'closed', accountId: 'old', to: '2026-06-15' }]);
    // The day it starts from is its last.
    expect(change({ accounts: [{ ...old, closedOn: SINCE }], balances: [bal('old', SINCE, 400)] }, SINCE, TO).amounts).toEqual({ coverage: -400 });
    // Carried on by another: what left one joined the other.
    const next = acct('next', 'savings', { openedOn: '2026-06-16', continues: { accountId: 'old', from: '2026-06-16' } });
    const carried = change({ accounts: [old, next], balances: [bal('old', SINCE, 400), bal('next', '2026-06-16', 400)] }, SINCE, TO);
    expect(carried.change).toBe(0);
    expect(carried.part('coverage')).toMatchObject({ amount: 0, items: [{ accountId: 'next', amount: 400, other: { accountId: 'old' } }, { accountId: 'old', amount: -400, other: { accountId: 'next' } }] });
  });
});

describe('what nothing explains', () => {
  const accounts = [acct('bank', 'current')];

  it('is said with the account and the two balances it is between', () => {
    const r = change({ accounts, balances: [bal('bank', SINCE, 1000), bal('bank', '2026-06-20', 900)], rows: [tx('bank', '2026-06-10', -60, { category: 'groceries' })] }, SINCE, TO);
    expect(r.amounts).toEqual({ saved: -60, unexplained: -40 });
    expect(r.part('unexplained').items).toEqual([{ reason: 'balance-step', accountId: 'bank', name: 'Example bank', from: SINCE, to: '2026-06-20', amount: -40 }]);
  });

  it('a missing statement whose balances bracket the period is not split by guess', () => {
    // The step is at the later balance's day: before it, the balance is what the rows make it.
    const balances = [bal('bank', '2026-04-30', 1000), bal('bank', '2026-08-31', 300)];
    expect(change({ accounts, balances }, SINCE, TO).amounts).toEqual({});
    expect(change({ accounts, balances }, SINCE, '2026-08-31').amounts).toEqual({ unexplained: -700 });
  });

  it('a payment imported twice shows as spent twice and the balance out by one, with both rows', () => {
    const twice = [tx('bank', '2026-06-10', -60, { category: 'groceries' }), tx('bank', '2026-06-11', -60, { category: 'groceries' })];
    const r = change({ accounts, balances: [bal('bank', SINCE, 1000), bal('bank', TO, 940)], rows: twice }, SINCE, TO);
    expect(r.change).toBe(-60);
    expect(r.amounts).toEqual({ saved: -120, unexplained: 60 });
    expect(r.part('unexplained').items).toMatchObject([{ reason: 'possible-copy', count: 2 }]);
    expect(r.part('unexplained').items[0]!.rows!.map((x) => x.id).sort()).toEqual(twice.map((t) => t.id).sort());
  });

  it('a screenshot the next balance puts right is nothing missing', () => {
    const r = change({ accounts, balances: [bal('bank', SINCE, 1000), bal('bank', '2026-06-10', 990, { kind: 'screenshot' }), bal('bank', TO, 1000)] }, SINCE, TO);
    expect(r.part('unexplained')).toEqual({ id: 'unexplained', label: 'Not explained', amount: 0, items: [] });
  });

  it('a joint account’s half pennies are rounding, apart from a balance that is really out', () => {
    const joint = { accounts: [acct('joint', 'current', { ownershipShare: 0.5 })], rows: [tx('joint', '2026-06-03', -0.01, { category: 'groceries' })] };
    const pennies = change({ ...joint, balances: [bal('joint', SINCE, 10), bal('joint', '2026-06-20', 9.99)] }, SINCE, TO).part('unexplained');
    expect(pennies).toMatchObject({ amount: 0.01, items: [{ reason: 'rounding', amount: 0.01 }] });
    expect(needsCheck(pennies)).toBe(false);
    const gap = change({ ...joint, balances: [bal('joint', SINCE, 10), bal('joint', '2026-06-20', 5.99)] }, SINCE, TO).part('unexplained');
    expect(gap.items.map((i) => i.reason)).toEqual(['balance-step', 'rounding']);
    expect(needsCheck(gap)).toBe(true);
  });

  it('interest a loan’s documents state is explained, and only the rest is not', () => {
    const r = change(
      { accounts: [acct('loan', 'student_loan')], balances: [bal('loan', SINCE, -20_000, { taxYearInterest: 100, taxYear: '2026/27' }), bal('loan', TO, -20_085, { taxYearInterest: 175, taxYear: '2026/27' })] },
      SINCE,
      TO,
    );
    expect(r.amounts).toEqual({ interest: -75, unexplained: -10 });
  });
});

describe('whatever the data', () => {
  const day = fc.integer({ min: 0, max: 120 }).map((d) => addDays('2026-01-01', d));
  const pence = fc.integer({ min: -300_000, max: 300_000 }).filter((p) => p !== 0).map(fromMinor);
  const IDS = ['bank', 'joint', 'usd', 'loan', 'isa', 'gia', 'pension', 'out', 'yen', 'old'];
  const accountsArb = fc.record({ share: fc.constantFrom(0.5, 1 / 3, 0.37), opened: fc.option(day, { nil: undefined }), closed: fc.option(day, { nil: undefined }) }).map(({ share, opened, closed }) => [
    acct('bank', 'current'),
    acct('joint', 'savings', { ownershipShare: share, ...(opened ? { openedOn: opened } : {}) }),
    acct('usd', 'current', { currency: 'USD' }),
    acct('loan', 'student_loan'),
    acct('isa', 'stocks_isa', opened ? { openedOn: opened } : {}),
    acct('gia', 'gia', { currency: 'USD', ownershipShare: share }),
    acct('pension', 'workplace_pension', closed ? { closedOn: closed, status: 'closed' } : {}),
    acct('out', 'savings', { includeInNetWorth: false }),
    acct('yen', 'current', { currency: 'JPY' }),
    acct('old', 'savings', closed ? { closedOn: closed, status: 'closed' } : {}),
  ]);
  const rowsArb = fc.array(
    fc.record({ a: fc.constantFrom(...IDS), b: fc.constantFrom(...IDS), date: day, lag: fc.integer({ min: -4, max: 12 }), amount: pence, how: fc.constantFrom('row', 'row', 'linked', 'named', 'both-named', 'copy', 'split', 'after'), category: fc.constantFrom('groceries', 'salary', 'refunds', 'transfer', 'contribution', 'employer-contribution', 'tax-relief', 'withdrawal', 'trade', 'investment-fee', undefined) }),
    { maxLength: 30 },
  );
  const balancesArb = fc.array(fc.record({ a: fc.constantFrom(...IDS), date: day, balance: fc.integer({ min: -900_000, max: 2_000_000 }).map(fromMinor), kind: fc.constantFrom('statement' as const, 'screenshot' as const, 'manual' as const), rough: fc.integer({ min: 0, max: 9 }), interest: fc.option(fc.integer({ min: 0, max: 9000 }).map(fromMinor), { nil: undefined }) }), { maxLength: 24 });
  const ratesArb = fc.array(fc.tuple(day, fc.integer({ min: 6000, max: 9500 }).map((r) => r / 10_000)), { minLength: 1, maxLength: 8 });

  it('the parts add up to the change, to the penny, and never by the last resort', () => {
    fc.assert(
      fc.property(accountsArb, rowsArb, balancesArb, ratesArb, day, day, (accounts, moves, balances, points, d1, d2) => {
        const rows = moves.flatMap(({ a, b, date, lag, amount, how, category }, i): Transaction[] => {
          const cat = category ? { category } : {};
          if (how === 'linked') return [tx(a, date, amount, { category: 'transfer', transferGroup: `tg_${i}` }), tx(b, addDays(date, lag), -amount, { category: 'transfer', transferGroup: `tg_${i}` })];
          if (how === 'named') return [tx(a, date, amount, { category: 'transfer', counterpartyAccountId: b })];
          if (how === 'both-named') return [tx(a, date, amount, { category: 'transfer', counterpartyAccountId: b }), tx(b, addDays(date, lag), -amount, { category: 'transfer', counterpartyAccountId: a })];
          if (how === 'copy') return [tx(a, date, amount, cat), tx(a, date, amount, cat)];
          if (how === 'split') return [tx(a, date, amount, { ...cat, splits: [{ amount: fromMinor(Math.trunc(toMinor(amount) / 3)), category: 'groceries' }, { amount: fromMinor(Math.trunc(toMinor(amount) / 5)), category: 'transfer' }] })];
          if (how === 'after') return [tx(a, date, amount, { ...cat, balanceAfter: 1234.56 })];
          return [tx(a, date, amount, cat)];
        });
        const snaps = balances.map((b) => bal(b.a, b.date, b.balance, { kind: b.kind, ...(b.rough === 0 ? { approximate: true } : {}), ...(b.a === 'loan' && b.interest !== undefined ? { taxYearInterest: b.interest, taxYear: '2025/26' } : {}) }));
        const [since, to] = d1 < d2 ? [d1, d2] : [d2, d1];
        change({ accounts, rows, balances: snaps, research: [rates(points)] }, since, to);
      }),
      { numRuns: 600 },
    );
  });

  it('a balance out by an amount is unexplained by that amount, whatever else happened', () => {
    fc.assert(
      fc.property(fc.array(fc.record({ d: fc.integer({ min: 1, max: 29 }), amount: pence }), { maxLength: 15 }), pence, (moves, gap) => {
        // Every row before the balance, and its amount never one a copy would explain.
        const rows = moves.filter((m) => m.amount !== -gap).map((m) => tx('bank', addDays(SINCE, m.d), m.amount, { category: m.amount > 0 ? 'salary' : 'groceries' }));
        const total = rows.reduce((s, t) => s + toMinor(t.amount), 0);
        const r = change({ accounts: [acct('bank', 'current')], rows, balances: [bal('bank', SINCE, 0), bal('bank', TO, fromMinor(total + toMinor(gap)))] }, SINCE, TO);
        expect(r.part('unexplained').amount).toBe(gap);
        expect(toMinor(r.part('saved').amount)).toBe(total);
      }),
    );
  });

  it('two periods end to end come to the whole, part by part, on the same cash', () => {
    fc.assert(
      fc.property(fc.array(fc.record({ d: fc.integer({ min: 1, max: 90 }), amount: pence }), { maxLength: 20 }), fc.integer({ min: 1, max: 89 }), (moves, cut) => {
        const d = { accounts: [acct('bank', 'current')], balances: [bal('bank', '2026-01-01', 100)], rows: moves.map((m) => tx('bank', addDays('2026-01-01', m.d), m.amount, { category: 'groceries' })) };
        const [from, mid, end] = ['2026-01-01', addDays('2026-01-01', cut), '2026-04-01'];
        const [one, two, all] = [change(d, from, mid), change(d, mid, end), change(d, from, end)];
        expect(toMinor(one.part('saved').amount) + toMinor(two.part('saved').amount)).toBe(toMinor(all.part('saved').amount));
      }),
      { numRuns: 60 },
    );
  });
});

describe('the figures it shares with the rest of the app', () => {
  const dirs: string[] = [];
  const stores: Store[] = [];
  async function open(): Promise<{ store: Store; dir: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-worth-change-'));
    dirs.push(dir);
    const store = await Store.open(path.join(dir, 'data'));
    stores.push(store);
    await store.setCategories(defaultCategories());
    await store.setAccounts([acct('bank', 'current'), acct('pension', 'workplace_pension')]);
    return { store, dir };
  }
  afterEach(async () => {
    for (const s of stores.splice(0)) s.stopWatching();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5 });
  });

  it('are the month in review’s left over, from outside and market, by the same names', async () => {
    const { store } = await open();
    await store.addTransactions([tx('bank', '2026-06-02', 2000, { category: 'salary' }), tx('bank', '2026-06-12', -650.4, { category: 'groceries' }), tx('pension', '2026-06-15', 200, { category: 'employer-contribution' })], 'rows');
    await store.addBalances([bal('bank', SINCE, 1000), bal('pension', SINCE, 10_000), bal('pension', TO, 10_260)], 'balances');
    const a = new Analytics(store);
    const { split, change: worth } = a.month('2026-06').worth;
    const r = a.worthChange({ since: SINCE, to: TO });
    const amount = (id: string) => r.parts.find((p) => p.id === id)!.amount;
    expect(r.change).toBe(worth);
    expect({ saved: amount('saved'), fromOutside: amount('fromOutside'), market: amount('market') }).toEqual({ saved: split.saved, fromOutside: split.fromOutside, market: split.market });
    // Read as the month's are (agents/known-figures.ts): each amount is money, and nothing else is.
    const found = moneyIn(r).map((f) => f.path);
    for (const p of ['change', 'start', 'end', 'income', 'spending', 'parts[0].amount', 'parts[0].items[0].amount', 'parts[0].items[0].rows[0].amount']) expect(found, p).toContain(p);
    expect(isMoneyField('count')).toBe(false);
  });

  it('is the change the Overview gives for each of its periods', async () => {
    const { store } = await open();
    const now = today();
    await store.addTransactions([tx('bank', addDays(now, -400), 5000, { category: 'salary' }), tx('bank', addDays(now, -3), -123.45, { category: 'groceries' })], 'rows');
    await store.addBalances([bal('pension', addDays(now, -400), 900)], 'balances');
    const a = new Analytics(store);
    const { deltas } = a.summary({});
    expect(deltas.map((d) => d.id)).toEqual(['30d', 'tax-year', '1y']);
    for (const d of deltas) expect(a.worthChange(d.id)).toMatchObject({ since: d.since, change: d.change, period: { id: d.id, label: d.label } });
    expect(changePeriods('2026-06-01').find((p) => p.id === 'month')!.since).toBe('2026-05-31');
  });

  it('names a period you choose by its days, and one of no days by the close it stands at', async () => {
    const { store } = await open();
    await store.addBalances([bal('bank', SINCE, 1000)], 'balances');
    const a = new Analytics(store);
    const label = (since: string, to: string) => a.worthChange({ since, to }).period.label;
    expect(label('2026-05-31', '2026-06-30')).toBe('1 Jun – 30 Jun 2026');
    expect(label('2026-06-29', '2026-06-30')).toBe('30 Jun 2026');
    expect(label('2026-06-30', '2026-06-30')).toBe('End of 30 Jun 2026');
    // Over a year's end too, where the day after is another year's.
    expect(label('2025-12-31', '2025-12-31')).toBe('End of 31 Dec 2025');
    expect(a.worthChange({ since: TO, to: TO })).toMatchObject({ start: 1000, end: 1000, change: 0 });
  });

  it('GET /api/estate/change gives it, and refuses days it cannot', async () => {
    const { store, dir } = await open();
    const now = today();
    await store.addTransactions([tx('bank', addDays(now, -40), 100, { category: 'salary' }), tx('bank', addDays(now, -2), -30, { category: 'groceries' })], 'rows');
    const app = await createApp(loadConfig({ FINANCE_DATA_DIR: store.dataDir, FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    const get = async (q: string) => {
      const res = await app.app.request(`http://127.0.0.1/api/estate/change${q}`, { headers: { host: '127.0.0.1' } });
      return { status: res.status, body: (await res.json()) as { period: { id: string }; change: number } };
    };
    expect(await get('')).toMatchObject({ status: 200, body: { period: { id: '30d' }, change: -30 } });
    expect(await get('?period=1y')).toMatchObject({ status: 200, body: { period: { id: '1y' }, change: 70 } });
    expect(await get('?period=nonsense')).toMatchObject({ status: 200, body: { period: { id: '30d' } } });
    expect(await get(`?since=${addDays(now, -1)}&to=${now}`)).toMatchObject({ status: 200, body: { period: { id: 'custom' }, change: 0 } });
    expect(await get(`?since=${now}&to=${now}`)).toMatchObject({ status: 200, body: { period: { id: 'custom', label: `End of ${formatDate(now)}` }, change: 0 } });
    for (const q of ['?since=2026-02-30', `?since=${now}&to=${addDays(now, -3)}`, `?since=${now}&to=${addDays(now, 3)}`]) expect((await get(q)).status, q).toBe(400);
  });
});
