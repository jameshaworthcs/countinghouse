// The tax year you are looking at stays the one you work on: from a return to the pages its figures come from, and
// for a figure typed from a paper P60. Every company and figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BootstrapResponse, TaxDocumentsResponse } from '../src/shared/api';

// By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, unknown>>;

beforeAll(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});
afterAll(() => vi.unstubAllGlobals());

describe('the tax year on screen', () => {
  it('goes with you from a return to the pages behind it, though they open on this year by themselves', async () => {
    const tabAddress = (await web('pages/TaxYear.tsx')).tabAddress as (to: string, from: string, year: { chosen: string; shown: string }) => string;
    const opened = { chosen: '', shown: '2025/26' };
    expect(['allowances', 'pay', 'capital-gains'].map((to) => tabAddress(to, 'self-assessment', opened))).toEqual(['/tax?year=2025%2F26', '/tax/pay?year=2025%2F26', '/tax/capital-gains?year=2025%2F26']);
    // This year's allowances do not make the return this year's: it is for the last finished one.
    expect(tabAddress('self-assessment', 'allowances', { chosen: '', shown: '2026/27' })).toBe('/tax/self-assessment');
    expect(tabAddress('self-assessment', 'pay', { chosen: '2024/25', shown: '2024/25' })).toBe('/tax/self-assessment?year=2024%2F25');
  });

  it('is the one a figure typed under Tax documents goes in', async () => {
    const [Settings, Data, Prefs] = [(await web('pages/Settings.tsx')).default, (await web('lib/data.tsx')).DataProvider, (await web('lib/prefs.tsx')).PrefsProvider] as ComponentType<Record<string, unknown>>[];
    const client = new QueryClient();
    client.setQueryData(['bootstrap'], { accounts: [], categories: [], institutions: [], earmarks: [] } satisfies Partial<Record<keyof BootstrapResponse, unknown>>);
    // A year that is never the present one.
    client.setQueryData(['tax-documents', ''], { taxYear: { label: '2019/20', start: '2019-04-06', end: '2020-04-05' }, years: ['2026/27', '2019/20'], jobs: [], other: [] } satisfies TaxDocumentsResponse);
    client.setQueryData(['figures'], []);
    const html = renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ['/settings#tax-documents'] }, createElement(QueryClientProvider, { client }, createElement(Prefs!, null, createElement(Data!, { fallback: 'loading' }, createElement(Settings!))))));
    expect(/<input[^>]*placeholder="2025\/26"[^>]*>/.exec(html)?.[0]).toContain('value="2019/20"');
  });
});
