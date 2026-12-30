// What a return still needs, as the page draws it (src/web/components/TaxReturn.tsx): each thing left to settle
// leads to somewhere on the page that settles it. Every person, company and figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { Store } from '../src/server/store';
import type { TaxReturnView } from '../src/shared/api';
import type { ReturnEntry } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
// By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, ComponentType<Record<string, unknown>>>>;

describe('what is left to settle on a return', () => {
  let dir: string;
  let store: Store;
  let TaxReturn: ComponentType<Record<string, unknown>>;
  let Prefs: ComponentType<Record<string, unknown>>;
  const view = () => taxReturn(store, '2025/26', undefined, '2026-12-01')!;
  const set = (entries: Record<string, ReturnEntry['value']>) => store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: Object.fromEntries(Object.entries(entries).map(([k, value]) => [k, { value, updatedAt: stamp }])), updatedAt: stamp }], 'test: return');
  const draw = (r: TaxReturnView) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Prefs, null, createElement(TaxReturn, { r })))));
  /** The links within the page that lead to nothing on it. */
  const dead = (html: string) => [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!).filter((id) => !html.includes(`id="${id}"`));

  beforeEach(async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-to-do-'));
    store = await Store.open(path.join(dir, 'data'));
    [TaxReturn, Prefs] = [(await web('components/TaxReturn.tsx')).TaxReturn!, (await web('lib/prefs.tsx')).PrefsProvider!];
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('takes the payments on account you made, once the year before had a return', async () => {
    await store.setProfile({ ...store.profile, selfAssessment: { years: { '2024/25': { status: 'paid', updatedAt: stamp } } } });
    const r = view();
    expect(r.readiness.blockers.map((b) => b.key)).toContain('owed:poa-made');
    const html = draw(r);
    expect(dead(html)).toEqual([]);
    expect(html).toMatch(/Both payments together<\/span><input/);
    // What you give settles it, comes off what is left, and can be changed or cleared.
    await set({ 'owed:poa-made': 1250.5 });
    const after = view();
    expect(after.readiness.blockers.map((b) => b.key)).not.toContain('owed:poa-made');
    expect(after.owed).toMatchObject({ paymentsOnAccountMade: 1250.5, balance: -1250.5 });
    const settled = draw(after).split('id="ret-owed-poa-made"')[1]!.split('How the tax is worked out')[0]!;
    expect(settled.replace(/<[^>]+>/g, '')).toMatch(/£1,250\.50.*The figure you gave\.ChangeClear/);
  });

  it('says why there are none, and lets you give some, when no earlier return is known of', () => {
    const card = draw(view()).split('id="ret-owed-poa-made"')[1]!.split('How the tax is worked out')[0]!.replace(/<[^>]+>/g, '');
    expect(card).toContain('None, as far as the app knows: you have not said you sent a 2024/25 return');
    expect(card).toContain('Change');
  });

  it('opens the blank boxes a figure is missing from: pensions and benefits, and the tax code’s', async () => {
    await set({ 'q:pensions-benefits': true, 'q:underpaid-in-code': true });
    const html = draw(view());
    expect(dead(html)).toEqual([]);
    for (const id of ['ret-TR3-8', 'ret-TR3-11', 'ret-TR3-12', 'ret-SA110-7', 'ret-SA110-9']) expect(html).toContain(`id="${id}"`);
    // A page with nothing to settle keeps its blank boxes away.
    expect(html).not.toContain('id="ret-TR6-3"');
  });

  it('links only to what is on the page: a rule of the year has no place of its own', () => {
    const r = view();
    const html = draw({ ...r, readiness: { ready: false, blockers: [{ key: 'crypto', kind: 'not-covered', text: 'Crypto disposals are worked out elsewhere.' }] } });
    expect(dead(html)).toEqual([]);
    expect(html).toContain('Crypto disposals are worked out elsewhere.');
  });
});
