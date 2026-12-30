// Settings → Data health names a currency with no exchange rate that something of yours is in, as the Overview and
// Self Assessment do, and says "All good" only when there is none (docs/FORMULAS.md §2). Every figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readableFigures, type Readable } from '../scripts/page-checks';
import { Analytics } from '../src/server/analytics';
import { Store } from '../src/server/store';
import type { DataHealthResponse } from '../src/shared/api';
import { addDays, today } from '../src/shared/dates';
import type { WithMissingRates } from '../src/shared/not-counted';
import { SettingsSchema, type Account, type BalanceSnapshot, type Figure, type Transaction } from '../src/shared/schema';
import { taxYearOf } from '../src/shared/uk';
import { pieces } from './planning-fixtures';

const NOW = today();
const stamp = `${NOW}T09:00:00+00:00`;
const LAST_YEAR = taxYearOf(addDays(taxYearOf(NOW).start, -1)).label;
let n = 0;
const hex = () => (++n).toString(16).padStart(16, '0');
const acct = (id: string, currency: string, extra: Partial<Account> = {}): Account => ({ id, name: `Example ${id}`, type: 'savings', currency, status: 'open', aliases: [], includeInNetWorth: true, openedOn: addDays(NOW, -1), createdAt: stamp, updatedAt: stamp, ...extra });
const bal = (accountId: string, balance: number): BalanceSnapshot => ({ id: `bal_${hex()}`, accountId, date: NOW, balance, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp });
const tx = (accountId: string, amount: number): Transaction => ({ id: `tx_${hex()}`, accountId, date: NOW, amount, currency: 'GBP', description: 'INTEREST', category: 'interest', source: {} });
/** A dividend on an account in pounds, with $150 of tax taken off it and no rate of its own. */
const dividend = (accountId: string, isin = 'US0000000002'): Transaction => ({ ...tx(accountId, 680), date: addDays(taxYearOf(NOW).start, -30), category: 'investment-income', description: 'Dividend (Dividend) · Example Widgets', raw: { Action: 'Dividend (Dividend)', ISIN: isin, 'Withholding tax': '150', 'Currency (Withholding tax)': 'USD', 'Exchange rate': 'Not available' } });
const interest = (currency: string): Figure => ({ id: `fig_${hex()}`, kind: 'interest_paid', label: 'Gross interest', amount: 40, currency, payer: 'Example Overseas Bank', taxYear: LAST_YEAR, source: {}, createdAt: stamp });

type Any = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: the web app is type-checked by its own project.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, Any>;
let mod: Record<'settings' | 'data' | 'prefs', Record<string, Any>>;
beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'finance.privacy' && privacy ? 'on' : null), setItem: () => undefined });
  mod = { settings: await web('pages/Settings.tsx'), data: await web('lib/data.tsx'), prefs: await web('lib/prefs.tsx') };
});

let privacy = false;
let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-health-rates-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('pounds', 'GBP')]);
  await store.addBalances([bal('pounds', 100)], 'test: balance');
});
afterEach(async () => {
  privacy = false;
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const health = () => new Analytics(store).health() as DataHealthResponse & WithMissingRates;
/** The page as the browser first draws it. */
function page(): string {
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: store.accounts, categories: [], institutions: [], earmarks: [], settings: SettingsSchema.parse({}), profile: {} });
  client.setQueryData(['company-accounts'], []);
  client.setQueryData(['data-health'], health());
  const app = createElement(mod.data.DataProvider!, { fallback: 'loading' }, createElement(mod.settings.Health!));
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(mod.prefs.PrefsProvider!, null, app))));
}
/** What `npm run screens` would say is still readable in privacy mode: text that is not blurred, and hover titles and names. */
const readable = (html: string) =>
  readableFigures([
    ...pieces(html).flatMap((p): Readable[] => (p.hidden || p.open ? [] : [{ kind: 'text', text: p.text, where: 'the page' }])),
    ...[...html.matchAll(/\s(?:title|aria-label)="([^"]*)"/g)].map((m): Readable => ({ kind: 'title', text: m[1]!, where: 'the page' })),
  ]);
const rate = (currency: string) => store.setSettings({ ...store.settings, fx: { ...store.settings.fx, [currency]: 0.5 } });

