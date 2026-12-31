// Every dialog that asks for something is a form: Enter in a field saves it as its button does, never from a notes box
// and never while that button is off, and a save that fails is announced. The real dialogs are drawn over a stand-in
// API and a document just big enough for them. Every name and figure is invented.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, type ComponentType, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { today } from '../src/shared/dates';
import { FakeNode, page } from './fake-dom';

type Any = ComponentType<Record<string, unknown>>;
type Props = Record<string, unknown>;

// The layer a dialog opens in needs a whole browser: what is in it, and its buttons, are what is tested.
vi.mock('../src/web/components/ui', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Dialog: ({ open, children, footer }: { open: boolean; children?: ReactNode; footer?: ReactNode }) => (open ? h('section', null, children, footer) : null),
}));

const BOOT = { accounts: [{ id: 'main', name: 'Main', type: 'current', currency: 'GBP', status: 'open' }], categories: [], institutions: [], earmarks: [], goals: [], settings: {} };
const RATE = { key: 'inflation.cpi', label: 'Inflation', unit: 'rate', description: 'Prices.', scopes: ['global'], min: 0, max: 1, fallback: { value: 0.02, note: 'A fallback' } };
const ANSWERS: [RegExp, unknown][] = [
  [/\/bootstrap/, BOOT],
  [/\/assumptions$/, { defs: [RATE], active: [], global: [{ key: RATE.key, value: 0.02, source: 'fallback', stale: false }], byClass: [], byType: [] }],
  [/\/dividends$/, { company: { id: 'example-ltd', name: 'Example Ltd' }, dividends: [], availableToday: 500_000, today: { on: today(), reserve: 500_000, unpaid: 0, tax: { estimated: 0 }, available: 500_000, notes: [] } }],
  [/\/coding$/, { company: { id: 'example-ltd', name: 'Example Ltd' }, rows: [], links: [], suggestions: [], journals: [], rules: [], accounts: [], assets: [] }],
  [/\/jobs$/, { enabled: false, jobs: [], suggestions: [], budget: { perDayUsd: 0, perMonthUsd: 0, spentTodayUsd: 0, spentThisMonthUsd: 0, open: false }, autoResearch: false }],
  [/\/earmarks\/preview$/, { before: null, after: null }],
];
/** What was sent to be saved, and why the server refuses it, when it does. */
let sent: { url: string; body: Props }[];
let refusal: string | undefined;

function answer(url: string, init: { method?: string; body?: string } = {}): Promise<Response> {
  const known = ANSWERS.find(([at]) => at.test(url) && (!init.method || init.method === 'GET' || url.endsWith('/preview')));
  if (init.method && init.method !== 'GET' && !known) {
    sent.push({ url, body: JSON.parse(init.body!) as Props });
    return Promise.resolve(refusal ? Response.json({ error: refusal }, { status: 400 }) : Response.json({}));
  }
  return Promise.resolve(Response.json(known ? known[1] : []));
}

const web: Record<string, Record<string, Any>> = {};
let createRoot: (at: unknown) => { render: (el: ReactNode) => void; unmount: () => void };
beforeAll(async () => {
  const none = () => undefined;
  const stubs: Props = { document: page, window: globalThis, location: { pathname: '/', search: '', hash: '' }, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true, fetch: answer, addEventListener: none, removeEventListener: none, getSelection: () => null, matchMedia: () => ({ matches: false, addEventListener: none, removeEventListener: none }), localStorage: { getItem: () => null, setItem: none, removeItem: none } };
  for (const [name, value] of Object.entries(stubs)) vi.stubGlobal(name, value);
  const load = (file: string) => import(/* @vite-ignore */ file) as Promise<Record<string, Any>>;
  createRoot = ((await load('react-dom/client')) as unknown as { createRoot: typeof createRoot }).createRoot;
  for (const f of ['lib/data', 'lib/prefs', 'components/ui', 'components/AccountForms', 'components/Earmarks', 'components/CompanyFilings', 'components/CompanyDividends', 'pages/Assumptions']) web[path.basename(f)] = await load(`../src/web/${f}`);
});
afterAll(() => {
  vi.unstubAllGlobals();
});
let close: () => Promise<void> = () => Promise.resolve();
beforeEach(() => {
  sent = [];
  refusal = undefined;
});
afterEach(() => close());

