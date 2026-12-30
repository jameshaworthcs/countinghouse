// The country code of each row on the Foreign page (SA106 column A): the three letters HMRC's notes list, from the
// ISIN of the share that paid. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Account, Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const YEAR = '2025/26';
let dir: string;
let app: App;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-country-codes-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  const account: Account = { id: 'platform', name: 'platform', type: 'gia', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp };
  await app.ctx.store.setAccounts([account]);
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const pay = (prefixes: string[]) =>
  app.ctx.store.addTransactions(
    prefixes.map((cc, n): Transaction => ({ id: `tx_${n.toString(16).padStart(16, '0')}`, accountId: 'platform', date: '2025-07-01', amount: 600, currency: 'GBP', description: `Dividend · ${cc}0000000000`, category: 'investment-income', source: {}, raw: { Action: 'Dividend (Dividend)', ISIN: `${cc}0000000000` } })),
    'test',
  );
const view = () => taxReturn(app.ctx.store, YEAR, undefined, '2026-11-25')!;
const column = (letter: string) => Object.fromEntries(view().pages.flatMap((p) => p.boxes).flatMap((b) => (b.key.startsWith('SA106:') && b.key.endsWith(`:${letter}`) ? [[b.key.split(':')[1]!, b]] : [])));

describe('SA106 column A', () => {
  it('gives the three-letter code HMRC lists for the country', async () => {
    const listed: Record<string, string> = { US: 'USA', PT: 'PRT', AT: 'AUT', GR: 'GRC', PL: 'POL', NZ: 'NZL', PR: 'PRI', PA: 'PAN', LR: 'LBR', MH: 'MHL', VG: 'VGB', CZ: 'CZE', TR: 'TUR', CL: 'CHL', XK: 'XKX' };
    await pay(Object.keys(listed));
    const codes = Object.values(column('A')).map((b) => [b.value, b.state]);
    expect(codes.sort()).toEqual(Object.values(listed).map((code) => [code, 'records']).sort());
  });

  it('asks for the code when the ISIN gives no country HMRC lists', async () => {
    await pay(['XS']);
    expect(column('A').XS).toMatchObject({ value: null, state: 'missing', editable: true });
    expect(view().readiness.blockers.map((b) => b.key)).toContain('SA106:XS:A');
  });

  it('keeps the figures you gave for a country before its code had three letters', async () => {
    await pay(['PT']);
    await app.ctx.store.setReturns([{ id: '2025-26', taxYear: YEAR, entries: { 'SA106:PT:B': { value: 640, updatedAt: stamp } }, updatedAt: stamp }]);
    expect(column('A').PT).toMatchObject({ value: 'PRT' });
    expect(column('B').PT).toMatchObject({ value: 640, state: 'yours' });
  });
});
