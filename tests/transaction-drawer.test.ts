// The transaction drawer after a save (src/web/components/TransactionList.tsx): it stays open to offer a rule or
// to show a split, so what it shows and what it sends next go by the payment as saved, not as it was opened. The
// real drawer is mounted over a stand-in API and a document just big enough for it. Every payment is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement as h, type ComponentType, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

type Any = ComponentType<Record<string, unknown>>;
type Props = Record<string, unknown>;

// The panel around it opens in a layer of its own, which needs a whole browser: its contents are what is tested.
vi.mock('../src/web/components/ui', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Drawer: ({ children }: { children?: ReactNode }) => h('div', null, children),
}));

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

const PAYMENT = { id: 'tx_00000000000000a1', accountId: 'main', date: '2026-10-05', amount: -25.5, currency: 'GBP', description: 'EXAMPLE SHOP', category: 'groceries', source: {} };
const OTHER = { ...PAYMENT, id: 'tx_00000000000000b2', amount: -8, description: 'EXAMPLE CAFE', payee: 'Example Cafe', notes: 'Lunch', tags: ['work'] };
const BOOT = {
  accounts: [{ id: 'main', name: 'Main', type: 'current', currency: 'GBP', status: 'open' }],
  categories: [
    { id: 'living', name: 'Living', kind: 'expense' },
    { id: 'groceries', name: 'Groceries', kind: 'expense', parentId: 'living' },
    { id: 'household', name: 'Household', kind: 'expense', parentId: 'living' },
    { id: 'gifts', name: 'Gifts', kind: 'expense', parentId: 'living' },
  ],
  institutions: [],
  earmarks: [],
  settings: { extraction: { readReceipts: false } },
};
/** A receipt for the payment, read: £15 of its £25.50 on groceries, unless the lines say otherwise. */
const receipt = (lines: [category: string, amount: number][] = [['groceries', -15], ['household', -8], ['gifts', -2.5]]) => ({
  id: 'rct_00000000000000c3',
  transactionId: PAYMENT.id,
  document: { id: 'doc_00000000000000d4', fileName: 'receipt.png' },
  status: 'read',
  reading: { engine: 'claude-cli', model: 'example', merchant: 'Example Shop', date: null, total: 25.5, notes: [], lines: lines.map(([category, amount]) => ({ description: `Example ${category}`, amount, category })) },
});
/** The payment's receipts, as the server has them. */
let receipts: Props[];
/** The payment as the server has it, and each change it was sent. */
let stored: Props;
let sent: Props[];
/** Where each of those changes was sent. */
let sentTo: string[];
let close: () => Promise<void>;

function answer(url: string, init: { method?: string; body?: string } = {}): Promise<Response> {
  let body: unknown = [];
  if (init.method === 'PATCH') {
    const change = JSON.parse(init.body!) as Props;
    sent.push(change);
    sentTo.push(url);
    // As the server does: a field sent as null is taken away.
    stored = Object.fromEntries(Object.entries({ ...stored, ...change }).filter(([, v]) => v !== null));
    body = stored;
  } else if (url.includes('/bootstrap')) body = BOOT;
  else if (url.includes('/receipts?')) body = receipts;
  else if (url.includes('/similar')) body = { count: 0, differentCategory: 0, suggestedMatch: 'Example Shop' };
  return Promise.resolve(Response.json(body));
}

let List: Any, Drawer: Any, Data: Any, Toasts: Any, Prefs: Any;
let createRoot: (at: unknown) => { render: (el: ReactNode) => void; unmount: () => void };
beforeAll(async () => {
  const none = () => undefined;
  const stubs: Props = { document: page, window: globalThis, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true, fetch: answer, addEventListener: none, removeEventListener: none, getSelection: () => null, matchMedia: () => ({ matches: false, addEventListener: none, removeEventListener: none }), localStorage: { getItem: () => null, setItem: none, removeItem: none } };
  for (const [name, value] of Object.entries(stubs)) vi.stubGlobal(name, value);
  const load = (file: string) => import(/* @vite-ignore */ file) as Promise<Record<string, Any>>;
  createRoot = ((await load('react-dom/client')) as unknown as { createRoot: typeof createRoot }).createRoot;
  const [list, data, ui, prefs] = await Promise.all(['components/TransactionList', 'lib/data', 'components/ui', 'lib/prefs'].map((f) => load(`../src/web/${f}`)));
  [List, Drawer, Data, Toasts, Prefs] = [list!.TransactionList!, list!.TransactionDrawer!, data!.DataProvider!, ui!.ToastProvider!, prefs!.PrefsProvider!];
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  stored = { ...PAYMENT };
  receipts = [];
  sent = [];
  sentTo = [];
});