async function mount(what: ReactNode) {
  const root = page.createElement('div');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const settled = async (doing: () => unknown) => {
    await act(async () => {
      await doing();
    });
    for (let quiet = 0; quiet < 3; quiet = client.isFetching() + client.isMutating() ? 0 : quiet + 1) await act(() => new Promise<void>((done) => setTimeout(done, 1)));
  };
  const app = createRoot(root);
  close = () => settled(() => app.unmount());
  await settled(() => app.render(h(MemoryRouter, null, h(QueryClientProvider, { client }, h(web.prefs!.PrefsProvider!, null, h(web.ui!.ToastProvider!, null, h(web.data!.DataProvider!, { fallback: 'Loading' } as Props, what)))))));
  /** The field a label is around, as a person finds it. */
  const field = (label: string) => root.all().find((n) => n.nodeName === 'LABEL' && n.textContent.startsWith(label))?.all().find((n) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(n.nodeName));
  const formOf = (n: FakeNode): FakeNode => (n.nodeName === 'FORM' ? n : formOf(n.parentNode!));
  return {
    root,
    field,
    does: settled,
    fill: (label: string, value: string) => settled(() => (field(label)!.props.onChange as (e: unknown) => void)({ target: { value } })),
    press: (words: string) => settled(() => (root.all().find((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === words)!.props.onClick as (e: unknown) => void)({ preventDefault: () => undefined })),
    /** As a browser does it: Enter presses the form's first submit button, and does nothing while that is off, or in a notes box. */
    enter: (label: string) =>
      settled(() => {
        const at = field(label)!;
        if (at.nodeName === 'TEXTAREA') return;
        const form = formOf(at);
        const button = root.all().find((n) => n.nodeName === 'BUTTON' && (n.props.type ?? 'submit') === 'submit' && (n.props.form === undefined ? form.all().includes(n) : n.props.form === form.props.id));
        if (!button || button.props.disabled) return;
        (form.props.onSubmit as (e: unknown) => void)({ preventDefault: () => undefined, stopPropagation: () => undefined });
      }),
    alerts: () => root.all().filter((n) => n.props.role === 'alert').map((n) => n.textContent),
  };
}

const done = () => undefined;
const payment = { pot: 'trip', potName: 'Trip', transactionId: 'tx_00000000000000a1', accountId: 'main', date: '2026-10-05', description: 'EXAMPLE GIFT', amount: 50, parts: [{ effect: 'in', amount: 50 }] };

/** Each dialog, with what has to be filled in, the field Enter is pressed in and what is sent. */
const DIALOGS: [name: string, draw: () => ReactNode, open: string | undefined, fill: [string, string][], at: string, url: string, body: Props][] = [
  ['Add an account', () => h(web.AccountForms!.AccountDialog!, { open: true, onOpenChange: done }), undefined, [['Name', 'Example Saver']], 'Name', '/api/accounts', { name: 'Example Saver' }],
  ['Record a balance', () => h(web.AccountForms!.BalanceDialog!, { open: true, onOpenChange: done, account: BOOT.accounts[0] }), undefined, [['Balance', '12.50']], 'Balance', '/api/accounts/main/balances', { balance: 12.5 }],
  ['An assumption of yours', () => h(web.Assumptions!.default!), 'Override', [['Value', '3']], 'Value', '/api/assumptions/override', { key: RATE.key, value: 0.03 }],
  ['An earmark decision', () => h(web.Earmarks!.DecisionDialog!, { payment, onClose: done }), undefined, [['Why', 'Saved']], 'Why', '/api/earmarks/decisions', { decisions: [{ pot: 'trip', transaction: payment.transactionId, parts: payment.parts, reason: 'Saved' }] }],
  ['Record a filing', () => h(web.CompanyFilings!.FilingDialog!, { companyId: 'example-ltd', onClose: done }), undefined, [['Period to', '2026-09-30']], 'Reference', '/api/companies/example-ltd/filings', { kind: 'vat', periodEnd: '2026-09-30' }],
  ['Record a dividend', () => h(web.CompanyDividends!.DividendsTab!, { companyId: 'example-ltd' }), 'Record dividend', [['Shareholder', 'Jo Example'], ['Shares held', '100'], ['Director in the chair', 'Jo Example']], 'Director in the chair', '/api/company-books/example-ltd/dividends', { totalAmount: 250, directorName: 'Jo Example' }],
];

describe.each(DIALOGS)('%s', (name, draw, open, fill, at, url, body) => {
  const opened = async () => {
    const d = await mount(draw());
    if (open) await d.press(open);
    for (const [label, value] of fill) await d.fill(label, value);
    // The one amount named by a heading of its own.
    if (name === 'Record a dividend') await d.does(() => (d.root.all().find((n) => n.nodeName === 'INPUT' && String(n.props.className).includes('w-40'))!.props.onChange as (e: unknown) => void)({ target: { value: '250' } }));
    return d;
  };

  it('is saved by Enter, once', async () => {
    const d = await opened();
    await d.enter(at);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url, body });
  });

  it('says to a screen reader why it was not saved', async () => {
    refusal = 'The example server would not have it.';
    const d = await opened();
    expect(d.alerts()).toEqual([]);
    await d.enter(at);
    expect(d.alerts()).toEqual([expect.stringContaining(refusal)]);
  });
});

