// What the Overview says when its estate value leaves something out (docs/FORMULAS.md §9, §18): an
// account with no data yet, or a balance in a currency with no exchange rate. All data is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Analytics } from '../src/server/analytics';
import { Store } from '../src/server/store';
import type { Account, BalanceSnapshot, Transaction } from '../src/shared/schema';
import { changesHint, partialStretches } from '../src/web/lib/estate';

const stamp = '2026-01-01T00:00:00+00:00';
// Tests are type-checked without JSX, so the components come in by a path the checker does not follow.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, ComponentType>;
const [{ MonthReviewCard }, { PrefsProvider }] = await Promise.all([web('components/MonthReview'), web('lib/prefs')]);

beforeAll(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});
afterAll(() => vi.unstubAllGlobals());

describe('the month card', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-dashboard-'));
    store = await Store.open(path.join(dir, 'data'));
    const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
    const bal = (accountId: string, date: string, balance: number, currency: string): BalanceSnapshot => ({ id: `bal_${date.replaceAll('-', '')}${accountId === 'bank' ? '00000000' : '11111111'}`, accountId, date, balance, currency, kind: 'statement', source: {}, createdAt: stamp });
    await store.setAccounts([acct('bank', 'current'), acct('dollars', 'savings', { currency: 'USD', openedOn: '2026-05-15' })]);
    await store.addBalances([bal('bank', '2026-04-30', 12000, 'GBP'), bal('bank', '2026-05-31', 4500, 'GBP'), bal('dollars', '2026-05-15', 10000, 'USD')], 'balances');
  });
  afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  /** The card for May as its page shows it, as plain text. */
  const card = () => {
    const client = new QueryClient();
    client.setQueryData(['coverage'], { completeMonths: ['2026-05'] });
    client.setQueryData(['month', '2026-05'], new Analytics(store).month('2026-05'));
    return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, null, createElement(MonthReviewCard!))))).replace(/<[^>]+>/g, '');
  };

  it('names the currency with no exchange rate, and shows no loss', async () => {
    await store.setSettings({ ...store.settings, fx: {} });
    const html = card();
    expect(html).toContain('Worth—£4,500 at the end, without USD');
    expect(html).toContain('No exchange rate for USD');
    expect(html).not.toContain('7,500');

    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    expect(card()).toContain('£12,000 at the end');
    expect(card()).not.toContain('exchange rate for USD');
  });

  it('splits what was kept in current accounts from what went to savings, a row each, four parts each', async () => {
    const savers = ['saver1', 'saver2', 'saver3', 'saver4', 'saver5'].map(
      (id): Account => ({ id, name: id, type: 'savings', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }),
    );
    await store.setAccounts([...store.accounts, ...savers]);
    const id = (k: number) => `tx_${k.toString(16).padStart(16, '0')}`;
    const tx = (n: number, accountId: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({
      id: id(n),
      accountId,
      date,
      amount,
      currency: 'GBP',
      description,
      source: {},
      ...extra,
    });
    const transfer = (amount: number, n: number) => [
      tx(100 + n * 2, 'bank', '2026-05-11', -amount, 'TO SAVER', { category: 'savings-transfer', categorisedBy: 'transfer', transferGroup: `tg_${n}`, counterpartyAccountId: `saver${n + 1}` }),
      tx(101 + n * 2, `saver${n + 1}`, '2026-05-11', amount, 'FROM BANK', { category: 'savings-transfer', categorisedBy: 'transfer', transferGroup: `tg_${n}`, counterpartyAccountId: 'bank' }),
    ];
    await store.addTransactions([tx(1, 'bank', '2026-05-10', 2000, 'EXAMPLE SALARY', { category: 'salary', categorisedBy: 'user' }), ...[100, 200, 300, 400, 500].flatMap(transfer)], 't');
    const html = card();
    expect(html).toContain('Kept as cash');
    expect(html).toContain('Added to savings');
    // The savings row lists its largest four and counts the fifth; the current-accounts row has its one part.
    expect(html).toContain('saver5 +£500 · saver4 +£400 · saver3 +£300 · saver2 +£200 · and 1 more');
    expect(html).not.toContain('saver1');
    expect(html).toContain('bank £500');
    // Each row ends on its own total: cash £500 (salary less the five transfers), savings £1,500.
    const from = html.indexOf('Added to savings');
    expect(html.slice(html.indexOf('Kept as cash'), from).endsWith('£500')).toBe(true);
    expect(html.slice(from, html.indexOf('Left over', from)).endsWith('£1,500')).toBe(true);
  });
});

describe('the estate chart and its changes', () => {
  const dates = ['2026-05-01', '2026-05-02', '2026-05-03'];
  const label = (...accounts: { id: string; name: string; noRate?: string }[]) => partialStretches({ dates, incomplete: [{ from: '2026-05-02', to: '2026-05-03', accounts }] });

  it('says which is missing on a stretch, the data or the exchange rate', () => {
    const saver = { id: 'saver', name: 'Saver' };
    const dollars = { id: 'dollars', name: 'Dollars', noRate: 'USD' };
    expect(label(saver)).toEqual([{ from: 1, to: 2, label: 'No data yet for Saver' }]);
    expect(label(dollars, { ...dollars, id: 'more' })).toEqual([{ from: 1, to: 2, label: 'No exchange rate for USD' }]);
    expect(label(saver, dollars)[0]!.label).toBe('No data yet for Saver. No exchange rate for USD');
  });

  it('asks for a rate, not older data, when a rate is what a change needs', () => {
    const delta = { id: '30d', label: 'Past 30 days', since: '2026-05-01', change: null, pct: null };
    expect(changesHint([delta])).toBe('Changes show once every account has data from before then.');
    expect(changesHint([{ ...delta, missingRates: ['USD'] }, { ...delta, missingRates: ['EUR', 'USD'] }])).toBe('Changes need an exchange rate for EUR and USD.');
  });
});
