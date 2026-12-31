// A Tax page whose figures could not be fetched says so, with a way to ask again, and does not go on loading for
// ever. Every figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

// By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, unknown>>;

/** What the server gives each address: a number is the status it fails with, and 0 is no answer. */
let answers: Record<string, unknown>;
let TaxYear: () => ReactNode;
let ui: Record<string, unknown>;

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal('fetch', (url: string) => {
    const answer = answers[url.split('?')[0]!];
    if (answer === 0) return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve(typeof answer === 'number' ? Response.json({ error: 'Internal error' }, { status: answer }) : Response.json(answer));
  });
  TaxYear = (await web('pages/TaxYear.tsx')).default as () => ReactNode;
  ui = await web('components/ui.tsx');
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  answers = { '/api/tax-years': ['2026/27', '2025/26'], '/api/allowances': { taxYear: { start: '2026-04-06', end: '2027-04-05', daysLeft: null } }, '/api/pay': {}, '/api/self-assessment': {} };
});

type Props = { children?: ReactNode; action?: ReactNode; title?: ReactNode; onClick?: () => void };
/** Every element in what a component returned, down through its children and a callout's button. */
const elements = (node: ReactNode): ReactElement<Props>[] =>
  Array.isArray(node) ? node.flatMap((n) => elements(n as ReactNode)) : isValidElement<Props>(node) ? [node, ...elements(node.props.children), ...elements(node.props.action)] : [];

/** The page at an address, opened and drawn by hand: `load` is what mounting it would fetch, and `shown` what it says. */
function open(url: string) {
  // Without these, drawing a page again would count as opening it again, and fetch what had failed.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  const draw = () => {
    let page: ReactNode;
    // The page's own parts are not drawn, only what it returns.
    const Probe = () => {
      page = TaxYear();
      return null;
    };
    renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [url] }, createElement(QueryClientProvider, { client }, createElement(Routes, null, createElement(Route, { path: '/tax/:tab?', element: createElement(Probe) })))));
    return elements(page);
  };
  return {
    load: async () => {
      // Twice: the figures are asked for once the years are known.
      for (let i = 0; i < 2; i++) {
        draw();
        const wanted = client.getQueryCache().getAll().filter((q) => q.state.status === 'pending' && q.queryKey[1] !== '');
        await Promise.all(wanted.map((q) => q.fetch().catch(() => undefined)));
      }
    },
    shown: () => {
      const all = draw();
      const failed = all.find((e) => e.type === ui.Callout);
      return { loading: all.some((e) => e.type === ui.Loading), failed: failed && renderToStaticMarkup(failed), figures: all.some((e) => ['sa', 'pay', 'a', 'taxYear'].some((p) => p in e.props)), retry: all.find((e) => e.type === ui.Button)?.props.onClick };
    },
  };
}

it.each([
  ['/tax/self-assessment', '/api/self-assessment', 500, 'Couldn’t load your Self Assessment prep'],
  ['/tax/self-assessment?year=2024/25', '/api/self-assessment', 0, 'Couldn’t load your Self Assessment prep'],
  ['/tax/pay', '/api/pay', 500, 'Couldn’t load your pay'],
  ['/tax', '/api/allowances', 500, 'Couldn’t load your allowances'],
  ['/tax/self-assessment', '/api/tax-years', 500, 'Couldn’t load your tax years'],
  ['/tax/capital-gains', '/api/tax-years', 0, 'Couldn’t load your tax years'],
])('%s says that %s failed (%i), and gets it when asked again', async (url, path, status, says) => {
  const answer = answers[path];
  answers[path] = status;
  const page = open(url);
  expect(page.shown()).toMatchObject({ loading: true, failed: undefined });
  await page.load();
  const failed = page.shown();
  expect(failed).toMatchObject({ loading: false, figures: false });
  expect(failed.failed).toContain('role="alert"');
  expect(failed.failed).toContain(says);
  expect(failed.failed).toContain(status ? 'Internal error' : 'Couldn’t reach Counting House.');
  expect(failed.failed).toMatch(/<button type="button"[^>]*>Try again<\/button>/);

  // Asked again while it still fails, it says so again.
  failed.retry!();
  expect(page.shown()).toMatchObject({ loading: true, failed: undefined });
  await vi.waitFor(() => expect(page.shown().failed).toContain(says));

  answers[path] = answer;
  page.shown().retry!();
  await vi.waitFor(async () => {
    // The years once here, the tab asks for its own figures.
    await page.load();
    expect(page.shown()).toMatchObject({ loading: false, failed: undefined, figures: true });
  });
});
