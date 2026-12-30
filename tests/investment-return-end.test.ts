// Where the money-weighted return ends (docs/FORMULAS.md §12): at the last value that is known, on the day it is
// of. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pieces } from './planning-fixtures';
import { Analytics } from '../src/server/analytics';
import { BalanceEngine } from '../src/server/analytics/balances';
import { investments } from '../src/server/analytics/investments';
import { Store } from '../src/server/store';
import { addDays, formatDate, today } from '../src/shared/dates';
import { SettingsSchema, type Account, type BalanceSnapshot, type HoldingsSnapshot, type Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const ago = (days: number) => addDays(today(), -days);
const bal = (date: string, balance: number, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: `bal_${hex()}`, accountId: 'isa', date, balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp, ...extra });
const row = (date: string, amount: number, category: string): Transaction => ({ id: `tx_${hex()}`, accountId: 'isa', date, amount, currency: 'GBP', description: category, category, source: {} });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-'));
  store = await Store.open(dir);
  await account({});
});
afterEach(async () => {
  store.stopWatching();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});
const account = (extra: Partial<Account>) => store.setAccounts([{ id: 'isa', name: 'Example ISA', type: 'stocks_isa', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra }]);
const result = () => investments(store, new BalanceEngine(store)).accounts[0]!;

it.each([0, 60, 365])('10% in a year is 10% a year, %i days after the last valuation', async (days) => {
  await store.addBalances([bal(ago(days + 365), 10_000), bal(ago(days), 11_000)], 'test');
  expect(result().value).toBe(11_000);
  expect(result().xirr!).toBeCloseTo(0.1, 3);
});

it('a loss is not made smaller by the time since the last valuation', async () => {
  await store.addBalances([bal(ago(730), 10_000), bal(ago(365), 8_000)], 'test');
  expect(result().xirr!).toBeCloseTo(-0.2, 3);
});

it('money paid in since the last valuation is in the value, and not in the return', async () => {
  await store.addBalances([bal(ago(565), 10_000), bal(ago(200), 11_000)], 'test');
  await store.addTransactions([row(ago(100), 5_000, 'contribution')], 'test');
  expect(result().value).toBe(16_000);
  expect(result().xirr!).toBeCloseTo(0.1, 3);
});

it('one valuation gives no return, not a return of nothing', async () => {
  await store.addBalances([bal(ago(200), 10_000)], 'test');
  expect(result()).toMatchObject({ value: 10_000, xirr: null });
});

it('a live reading is today’s value', async () => {
  await store.addBalances([bal(ago(365), 10_000)], 'test');
  const live = [{ accountId: 'isa', value: 11_000, at: `${today()}T09:00:00+00:00`, feed: 'example' }];
  expect(investments(store, new BalanceEngine(store), live).accounts[0]!.xirr!).toBeCloseTo(0.1, 3);
});

it('cash left out of one valuation is not growth', async () => {
  // The first page shows the funds alone, £9,000, beside £1,000 of cash; the next gives the whole £10,000.
  const [d0, importId] = [ago(365), 'imp_000000000001'];
  const holdings: HoldingsSnapshot = { id: `hld_${hex()}`, accountId: 'isa', date: d0, holdings: [{ name: 'Example Fund', units: 100, value: 9_000, currency: 'GBP' }], totalValue: 9_000, source: { importId }, createdAt: stamp };
  await store.addHoldings([holdings, { ...holdings, id: `hld_${hex()}`, date: addDays(d0, 1), cash: 1_000, totalValue: 10_000, source: {} }], 'test');
  await store.addBalances([bal(d0, 9_000, { source: { importId } }), bal(today(), 10_000)], 'test');
  expect(result().xirr!).toBeCloseTo(0, 6);
});

it('an account that moves with its rows ends on its last one', async () => {
  await account({ type: 'lisa', balanceMode: 'ledger' });
  await store.addBalances([bal(ago(565), 1_000)], 'test');
  await store.addTransactions([row(ago(200), 50, 'interest')], 'test');
  expect(result()).toMatchObject({ value: 1_050 });
  expect(result().xirr!).toBeCloseTo(0.05, 3);
});

it('gives the day the return ends on, and none with no return', async () => {
  await store.addBalances([bal(ago(200), 10_000)], 'test');
  expect(result()).toMatchObject({ xirr: null, xirrTo: null });
  await store.addBalances([bal(ago(565), 9_000)], 'test');
  // Money paid in since moves the value, and not the day the return ends.
  await store.addTransactions([row(ago(100), 500, 'contribution')], 'test');
  expect(result()).toMatchObject({ asOf: ago(100), xirrTo: ago(200) });
  const live = [{ accountId: 'isa', value: 11_000, at: `${today()}T09:00:00+00:00`, feed: 'example' }];
  expect(investments(store, new BalanceEngine(store), live).accounts[0]!.xirrTo).toBe(today());
});

/** The words of the Investments page. */
async function page(): Promise<string> {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  // By a path the checker does not follow: the web app is type-checked by its own project.
  const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, ComponentType<Record<string, unknown>>>;
  const [{ default: Investments }, { DataProvider }, { PrefsProvider }] = [await web('pages/Investments.tsx'), await web('lib/data.tsx'), await web('lib/prefs.tsx')];
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: store.accounts, categories: [], institutions: [], earmarks: [], settings: SettingsSchema.parse({}), profile: store.profile });
  client.setQueryData(['company-accounts'], []);
  client.setQueryData(['investments'], JSON.parse(JSON.stringify(new Analytics(store).investments())));
  const app = createElement(DataProvider!, { fallback: 'loading' }, createElement(Investments!));
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, null, app))));
  return pieces(html).map((x) => x.text).join(' ').replace(/\s+/g, ' ');
}

it('the page says the day a return ends on when that is before today, and only then', async () => {
  await store.addBalances([bal(ago(565), 10_000), bal(ago(200), 11_000)], 'test');
  expect(await page()).toContain(`+10.0% to ${formatDate(ago(200))}`);
  await store.addBalances([bal(today(), 11_000)], 'test');
  expect(await page()).not.toMatch(/% to \d/);
});
