// Exercise the Clear button on Transactions with the links used by Spending and account pages.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';

let clear: (() => void) | undefined;
const replace = vi.fn<(params: URLSearchParams) => void>();
vi.mock('react-router', async (original) => ({
  ...(await original<typeof import('react-router')>()),
  useSearchParams: () => [new URLSearchParams(useLocation().search), replace],
}));
vi.mock('../src/web/components/ui', async (original) => ({
  ...(await original<object>()),
  Button: ({ children, onClick }: { children: string; onClick: () => void }) => {
    if (children === 'Clear') clear = onClick;
    return children;
  },
}));

const web = async (path: string) => (await import(/* @vite-ignore */ path)) as Record<string, ComponentType<Record<string, unknown>>>;
const { default: Transactions } = await web('../src/web/pages/Transactions');
const { DataProvider } = await web('../src/web/lib/data');
const { PrefsProvider } = await web('../src/web/lib/prefs');

afterEach(() => {
  vi.unstubAllGlobals();
  replace.mockClear();
  clear = undefined;
});

it.each([
  ['period=custom&from=2026-02-01&to=2026-02-28', 'period=custom&from=2026-02-01&to=2026-02-28'],
  ['from=2026-03-04', 'period=custom&from=2026-03-04'],
  ['to=2026-03-05', 'period=custom&to=2026-03-05'],
  ['period=30d&from=2026-01-01', 'period=30d'],
  ['period=all', ''],
])('clears filters but keeps the period and sort for %s', (period, kept) => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: [], institutions: [], categories: [] });
  const route = '/transactions?' + period + '&categories=food&q=shop&sort=amount_asc';
  const page = createElement(PrefsProvider!, null, createElement(DataProvider!, null, createElement(Transactions!)));
  renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [route] }, createElement(QueryClientProvider, { client }, page)));
  expect(clear).toBeDefined();
  clear!();
  const expected = new URLSearchParams(kept);
  expected.set('sort', 'amount_asc');
  expect(Object.fromEntries(replace.mock.calls[0]![0])).toEqual(Object.fromEntries(expected));
});
