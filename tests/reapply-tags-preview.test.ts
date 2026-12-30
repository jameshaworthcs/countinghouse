// Settings → Rules, "Preview re-applying to history": a payment that would only gain a tag is listed, and can be
// left as it is (docs/FORMULAS.md §10). "gift-aid" is one, and Self Assessment counts it. Every name and amount is
// invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readableFigures, type Readable } from '../scripts/page-checks';
import { createApp, type App } from '../src/server/app';
import { giftAid } from '../src/server/analytics/allowances';
import { loadConfig } from '../src/server/config';
import type { EnrichPreview } from '../src/shared/api';
import { CategoryIndex } from '../src/shared/categories';
import { SettingsSchema, type Rule, type Transaction } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';
import { pieces } from './planning-fixtures';

const stamp = '2026-01-01T00:00:00+00:00';
const H = { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' };
let n = 0;
const tx = (date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${(++n).toString(16).padStart(16, '0')}`, accountId: 'current', date, amount, currency: 'GBP', description, source: {}, ...extra });
const rule = (id: string, value: string, set: Rule['set']): Rule => ({ id, enabled: true, priority: 100, match: { field: 'description', op: 'contains', value, caseSensitive: false }, set, createdAt: stamp, updatedAt: stamp });

let privacy = false;
let dir: string;
let app: App;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-preview-tags-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  await app.ctx.store.setAccounts([{ id: 'current', name: 'Example Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
});
afterEach(async () => {
  privacy = false;
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function post<T>(url: string, body: unknown = {}): Promise<T> {
  const res = await app.app.request(`http://localhost/api${url}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}
const preview = () => post<EnrichPreview>('/enrich/preview');
const given = () => giftAid(app.ctx.store, taxYear(2025)).paid;

type Any = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: the web app is type-checked by its own project.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, Any>;
let mod: Record<'settings' | 'data' | 'prefs', Record<string, Any>>;
beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'finance.privacy' && privacy ? 'on' : null), setItem: () => undefined });
  mod = { settings: await web('pages/Settings.tsx'), data: await web('lib/data.tsx'), prefs: await web('lib/prefs.tsx') };
});
/** The preview as the browser first draws it. */
function markup(p: EnrichPreview, name = 'ReapplyPreview', props: Record<string, unknown> = { preview: p, applying: false, error: undefined, onApply: () => undefined, onCancel: () => undefined }): string {
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: app.ctx.store.accounts, categories: app.ctx.store.categories, institutions: [], earmarks: [], settings: SettingsSchema.parse({}), profile: {} });
  client.setQueryData(['company-accounts'], []);
  const view = createElement(mod.settings[name]!, props);
  const page = createElement(mod.data.DataProvider!, { fallback: 'loading' }, view);
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(mod.prefs.PrefsProvider!, null, page))));
}
/** Its text alone. */
const drawn = (p: EnrichPreview) => markup(p).replace(/<[^>]+>/g, '');
/** One payee's payments, as they are drawn once their group is open. */
function payeeRows(p: EnrichPreview, props: Record<string, unknown> = {}): string {
  const group = p.groups[0]!;
  return markup(p, 'ReapplyPayee', { group, payee: group.payees[0], valueOf: () => '', choose: () => undefined, always: false, setAlways: () => undefined, cats: new CategoryIndex(app.ctx.store.categories), ...props });
}
/** What `npm run screens` would say is still readable in privacy mode: text that is not blurred, and hover titles and names. */
const readable = (html: string) =>
  readableFigures([
    ...pieces(html).flatMap((x): Readable[] => (x.hidden || x.open ? [] : [{ kind: 'text', text: x.text, where: 'the preview' }])),
    ...[...html.matchAll(/\s(?:title|aria-label)="([^"]*)"/g)].map((m): Readable => ({ kind: 'title', text: m[1]!, where: 'the preview' })),
  ]);

