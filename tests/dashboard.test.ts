// What the Overview says when its estate value leaves something out (docs/FORMULAS.md §9, §18): an
// account with no data yet, or a balance in a currency with no exchange rate. All data is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Analytics } from '../src/server/analytics';
import { Store } from '../src/server/store';
import { SettingsSchema, type Account, type BalanceSnapshot, type Transaction } from '../src/shared/schema';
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
    // Each row whole: its label, its parts, then its own total. Cash has its one part and £500 (salary less the
    // five transfers); savings lists its largest four, counts the fifth, and has £1,500.
    const from = html.indexOf('Added to savings');
    expect(html.slice(html.indexOf('Kept as cash'), from)).toBe('Kept as cashbank £500£500');
    expect(html.slice(from, html.indexOf('Left over', from))).toBe('Added to savingssaver5 +£500 · saver4 +£400 · saver3 +£300 · saver2 +£200 · and 1 more£1,500');
    expect(html).not.toContain('saver1');
  });

  /** "Where it went" for May, from rows of [account, amount]; the two sides of a transfer share a group. */
  const whereItWent = async (rows: [accountId: string, amount: number, group?: string][]) => {
    const saver = (id: string): Account => ({ id, name: id, type: 'savings', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp });
    await store.setAccounts([...store.accounts, saver('saver1'), saver('saver2')]);
    await store.addTransactions(
      rows.map(
        ([accountId, amount, transferGroup], n): Transaction => ({
          id: `tx_${n.toString(16).padStart(16, '0')}`,
          accountId,
          date: '2026-05-11',
          amount,
          currency: 'GBP',
          description: 'EXAMPLE',
          source: {},
          ...(transferGroup ? { category: 'savings-transfer', categorisedBy: 'transfer', transferGroup } : { category: 'salary', categorisedBy: 'user' }),
        }),
      ),
      't',
    );
    const html = card();
    return html.slice(html.indexOf('Where it went'), html.indexOf('Spending by category'));
  };

  it('leaves out the row of a kind of account that nothing moved on', async () => {
    expect(await whereItWent([['bank', 2000]])).toBe('Where it wentKept as cashbank £2,000£2,000Left over£2,000');
  });

  it('leaves out cash kept when only savings moved', async () => {
    expect(await whereItWent([['saver1', 12]])).toBe('Where it wentAdded to savingssaver1 £12£12Left over£12');
  });

  it('says money was taken from savings, still negative so the rows add up', async () => {
    const rows = await whereItWent([['bank', 1000], ['saver1', -500, 'tg_1'], ['bank', 500, 'tg_1']]);
    expect(rows).toBe('Where it wentKept as cashbank £1,500£1,500Taken from savingssaver1 -£500-£500Left over£1,000');
  });

  it('says money was taken from cash when current accounts went down, still negative so the rows add up', async () => {
    const rows = await whereItWent([['bank', 1000], ['bank', -1500, 'tg_1'], ['saver1', 1500, 'tg_1']]);
    expect(rows).toBe('Where it wentTaken from cashbank -£500-£500Added to savingssaver1 £1,500£1,500Left over£1,000');
  });

  it('keeps the savings row at £0 when money only moved between savings accounts', async () => {
    const rows = await whereItWent([['bank', 1000], ['saver1', -300, 'tg_1'], ['saver2', 300, 'tg_1']]);
    expect(rows).toBe('Where it wentKept as cashbank £1,000£1,000Added to savingssaver1 -£300 · saver2 +£300£0Left over£1,000');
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

describe('the Overview when its figures cannot be fetched', () => {
  let dir: string;
  let summary: unknown;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-overview-'));
    const store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([{ id: 'bank', name: 'Example bank', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
    await store.addBalances([{ id: 'bal_2026053100000000', accountId: 'bank', date: '2026-05-31', balance: 4500, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'balances');
    summary = new Analytics(store).summary({});
    store.stopWatching();
  });
  afterAll(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

  /** The page after asking for its summary failed, or did not, with the one it had before (or none). */
  const page = async (held: boolean, fails: boolean) => {
    const [{ default: Dashboard }, { DataProvider }, { ToastProvider }] = await Promise.all([web('pages/Dashboard'), web('lib/data') as Promise<Record<string, ComponentType<{ fallback: ReactNode }>>>, web('components/ui')]);
    // Without retryOnMount, drawing it would count as asking again, and no longer as failed.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    client.setQueryData(['bootstrap'], { profile: {}, accounts: [], categories: [], institutions: [], earmarks: [], inboxDir: 'inbox', settings: SettingsSchema.parse({}) });
    client.setQueryData(['company-alerts'], { alerts: [] });
    const fail = (queryKey: unknown[]) => client.fetchQuery({ queryKey, queryFn: () => Promise.reject(new Error('Example failure')) }).catch(() => undefined);
    // Tried, so that the page does not wait for them.
    await fail(['estate', '1y', 'wrapper']);
    await fail(['worth-change', '30d']);
    if (held) client.setQueryData(['summary'], summary);
    if (fails) await fail(['summary']);
    return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, null, createElement(ToastProvider!, null, createElement(DataProvider!, { fallback: 'no data' }, createElement(Dashboard!)))))));
  };
  const STALE = 'Couldn’t refresh, so these figures may be out of date.';

  it('keeps what it had, and says it may be out of date', async () => {
    const html = await page(true, true);
    expect(html).toContain('Estate value');
    expect(html).toContain('£4,500');
    expect(html).toContain('Example bank');
    expect(html.split(STALE)).toHaveLength(2);
    expect(html).toContain('Try again');
    expect(await page(true, false)).not.toContain(STALE);
  });

  it('shows the error in its place only when it had nothing', async () => {
    const html = await page(false, true);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Example failure');
    expect(html).not.toContain('Estate value');
    expect(html).not.toContain(STALE);
  });

  it('asks again from the note, once at a time', async () => {
    const { StaleNote } = (await web('components/ui')) as unknown as { StaleNote: (p: { query: Record<string, unknown> }) => ReactNode };
    const refetch = vi.fn(() => Promise.resolve());
    const button = (isFetching: boolean) => {
      const note = StaleNote({ query: { error: new Error('Example failure'), data: summary, isFetching, refetch } }) as ReactElement<{ children: ReactNode[] }>;
      return note.props.children.filter((c) => isValidElement<{ onClick?: () => void; loading?: boolean }>(c)).find((c) => c.props.onClick)!;
    };
    button(false).props.onClick!();
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(button(true).props.loading).toBe(true);
    expect(StaleNote({ query: { error: null, data: summary, isFetching: false, refetch } })).toBeNull();
    expect(StaleNote({ query: { error: new Error('Example failure'), data: undefined, isFetching: false, refetch } })).toBeNull();
  });
});
