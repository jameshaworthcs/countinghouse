// Editing an account, a rule, a company or an agreement changes what was sent and nothing else, and a
// detail cleared on the page is cleared. Every name and figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Account, Agreement, Company, Rule } from '../src/shared/schema';

// The web app is type-checked by its own project, so its form comes in by a path the checker does not follow.
type Details = (account: Partial<Account> | undefined, form: Record<string, unknown>) => Record<string, unknown>;
const file = '../src/web/components/AccountForms';
const { detailsBody } = (await import(/* @vite-ignore */ file)) as { detailsBody: Details };

describe('what the account form sends for its details', () => {
  const account: Partial<Account> = { institutionId: 'example-pensions', notes: 'old', pension: { employer: 'Example Ltd', method: 'net_pay' } };
  const form = { institutionId: 'example-pensions', institution: 'Example Pensions', shown: 'Example Pensions', pension: true, method: 'net_pay', notes: 'old' };

  it('keeps the employer a pension is matched to, whatever else is saved', () => {
    expect(detailsBody(account, { ...form, method: 'salary_sacrifice' })).toEqual({ institutionId: 'example-pensions', notes: 'old', pension: { employer: 'Example Ltd', method: 'salary_sacrifice' } });
    expect(detailsBody(account, { ...form, method: '' })).toMatchObject({ pension: { employer: 'Example Ltd' } });
  });

  it('takes away what is cleared', () => {
    expect(detailsBody({ ...account, pension: { method: 'net_pay' } }, { ...form, institutionId: undefined, institution: ' ', method: '', notes: ' ' })).toEqual({ institutionId: null, pension: null, notes: null });
  });

  it('sends nothing for what was never there, or for a provider it could not name', () => {
    const blank = { institution: '', shown: '', pension: true, method: '', notes: '' };
    expect(detailsBody(undefined, blank)).toEqual({});
    expect(detailsBody({ institutionId: 'example-pensions' }, blank)).toEqual({});
  });
});

describe('a change sent for part of a record', () => {
  let dir: string;
  let app: App;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-edit-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false });
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const send = async (method: string, p: string, body: object) => {
    const res = await app.app.request(`http://localhost/api${p}`, { method, headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return res.json();
  };

  it('closes a euro account without turning it into pounds', async () => {
    await send('POST', '/accounts', { id: 'euro', name: 'Example euro', type: 'savings', currency: 'EUR' });
    expect(await send('PATCH', '/accounts/euro', { status: 'closed', closedOn: '2026-01-31' })).toMatchObject({ status: 'closed', currency: 'EUR' });
    expect(app.ctx.store.account('euro')).toMatchObject({ currency: 'EUR' });
  });

  it('keeps the Spaces given for a new account, as it does when one is edited', async () => {
    expect(await send('POST', '/accounts', { id: 'bank', name: 'Example bank', type: 'current', spaces: ['Holiday', 'Rainy day'] })).toMatchObject({ spaces: ['Holiday', 'Rainy day'] });
    expect(app.ctx.store.account('bank')).toMatchObject({ spaces: ['Holiday', 'Rainy day'] });
    // None given is none kept.
    expect(await send('POST', '/accounts', { id: 'plain', name: 'Example plain', type: 'current', spaces: [] })).not.toHaveProperty('spaces');
  });

  it('clears an account’s notes, provider and pension details sent as null, and keeps the rest', async () => {
    await send('POST', '/accounts', { id: 'work', name: 'Example pension', type: 'workplace_pension', institutionName: 'Example Pensions', last4: '1234', notes: 'old', pension: { employer: 'Example Ltd', method: 'net_pay' } });
    const cleared = (await send('PATCH', '/accounts/work', { notes: null, institutionId: null, pension: null })) as Account;
    expect(cleared).toMatchObject({ name: 'Example pension', last4: '1234' });
    for (const k of ['notes', 'institutionId', 'pension']) expect(cleared).not.toHaveProperty(k);
  });

  it('switches a rule off without moving it in the order', async () => {
    const { rule } = (await send('POST', '/rules', { name: 'Example', priority: 10, match: { value: 'EXAMPLE' }, set: { category: 'groceries' } })) as { rule: Rule };
    expect(await send('PATCH', `/rules/${rule.id}`, { enabled: false })).toMatchObject({ rule: { enabled: false, priority: 10 } });
    expect(await send('PATCH', `/rules/${rule.id}`, { name: 'Renamed' })).toMatchObject({ rule: { name: 'Renamed', enabled: false, priority: 10 } });
  });

  const stamp = '2026-01-01T00:00:00+00:00';
  const status = async (p: string, body: object) => (await app.app.request(`http://localhost/api${p}`, { method: 'PUT', headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;

  it('keeps the shares you hold in a company when you link a director’s loan or change its notes', async () => {
    const { store } = app.ctx;
    const holdings: Company['holdings'] = [{ shareClass: 'Ordinary', shares: 4, totalShares: 120, source: {} }];
    await store.upsertCompany({ id: 'example-ltd', name: 'EXAMPLE LTD', holdings, valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp });
    await send('POST', '/accounts', { id: 'loan', name: 'Example loan', type: 'director_loan' });
    await send('PUT', '/companies/example-ltd', { directorLoanAccountId: 'loan' });
    expect(store.company('example-ltd')).toMatchObject({ holdings, directorLoanAccountId: 'loan' });
    await send('PUT', '/companies/example-ltd', { notes: 'Founder shares' });
    expect(store.company('example-ltd')).toMatchObject({ holdings, directorLoanAccountId: 'loan', notes: 'Founder shares' });
    // Holdings sent are still checked, and none sent takes them away.
    expect(await status('/companies/example-ltd', { holdings: Array.from({ length: 21 }, () => holdings[0]) })).toBe(400);
    expect(store.company('example-ltd')).toMatchObject({ holdings });
    await send('PUT', '/companies/example-ltd', { holdings: [] });
    expect(store.company('example-ltd')).toMatchObject({ holdings: [], notes: 'Founder shares' });
  });

  it('keeps the other names of an agreement when you change its notes or category', async () => {
    const { store } = app.ctx;
    const names = ['EXAMPLE UNI'];
    const agreement: Agreement = { id: 'room', name: 'Example room', counterparty: 'Example University', names, category: 'rent', from: '2025-09-13', payments: [{ due: '2025-10-31', amount: 100 }], details: [], source: {}, createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
    await store.upsertAgreement(agreement);
    await send('PUT', '/agreements/room', { notes: 'Paid by Direct Debit' });
    expect(store.agreement('room')).toMatchObject({ names, notes: 'Paid by Direct Debit' });
    await send('PUT', '/agreements/room', { category: 'courses' });
    expect(store.agreement('room')).toMatchObject({ names, category: 'courses', notes: 'Paid by Direct Debit' });
    // Names sent are still checked, and none sent takes them away.
    expect(await status('/agreements/room', { names: ['EX'] })).toBe(400);
    expect(store.agreement('room')).toMatchObject({ names });
    await send('PUT', '/agreements/room', { names: [] });
    expect(store.agreement('room')).toMatchObject({ names: [], category: 'courses' });
  });
});
