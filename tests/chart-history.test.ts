// Draw the account history as a table, with the selected column already sorted.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';

let sort: { key: string; dir: 'asc' | 'desc' };
vi.mock('../src/web/lib/sort', async (original) => {
  const lib = await original<typeof import('../src/web/lib/sort')>();
  return { ...lib, useSort: (rows: number[], columns: Record<string, import('../src/web/lib/sort').SortColumn<number>>) => lib.useSort(rows, columns, sort) };
});
vi.mock('../src/web/components/charts/common', async (original) => {
  const charts = await original<Record<string, ComponentType>>();
  return { ...charts, ChartFrame: charts.DataTable };
});

const path = '../src/web/pages/AccountDetail';
const { default: AccountDetail } = (await import(/* @vite-ignore */ path)) as { default: ComponentType };

function history(key: string, dir: 'asc' | 'desc') {
  sort = { key, dir };
  const client = new QueryClient();
  client.setQueryData(['account', ''], {
    account: { id: 'euro', type: 'current', name: 'Example account', currency: 'EUR' },
    summary: { transactionCount: 3, balance: 12 },
    balances: [], holdings: [], imports: [], gaps: [], links: [],
    series: [
      { date: '2025-12-31', value: 45 },
      { date: '2026-01-01', value: -3 },
      { date: '2026-02-10', value: 12 },
    ],
  });
  // The page waits for the months covered, which it draws above the payments.
  client.setQueryData(['coverage'], { months: [], accounts: [] });
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(AccountDetail))));
  return [...html.matchAll(/<tr><td[^>]*>([^<]+)<\/td><td[^>]*>([^<]+)<\/td><\/tr>/g)].map((m) => [m[1], m[2]]);
}

const dec = ['31 Dec 2025', '€45.00'];
const jan = ['1 Jan 2026', '-€3.00'];
const feb = ['10 Feb 2026', '€12.00'];

it('sorts the date across a year boundary', () => {
  expect(history('0', 'asc')).toEqual([dec, jan, feb]);
  expect(history('0', 'desc')).toEqual([feb, jan, dec]);
});

it('sorts the balance even when the currency is not sterling', () => {
  expect(history('1', 'desc')).toEqual([dec, feb, jan]);
  expect(history('1', 'asc')).toEqual([jan, feb, dec]);
});