it('Enter does nothing while the button is off, or in a notes box', async () => {
  const d = await mount(h(web.AccountForms!.AccountDialog!, { open: true, onOpenChange: done }));
  await d.enter('Name');
  await d.fill('Name', 'Example Saver');
  await d.enter('Notes');
  expect(d.field('Notes')!.nodeName).toBe('TEXTAREA');
  expect(sent).toEqual([]);
});

describe('a range on an assumption of yours', () => {
  const HALF = 'Give both ends of the range, or neither';
  const opened = async (range: [string, string][]) => {
    const d = await mount(h(web.Assumptions!.default!));
    await d.press('Override');
    for (const [label, value] of [['Value', '3'], ...range]) await d.fill(label!, value!);
    await d.enter('Value');
    return d;
  };

  it.each([
    ['Range: low', 'Range: high'],
    ['Range: high', 'Range: low'],
  ])('with only its %s is not saved, and the other end is asked for', async (given, missing) => {
    const d = await opened([[given, '2']]);
    expect(sent).toEqual([]);
    expect(d.alerts()).toEqual([expect.stringContaining('Not saved: 1 field to put right')]);
    expect(d.field(missing)!.props['aria-invalid']).toBe(true);
    expect(d.field(given)!.props['aria-invalid']).toBeUndefined();
    expect(d.root.textContent).toContain(HALF);
    expect(FakeNode.focused).toBe(d.field(missing));
    // Given, it is saved with both.
    await d.fill(missing, '4');
    expect(d.root.textContent).not.toContain(HALF);
    await d.enter(missing);
    const [low, high] = given === 'Range: low' ? [0.02, 0.04] : [0.04, 0.02];
    expect(sent.map((s) => s.body)).toEqual([{ key: RATE.key, scope: { kind: 'global' }, value: 0.03, range: { low, high } }]);
  });

  it('with neither end is saved without one', async () => {
    await opened([]);
    expect(sent.map((s) => s.body)).toEqual([{ key: RATE.key, scope: { kind: 'global' }, value: 0.03 }]);
  });
});

// So that the next dialog is one too: each with a field in it has a form, and a button that submits it.
describe('every dialog in the app', () => {
  const root = path.join(import.meta.dirname, '../src/web');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx') && f !== path.join('components', 'ui.tsx'));
  const dialogs = files.flatMap((file) => (readFileSync(path.join(root, file), 'utf8').match(/<Dialog\s[\s\S]*?<\/Dialog>/g) ?? []).map((text) => ({ file, text })));
  const asks = dialogs.filter(({ text }) => /<(Input|AmountInput|NumberInput|Select|Textarea|Checkbox)\b/.test(text) && !/<Input readOnly/.test(text));

  it('is found', () => {
    expect(asks.length).toBeGreaterThan(15);
  });

  it('is a form when it asks for anything', () => {
    expect(asks.filter(({ text }) => !/<(DialogForm|form)\b/.test(text)).map((d) => d.file)).toEqual([]);
    expect(asks.filter(({ text }) => /<DialogForm\b/.test(text) && !/type="submit" form=\{/.test(text)).map((d) => d.file)).toEqual([]);
  });

  it('has no plain button in its form, which Enter would press in place of the one that saves', () => {
    expect(asks.filter(({ text }) => /<button(?![^>]*\btype=)/.test(text)).map((d) => d.file)).toEqual([]);
  });

  it('says a failed save out loud', () => {
    const quiet = files.flatMap((file) => [...readFileSync(path.join(root, file), 'utf8').matchAll(/\{\(?\w+\.error(?: \|\| \w+\.error)?\)? && <(?:span|div|p) (?!role="alert")[^>]*>/g)].map((m) => `${file}: ${m[0]}`)).filter((m) => m.includes('text-bad-ink'));
    expect(quiet).toEqual([]);
  });
});
