// Tax → Pay names the files pay was read from. A name can say anything ("Payslip net £3,210.45.pdf"), so privacy
// mode hides it whole, on the page and in the payslip's panel. Every figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, expect, it, vi } from 'vitest';
import type { PayMonth, PayResponse } from '../src/shared/api';

type Any = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: the web app is type-checked by its own project.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, unknown>;

// A drawer is drawn outside the page, which the server's drawing has no place for.
vi.mock('../src/web/components/ui', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Drawer: ({ title, children }: { title: ReactNode; children: ReactNode }) => createElement('div', { role: 'dialog' }, title, children),
}));

let privacy: 'on' | 'off' = 'on';
let PayView: Any;
let PrefsProvider: Any;
beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: (q: string) => ({ matches: q.includes('min-width'), addEventListener: () => undefined, removeEventListener: () => undefined }) });
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'finance.privacy' ? privacy : null), setItem: () => undefined });
  PayView = (await web('components/Pay.tsx')).PayView as Any;
  PrefsProvider = (await web('lib/prefs.tsx')).PrefsProvider as Any;
});

const PAYSLIP = 'Payslip net £3,210.45 no 40021777';
const P60 = 'P60 gross £61,234.00';
const month = (mediaType: string) =>
  ({ periodEnd: '2026-05-31', payDate: '2026-05-28', figureIds: ['fig_0000000000000001'], gross: 5_000, tax: 900, ni: 300, pension: null, studentLoan: null, expectedNet: 3_800, status: 'paid', document: { id: 'doc', importId: 'imp', fileName: PAYSLIP, mediaType } }) as unknown as PayMonth;
const pay = (mediaType: string) =>
  ({
    taxYear: { label: '2026/27', start: '2026-04-06', end: '2027-04-05' },
    employers: [{ key: 'oak', payer: 'Oak Fabrication Ltd', months: [month(mediaType)], document: { title: 'P60 for the year', fileName: P60, gross: 61_234, tax: null, ni: null, note: 'Agrees' }, totals: { gross: 5_000, tax: 900, ni: 300, pension: null, studentLoan: null, paidIn: 3_800 } }],
    notes: [],
  }) as unknown as PayResponse;

const draw = (mediaType: string) =>
  renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: ['/tax/pay?payslip=fig_0000000000000001'] }, createElement(QueryClientProvider, { client: new QueryClient() }, createElement(PrefsProvider, null, createElement(PayView, { pay: pay(mediaType) })))),
  );
/** The page without what is blurred: a name is a `sensitive` span of its own. */
const readable = (html: string) => html.replace(/<span class="sensitive[^"]*">[^<]*<\/span>/g, '');

it.each(['application/pdf', 'image/png', 'application/zip'])('hides the name of a payslip’s file and a P60’s in privacy mode (%s)', (mediaType) => {
  privacy = 'on';
  const html = draw(mediaType);
  expect(html).toContain('role="dialog"');
  // Still there to be read by hovering over it, as an amount is.
  expect(html).toContain(PAYSLIP);
  expect(html).toContain(P60);
  expect(readable(html)).not.toContain(PAYSLIP);
  expect(readable(html)).not.toContain(P60);
  expect(html).toContain('title="See the payslip beside its document"');
});

it('names the file in the hover title with privacy mode off', () => {
  privacy = 'off';
  expect(draw('application/pdf')).toContain(`title="See the payslip beside ${PAYSLIP}"`);
});
