// What the web kit puts on the page (server-rendered, no browser): a row in its own currency, amounts
// that never break apart or leak, status in words, and labels on what you tick. All data is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { BootstrapResponse, Signal } from '../src/shared/api';
import type { Transaction } from '../src/shared/schema';

// Tests are type-checked without JSX, so the components come in by a path the checker does not follow.
type Component = ComponentType<Record<string, unknown>>;
const web = (path: string) => {
  const file = `../src/web/${path}`;
  return import(/* @vite-ignore */ file) as Promise<Record<string, Component>>;
};
const [{ Meter }, { SignalList }, { PrivateText }, { TransactionList }, { AmountInput, Checkbox, EmptyState, Money }, { DataProvider }] = await Promise.all([
  web('components/charts/bars'),
  web('components/Intel'),
  web('components/Private'),
  web('components/TransactionList'),
  web('components/ui'),
  web('lib/data'),
]);

const h = (component: Component | undefined, props: Record<string, unknown>, children?: ReactNode) => createElement(component!, props, ...(children === undefined ? [] : [children]));
const text = (html: string) => html.replace(/<[^>]+>/g, '');
/** What privacy mode leaves readable: everything outside `.sensitive`. */
const readable = (html: string) => text(html.replace(/<span class="[^"]*\bsensitive\b[^"]*">[^<]*<\/span>/g, '▒'));

function app(children: ReactNode): string {
  const client = new QueryClient();
  const accounts = [
    { id: 'euro', name: 'Example euro account', type: 'current', currency: 'EUR', status: 'open' },
    { id: 'main', name: 'Example current account', type: 'current', currency: 'GBP', status: 'open' },
  ];
  client.setQueryData(['bootstrap'], { accounts, categories: [], institutions: [], earmarks: [] } satisfies Partial<Record<keyof BootstrapResponse, unknown>>);
  client.setQueryData(['company-accounts'], []);
  client.setQueryData(['companies'], []);
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, h(DataProvider, { fallback: 'loading' }, children))));
}

describe('the list of transactions', () => {
  it('shows each row in its own account’s currency, never £ for a euro one', () => {
    const tx = (id: string, accountId: string, currency: string) => ({ id, accountId, currency, date: '2026-10-05', amount: -25.5, description: 'EXAMPLE SHOP', source: {} }) satisfies Partial<Transaction>;
    const html = app(h(TransactionList, { items: [tx('t1', 'euro', 'EUR'), tx('t2', 'main', 'GBP')] }));
    expect(text(html)).toContain('-€25.50');
    expect(text(html).match(/-£25\.50/g)).toHaveLength(1);
    expect(readable(html)).not.toMatch(/25\.50/);
  });
});

describe('amounts', () => {
  it('keep their minus sign on the same line, and are hidden in privacy mode', () => {
    const html = renderToStaticMarkup(h(Money, { value: -1200 }));
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('sensitive');
  });

  it('are hidden in the field they are typed in, with or without a ± button', () => {
    for (const signed of [false, true]) expect(renderToStaticMarkup(h(AmountInput, { value: '1200', onText: () => undefined, signed }))).toMatch(/<input[^>]*class="[^"]*\bsensitive\b/);
  });

  it('have no plain field of their own: every field that starts with a £ is an AmountInput', async () => {
    const { readdir, readFile } = await import('node:fs/promises');
    const root = new URL('../src/web/', import.meta.url);
    const files = (await readdir(root, { recursive: true })).filter((f) => f.endsWith('.tsx'));
    expect(files.length).toBeGreaterThan(50);
    const plain: string[] = [];
    for (const f of files) for (const [field] of (await readFile(new URL(f, root), 'utf8')).matchAll(/<(?:Input|input)\b[^\n]*placeholder="£"[^\n]*/g)) if (!field.includes('sensitive')) plain.push(`${f}: ${field}`);
    expect(plain).toEqual([]);
  });

  it('are hidden inside a sentence, whose words stay; a rule’s own limit stays too where it is about one', () => {
    const say = 'You paid in £8,250.40 of the £20,000 allowance';
    expect(readable(renderToStaticMarkup(h(PrivateText, { children: say })))).toBe('You paid in ▒ of the ▒ allowance');
    const html = renderToStaticMarkup(h(PrivateText, { rules: true, children: say }));
    expect(readable(html)).toBe('You paid in ▒ of the £20,000 allowance');
    expect(html).toMatch(/data-public="true"[^>]*>£20,000</);
  });
});

describe('status, never by colour alone', () => {
  it('names each kind of signal, and hides the amounts in it', () => {
    const signals = (['warning', 'good', 'neutral'] as const).map((tone) => ({ id: tone, tone, title: `Spending up £${120}`, detail: 'Was £80 before.', rule: 'A category up by £50 or more' }) satisfies Signal);
    const html = renderToStaticMarkup(h(SignalList, { signals }));
    for (const name of ['Worth a look', 'Good news', 'For information']) expect(html).toContain(`aria-label="${name}"`);
    expect(readable(html)).not.toMatch(/£120|£80/);
    expect(html).toMatch(/data-public="true">A category up by £50/);
  });

  it('says when an allowance is nearly used, all used or gone over', () => {
    const meter = (used: number) => renderToStaticMarkup(h(Meter, { label: 'Dividends', used, limit: 500 }));
    expect(text(meter(470))).toContain('Nearly used');
    expect(text(meter(500))).toContain('All used');
    expect(text(meter(640))).toContain('Over the limit');
    expect(text(meter(100))).not.toMatch(/used|Over/);
  });

  it('hides the share of a public limit with the amount it would give away', () => {
    expect(readable(renderToStaticMarkup(h(Meter, { label: 'ISA allowance', used: 7300, limit: 20_000 })))).not.toMatch(/37%|7,300|12,700/);
  });
});

describe('the small kit', () => {
  it('gives a box with no words beside it a name, and keeps its size beside long ones', () => {
    const html = renderToStaticMarkup(h(Checkbox, { checked: true, onChange: () => undefined, ariaLabel: 'Record Example Shop' }));
    expect(html).toContain('aria-label="Record Example Shop"');
    expect(html).toContain('shrink-0');
  });

  it('has an empty state for inside a card, without the room of an empty page', () => {
    expect(renderToStaticMarkup(h(EmptyState, { title: 'Nothing yet' }))).toContain('py-12');
    expect(renderToStaticMarkup(h(EmptyState, { title: 'Nothing yet', compact: true }))).not.toContain('py-12');
  });
});
