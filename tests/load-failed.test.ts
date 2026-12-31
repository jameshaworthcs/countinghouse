// Every page and card whose figures could not be fetched says so, with a way to ask again: it neither loads for ever,
// nor says there is nothing, nor leaves itself out. Drawn on the server with every answer a 500; every figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Analytics } from '../src/server/analytics';
import { Store } from '../src/server/store';
import { SettingsSchema } from '../src/shared/schema';

type Component = ComponentType<Record<string, unknown>>;
// By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, Component>>;

const stamp = '2026-01-01T00:00:00+00:00';
const bank = { id: 'bank', name: 'Example bank', type: 'current' as const, currency: 'GBP', status: 'open' as const, aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp };
const bootstrap = { profile: {}, accounts: [bank], categories: [], institutions: [], rules: [], goals: [], budgets: [], csvProfiles: [], earmarks: [{ id: 'pot', name: 'Pot' }], inboxDir: 'inbox', dataDir: 'data', settings: SettingsSchema.parse({}) };

/** What the server gives each address: anything not here is a 500. */
let answers: Record<string, unknown>;
let summary: unknown;
let account: Record<string, unknown>;

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost', hash: '' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal('fetch', (url: string) => {
    const at = url.split('?')[0]!;
    return Promise.resolve(at in answers ? Response.json(answers[at]) : Response.json({ error: 'Example failure' }, { status: 500 }));
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-load-failed-'));
  const store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([bank]);
  await store.addBalances([{ id: 'bal_2026053100000000', accountId: 'bank', date: '2026-05-31', balance: 4500, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'balances');
  const analytics = new Analytics(store);
  summary = JSON.parse(JSON.stringify(analytics.summary({})));
  account = { account: bank, summary: { ...analytics.accountSummaries()[0]!, transactionCount: 3 }, balances: store.balances('bank'), holdings: [], series: [], gaps: [], imports: [], links: [], paidIn: null };
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => (answers = { '/api/bootstrap': bootstrap, '/api/company-accounts': [] }));

/** A page at an address as the browser would have it once everything it asked for has come or failed. */
async function open(file: string, url: string, route = '*') {
  const [{ default: Page }, { DataProvider }, { PrefsProvider }, { ToastProvider }] = await Promise.all([web(file), web('lib/data.tsx'), web('lib/prefs.tsx'), web('components/ui.tsx')]);
  // Without retryOnMount, drawing it again would count as asking again, and no longer as failed.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  const app = createElement(Routes, null, createElement(Route, { path: route, element: createElement(Page!, {}) }));
  const draw = () => renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [url] }, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, {}, createElement(ToastProvider!, {}, createElement(DataProvider!, { fallback: 'no data' }, app))))));
  let html = draw();
  // What one answer lets it draw asks for more.
  for (let i = 0; i < 6; i++) {
    const wanted = client.getQueryCache().getAll().filter((q) => q.state.status === 'pending' && q.state.fetchStatus === 'idle' && q.options.queryFn && (q.options as { enabled?: boolean }).enabled !== false);
    if (!wanted.length) break;
    await Promise.all(wanted.map((q) => q.fetch().catch(() => undefined)));
    html = draw();
  }
  return { html, text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), client };
}

/** What a failed request must never look like. */
const FALSE_CLAIMS = /No transactions|No accounts yet|No spending yet|No goals yet|No budgets yet|No reviews yet|No review of|No questions yet|No agent has run|Nothing imported yet|Nothing yet|Nothing recorded yet|No investment or pension|No tax figures|No problems found|Nothing is waiting|No funds yet|No jobs have run/;

const settings = (hash: string, ...says: string[]) => [`Settings, ${hash}`, 'pages/Settings.tsx', `/settings#${hash}`, says] as const;
const PAGES = [
  ['Overview', 'pages/Dashboard.tsx', '/', ['your overview']],
  ['Accounts', 'pages/Accounts.tsx', '/accounts', ['your accounts']],
  ['Investments', 'pages/Investments.tsx', '/investments', ['your investments']],
  ['Spending', 'pages/Spending.tsx', '/spending', ['your spending']],
  ['Projections', 'pages/Projections.tsx', '/projections', ['your projections']],
  ['Planning', 'pages/Planning.tsx', '/planning', ['the figures planning starts from']],
  ['Transactions', 'pages/Transactions.tsx', '/transactions', ['your transactions']],
  ['To categorise', 'pages/Categorise.tsx', '/spending/categorise', ['the payments to categorise']],
  ['Set aside', 'pages/Earmarks.tsx', '/earmarks', ['what is set aside']],
  ['Import', 'pages/Import.tsx', '/import', ['what is waiting for you', 'your import history', 'what each account needs', 'the capture list', 'the proposed fixes']],
  ['Month in review', 'pages/Reviews.tsx', '/reviews', ['the reviews of your months']],
  ['Ask', 'pages/Ask.tsx', '/ask', ['your conversations']],
  ['Agent sessions', 'pages/Sessions.tsx', '/sessions', ['the agent sessions', 'the totals']],
  ['Assumptions', 'pages/Assumptions.tsx', '/assumptions', ['your assumptions']],
  ['Assumptions, funds', 'pages/Assumptions.tsx', '/assumptions#research', ['your funds and their research']],
  ['Assumptions, about you', 'pages/Assumptions.tsx', '/assumptions#about', ['what you’ve told it', 'the facts and plans on record']],
  ['Assumptions, jobs', 'pages/Assumptions.tsx', '/assumptions#jobs', ['the agent jobs']],
  settings('health', 'your data’s health'),
  settings('tax-documents', 'your tax documents'),
  settings('data', 'the recent commits', 'where things live'),
  settings('access', 'your tokens'),
  settings('audit', 'the audit log'),
  settings('feeds', 'your feeds'),
  settings('profile', 'your tax band'),
] as const;