describe('Data health and exchange rates', () => {
  it('says all is good with only pounds', () => {
    expect(health().missingRates).toBeUndefined();
    expect(page()).toContain('All good');
  });

  it('names the currency of a balance or a payment, with its account, until it has a rate', async () => {
    await store.setAccounts([...store.accounts, acct('krona', 'SEK'), acct('yen', 'JPY', { includeInNetWorth: false })]);
    await store.addBalances([bal('krona', 900), bal('yen', 500)], 'test: balances');
    await store.addTransactions([tx('yen', 500)], 'test: row');
    expect(health().missingRates).toEqual([
      { currency: 'JPY', accounts: [{ id: 'yen', name: 'Example yen' }], documents: [] },
      { currency: 'SEK', accounts: [{ id: 'krona', name: 'Example krona' }], documents: [] },
    ]);
    const html = page();
    expect(html).not.toContain('All good');
    expect(html).toContain('No exchange rate for JPY, SEK');
    for (const to of ['/settings#extraction', '/accounts/krona', '/accounts/yen']) expect(html).toContain(`href="${to}"`);

    await rate('JPY');
    expect(health().missingRates).toMatchObject([{ currency: 'SEK' }]);
    await rate('SEK');
    expect(health().missingRates).toBeUndefined();
    expect(page()).toContain('All good');
  });

  it('needs no rate for an account that never held anything', async () => {
    await store.setAccounts([...store.accounts, acct('krona', 'SEK')]);
    await store.addBalances([bal('krona', 0)], 'test: balance');
    expect(health().missingRates).toBeUndefined();
    expect(page()).toContain('All good');
  });

  it('names a tax document the year leaves out, until your return gives it in pounds', async () => {
    await store.addFigures([interest('SEK')], 'test: figure');
    expect(health().missingRates).toEqual([{ currency: 'SEK', accounts: [], documents: ['Example Overseas Bank'] }]);
    expect(page()).toContain('tax documents from Example Overseas Bank');
    await store.setReturns([{ id: LAST_YEAR.replace('/', '-'), taxYear: LAST_YEAR, entries: { 'TR3:2': { value: 20, updatedAt: stamp } }, updatedAt: stamp }]);
    expect(health().missingRates).toBeUndefined();
    expect(page()).toContain('All good');
  });

  it.each(['US0000000002', 'GB0000000002'])('names the currency of tax taken off a dividend (%s) paid in pounds, until it has a rate', async (isin) => {
    await store.setAccounts([...store.accounts, acct('platform', 'GBP', { type: 'gia' })]);
    await store.addBalances([bal('platform', 680)], 'test: balance');
    await store.addTransactions([dividend('platform', isin)], 'test: dividend');
    // As the return says it.
    expect(JSON.stringify(new Analytics(store).selfAssessment(LAST_YEAR).taxReturn)).toContain('USD has no exchange rate in Settings');
    expect(health().missingRates).toEqual([{ currency: 'USD', accounts: [], documents: [], taxTakenOff: [{ id: 'platform', name: 'Example platform' }] }]);
    const html = page();
    expect(html).not.toContain('All good');
    expect(html).toContain('No exchange rate for USD');
    expect(html).toContain('tax taken off dividends on');
    expect(html).toContain('href="/accounts/platform"');
    await rate('USD');
    expect(health().missingRates).toBeUndefined();
    expect(page()).toContain('All good');
  });

  it('needs no rate for tax taken off once your return gives it in pounds', async () => {
    await store.setAccounts([...store.accounts, acct('platform', 'GBP', { type: 'gia' })]);
    await store.addTransactions([dividend('platform')], 'test: dividend');
    await store.setReturns([{ id: LAST_YEAR.replace('/', '-'), taxYear: LAST_YEAR, entries: { 'SA106:USA:B': { value: 800, updatedAt: stamp }, 'SA106:USA:C': { value: 120, updatedAt: stamp } }, updatedAt: stamp }]);
    expect(health().missingRates).toBeUndefined();
  });

  it.each(['Interest SEK 40.00', 'Interest SEK 1,240', 'Interest 40 SEK', 'Interest SEK −40', 'Interest SEK -40.00', 'Interest SEK 1 240', 'Interest −1 240.50 SEK'])('hides the amount in a document called “%s” in privacy mode', async (label) => {
    const { payer: _payer, ...unnamed } = interest('SEK');
    await store.addFigures([{ ...unnamed, label }], 'test: figure');
    const text = () => pieces(page()).map((p) => p.text).join('');
    expect(text()).toContain(`tax documents from ${label}`);
    privacy = true;
    const html = page();
    expect(readable(html)).toEqual([]);
    expect(pieces(html).filter((p) => !p.hidden).map((p) => p.text).join('')).not.toMatch(/40/);
    expect(html).toContain('Interest');
  });
});
