// A page that waits for two answers before it is drawn, when one of them fails: it is drawn all the same, and
// asking again never takes it away. `isLoading` is true for each new try of a request that has never worked,
// so a page that waited on it blanked itself every time (server-rendered, no browser; all data is invented).

import { QueryClient, QueryClientProvider, QueryObserver, type QueryObserverResult } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SettingsSchema } from '../src/shared/schema';

type Component = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: tests are type-checked without JSX.
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, Component>>;

beforeAll(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }) });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const account = {
  account: { id: 'main', type: 'current', name: 'Example account', currency: 'GBP' },
  summary: { transactionCount: 1, balance: 12 },
  balances: [], holdings: [], imports: [], gaps: [], links: [],
  series: [{ date: '2026-02-10', value: 12 }],
};

const PAGES = [
  { name: 'Agent sessions, without its totals', file: 'pages/Sessions.tsx', route: '/sessions', path: '/sessions', fails: ['sessions', 'totals'], answer: { rows: [] }, given: [[['sessions'], { sessions: [], retention: { days: 90, maxBytesPerSession: 1, maxBytesTotal: 1, bytes: 0 } }]], shows: 'Search inside the transcripts too' },
  { name: 'an account, without the months covered', file: 'pages/AccountDetail.tsx', route: '/accounts/main', path: '/accounts/:id', fails: ['coverage'], answer: { months: [], accounts: [] }, given: [[['account', 'main'], account]], shows: 'Record balance' },
  { name: 'Settings, without the models there are', file: 'pages/Settings.tsx', route: '/settings#extraction', path: '/settings', fails: ['system'], answer: { providers: [], engines: [] }, given: [], shows: 'Read stored documents again' },
  { name: 'Import, without what is waiting', file: 'pages/Import.tsx', route: '/import', path: '/import', fails: ['imports'], answer: { pending: [] }, given: [], shows: 'Inbox folder' },
] as const;

describe('a page whose second request fails', () => {
  /** The page as it is drawn just as it asks again, with what that request came to before. */
  const draw = async (page: (typeof PAGES)[number], before: 'nothing yet' | 'an answer' | 404 | 500) => {
    const [{ default: Page }, { DataProvider }, { PrefsProvider }] = await Promise.all([web(page.file), web('lib/data.tsx'), web('lib/prefs.tsx')]);
    const client = new QueryClient();
    client.setQueryData(['bootstrap'], { accounts: [], categories: [], institutions: [], earmarks: [], inboxDir: 'inbox', settings: SettingsSchema.parse({}) });
    client.setQueryData(['company-accounts'], []);
    for (const [key, answer] of page.given) client.setQueryData(key, answer);
    if (before === 'an answer') client.setQueryData(page.fails, page.answer);
    else if (before !== 'nothing yet') await client.prefetchQuery({ queryKey: page.fails, retry: false, queryFn: () => Promise.reject(Object.assign(new Error('Example failure'), { status: before })) });
    const app = createElement(Routes, null, createElement(Route, { path: page.path, element: createElement(Page!, {}) }));
    return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [page.route] }, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, {}, createElement(DataProvider!, { fallback: 'no data' }, app)))));
  };

  it.each(PAGES)('is drawn, and stays while it is asked for again: $name', async (page) => {
    expect(await draw(page, 404)).toContain(page.shows);
    expect(await draw(page, 500)).toContain(page.shows);
  });

  it.each(PAGES)('still waits for the first answer, so that nothing moves when it comes: $name', async (page) => {
    expect(await draw(page, 'nothing yet')).not.toContain(page.shows);
    expect(await draw(page, 'an answer')).toContain(page.shows);
  });
});

describe('waiting for a first try', () => {
  it('ends as soon as one try has failed, and does not begin again with the next', async () => {
    const { useFirstTry } = (await web('lib/api.ts')) as unknown as { useFirstTry: (...q: QueryObserverResult[]) => boolean };
    const waits = (q: QueryObserverResult) => {
      let waiting = false;
      const Probe = () => {
        waiting = useFirstTry(q);
        return null;
      };
      renderToStaticMarkup(createElement(Probe));
      return waiting;
    };
    const client = new QueryClient();
    // One retry, straight away: a server's own trouble is tried again before it is an error.
    const observer = new QueryObserver(client, { queryKey: ['example'], retry: 1, retryDelay: 1, queryFn: () => Promise.reject(new Error('Example failure')) });
    const seen: { failures: number; loading: boolean; waits: boolean }[] = [];
    const note = (r: QueryObserverResult) => seen.push({ failures: r.failureCount, loading: r.isLoading, waits: waits(r) });
    note(observer.getCurrentResult());
    const stop = observer.subscribe(note);
    note(observer.getCurrentResult());
    await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
    const first = seen.length;
    await observer.refetch();
    stop();
    expect(seen.some((s) => s.failures === 0 && s.waits)).toBe(true);
    expect(seen.filter((s) => s.failures > 0 && s.waits)).toEqual([]);
    const again = seen.slice(first);
    // The very state that blanked a page: asked for again, and "loading" as if for the first time.
    expect(again.some((s) => s.loading && s.failures === 0)).toBe(true);
    expect(again.filter((s) => s.waits)).toEqual([]);
  });
});
