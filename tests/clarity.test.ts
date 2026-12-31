// Small things a page says that were easy to misread: which year a pension note is about, a rule change's day, every
// stretch of pay with its own rate, and a Lifetime ISA's bonus between what was paid in and what it grew. All invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Analytics } from '../src/server/analytics';
import { setOwnerAssumption } from '../src/server/records';
import { Store } from '../src/server/store';
import { rateSweep } from '../src/shared/planning';
import { SettingsSchema, type Account, type BalanceSnapshot } from '../src/shared/schema';
import { carryNotes, datedNote, namedYear } from '../src/web/lib/tax-notes';
import { FULL } from './planning-fixtures';

type Component = ComponentType<Record<string, unknown>>;
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, Component>>;
beforeAll(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});
afterAll(() => vi.unstubAllGlobals());

const stamp = '2026-01-01T00:00:00+00:00';
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('notes on a tax year', () => {
  it('name the year they are about, those with one reason together', () => {
    const none = 'No pension data for this year. If you were in a scheme, import its statement.';
    const year = (taxYear: string, unused: number | null, basis: string) => ({ taxYear, unused, basis });
    expect(carryNotes([year('2021/22', null, none), year('2022/23', null, none), year('2023/24', 1_200, 'From totals')])).toEqual(['No pension data for 2021/22 and 2022/23. If you were in a scheme, import its statement.']);
    expect(carryNotes([year('2023/24', null, none)])[0]).toContain('No pension data for 2023/24.');
    expect(namedYear('From pension statement totals', ['2023/24'])).toBe('2023/24: From pension statement totals');
  });

  it('give a rule change its day as people write it', () => {
    expect(datedNote('2025-12-01: Protection rose.')).toBe('1 Dec 2025: Protection rose.');
    expect(datedNote('From 2025-12-01 it rose.')).toBe('From 2025-12-01 it rose.');
  });
});

describe('where the rate changes', () => {
  it('lists every stretch of pay, those of a few hundred pounds too', async () => {
    const inputs = FULL.inputs.tax;
    const { zones } = rateSweep(inputs, 'pay', 200_000);
    const narrow = zones.filter((z) => z.to - z.from < 500);
    expect(narrow.length).toBeGreaterThan(0);
    const [{ TaxTab }, { PrefsProvider }] = await Promise.all([web('components/planning/TaxTab.tsx'), web('lib/prefs.tsx')]);
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(PrefsProvider!, {}, createElement(TaxTab!, { inputs, base: inputs, seed: FULL.seeds.tax, onChange: () => undefined }))));
    const table = /<table[^>]*aria-label="Marginal rate by stretch of pay".*?<\/table>/s.exec(html)![0];
    expect(table.split('<tr').length - 2).toBe(zones.length);
    for (const z of narrow) expect(plain(table)).toContain(`£${Math.round(z.from).toLocaleString('en-GB')}`);
  });
});

describe('investments', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-clarity-'));
    store = await Store.open(path.join(dir, 'data'));
    const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: `Example ${id}`, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
    const bal = (accountId: string, n: number, balance: number, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: `bal_20260531${String(n).padStart(8, '0')}`, accountId, date: '2026-05-31', balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp, ...extra });
    await store.setProfile({ ...store.profile, dateOfBirth: '1990-05-14' });
    await store.setAccounts([acct('lisa', 'lisa'), acct('isa', 'stocks_isa'), acct('loan', 'student_loan', { includeInNetWorth: false })]);
    await store.addBalances([bal('lisa', 1, 5_600, { contributions: 4_000, bonusToDate: 1_000 }), bal('isa', 2, 2_300, { contributions: 2_000 }), bal('loan', 3, -42_000)], 'balances');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('add up: what you paid in, the Lifetime ISA bonus and the growth are the value', () => {
    const { accounts, totals } = new Analytics(store).investments();
    expect(accounts.map((a) => [a.id, a.value, a.contributions, a.bonusAdded, a.growth])).toEqual([['lisa', 5_600, 4_000, 1_000, 600], ['isa', 2_300, 2_000, undefined, 300]]);
    expect(totals).toMatchObject({ value: 7_900, contributions: 6_000, bonusAdded: 1_000, growth: 900 });
  });

  it('say the bonus beside what was paid in, on a phone too, and one withdrawal rate throughout', async () => {
    await setOwnerAssumption(store, { key: 'withdrawal.rate', scope: { kind: 'global' }, value: 0.0325, rationale: 'Example' });
    const answer = new Analytics(store).investments();
    expect(answer.retirement.notes.join(' ')).toContain('3.25% sustainable withdrawal rate');
    const [{ default: Investments }, { DataProvider }, { PrefsProvider }] = await Promise.all([web('pages/Investments.tsx'), web('lib/data.tsx'), web('lib/prefs.tsx')]);
    const client = new QueryClient();
    client.setQueryData(['bootstrap'], { profile: {}, accounts: [], categories: [], institutions: [], earmarks: [], settings: SettingsSchema.parse({}) });
    client.setQueryData(['investments'], answer);
    const text = plain(renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, {}, createElement(DataProvider!, { fallback: '' }, createElement(Investments!)))))));
    expect(text).toContain('Paid in £6,000 and £1,000 Lifetime ISA bonus');
    // Under the account's name (a phone), and in the column (wider).
    expect(text).toContain('Paid in £4,000 and £1,000 bonus');
    expect(text).toContain('£4,000 and £1,000 bonus £600');
    expect(text).not.toContain('3.3%');
  });

  it('a loan out of the estate says so on the Overview, when its balance is an estimate too', async () => {
    const summary = new Analytics(store).summary({});
    const loan = { ...summary.accounts.find((a) => a.id === 'loan')!, estimated: true };
    const [{ default: Dashboard }, { DataProvider }, { PrefsProvider }, { ToastProvider }] = await Promise.all([web('pages/Dashboard.tsx'), web('lib/data.tsx'), web('lib/prefs.tsx'), web('components/ui.tsx')]);
    const client = new QueryClient();
    client.setQueryData(['bootstrap'], { profile: {}, accounts: [], categories: [], institutions: [], earmarks: [], settings: SettingsSchema.parse({}) });
    client.setQueryData(['company-alerts'], { alerts: [] });
    for (const key of [['estate', '1y', 'wrapper'], ['worth-change', '30d']]) await client.prefetchQuery({ queryKey: key, retry: false, queryFn: () => Promise.reject(new Error('Example failure')) });
    client.setQueryData(['summary'], { ...summary, accounts: [loan] });
    const text = plain(renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, {}, createElement(ToastProvider!, {}, createElement(DataProvider!, { fallback: '' }, createElement(Dashboard!))))))));
    expect(text).toContain('-£42,000.00 not in estate estimated');
  });
});
