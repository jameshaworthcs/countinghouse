// What the server will not keep for tax: a year that cannot be ("2025/27"), which no year's page would ever
// count, and a part-penny paid on account. Every figure is invented.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { commitDraft } from '../src/server/ingest/commit';
import { buildDraft } from '../src/server/ingest/draft';
import type { Store } from '../src/server/store';
import { ExtractionSchema, type ImportRecord } from '../src/shared/schema';

const YEAR = '2025/26';
const IMPOSSIBLE = ['2025/27', '2025/25', '2025/24', '1999/99', '2025/00'];

let dir: string;
let store: Store;
let app: App;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-tax-input-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const send = async (method: string, url: string, body: unknown) => {
  const res = await app.app.request(`http://127.0.0.1/api${url}`, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json()) as { id?: string; error?: string };
  return { status: res.status, id: json.id!, error: json.error };
};
const figure = (taxYear: string) => ({ kind: 'gross_pay', label: 'Pay', amount: 30_000, taxYear });

it('refuses a figure for a tax year that cannot be, added or edited', async () => {
  for (const year of IMPOSSIBLE) {
    expect(await send('POST', '/figures', figure(year)), year).toMatchObject({ status: 400, error: `${year} is not a tax year: give one such as 2025/26.` });
  }
  expect(store.figures).toEqual([]);

  // The turn of a century is a year like any other.
  expect((await send('POST', '/figures', figure('1999/00'))).status).toBe(201);
  const { id, status } = await send('POST', '/figures', figure(YEAR));
  expect(status).toBe(201);
  expect((await send('PATCH', `/figures/${id}`, { taxYear: '2025/27' })).status).toBe(400);
  expect((await send('PATCH', `/figures/${id}`, { amount: 31_000 })).status).toBe(200);
  expect(store.figures.find((f) => f.id === id)).toMatchObject({ taxYear: YEAR, amount: 31_000 });
});

it('refuses one on a balance, whose payments in would be left out of the ISA allowance', async () => {
  const account = await send('POST', '/accounts', { name: 'Example ISA', type: 'cash_isa' });
  expect(account.status).toBe(201);
  const balance = (taxYear: string) => ({ date: '2026-03-01', balance: 5_000, taxYearContributions: 4_000, taxYear });
  expect((await send('POST', `/accounts/${account.id}/balances`, balance('2025/27'))).status).toBe(400);
  expect(store.balances()).toEqual([]);
  expect((await send('POST', `/accounts/${account.id}/balances`, balance(YEAR))).status).toBe(201);
  expect((await send('PATCH', `/balances/${store.balances()[0]!.id}`, { taxYear: '2025/27' })).status).toBe(400);
  expect(store.balances()[0]!.taxYear).toBe(YEAR);
});

it('leaves a misread year out of an import, which is then still saved', async () => {
  const stamp = '2026-05-01T00:00:00+00:00';
  const document = { id: 'doc_00000000000000d1', sha256: 'd1'.repeat(32), fileName: 'p60.pdf', mediaType: 'application/pdf', size: 1 };
  const read = (taxYear: string) => buildDraft(ExtractionSchema.parse({ documentType: 'p60', figures: [{ kind: 'gross_pay', label: 'Pay', amount: 30_000, taxYear, payer: 'Oak Fabrication Ltd' }] }), { store, document, uploadedOn: '2026-05-01' });
  expect(read('2025/27').figures.map((f) => f.taxYear)).toEqual([undefined]);
  const draft = read(YEAR);
  expect(draft.figures.map((f) => f.taxYear)).toEqual([YEAR]);

  // A draft that waited since before the check still has it.
  const waited = { ...draft, figures: draft.figures.map((f) => ({ ...f, taxYear: '2025/27' })) };
  const workFile = path.join(dir, 'p60.pdf');
  await writeFile(workFile, 'x');
  const record: ImportRecord = { id: 'imp_20260501_000000_0d01', status: 'review', createdAt: stamp, updatedAt: stamp, origin: 'upload', document, extraction: { warnings: [] } };
  await commitDraft(store, { record, draft: waited, workFile });
  expect(store.figures).toHaveLength(1);
  expect(store.figures[0]).toMatchObject({ kind: 'gross_pay', amount: 30_000 });
  expect(store.figures[0]!.taxYear).toBeUndefined();
});

it('takes what was paid on account in whole pennies only', async () => {
  const paid = (value: number) => send('PUT', '/self-assessment/entry', { taxYear: YEAR, key: 'owed:poa-made', value });
  for (const value of [100.005, 0.001, 1250.505]) {
    expect(await paid(value), String(value)).toMatchObject({ status: 400, error: 'Give what you paid on account in pounds and whole pence, such as 1250.50.' });
  }
  expect(store.taxReturn(YEAR)).toBeUndefined();
  for (const value of [0, 100, 1250.5, 100.01]) expect((await paid(value)).status, String(value)).toBe(200);
  expect(store.taxReturn(YEAR)!.entries['owed:poa-made']!.value).toBe(100.01);
});

it('does not let a part-penny kept before stop another answer', async () => {
  const stamp = '2026-05-01T00:00:00+00:00';
  // As a file written before this check has it.
  (store as unknown as { state: { returns: unknown[] } }).state.returns = [{ id: '2025-26', taxYear: YEAR, entries: { 'owed:poa-made': { value: 100.005, updatedAt: stamp } }, updatedAt: stamp }];
  expect((await send('PUT', '/self-assessment/entry', { taxYear: YEAR, key: 'q:other-income', value: true })).status).toBe(200);
  expect((await send('PUT', '/self-assessment/entry', { taxYear: YEAR, key: 'owed:poa-made', value: 100 })).status).toBe(200);
});