afterEach(() => close());

/** What is given, drawn over the stand-in API. */
async function mount(what: ReactNode) {
  const root = page.createElement('div');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  /** Does it, then waits until nothing is being asked for or saved. */
  const settled = async (what: () => unknown) => {
    await act(async () => {
      await what();
    });
    // Each turn draws what the last one brought, which may ask for more.
    for (let quiet = 0; quiet < 3; quiet = client.isFetching() + client.isMutating() ? 0 : quiet + 1) await act(() => new Promise<void>((done) => setTimeout(done, 1)));
  };
  const app = createRoot(root);
  close = () => settled(() => app.unmount());
  const draw = (el: ReactNode) => settled(() => app.render(h(MemoryRouter, null, h(QueryClientProvider, { client }, h(Prefs, null, h(Toasts, null, h(Data, { fallback: 'Loading' }, el)))))));
  await draw(what);
  const find = (what: (n: FakeNode) => boolean) => root.all().find(what);
  /** A button by its words, or by its label when it has none. */
  const button = (words: string) => find((n) => n.nodeName === 'BUTTON' && (n.textContent.includes(words) || n.props['aria-label'] === words));
  const event = { preventDefault: () => undefined };
  return {
    draw,
    /** What the form's own fields hold: payee, category, notes and tags. */
    fields: () => find((n) => n.nodeName === 'FORM')!.all().filter((n) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(n.nodeName)).map((n) => n.props.value),
    type: (words: string) => settled(() => (find((n) => n.nodeName === 'TEXTAREA')!.props.onChange as (e: unknown) => void)({ target: { value: words } })),
    /** The amounts of the split's lines, as they stand. */
    amounts: () => root.all().filter((n) => n.nodeName === 'INPUT' && String(n.props['aria-label']).startsWith('Amount of line')).map((n) => n.props.value),
    text: () => root.textContent,
    offers: (words: string) => button(words) !== undefined,
    press: (words: string) => settled(() => (button(words)!.props.onClick as (e: unknown) => void)(event)),
    /** A field by its label; the payment's own category is the one <select> named by the words around it. */
    fill: (label: string, value: string) => settled(() => (find((n) => (label === 'Category' ? n.nodeName === 'SELECT' && !n.props['aria-label'] : n.props['aria-label'] === label && Boolean(n.props.onChange)))!.props.onChange as (e: unknown) => void)({ target: { value } })),
    save: () => settled(() => (find((n) => n.nodeName === 'FORM')!.props.onSubmit as (e: unknown) => void)(event)),
  };
}

/** The drawer, opened from a list of the one payment. */
async function open() {
  const drawer = await mount(h(List, { items: [PAYMENT] }));
  await drawer.press('EXAMPLE SHOP');
  return drawer;
}

it('sends a category put back to what it was before the last save', async () => {
  const drawer = await open();
  const category = async (id: string) => {
    await drawer.fill('Category', id);
    await drawer.save();
  };
  await category('household');
  expect(stored.category).toBe('household');
  expect(drawer.text()).toContain('Always categorise like this?');
  await category('groceries');
  expect(sent.map((s) => s.category)).toEqual(['household', 'groceries']);
  expect(stored.category).toBe('groceries');
});

