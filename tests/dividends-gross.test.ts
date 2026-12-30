// Dividends are taxed with the foreign tax taken off them, so Tax → Allowances counts them that way, as the return
// does (docs/FORMULAS.md §11). And the return's CSV names the page each box is printed on. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';
import { toMinor } from '../src/shared/money';
import type { Account, Figure, Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
let n = 0;
const acct = (id: string, currency = 'GBP', extra: Partial<Account> = {}): Account => ({ id, name: id, type: 'gia', currency, status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2025-04-06', createdAt: stamp, updatedAt: stamp, ...extra });
/** A platform's dividend as it is paid in, with the tax taken off it before, both in its account's currency. */
const dividend = (accountId: string, isin: string, amount: number, tax = 0, currency = 'GBP'): Transaction => ({
  id: `tx_${(n++).toString(16).padStart(16, '0')}`,
  accountId,
  date: '2025-07-01',
  amount,
  currency,
  category: 'investment-income',
  description: `Dividend · ${isin}`,
  raw: { Action: 'Dividend (Dividend)', ISIN: isin, 'Withholding tax': String(tax), 'Currency (Withholding tax)': currency },
  source: {},
});
const [US, UK] = ['US0000000002', 'GB0000000009'];

let dir: string;
let app: App;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-dividends-gross-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.setAccounts([acct('broker'), acct('dollars', 'USD'), acct('ours', 'GBP', { ownershipShare: 0.5 })]);
  await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const add = (...rows: Transaction[]) => store.addTransactions(rows, 'test: dividends');
const allowed = () => allowances(store, YEAR, NOW);
const matches = () => taxReturn(store, YEAR, undefined, NOW)!.checks.find((c) => c.label === 'Dividends match Tax → Allowances')!;

describe('dividends with foreign tax taken off', () => {
  it('count before that tax against the allowance and in the band, as on the return', async () => {
    await add(dividend('broker', US, 850, 150), dividend('broker', UK, 200));
    expect(allowed().dividends).toMatchObject({ amount: 1_200, remaining: 0, lines: [{ accountId: 'broker', label: 'broker (with £150.00 of tax taken off them)', amount: 1_200 }] });
    expect(allowed().taxBand.lines.find((l) => l.kind === 'dividends')!.amount).toBe(1_200);
    expect(matches()).toMatchObject({ ok: true, detail: expect.stringContaining('£1,200.00 across TR 3 and the Foreign page; £1,200.00 against') as string });
  });

  it('do in another currency, and on a joint account by your share', async () => {
    await add(dividend('dollars', US, 850, 150, 'USD'), dividend('ours', US, 85.01, 15));
    const { amount, lines } = allowed().dividends;
    expect(lines.reduce((s, l) => s + toMinor(l.amount), 0)).toBe(toMinor(amount));
    // $1,000 at 0.75, and half of £100.01.
    expect(Math.abs(toMinor(amount) - 80_001)).toBeLessThanOrEqual(1);
    expect(matches().ok).toBe(true);
  });

  it('stay as they were paid in with no tax taken off, and where they cannot be split by country, as on the return', async () => {
    await add(dividend('broker', US, 850), dividend('broker', UK, 200));
    expect(allowed().dividends).toMatchObject({ amount: 1_050, lines: [{ label: 'broker' }] });
    expect(matches().ok).toBe(true);
    const { ISIN: _isin, ...raw } = dividend('broker', US, 85, 15).raw!;
    await add({ ...dividend('broker', US, 85, 15), raw });
    expect(allowed().dividends.amount).toBe(1_135);
    expect(matches().ok).toBe(true);
  });
});

it('the CSV of the return gives each box the page it is printed on', async () => {
  await add(dividend('broker', US, 8_500, 1_500));
  const p60 = (kind: Figure['kind'], amount: number): Figure => ({ id: `fig_${(n++).toString(16).padStart(16, '0')}`, kind, label: 'P60', amount, currency: 'GBP', taxYear: YEAR, payer: 'Oak Fabrication Ltd', source: {}, createdAt: stamp });
  await store.addFigures([p60('gross_pay', 30_000), p60('tax_deducted', 3_486)], 'test: a P60');
  await store.setReturns([{ id: '2025-26', taxYear: YEAR, entries: { 'SA108:45': { value: 100, updatedAt: stamp }, 'SA108:47': { value: 50, updatedAt: stamp }, 'q:capital-gains': { value: true, updatedAt: stamp } }, updatedAt: stamp }], 'test: return');
  const lost = await app.app.request('http://127.0.0.1/api/cgt/adjustments', { method: 'POST', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'prior_loss', taxYear: '2021/22', amountGbp: 7_000 }) });
  expect(lost.status).toBe(201);
  const res = await app.app.request(`http://localhost/api/self-assessment?taxYear=${YEAR}&format=csv`, { headers: { host: 'localhost' } });
  const rows = (await res.text()).split('\n').map((l) => l.split(','));
  const page = (form: string, box: string) => rows.find((r) => r[0] === form && r[3] === box)?.[1];
  expect(Object.fromEntries(['B', 'C', 'E', 'F', '6', '2'].map((b) => [b, page('SA106', b)]))).toEqual({ B: 'F 2', C: 'F 2', E: 'F 3', F: 'F 3', 6: 'F 3', 2: 'F 1' });
  expect(Object.fromEntries(['24', '45', '47'].map((b) => [b, page('SA108', b)]))).toEqual({ 24: 'CG 2', 45: 'CG 3', 47: 'CG 3' });
});
