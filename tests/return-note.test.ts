// The note beside a figure on the Self Assessment page (src/web/components/TaxReturn.tsx): changing the figure keeps
// it, and deleting its text takes it away. The page is really mounted, over a document just big enough for it and the
// app's own route, so what is checked is what is stored. So is its table of foreign tax. Every figure and note is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, type ComponentType, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Account, Transaction } from '../src/shared/schema';

type Any = ComponentType<Record<string, unknown>>;
type Props = Record<string, unknown>;

/** What React needs of a node to draw into it. */
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  style = { setProperty: () => undefined };
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  private own = '';
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: FakeNode | null,
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): FakeNode | null {
    const beside = this.parentNode?.childNodes ?? [];
    return beside[beside.indexOf(this) + 1] ?? null;
  }
  get nodeValue() {
    return this.own;
  }
  set nodeValue(text: string) {
    this.own = text;
  }
  get textContent(): string {
    return this.own + this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.own = text;
  }
  /** A <select>'s choices. */
  get options() {
    return this.all().filter((n) => n.nodeName === 'OPTION');
  }
  appendChild(child: FakeNode) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode) {
    this.childNodes = this.childNodes.filter((n) => n !== child);
    child.parentNode = null;
    return child;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  querySelector() {
    return null;
  }
  all(): FakeNode[] {
    return [this, ...this.childNodes.flatMap((c) => c.all())];
  }
  /** What the component gave it: its handlers among them. */
  get props(): Props {
    const key = Object.keys(this).find((k) => k.startsWith('__reactProps'));
    return key ? (this as unknown as Record<string, Props>)[key]! : {};
  }
}
const page = Object.assign(new FakeNode(9, '#document', null), {
  createElement: (tag: string) => new FakeNode(1, tag.toUpperCase(), page),
  createElementNS: (_: string, tag: string) => new FakeNode(1, tag, page),
  createTextNode: (text: string) => Object.assign(new FakeNode(3, '#text', page), { nodeValue: text }),
  documentElement: new FakeNode(1, 'HTML', null),
  defaultView: globalThis,
  activeElement: null,
}) as FakeNode & { createElement: (tag: string) => FakeNode };


const YEAR = '2025/26';
/** Taxed UK interest: a box of the same key on every year's return. */
const BOX = 'TR3:2';
const NOTE = 'From the Example Savings certificate';

let dir: string;
let app: App;
let TaxYear: Any, Data: Any, Toasts: Any, Prefs: Any;
let createRoot: (at: unknown) => { render: (el: ReactNode) => void; unmount: () => void };
let close: (() => Promise<void>) | undefined;

const ask = (url: string, init: RequestInit = {}) => Promise.resolve(app.app.request(`http://127.0.0.1${url}`, { method: init.method ?? 'GET', headers: { ...(init.headers as Record<string, string>), host: '127.0.0.1' }, ...(init.body ? { body: init.body } : {}) }));
const put = (taxYear: string, value: number | string, note?: string, key = BOX) => ask('/api/self-assessment/entry', { method: 'PUT', headers: { 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ taxYear, key, value, ...(note ? { note } : {}) }) });
/** What is stored for the box: its figure and note. */
const saved = (taxYear = YEAR) => {
  const e = app.ctx.store.taxReturn(taxYear)?.entries[BOX];
  return e && { value: e.value, note: e.note };
};

