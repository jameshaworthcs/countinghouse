// What the app does for a keyboard and a screen reader (server-rendered, no browser): the way past the menu,
// a name for each page and each control, edges you can see, and focus that shows. All data is invented.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { MENU, PARTS, titleFor } from '../src/web/lib/nav';

type Component = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: tests are type-checked without JSX.
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, Component>>;
const WEB = path.resolve(import.meta.dirname, '../src/web');
const css = readFileSync(path.join(WEB, 'index.css'), 'utf8');

describe('a page’s title', () => {
  it('names the page, and is different for each place in the menu', () => {
    expect(titleFor('/')).toBe('Overview · Counting House');
    expect(titleFor('/tax/self-assessment')).toBe('Self Assessment · Counting House');
    expect(titleFor('/login')).toBe('Sign in · Counting House');
    expect(titleFor('/accounts/')).toBe(titleFor('/accounts'));
    const places = MENU.map((p) => titleFor(p.to));
    expect(new Set(places).size).toBe(MENU.length);
    for (const p of [...MENU, ...PARTS.filter((x) => !x.to.includes('#'))]) expect(titleFor(p.to)).toBe(`${p.label} · Counting House`);
  });

  it('never has what the address names in it: a title is not blurred, and stays in the history', () => {
    for (const under of ['accounts', 'company', 'import', 'proposals', 'sessions', 'ask']) {
      const title = titleFor(`/${under}/example-name`);
      expect(title).not.toMatch(/example|not found/i);
      expect(title).toMatch(/ · Counting House$/);
    }
    expect(titleFor('/company/example-name/vat')).toBe('Company · Counting House');
    expect(titleFor('/nowhere')).toBe('Page not found · Counting House');
  });
});

describe('the frame around every page', () => {
  it('starts with a way past the menu, to the page itself', async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }) });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    try {
      const [{ Layout }, { DataProvider }, { PrefsProvider }] = await Promise.all([web('components/Layout.tsx'), web('lib/data.tsx'), web('lib/prefs.tsx')]);
      const client = new QueryClient();
      client.setQueryData(['bootstrap'], { accounts: [], categories: [], institutions: [], earmarks: [], settings: {}, demo: true });
      const h = (c: Component | undefined, props: Record<string, unknown>, ...children: ReactNode[]) => createElement(c!, props, ...children);
      const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, h(PrefsProvider, {}, h(DataProvider, { fallback: 'loading' }, h(Layout, {}))))));
      const first = /<(?:a|button|input|select)\b[^>]*>/.exec(html)![0];
      expect(first).toContain('href="#main"');
      expect(html).toMatch(/<main\b[^>]*id="main"[^>]*tabindex="-1"/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the look of what you use', () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const dark = css.indexOf(":root[data-theme='dark']");
  const tokens = (from: string) => (name: string) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(from)![1]!;

  it.each([
    ['light', tokens(css.slice(0, dark))],
    ['dark', tokens(css.slice(dark))],
  ])('edges a field and a switch at 3:1 on every surface (%s)', (_theme, token) => {
    for (const surface of ['canvas', 'panel', 'panel-2', 'panel-3']) expect(contrast(token('field'), token(surface)), surface).toBeGreaterThanOrEqual(3);
    // The knob of a switch that is off.
    expect(contrast(token('field'), '#ffffff')).toBeGreaterThanOrEqual(3);
  });

  it('draws fields and an off switch with that edge', async () => {
    const { Input, Select, Textarea, Switch } = await web('components/ui.tsx');
    for (const c of [Input, Select, Textarea]) expect(renderToStaticMarkup(createElement(c!, {}))).toContain('border-field');
    expect(renderToStaticMarkup(createElement(Switch!, { checked: false, onChange: () => undefined, label: 'Example' }))).toContain('bg-field');
  });

  const sources = readdirSync(WEB, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.tsx'))
    .map((f) => ({ f, text: readFileSync(path.join(WEB, f), 'utf8') }));

  it('never takes the focus ring off a chart or a field', () => {
    // The palette's one field has the focus for as long as it is open; a dialog's own box is no stop.
    const off = sources.filter(({ f }) => !/CommandPalette|Layout/.test(f)).flatMap(({ f, text }) => [...text.matchAll(/focus:outline-none/g)].map(() => f));
    expect(off).toEqual([]);
  });

  it('gives a link that looks like a button one stop, not a button inside a link', async () => {
    const nested = sources.flatMap(({ f, text }) => [...text.matchAll(/<(?:a|Link|NavLink)\b(?:[^>]|=>)*>\s*<(?:Button|IconButton|button)\b/g)].map((m) => `${f}: ${m[0]}`));
    expect(nested).toEqual([]);
    const { ButtonLink } = await web('components/ui.tsx');
    const link = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ButtonLink!, props, 'Example')));
    expect(link({ to: '/import' })).toMatch(/^<a [^>]*href="\/import"[^>]*>Example<\/a>$/);
    expect(link({ href: '/api/example.csv' })).toMatch(/^<a [^>]*href="\/api\/example\.csv"[^>]*>Example<\/a>$/);
  });

  it('names every checkbox and every column', () => {
    const unnamed = sources.flatMap(({ f, text }) => [
      ...[...text.matchAll(/<Checkbox\b(?:[^>]|=>)*?\/>/g)].filter((m) => !/\b(?:label|ariaLabel)\b/.test(m[0])).map((m) => `${f}: ${m[0]}`),
      // In words of its own, hidden from sight or not: a label alone is not read out by every screen reader.
      ...[...text.matchAll(/<th\b(?:[^>]|=>)*?\/>/g)].map((m) => `${f}: ${m[0]}`),
    ]);
    expect(unnamed).toEqual([]);
  });
});
