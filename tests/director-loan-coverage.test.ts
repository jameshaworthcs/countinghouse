// A director's loan has no documents of its own: its movements are the payments you mark, on accounts whose own days are
// covered or not. So no day of it is ever missing, and it leaves no figure or return waiting. Every name and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AllowancesResponse, DataHealthResponse, SelfAssessmentResponse } from '../src/shared/api';
import type { Account } from '../src/shared/schema';
import { createApp, type App } from '../src/server/app';
import { missingDays } from '../src/server/analytics/coverage';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';

const stamp = '2026-01-01T00:00:00+00:00';
const YEAR = '2025/26';
const acct = (id: string, name: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });

let dir: string;
let app: App;
let store: Store;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-25T12:00:00Z') });
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-loan-coverage-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false, pauseJobs: true });
  store = app.ctx.store;
  await store.setAccounts([acct('saver', 'Rainy Day', 'savings', { openedOn: '2024-04-06' }), acct('loan', 'Director’s loan', 'director_loan')]);
  await store.setCompanies([{ id: 'example-studio', name: 'EXAMPLE STUDIO LTD', holdings: [], valuations: [], directorLoanAccountId: 'loan', createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
  // £120 of interest, and every day of the saver covered.
  await store.addTransactions([{ id: 'tx_0000000000000001', accountId: 'saver', date: '2025-09-30', amount: 120, currency: 'GBP', description: 'INTEREST', category: 'interest', source: {}, createdAt: stamp }], 'test');
  await store.addCoverageConfirmations([{ id: 'cov_000000000001', accountId: 'saver', from: '2024-04-06', to: '2026-11-24', confirmedAt: stamp }]);
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const get = async <T>(url: string) => (await (await app.app.request(`http://localhost/api${url}`, { headers: { host: 'localhost' } })).json()) as T;
const gapsOf = async (id: string) => ((await get<DataHealthResponse>('/data-health')).coverageGaps ?? []).filter((g) => g.accountId === id);

it('Data health lists no missing days of it, before its first movement or after', async () => {
  expect(await gapsOf('loan')).toEqual([]);
  // A payment for the company, marked: the loan's first movement.
  await store.addTransactions([{ id: 'tx_0000000000000002', accountId: 'saver', date: '2026-06-01', amount: -24, currency: 'GBP', description: 'EXAMPLE HOSTING LTD', company: { id: 'example-studio', as: 'paid-for', setBy: 'user' }, source: {}, createdAt: stamp }], 'test');
  expect(await gapsOf('loan')).toEqual([]);
});

it('the year’s interest is complete, and ready for the return', async () => {
  const { savings } = await get<AllowancesResponse>(`/allowances?taxYear=${YEAR}`);
  expect(savings).toMatchObject({ interest: 120, incomplete: null, missing: [] });
  const sa = await get<SelfAssessmentResponse>(`/self-assessment?taxYear=${YEAR}`);
  expect(sa.sections.flatMap((s) => s.items).find((i) => i.id === 'interest')).toMatchObject({ amount: 120, status: 'ready' });
  expect(sa.checklist.find((c) => c.id === 'interest')!.done).toBe(true);
});

it('no box of the return is to check for the loan’s days', async () => {
  const { taxReturn } = await get<SelfAssessmentResponse>(`/self-assessment?taxYear=${YEAR}`);
  expect(taxReturn!.readiness.blockers.filter((b) => b.kind === 'check' && b.key === 'TR3:2')).toEqual([]);
  expect(taxReturn!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:2')).toMatchObject({ value: 120, state: 'records' });
});

it('days before its data still leave it out of the estate, and are listed for you to confirm', async () => {
  await store.setAccounts(store.accounts.map((a) => (a.id === 'loan' ? { ...a, openedOn: '2026-01-10' } : a)));
  await store.addBalances([{ id: 'bal_0000000000000001', accountId: 'loan', date: '2026-03-31', balance: 500, currency: 'GBP', kind: 'manual', dateSource: 'manual', source: {}, createdAt: stamp }], 'test');
  expect(await gapsOf('loan')).toMatchObject([{ from: '2026-01-10', to: '2026-03-30', beforeData: true }]);
});

it('an account with documents of its own still has its missing days', async () => {
  const other = acct('other', 'Example Savings', 'savings', { openedOn: '2025-04-06' });
  await store.setAccounts([...store.accounts, other]);
  expect(missingDays(store, other, '2025-04-06', '2026-04-05')).toMatchObject([{ from: '2025-04-06', to: '2026-04-05', noData: true }]);
  expect(await gapsOf('other')).toHaveLength(1);
});