beforeAll(async () => {
  const none = () => undefined;
  const stubs: Props = { document: page, window: globalThis, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true, fetch: ask, location: { origin: 'http://127.0.0.1', pathname: '/', search: '', hash: '' }, addEventListener: none, removeEventListener: none, getSelection: () => null, getComputedStyle: () => ({}), ResizeObserver: class { observe() {} disconnect() {} }, matchMedia: () => ({ matches: false, addEventListener: none, removeEventListener: none }), localStorage: { getItem: () => null, setItem: none, removeItem: none } };
  for (const [name, value] of Object.entries(stubs)) vi.stubGlobal(name, value);
  // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
  const load = (file: string) => import(/* @vite-ignore */ file) as Promise<Record<string, Any>>;
  createRoot = ((await load('react-dom/client')) as unknown as { createRoot: typeof createRoot }).createRoot;
  const [year, data, ui, prefs] = await Promise.all(['pages/TaxYear', 'lib/data', 'components/ui', 'lib/prefs'].map((f) => load(`../src/web/${f}`)));
  [TaxYear, Data, Toasts, Prefs] = [year!.default!, data!.DataProvider!, ui!.ToastProvider!, prefs!.PrefsProvider!];
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-note-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  expect((await put(YEAR, 120, NOTE)).status).toBe(200);
});
afterEach(async () => {
  await close?.();
  close = undefined;
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** The Self Assessment page for the year, with the box's row to work in. */
async function open() {
  const root = page.createElement('div');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  /** Does it, then waits until nothing is being asked for or saved. */
  const settled = async (what: () => unknown) => {
    await act(async () => {
      await what();
    });
    for (let quiet = 0; quiet < 3; quiet = client.isFetching() + client.isMutating() ? 0 : quiet + 1) await act(() => new Promise<void>((done) => setTimeout(done, 1)));
  };
  const mounted = createRoot(root);
  close = () => settled(() => mounted.unmount());
  const shown = h(Data, { fallback: 'Loading' }, h(Routes, null, h(Route, { path: '/tax/:tab', element: h(TaxYear) })));
  await settled(() => mounted.render(h(MemoryRouter, { initialEntries: [`/tax/self-assessment?year=${YEAR}`] }, h(QueryClientProvider, { client }, h(Prefs, null, h(Toasts, null, shown))))));
  const row = () => root.all().find((n) => n.nodeName === 'LI' && String(n.props.id).endsWith('TR3-2'))!;
  const field = (label: string) => row().all().find((n) => n.nodeName === 'INPUT' && n.props['aria-label'] === label);
  const change = (n: FakeNode, value: string) => settled(() => (n.props.onChange as (e: unknown) => void)({ target: { value } }));
  const press = (words: string) => settled(() => (row().all().find((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === words)!.props.onClick as (e: unknown) => void)({ preventDefault: () => undefined }));
  return {
    /** Opens the box, and its figure to change. */
    edit: async () => {
      if (!row().textContent.includes('Change')) await settled(() => (row().all().find((n) => n.nodeName === 'BUTTON')!.props.onClick as () => void)());
      await press('Change');
    },
    press,
    editing: () => field('Note') !== undefined,
    rows: () => root.all().filter((n) => n.nodeName === 'TR').map((n) => n.childNodes.map((c) => c.textContent)),
    note: () => field('Note')!.props.value,
    fill: (label: string, value: string) => change(field(label)!, value),
    year: (label: string) => change(root.all().find((n) => n.nodeName === 'SELECT' && n.props['aria-label'] === 'Tax year')!, label),
  };
}

it('keeps the note when only the figure is changed', async () => {
  const box = await open();
  await box.edit();
  await box.fill('Box 2', '150');
  await box.press('Save');
  expect(saved()).toEqual({ value: 150, note: NOTE });
  // Opened again, it has what was saved; None keeps it too.
  await box.edit();
  expect(box.note()).toBe(NOTE);
  await box.press('None');
  expect(saved()).toEqual({ value: null, note: NOTE });
});

it('saves a note you change, and takes it away when you delete its text', async () => {
  const box = await open();
  await box.edit();
  await box.fill('Note', 'Checked with the bank');
  await box.press('Save');
  expect(saved()).toEqual({ value: 120, note: 'Checked with the bank' });
  await box.edit();
  await box.fill('Note', '');
  await box.press('Save');
  expect(saved()).toEqual({ value: 120, note: undefined });
  await box.edit();
  expect(box.note()).toBe('');
});

it('leaves the note, and what was typed and not saved, with its own tax year', async () => {
  await put('2026/27', 80);
  const box = await open();
  await box.edit();
  await box.fill('Box 2', '999');
  await box.fill('Note', 'Not saved');
  await box.year('2026/27');
  expect(box.editing()).toBe(false);
  await box.edit();
  expect(box.note()).toBe('');
  await box.press('Save');
  expect(saved('2026/27')).toEqual({ value: 80, note: undefined });
  await box.year(YEAR);
  expect(box.editing()).toBe(false);
  await box.edit();
  expect(box.note()).toBe(NOTE);
  expect(saved()).toEqual({ value: 120, note: NOTE });
});

it('draws a row of foreign tax for each country, though your column A gives two the same one', async () => {
  const stamp = '2026-01-01T00:00:00+00:00';
  await app.ctx.store.setAccounts([{ id: 'broker', name: 'broker', type: 'gia', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2025-04-06', createdAt: stamp, updatedAt: stamp } satisfies Account]);
  const dividend = (n: number, isin: string, tax: number): Transaction => ({ id: `tx_${String(n).padStart(16, '0')}`, accountId: 'broker', date: '2025-07-01', amount: 1000 - tax, currency: 'GBP', category: 'investment-income', description: `Dividend · ${isin}`, raw: { Action: 'Dividend (Dividend)', ISIN: isin, 'Withholding tax': String(tax), 'Currency (Withholding tax)': 'GBP' }, source: {} });
  await app.ctx.store.addTransactions([dividend(1, 'US0000000002', 300), dividend(2, 'DE0000000009', 200)], 'test');
  expect((await put(YEAR, 'DEU', undefined, 'SA106:USA:A')).status).toBe(200);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const box = await open();
    expect(box.rows().filter((r) => r[0] === 'DEU').map((r) => r[2])).toEqual(expect.arrayContaining(['£300.00', '£200.00']));
    expect(errors.mock.calls.filter((c) => String(c[0]).includes('same key'))).toEqual([]);
  } finally {
    errors.mockRestore();
  }
});