it('shows a split once it is saved, and takes it away once it is removed', async () => {
  const drawer = await open();
  await drawer.press('Split this payment');
  await drawer.fill('Amount of line 1', '20');
  await drawer.fill('Amount of line 2', '5.50');
  await drawer.fill('Category of line 2', 'household');
  await drawer.press('Save the split');
  expect(stored.splits).toHaveLength(2);
  expect(drawer.offers('Split this payment')).toBe(false);
  await drawer.press('Remove the split');
  expect(stored.splits).toBeUndefined();
  expect(drawer.offers('Remove the split')).toBe(false);
  expect(drawer.offers('Split this payment')).toBe(true);
});

it('takes a line off a split proposed from a receipt, and puts what is left on the last one', async () => {
  receipts = [receipt()];
  const drawer = await open();
  await drawer.press('Use as a split');
  expect(drawer.amounts()).toEqual(['15.00', '8.00', '2.50']);
  await drawer.press('Remove line 3');
  expect(drawer.amounts()).toEqual(['15.00', '8.00']);
  expect(drawer.text()).toContain('£2.50 left to split');
  await drawer.press('Put the rest on the last line');
  expect(drawer.amounts()).toEqual(['15.00', '10.50']);
  await drawer.press('Save the split');
  expect(sent).toEqual([{ splits: [{ category: 'groceries', amount: -15 }, { category: 'household', amount: -10.5 }] }]);
});

it('adds a line to a split proposed from a receipt', async () => {
  receipts = [receipt([['groceries', -20], ['household', -5.5]])];
  const drawer = await open();
  await drawer.press('Use as a split');
  expect(drawer.amounts()).toEqual(['20.00', '5.50']);
  await drawer.press('Line');
  expect(drawer.amounts()).toEqual(['20.00', '5.50', '']);
  await drawer.fill('Amount of line 1', '15');
  await drawer.fill('Category of line 3', 'gifts');
  await drawer.press('Put the rest on the last line');
  await drawer.press('Save the split');
  expect(sent).toEqual([{ splits: [{ category: 'groceries', amount: -15 }, { category: 'household', amount: -5.5 }, { category: 'gifts', amount: -5 }] }]);
});

it('does not offer a receipt that is all in one category as a split, but still a split by hand', async () => {
  receipts = [receipt([['groceries', -25.5]])];
  const drawer = await open();
  expect(drawer.text()).toContain('A reading, not a record');
  expect(drawer.offers('Use as a split')).toBe(false);
  expect(drawer.offers('Split this payment')).toBe(true);
});

it('goes back to the receipt’s own lines when they are used again after a change', async () => {
  receipts = [receipt()];
  const drawer = await open();
  await drawer.press('Use as a split');
  await drawer.press('Remove line 1');
  await drawer.press('Use as a split');
  expect(drawer.amounts()).toEqual(['15.00', '8.00', '2.50']);
  await drawer.press('Cancel');
  expect(drawer.amounts()).toEqual([]);
});

it('starts afresh when it is given another payment, even after a save', async () => {
  const show = (tx: Props) => h(Drawer, { tx, onClose: () => undefined });
  const drawer = await mount(show(PAYMENT));
  await drawer.fill('Category', 'household');
  await drawer.save();
  expect(drawer.text()).toContain('Always categorise like this?');
  await drawer.type('Not saved');

  stored = { ...OTHER };
  await drawer.draw(show(OTHER));
  expect(drawer.fields()).toEqual(['Example Cafe', 'groceries', 'Lunch', 'work']);
  expect(drawer.text()).not.toContain('Always categorise like this?');
  await drawer.fill('Category', 'household');
  await drawer.save();
  expect(sentTo.map((url) => url.split('/').at(-1))).toEqual([PAYMENT.id, OTHER.id]);
  expect(sent[1]).toEqual({ category: 'household', notes: 'Lunch', tags: ['work'] });
});

it('keeps what is being typed when the same payment is read again', async () => {
  const show = (tx: Props) => h(Drawer, { tx, onClose: () => undefined });
  const drawer = await mount(show(OTHER));
  await drawer.type('Lunch with Sam');
  await drawer.draw(show({ ...OTHER }));
  expect(drawer.fields()).toEqual(['Example Cafe', 'groceries', 'Lunch with Sam', 'work']);
});
