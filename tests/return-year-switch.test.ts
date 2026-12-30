// Going to another tax year on the Self Assessment page leaves nothing of the last one's return behind: a box being
// filled in for one year is never saved to the same box of another. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { Store } from '../src/server/store';

// By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, unknown>>;

let dir: string;
let store: Store;
beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-year-switch-'));
  store = await Store.open(path.join(dir, 'data'));
});
afterAll(async () => {
  vi.unstubAllGlobals();
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** Every element in what a component returned, down through its children. */
const elements = (node: ReactNode): ReactElement<{ children?: ReactNode }>[] =>
  Array.isArray(node) ? node.flatMap((n) => elements(n as ReactNode)) : isValidElement<{ children?: ReactNode }>(node) ? [node, ...elements(node.props.children)] : [];

it('starts each year’s return afresh, so a box open for one year is not the next one’s', async () => {
  const TaxYear = (await web('pages/TaxYear.tsx')).default as () => ReactNode;
  const TaxReturn = (await web('components/TaxReturn.tsx')).TaxReturn as ComponentType;
  /** What a component of the page returns, called where its hooks work. */
  const returned = (component: () => ReactNode, client: QueryClient, url: string) => {
    let shown: ReactNode;
    const Probe = () => {
      shown = component();
      return null;
    };
    const page = createElement(Routes, null, createElement(Route, { path: '/tax/:tab', element: createElement(Probe) }));
    renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [url] }, createElement(QueryClientProvider, { client }, page)));
    return elements(shown);
  };
  const returnOf = (label: string) => {
    const sa = selfAssessment(store, label);
    const client = new QueryClient();
    client.setQueryData(['tax-years'], ['2026/27', '2025/26']);
    client.setQueryData(['self-assessment', label], sa);
    const url = `/tax/self-assessment?year=${label}`;
    const tab = returned(TaxYear, client, url).find((e) => 'sa' in e.props)!;
    const all = returned(() => (tab.type as (props: unknown) => ReactNode)(tab.props), client, url);
    const found = all.filter((e) => e.type === TaxReturn);
    expect(found, label).toHaveLength(1);
    // Its own key: one shared with another part of the page would mix the two up.
    expect(found[0]!.key, label).toContain(label);
    expect(all.filter((e) => e.key === found[0]!.key), label).toHaveLength(1);
    return { key: found[0]!.key, boxes: sa.taxReturn!.pages.flatMap((p) => p.boxes.map((b) => b.key)) };
  };
  const [last, next] = [returnOf('2025/26'), returnOf('2026/27')];
  // The two have boxes of the same name, so only the return's own key keeps what is typed in them apart.
  expect(next.boxes).toContain('TR3:2');
  expect(last.boxes).toContain('TR3:2');
  expect(last.key).not.toBe(next.key);
});