describe('the preview of re-applying, with a rule that only tags', () => {
  it('lists the payments that would gain it, and applying does what it said', async () => {
    const { store } = app.ctx;
    const a = tx('2025-06-01', -20, 'EXAMPLE HOSPICE');
    const b = tx('2025-07-01', -30, 'EXAMPLE HOSPICE', { tags: ['regular'] });
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity' })]);
    await store.addTransactions([a, b, tx('2025-08-01', -5, 'SAMPLE SHOP')], 'test: rows');
    await post('/enrich');
    expect(given()).toBe(0);
    expect(await preview()).toMatchObject({ recategorised: 0, payeesTidied: 0, groups: [] });
    expect(drawn(await preview())).toContain('Nothing would change');

    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity', tags: ['gift-aid'] })]);
    const p = await preview();
    expect(p).toMatchObject({ recategorised: 0, groups: [], tagged: [{ id: b.id, date: b.date, amount: -30, tags: ['gift-aid'] }, { id: a.id, tags: ['gift-aid'] }] });
    const said = drawn(p);
    expect(said).not.toContain('Nothing would change');
    expect(said).toContain('2 payments tagged (both with no change of category)');
    expect(said).toContain('gift-aid (2)');
    expect(said).toContain('count as Gift Aid in Self Assessment');
    expect(said).toContain('Apply these changes');
    // Nothing is written until you apply it, and one you leave is offered again.
    expect(given()).toBe(0);
    expect(await post('/enrich', { skip: [a.id] })).toMatchObject({ recategorised: 0, tagged: 1 });
    expect(store.transaction(b.id)?.tags).toEqual(['regular', 'gift-aid']);
    expect(given()).toBe(30);
    expect((await preview()).tagged.map((r) => r.id)).toEqual([a.id]);
    await post('/enrich');
    expect(given()).toBe(50);
    expect((await preview()).tagged).toEqual([]);
  });

  it('says the tag beside a payment that changes category too, and lists it once', async () => {
    const { store } = app.ctx;
    const a = tx('2025-06-01', -20, 'EXAMPLE HOSPICE', { category: 'groceries', categorisedBy: 'ai' });
    await store.addTransactions([a], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity', tags: ['gift-aid'] })]);
    const p = await preview();
    expect(p.tagged).toEqual([]);
    expect(p.groups.flatMap((g) => g.payees.flatMap((x) => x.rows))).toMatchObject([{ id: a.id, tags: ['gift-aid'] }]);
  });

  it('never lists a payment you categorised, which takes no tag', async () => {
    const { store } = app.ctx;
    await store.addTransactions([tx('2025-06-01', -20, 'EXAMPLE HOSPICE', { category: 'charity', categorisedBy: 'user' })], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { tags: ['gift-aid'] })]);
    expect(await preview()).toMatchObject({ tagged: [], groups: [] });
    await post('/enrich');
    expect(given()).toBe(0);
  });

  it('counts every payment tagged, as applying does, and says how many keep their category', async () => {
    const { store } = app.ctx;
    await store.addTransactions([tx('2025-06-01', -20, 'EXAMPLE HOSPICE', { category: 'groceries', categorisedBy: 'ai' }), tx('2025-07-01', -30, 'EXAMPLE HOSPICE SHOP', { category: 'charity', categorisedBy: 'rule' })], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity', tags: ['gift-aid'] })]);
    const p = await preview();
    expect(p.tagged).toHaveLength(1);
    expect(drawn(p)).toContain('1 row recategorised, 1 payee tidied, 2 payments tagged (1 with no change of category)');
    expect(await post('/enrich')).toMatchObject({ recategorised: 1, tagged: 2 });
  });

  it('says so when every payment tagged changes category too', async () => {
    const { store } = app.ctx;
    await store.addTransactions([tx('2025-06-01', -20, 'EXAMPLE HOSPICE', { category: 'groceries', categorisedBy: 'ai' })], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity', tags: ['gift-aid'] })]);
    expect(drawn(await preview())).toContain('1 row recategorised, 1 payment tagged. Nothing has changed yet');
    expect(await post('/enrich')).toMatchObject({ recategorised: 1, tagged: 1 });
  });

  it('gives each payment in its own currency', async () => {
    const { store } = app.ctx;
    await store.setAccounts([...store.accounts, { ...store.accounts[0]!, id: 'euros', name: 'Example Euros', currency: 'EUR' }]);
    const euros = { accountId: 'euros', currency: 'EUR' };
    await store.addTransactions([tx('2025-06-01', -27.89, 'EXAMPLE HOSPICE', { ...euros, category: 'charity', categorisedBy: 'rule' }), tx('2025-06-02', -31.45, 'EXAMPLE HOSPICE', { ...euros, category: 'groceries', categorisedBy: 'ai' })], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity', tags: ['gift-aid'] })]);
    const p = await preview();
    const said = drawn(p);
    expect(said).toContain('€27.89');
    expect(said).not.toContain('£27.89');
    const rows = payeeRows(p);
    expect(rows).toContain('€31.45');
    expect(rows).not.toContain('£31.45');
  });

  it('hides an amount in a description in privacy mode, in its text and its hover title', async () => {
    const { store } = app.ctx;
    await store.addTransactions([tx('2025-06-01', -20, 'EXAMPLE HOSPICE £20.00', { category: 'charity', categorisedBy: 'rule' }), tx('2025-06-02', -20, 'EXAMPLE HOSPICE £20.00', { category: 'groceries', categorisedBy: 'ai' })], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity', tags: ['gift-aid'] })]);
    const p = await preview();
    expect(markup(p)).toContain('title="EXAMPLE HOSPICE £20.00"');
    privacy = true;
    for (const html of [markup(p), payeeRows(p)]) {
      expect(readable(html)).toEqual([]);
      expect(html).toContain('title="EXAMPLE HOSPICE •••"');
    }
  });

  it('hides an amount in the rule “Always” would make, in privacy mode', async () => {
    const { store } = app.ctx;
    await store.addTransactions([tx('2025-06-02', -20, 'EXAMPLE HOSPICE £20.00', { category: 'groceries', categorisedBy: 'ai' })], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity' })]);
    const p = await preview();
    const chosen = () => payeeRows(p, { valueOf: () => 'charity', always: true });
    const words = (html: string) => pieces(html).filter((x) => !privacy || !x.hidden).map((x) => x.text).join('');
    expect(words(chosen())).toMatch(/Always: a rule \([^)]*£20\.00/);
    privacy = true;
    expect(readable(chosen())).toEqual([]);
    expect(words(chosen())).toMatch(/Always: a rule \([^)]*EXAMPLE HOSPICE/i);
  });

  it('hides an amount in a tag in privacy mode, in the summary and beside each payment', async () => {
    const { store } = app.ctx;
    await store.addTransactions([tx('2025-06-01', -20, 'EXAMPLE HOSPICE', { category: 'charity', categorisedBy: 'rule' }), tx('2025-06-02', -20, 'EXAMPLE HOSPICE', { category: 'groceries', categorisedBy: 'ai' })], 'test: rows');
    await store.setRules([rule('rule_a', 'EXAMPLE HOSPICE', { category: 'charity', tags: ['pledge £20.00'] })]);
    const p = await preview();
    expect(drawn(p)).toContain('By your rules: pledge £20.00 (1).');
    for (const html of [markup(p), payeeRows(p)]) expect(html.replace(/<[^>]+>/g, '')).toContain('adds the tag pledge £20.00');
    privacy = true;
    for (const html of [markup(p), payeeRows(p)]) {
      expect(readable(html)).toEqual([]);
      expect(html).toContain('pledge ');
    }
  });
});
