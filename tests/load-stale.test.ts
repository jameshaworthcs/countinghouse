// What a page holds stays when asking for it again fails, and the page says that it may be out of date. Every page is
// drawn from a real server's answers, and then each request it made fails by itself: one that goes unsaid is found by
// name, whichever page it is on. Drawn on the server; every company, account and figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyReviewActions } from '../src/server/actions';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { applyRecords } from '../src/server/records';
import { addDays, addMonths, today } from '../src/shared/dates';
import type { Account, Transaction } from '../src/shared/schema';

type Component = ComponentType<Record<string, unknown>>;
// By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, Component>>;

const STALE = 'Couldn’t refresh, so these figures may be out of date.';
const stamp = '2026-01-01T00:00:00+00:00';
const HEADERS = { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' };
const COMPANY = 'example-forge';

let dir: string;
let app: App;
let importId: string;
let proposalId: string;
/** A month before the latest that every account has data for, with a review that asked something of you. */
let earlier: string;
/** Whether the server answers at all. */
let down = false;
/** Answers for what takes a model to make. */
const made: Record<string, unknown> = {
  '/api/sessions/s1': { session: { id: 's1', kind: 'ask', title: 'Example session', status: 'succeeded', startedAt: stamp, startedBy: 'you', transcript: { events: 0, bytes: 0 } }, events: [], related: [] },
  '/api/ask/c1': { id: 'c1', title: 'Example question', createdAt: stamp, updatedAt: stamp, turns: [] },
  [`/api/company-books/${COMPANY}/ask/cconv_1`]: { id: 'cconv_1', companyId: COMPANY, title: 'Example question', createdAt: stamp, updatedAt: stamp, turns: [] },
};

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost', hash: '' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-load-stale-'));
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_INBOX_DIR: path.join(dir, 'inbox'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
  const { store } = app.ctx;
  const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: `Example ${id}`, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
  await store.setAccounts([acct('bank', 'current'), acct('isa', 'stocks_isa'), acct('forge-shares', 'other_asset')]);
  const start = addMonths(today(), -4);
  const rows = Array.from({ length: 60 }, (_, n): Transaction => ({ id: `tx_${n.toString(16).padStart(16, '0')}`, accountId: 'bank', date: addDays(start, n * 2), amount: n % 15 ? -12.5 : 2_000, currency: 'GBP', description: n % 15 ? 'EXAMPLE GROCER' : 'EXAMPLE SALARY', source: {}, createdAt: stamp }));
  await store.addTransactions(rows, 'test');
  await store.addBalances([{ id: 'bal_2026053100000000', accountId: 'bank', date: start, balance: 4_500, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }, { id: 'bal_2026053100000001', accountId: 'isa', date: start, balance: 9_000, contributions: 8_000, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');
  await store.setCompanies([{ id: COMPANY, name: 'Example Forge Ltd', number: '24681357', accountId: 'forge-shares', holdings: [{ shareClass: 'Ordinary', shares: 10, totalShares: 100, source: {} }], valuations: [{ asOf: start, method: 'yours', value: 6_000, source: {} }], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
  await store.setGoals([{ id: 'example-goal', name: 'Example goal', kind: 'emergency-fund', months: 6, accountIds: ['bank'], createdAt: stamp, updatedAt: stamp }], 'test');
  const from = addMonths(today(), -18).slice(0, 8) + '01';
  const books = { incorporatedOn: addDays(addMonths(today(), -24), -3), accountingReferenceDate: '12-31', periods: [], ctPeriods: [], withinChargeFrom: from, vat: { registeredFrom: from, scheme: 'cash', schedule: [{ from, stagger: 'quarterly-2' }] }, ledgerFrom: from };
  const put = await app.app.request(`http://localhost/api/companies/${COMPANY}/books`, { method: 'PUT', headers: HEADERS, body: JSON.stringify({ books, was: null }) });
  expect(put.status, await put.clone().text()).toBe(200);
  const csv = ['Date,Description,Amount', `${addDays(today(), -3)},EXAMPLE CAFE,-4.50`].join('\n');
  const { record } = await app.ctx.imports.create({ fileName: 'example.csv', bytes: Buffer.from(csv), origin: 'upload', hintAccountId: 'bank' });
  importId = record!.id;
  await vi.waitFor(() => expect(app.ctx.imports.getPending(importId)?.status).toBe('review'), { timeout: 10_000 });
  const proposal = await app.ctx.proposals.create({ title: 'Example fix', summary: 'Example', changes: [{ kind: 'set_category', transaction: rows[1]!.id, category: 'eating-out', why: 'Example' }] }, { setBy: 'agent' });
  proposalId = proposal.proposal.id;
  const months = app.ctx.analytics.coverage().completeMonths;
  expect(months.length).toBeGreaterThan(1);
  earlier = months.at(-2)!;
  const agent = { setBy: 'agent' as const, model: 'example', promptVersion: 'example', session: 'example' };
  await applyRecords(store, { provenance: agent, supersede: false, records: [{ type: 'insight', record: { kind: 'month-review', pages: ['overview'], subject: { month: earlier }, title: 'Example review', body: 'Example', actionKeys: ['cat-example-action'], evidence: [{ type: 'account', id: 'bank' }], confidence: 'medium' } }, { type: 'insight', record: { kind: 'subscription', pages: ['overview'], subject: {}, title: 'Example note', body: 'Example', evidence: [{ type: 'account', id: 'bank' }], confidence: 'medium' } }] });
  await applyReviewActions(store, earlier, { actions: [{ key: 'cat-example-action', what: 'Look at the example', why: 'Example', kind: 'money' }], drops: [] }, agent);
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    if (down) return Promise.resolve(Response.json({ error: 'Example failure' }, { status: 500 }));
    const at = url.split('?')[0]!;
    if (at in made) return Promise.resolve(Response.json(made[at]));
    return app.app.request(`http://localhost${url}`, { method: init.method ?? 'GET', headers: HEADERS, ...(init.body ? { body: init.body as string } : {}) });
  });
}, 60_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** A page once all it asked for has come, and how it is drawn again. */
async function open(file: string, url: string, route: string) {
  const [module, { DataProvider }, { PrefsProvider }, { ToastProvider }] = await Promise.all([web(file), web('lib/data.tsx'), web('lib/prefs.tsx'), web('components/ui.tsx')]);
  // Without retryOnMount, drawing it again would count as asking again, and no longer as failed.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  // A data router, as the app's: an import's page asks it before leaving with unsaved edits.
  const router = createMemoryRouter([{ path: route, element: createElement(module.default!, {}) }], { initialEntries: [url] });
  const tree = () => createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, {}, createElement(ToastProvider!, {}, createElement(DataProvider!, { fallback: 'no data' }, createElement(RouterProvider, { router })))));
  const draw = () => renderToStaticMarkup(tree());
  draw();
  // What one answer lets it draw asks for more; a part of its own bundle draws once that has come.
  for (let i = 0, quiet = 0; i < 200 && (quiet < 3 || /Loading…|Opening /.test(draw())); i++) {
    const wanted = client.getQueryCache().getAll().filter((q) => q.state.status === 'pending' && q.options.queryFn && (q.options as { enabled?: boolean }).enabled !== false);
    await Promise.all(wanted.map((q) => q.fetch().catch(() => undefined)));
    quiet = wanted.length ? 0 : quiet + 1;
    await new Promise((r) => setTimeout(r, 15));
    draw();
  }
  return { client, draw };
}

/**
 * What pages ask for beside their figures: names and settings, a count on a link, whether something can be run, or
 * the days covered of an account that has none to show.
 * Nothing on a page is wrong while one of these is old. On a page that lists it as its own, by its name or its whole key, it is not let off.
 */
const BESIDE = new Set(['bootstrap', 'companies', 'company-accounts', 'jobs', 'system', 'suggest-categories', 'categorise', 'allowances', 'imports', 'proposals', 'ask', 'company-books', 'feeds', 'coverage']);

const settings = (hash: string, ...own: string[]) => [`Settings, ${hash}`, 'pages/Settings.tsx', () => `/settings#${hash}`, '/settings', own] as const;
const company = (tab: string, ...own: string[]) => [`Company, ${tab}`, 'pages/Company.tsx', () => `/company/${COMPANY}/${tab}`, '/company/:id/:tab', [`["company-books","${COMPANY}"]`, ...own]] as const;
/** Each page, with the requests it is about, which it must have asked for, and words only what it is there for shows. */
const PAGES = [
  ['Overview', 'pages/Dashboard.tsx', () => '/', '*', ['summary', 'estate', 'worth-change', 'transactions', 'monthly', 'allowances', 'coverage', 'actions']],
  ['Overview, an earlier month', 'pages/Dashboard.tsx', () => `/?month=${earlier}`, '*', ['month', 'insights', 'actions', 'coverage'], 'It asked you to'],
  ['Accounts', 'pages/Accounts.tsx', () => '/accounts', '*', ['accounts', 'company-accounts', 'data-health']],
  ['An account', 'pages/AccountDetail.tsx', () => '/accounts/bank', '/accounts/:id', ['account', 'transactions', 'coverage']],
  ['An account of a company’s shares', 'pages/AccountDetail.tsx', () => '/accounts/forge-shares', '/accounts/:id', ['account', 'companies'], 'Worth about'],
  ['Investments', 'pages/Investments.tsx', () => '/investments', '*', ['investments']],
  ['Spending', 'pages/Spending.tsx', () => '/spending', '*', ['spending', 'cashflow', 'budgets']],
  ['Projections', 'pages/Projections.tsx', () => '/projections', '*', ['projections', 'goals-progress']],
  ['Planning', 'pages/Planning.tsx', () => '/planning', '*', ['planning']],
  ['Transactions', 'pages/Transactions.tsx', () => '/transactions', '*', ['transactions']],
  ['To categorise', 'pages/Categorise.tsx', () => '/spending/categorise', '*', ['categorise', 'people']],
  ['Tax, allowances', 'pages/TaxYear.tsx', () => '/tax', '/tax/:tab?', ['allowances', 'tax-years']],
  ['Tax, pay', 'pages/TaxYear.tsx', () => '/tax/pay', '/tax/:tab?', ['pay']],
  ['Tax, capital gains', 'pages/TaxYear.tsx', () => '/tax/capital-gains', '/tax/:tab?', ['cgt']],
  ['Tax, Self Assessment', 'pages/TaxYear.tsx', () => '/tax/self-assessment', '/tax/:tab?', ['self-assessment']],
  ['Import', 'pages/Import.tsx', () => '/import', '*', ['imports', 'monthly', 'proposals']],
  ['An import to review', 'pages/Review.tsx', () => `/import/${importId}`, '/import/:id', ['import']],
  ['A proposal', 'pages/Proposal.tsx', () => `/proposals/${proposalId}`, '/proposals/:id', ['proposal']],
  ['Month in review', 'pages/Reviews.tsx', () => '/reviews', '*', ['insights']],
  ['Ask', 'pages/Ask.tsx', () => '/ask', '/ask/:id?', ['ask']],
  ['A conversation', 'pages/Ask.tsx', () => '/ask/c1', '/ask/:id?', ['["ask","c1"]']],
  ['Agent sessions', 'pages/Sessions.tsx', () => '/sessions', '/sessions/:id?', ['sessions']],
  ['Assumptions', 'pages/Assumptions.tsx', () => '/assumptions', '*', ['assumptions']],
  ['Assumptions, funds', 'pages/Assumptions.tsx', () => '/assumptions#research', '*', ['instruments', 'research']],
  ['Assumptions, about you', 'pages/Assumptions.tsx', () => '/assumptions#about', '*', ['notes', 'context']],
  ['Assumptions, jobs', 'pages/Assumptions.tsx', () => '/assumptions#jobs', '*', ['jobs']],
  company('overview'),
  company('books', 'company-coding', 'company-ledger'),
  company('accounts', 'company-period-accounts'),
  company('filing', 'company-filing'),
  company('vat', 'company-vat', 'company-vat-scheme'),
  company('corporation-tax', 'company-ct'),
  company('dividends', 'company-dividends', 'company-coding'),
  company('ask', 'company-ask'),
  settings('profile', 'allowances'),
  settings('tax-documents', 'tax-documents', 'figures'),
  settings('extraction', 'system'),
  settings('feeds', 'feeds'),
  settings('access', 'tokens'),
  settings('data', 'system'),
  settings('health', 'data-health'),
  settings('audit', 'audit'),
] as const;

/** Held, and there is none (no list in it has anything): no card is drawn for it, so nothing is out of date. */
function empty(data: unknown): boolean {
  if (Array.isArray(data)) return !data.length;
  const lists = Object.values(data as object).filter(Array.isArray);
  return lists.length > 0 && lists.every((l) => !l.length);
}

describe('a page whose figures are held, and cannot be fetched again', () => {
  it.each(PAGES)('%s keeps them and says they may be out of date, whichever request it was', async (_name, file, url, route, own, shows: string = '') => {
    const { client, draw } = await open(file, url(), route);
    const fresh = draw();
    expect(fresh).not.toContain(STALE);
    expect(fresh).toContain(shows);
    expect(fresh).not.toMatch(/Loading…|Couldn’t load/);
    const held = client.getQueryCache().getAll().filter((q) => q.state.data !== undefined);
    const names = held.flatMap((q) => [String(q.queryKey[0]), JSON.stringify(q.queryKey)]);
    expect(names).toEqual(expect.arrayContaining([...own]));
    const mine: readonly string[] = own;
    const unsaid: string[] = [];
    for (const q of held) {
      const before = q.state.data;
      down = true;
      await q.fetch().catch(() => undefined);
      down = false;
      expect(q.state.error).toBeTruthy();
      const html = draw();
      const [name, key] = [String(q.queryKey[0]), JSON.stringify(q.queryKey)];
      if (!html.includes(STALE) && !empty(before) && (!BESIDE.has(name) || mine.includes(name) || mine.includes(key))) unsaid.push(key);
      // Never blanked, nor an error in its place.
      expect(html, JSON.stringify(q.queryKey)).not.toContain('Couldn’t load');
      expect(html.length, JSON.stringify(q.queryKey)).toBeGreaterThanOrEqual(fresh.length);
      client.setQueryData(q.queryKey, before);
    }
    expect(unsaid).toEqual([]);
  });
});