const notes = (html: string) => html.split('Try again').length - 1;

describe('with every request failing', () => {
  it.each(PAGES)('%s says what it could not load, with a way to ask again', async (_name, file, url, says) => {
    const { html, text } = await open(file, url);
    for (const what of says) expect(text).toContain(`Couldn’t load ${what}`);
    expect(notes(html)).toBeGreaterThanOrEqual(says.length);
    expect(text).not.toMatch(/Loading…/);
    expect(text).not.toMatch(FALSE_CLAIMS);
  });
});

describe('with the page’s own figures here and the rest failing', () => {
  it('the Overview keeps every card, each saying what it could not load', async () => {
    answers['/api/summary'] = summary;
    const { html, text } = await open('pages/Dashboard.tsx', '/');
    expect(text).toContain('£4,500');
    for (const what of ['your estate’s history', 'why your total changed', 'what is set aside', 'the months your data covers', 'what each account needs', 'your goals', 'your allowances', 'your recent activity', 'your companies’ deadlines', 'the agent’s notes']) expect(text).toContain(`Couldn’t load ${what}`);
    expect(notes(html)).toBeGreaterThanOrEqual(10);
    expect(text).not.toMatch(/Loading…/);
    expect(text).not.toMatch(FALSE_CLAIMS);
  });

  it('an account never says it has no transactions when they could not be fetched', async () => {
    answers['/api/accounts/bank'] = account;
    const failed = await open('pages/AccountDetail.tsx', '/accounts/bank', '/accounts/:id');
    expect(failed.text).toContain('Couldn’t load this account’s transactions');
    expect(failed.text).toContain('Couldn’t load the days your data covers');
    expect(failed.text).not.toMatch(/Loading…/);
    expect(failed.text).not.toMatch(FALSE_CLAIMS);
    answers['/api/transactions'] = { items: [], total: 0 };
    expect((await open('pages/AccountDetail.tsx', '/accounts/bank', '/accounts/:id')).text).toContain('No transactions');
  });
});

describe('the note itself', () => {
  const draw = async (query: Record<string, unknown>, props: Record<string, unknown> = {}) => {
    const { LoadState } = await web('components/ui.tsx');
    return renderToStaticMarkup(createElement(LoadState!, { query: { isFetching: false, refetch: () => Promise.resolve(), ...query }, what: 'your goals', ...props }));
  };
  const error = Object.assign(new Error('Example failure'), { status: 500 });

  it('loads until a first try fails, and then stays while it is asked for again', async () => {
    expect(await draw({ data: undefined, error: null })).toContain('Loading…');
    expect(await draw({ data: undefined, error })).toMatch(/role="alert".*Couldn’t load your goals.*Example failure.*Try again/);
    // Asked again: the client has cleared the error, and it has still never worked.
    const again = await draw({ data: undefined, error: null, isFetching: true, errorUpdateCount: 1 });
    expect(again).toContain('Couldn’t load your goals');
    expect(again).not.toContain('Loading…');
  });

  it('offers nothing to ask for again of what is not there', async () => {
    const gone = await draw({ data: undefined, error: Object.assign(new Error('Not found'), { status: 404 }) });
    expect(gone).toContain('Not found');
    expect(gone).not.toContain('Try again');
  });

  it('says nothing when compact, unless it failed, or what is held may be out of date', async () => {
    expect(await draw({ data: undefined, error: null }, { compact: true })).toBe('');
    expect(await draw({ data: [], error: null }, { compact: true })).toBe('');
    expect(await draw({ data: [], error }, { compact: true })).toMatch(/may be out of date.*Try again/);
    expect(await draw({ data: undefined, error }, { compact: true })).toContain('Couldn’t load your goals.');
  });

  it('asks again for each that failed, and for no other', async () => {
    const { failedToLoad } = (await web('components/ui.tsx')) as unknown as { failedToLoad: (q: unknown) => boolean };
    expect([{ data: undefined, error }, { data: [], error }, { data: undefined, error: null }, { data: [], error: { status: 404 } }].map(failedToLoad)).toEqual([true, false, false, true]);
  });
});
