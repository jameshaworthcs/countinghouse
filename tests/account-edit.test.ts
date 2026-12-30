// Editing an account, a rule, a company or an agreement changes what was sent and nothing else, and a
// detail cleared on the page is cleared. Every name and figure here is invented.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { commitDraft } from '../src/server/ingest/commit';
import { buildDraft } from '../src/server/ingest/draft';
import { ExtractionSchema, type Account, type Agreement, type Company, type DraftSection, type ImportRecord, type Rule } from '../src/shared/schema';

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

  it('does not revalue an existing dollar balance when the account form changes currency', async () => {
    const { store, analytics } = app.ctx;
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    await send('POST', '/accounts', { id: 'dollars', name: 'Example dollars', type: 'savings', currency: 'USD', balance: 10000, balanceDate: '2026-01-01' });
    const value = () => analytics.engine.balanceOn('dollars', '2026-01-01')?.gbp;
    expect(value()).toBe(7500);
    const res = await app.app.request('http://localhost/api/accounts/dollars', {
      method: 'PATCH',
      headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ currency: 'GBP' }),
    });
    expect([res.status, store.account('dollars')?.currency, value()]).toEqual([409, 'USD', 7500]);
    expect(await send('PATCH', '/accounts/dollars', { name: 'Travel', currency: 'USD' })).toMatchObject({ name: 'Travel', currency: 'USD' });
  });

  it('allows a currency correction until the first payment or holding, even without a balance', async () => {
    const { store } = app.ctx;
    for (const id of ['travel', 'fund']) {
      await send('POST', '/accounts', { id, name: id, type: id === 'fund' ? 'gia' : 'current' });
      await send('PATCH', `/accounts/${id}`, { currency: 'EUR' });
    }
    await store.addTransactions([{ id: 'tx_00000000000000aa', accountId: 'travel', date: '2026-01-01', amount: -60, currency: 'EUR', description: 'Example fare', source: {} }], 'payment');
    await store.addHoldings([{ id: 'hld_00000000000000aa', accountId: 'fund', date: '2026-01-01', holdings: [{ name: 'Example fund', value: 4500, currency: 'EUR' }], totalValue: 4500, source: {}, createdAt: stamp }], 'holding');
    for (const id of ['travel', 'fund']) {
      await expect(store.updateAccount(id, (a) => ({ ...a, currency: 'GBP' }))).rejects.toMatchObject({ status: 409 });
      expect(store.account(id)?.currency).toBe('EUR');
    }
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

describe('an account added or edited while an import is recorded', () => {
  let dir: string;
  let app: App;
  const stamp = '2026-09-01T00:00:00+01:00';
  const record: ImportRecord = { id: 'imp_20260930_120000_0a02', status: 'review', createdAt: stamp, updatedAt: stamp, origin: 'upload', document: { id: 'doc_00000000000000ac', sha256: 'ac'.repeat(32), fileName: 'IMG_0002.png', mediaType: 'image/png', size: 1 }, extraction: { warnings: [] } };
  const read = ExtractionSchema.parse({ documentType: 'transactions_screenshot', accounts: [{ accountName: 'Personal', transactions: [{ date: '2026-09-03', description: 'Example Payer', amount: 4 }] }] });
  const existing = (accountId: string): DraftSection['target'] => ({ mode: 'existing', accountId });
  const fresh = (id: string): DraftSection['target'] => ({ mode: 'new', account: { id, name: `Imported ${id}`, type: 'savings', currency: 'GBP', institutionName: 'Example Fresh Bank' } });
  const acct = (id: string): Account => ({ id, name: id, type: 'savings', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-meanwhile-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false });
    await app.ctx.store.setAccounts([acct('bank'), acct('other')]);
    await app.ctx.store.setCompanies([{ id: 'example-studio', name: 'EXAMPLE STUDIO LTD', createdAt: stamp, updatedAt: stamp } as Company]);
    await writeFile(path.join(dir, 'IMG_0002.png'), 'x');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const request = async (method: string, p: string, body: object) => {
    const res = await app.app.request(`http://localhost/api${p}`, { method, headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Account & { error?: string } };
  };
  /** Commit one payment to each account. */
  const recordTo = (...targets: DraftSection['target'][]) => {
    const { store } = app.ctx;
    const draft = buildDraft(read, { store, document: record.document, hintAccountId: 'bank', uploadedOn: '2026-09-30' });
    const [section] = draft.sections;
    draft.sections = targets.map((target, i) => ({ ...structuredClone(section!), key: `s${i}`, target }));
    return commitDraft(store, { record, draft, workFile: path.join(dir, 'IMG_0002.png') });
  };
  /** Keep every write waiting until `queue` has asked for its own, in turn. */
  const whileLocked = async (...queue: (() => Promise<unknown>)[]) => {
    const locked = app.ctx.store as unknown as { exclusive(fn: () => Promise<void>): Promise<void> };
    let open!: () => void;
    const gate = locked.exclusive(() => new Promise<void>((r) => (open = r)));
    const asked = vi.spyOn(locked, 'exclusive');
    const done: Promise<unknown>[] = [];
    for (const [i, start] of queue.entries()) {
      done.push(start());
      await vi.waitFor(() => expect(asked.mock.calls.length).toBeGreaterThan(i));
    }
    open();
    await gate;
    return Promise.all(done);
  };
  const dollars = { name: 'Dollars', type: 'current', currency: 'USD' };

  it.each([
    ['one', ['fresh'], 'fresh-2'],
    ['the first of two', ['fresh', 'fresh-2'], 'fresh-3'],
  ])('gives a new account an id of its own when an import takes it first: %s', async (_, ids, own) => {
    const { store } = app.ctx;
    const [, made] = (await whileLocked(
      () => recordTo(...ids.map(fresh)),
      () => request('POST', '/accounts', { id: 'fresh', ...dollars, balance: 25, balanceDate: '2026-09-30' }),
    )) as [unknown, Awaited<ReturnType<typeof request>>];
    for (const id of ids) {
      expect(store.account(id)).toMatchObject({ name: `Imported ${id}`, type: 'savings', currency: 'GBP' });
      expect(store.transactions(id)).toMatchObject([{ currency: 'GBP', amount: 4 }]);
      expect(store.balances(id)).toEqual([]);
    }
    expect(made).toMatchObject({ status: 201, body: { id: own, ...dollars } });
    expect(store.account(own)).toMatchObject(dollars);
    expect(store.transactions(own)).toEqual([]);
    expect(store.balances(own)).toMatchObject([{ balance: 25, currency: 'USD' }]);
    expect(store.institutions.map((i) => i.name)).toContain('Example Fresh Bank');
  });

  it('gives two accounts added at once an id each, and keeps both their providers', async () => {
    const { store } = app.ctx;
    const [a, b] = (await whileLocked(
      () => request('POST', '/accounts', { id: 'fresh', ...dollars, institutionName: 'Example First Bank' }),
      () => request('POST', '/accounts', { id: 'fresh', name: 'Euros', type: 'savings', currency: 'EUR', institutionName: 'Example Second Bank' }),
    )) as Awaited<ReturnType<typeof request>>[];
    expect([a!.body.id, b!.body.id]).toEqual(['fresh', 'fresh-2']);
    expect(store.account('fresh')).toMatchObject(dollars);
    expect(store.account('fresh-2')).toMatchObject({ name: 'Euros', currency: 'EUR' });
    expect(store.institutions.map((i) => i.name)).toEqual(expect.arrayContaining(['Example First Bank', 'Example Second Bank']));
  });

  it('gives two director’s loans added at once to one company one account', async () => {
    const { store } = app.ctx;
    const [a, b] = (await whileLocked(
      () => request('POST', '/companies/example-studio/director-loan', { balance: 750, balanceDate: '2026-09-01' }),
      () => request('POST', '/companies/example-studio/director-loan', { balance: 900, balanceDate: '2026-09-01' }),
    )) as Awaited<ReturnType<typeof request>>[];
    expect([a!.status, b!.status].sort()).toEqual([201, 409]);
    const loans = store.accounts.filter((x) => x.type === 'director_loan');
    expect(loans).toHaveLength(1);
    expect(store.company('example-studio')!.directorLoanAccountId).toBe(loans[0]!.id);
    expect(store.balances(loans[0]!.id)).toHaveLength(1);
  });

  describe.each<[string, DraftSection['target'][], string[]]>([
    ['one account', [existing('bank')], ['bank']],
    ['two accounts', [existing('bank'), existing('other')], ['bank', 'other']],
    ['a new account', [fresh('fresh')], ['fresh']],
  ])('between its accounts and its rows, with %s', (_, targets, ids) => {
    it.each([
      ['currency', { currency: 'USD' }],
      ['type', { type: 'current' }],
      ['company', { companyId: 'example-studio', includeInNetWorth: false }],
    ])('refuses another %s until it is done, and takes a new name', async (_what, patch) => {
      const { store } = app.ctx;
      const add = store.addTransactions.bind(store);
      const answers: Awaited<ReturnType<typeof request>>[] = [];
      const renamed: number[] = [];
      vi.spyOn(store, 'addTransactions').mockImplementationOnce(async (...args) => {
        for (const id of ids) {
          answers.push(await request('PATCH', `/accounts/${id}`, patch));
          // The form sends them all: the same ones are no change.
          renamed.push((await request('PATCH', `/accounts/${id}`, { name: `Renamed ${id}`, type: 'savings', currency: 'GBP', companyId: null })).status);
        }
        return add(...args);
      });
      await recordTo(...targets);
      expect(answers.map((a) => a.status)).toEqual(ids.map(() => 409));
      expect(answers[0]!.body.error).toMatch(/is being recorded to/);
      expect(renamed).toEqual(ids.map(() => 200));
      for (const id of ids) {
        expect(store.account(id)).toMatchObject({ name: `Renamed ${id}`, type: 'savings', currency: 'GBP' });
        expect(store.account(id)!.companyId).toBeUndefined();
        expect(store.transactions(id)).toMatchObject([{ currency: 'GBP' }]);
      }
      // Recorded: it is yours to change again.
      expect((await request('PATCH', `/accounts/${ids[0]}`, { type: 'current' })).status).toBe(200);
    });
  });

  it('lets it be changed again when the import fails part way', async () => {
    const { store } = app.ctx;
    vi.spyOn(store, 'addTransactions').mockRejectedValueOnce(new Error('disk full'));
    await expect(recordTo(existing('bank'))).rejects.toThrow('disk full');
    expect((await request('PATCH', '/accounts/bank', { currency: 'USD' })).status).toBe(200);
  });
});
