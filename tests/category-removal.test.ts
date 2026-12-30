// Saving the category list from a page opened before a category was added leaves that category out: while
// anything names it, the save is refused rather than the category lost. Every name here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Category } from '../src/shared/schema';

let dir: string;
let app: App;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-categories-'));
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  app = await createApp(config, { version: 'test', env: {}, inbox: false });
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const request = (method: string, p: string, body?: unknown) =>
  app.app.request(`http://localhost/api${p}`, { method, headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const send = async <T>(method: string, p: string, body?: unknown): Promise<T> => {
  const res = await request(method, p, body);
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  return (await res.json()) as T;
};

describe('a category list saved from a page opened earlier', () => {
  let opened: Category[];
  let payment: { id: string };
  beforeEach(async () => {
    opened = await send<Category[]>('GET', '/categories');
    const group = opened.find((c) => c.kind === 'expense' && !c.parent)!;
    // Added from another tab or device, after the page was opened.
    await send('PUT', '/categories', [...opened, { id: 'climbing', name: 'Climbing', kind: 'expense', parent: group.id }]);
    await send('POST', '/accounts', { id: 'bank', name: 'Example bank', type: 'current' });
    payment = await send('POST', '/transactions', { accountId: 'bank', date: '2026-01-05', amount: -30, description: 'Example Wall' });
  });
  const saveOpened = () => request('PUT', '/categories', opened.map((c) => (c.id === 'groceries' ? { ...c, name: 'Food shop' } : c)));
  const refused = async (what: RegExp) => {
    const res = await saveOpened();
    expect(res.status).toBe(409);
    const { error } = (await res.json()) as { error: string };
    expect(error).toMatch(/Climbing/);
    expect(error).toMatch(what);
    expect(app.ctx.store.categories.find((c) => c.id === 'climbing')).toMatchObject({ name: 'Climbing' });
    // All of it is refused, not only the part that would lose something.
    expect(app.ctx.store.categories.find((c) => c.id === 'groceries')?.name).not.toBe('Food shop');
  };

  it('keeps a category payments are in', async () => {
    await send('PATCH', `/transactions/${payment.id}`, { category: 'climbing' });
    await refused(/1 payment/);
  });

  it('keeps a category a line of a split payment is in', async () => {
    await send('PATCH', `/transactions/${payment.id}`, { splits: [{ category: 'climbing', amount: -20 }, { category: 'groceries', amount: -10 }] });
    await refused(/1 payment/);
  });

  it('keeps a category a budget or a rule names', async () => {
    await send('PUT', '/budgets', [{ category: 'climbing', monthly: 40 }]);
    await refused(/a budget/);
    await send('PUT', '/budgets', []);
    await send('POST', '/rules', { name: 'Walls', enabled: true, priority: 100, match: { field: 'description', op: 'contains', value: 'Wall', caseSensitive: false }, set: { category: 'climbing' } });
    await refused(/the rule “Walls”/);
  });

  it('keeps a group that categories are still in', async () => {
    const list = app.ctx.store.categories;
    const group = list.find((c) => c.id === 'climbing')!.parent!;
    const res = await request('PUT', '/categories', list.filter((c) => c.id !== group));
    expect(res.status).toBe(409);
    expect(app.ctx.store.categories).toEqual(list);
  });

  it('still takes away one nothing names, and renames and hides those in use', async () => {
    expect((await saveOpened()).status).toBe(200);
    expect(app.ctx.store.categories.some((c) => c.id === 'climbing')).toBe(false);
    await send('PATCH', `/transactions/${payment.id}`, { category: 'groceries' });
    await send('PUT', '/categories', app.ctx.store.categories.map((c) => (c.id === 'groceries' ? { ...c, name: 'Food', hidden: true } : c)));
    expect(app.ctx.store.categories.find((c) => c.id === 'groceries')).toMatchObject({ name: 'Food', hidden: true });
  });
});
