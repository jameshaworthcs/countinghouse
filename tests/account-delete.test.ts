// Deleting an account that something of yours names (docs/DATA_FORMAT.md, accounts.json): refused, saying
// what to change first, so nothing is left naming an account that is not there. One left so by an older
// version or a hand edit does not stop the rest being saved. All data here is invented.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement as h, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';
import type { Account, Agreement, Company, Employment, Goal, Journal, Rule } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, name: string, extra: Partial<Account> = {}): Account => ({ id, name, type: 'savings', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const rainyDay = (counterpartyAccountId: string): Rule => ({ id: 'rule_0000000000000001', name: 'Rainy day', enabled: true, priority: 100, match: { field: 'description', op: 'contains', value: 'RAINY', caseSensitive: false }, set: { category: 'savings-transfer', counterpartyAccountId }, createdAt: stamp, updatedAt: stamp });
const job: Employment = { id: 'halden', employer: 'Halden Systems Ltd', aliases: [], payrollNumbers: [], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
const agreement: Agreement = { id: 'room', name: 'Example College room', counterparty: 'Example College', names: [], category: 'rent', accountId: 'spare', from: '2019-09-01', until: '2020-06-30', payments: [{ due: '2019-10-01', amount: 100 }], details: [], source: {}, createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
const studio: Company = { id: 'studio', name: 'Example Studio Ltd', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
const opening = (memo: string) => ({ date: '2026-01-31', memo, lines: [{ ledger: 'bank:studio-bank', amount: 20 }, { ledger: 'share-capital', amount: -20 }] });
const goal = (id: string, accountIds: string[]) => ({ id, name: `Goal ${id}`, targetAmount: 1000, accountIds });

let app: App;
let store: Store;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-account-delete-'));
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  app = await createApp(config, { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.setAccounts([acct('main', 'Main', { type: 'current' }), acct('saver', 'Easy saver'), acct('spare', 'Spare saver')]);
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});
const send = async (method: string, url: string, body?: unknown) => {
  const res = await app.app.request(`http://127.0.0.1/api${url}`, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as { error?: string } };
};
/** The accounts without one, as an older version left them: what names it still does. */
const lose = (id: string) => store.setAccounts(store.accounts.filter((a) => a.id !== id), 'test: gone');

it('saves each funding account once per goal in the order supplied', async () => {
  const car = goal('car', ['spare', 'saver', 'spare']);
  const expected = [{ ...car, accountIds: ['spare', 'saver'] }, goal('trip', ['saver'])];
  const saved = await send('PUT', '/goals', [car, goal('trip', ['saver', 'saver'])]);
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject(expected);
  expect(JSON.parse(await readFile(path.join(dir, 'data', 'goals.json'), 'utf8'))).toMatchObject({ goals: expected });
});

describe('deleting an account', () => {
  it('is refused while a goal names it, so goals can still be saved', async () => {
    expect((await send('PUT', '/goals', [goal('car', ['spare']), goal('trip', ['saver'])])).status).toBe(200);
    const refused = await send('DELETE', '/accounts/spare');
    expect(refused).toEqual({ status: 409, body: { error: 'Spare saver cannot be deleted while the goal "Goal car" names it: change that first.' } });
    expect(store.account('spare')).toBeDefined();
    expect((await send('PUT', '/goals', [goal('car', ['spare']), { ...goal('trip', ['saver']), targetAmount: 2000 }])).status).toBe(200);
    // Taken off the goal, it goes.
    expect((await send('PUT', '/goals', [goal('car', []), goal('trip', ['saver'])])).status).toBe(200);
    expect((await send('DELETE', '/accounts/spare')).status).toBe(200);
    expect(store.account('spare')).toBeUndefined();
  });

  it('is refused while a rule, money set aside or a later account names it, all said at once', async () => {
    await store.setRules([rainyDay('spare')]);
    await store.setAccounts(store.accounts.map((a) => (a.id === 'saver' ? { ...a, continues: { accountId: 'spare', from: '2026-03-01' } } : a)));
    expect((await send('DELETE', '/accounts/spare')).body.error).toBe('Spare saver cannot be deleted while the rule "Rainy day", Easy saver (continuation account) name it: change those first.');
    await store.setRules([]);
    expect((await send('PATCH', '/accounts/saver', { continues: null })).status).toBe(200);
    await store.setEarmarks({ everyday: ['main'], setAside: ['spare'], pots: [{ id: 'bills', name: 'Bills', start: '2026-01-01', opening: 0, rules: [], checks: [] }], decisions: {}, updatedAt: stamp });
    expect((await send('DELETE', '/accounts/spare')).body.error).toMatch(/while money set aside names it/);
    expect((await send('DELETE', '/earmarks')).status).toBe(200);
    expect((await send('DELETE', '/accounts/spare')).status).toBe(200);
  });
});

describe('deleting an account while something comes to name it', () => {
  it('never leaves a goal naming it, through the app', async () => {
    for (let i = 0; i < 5; i++) {
      const [gone, saved] = await Promise.all([send('DELETE', '/accounts/spare'), send('PUT', '/goals', [goal('car', ['spare'])])]);
      expect([gone.status === 200, saved.status === 200].filter(Boolean)).toHaveLength(1);
      expect(Boolean(store.account('spare'))).toBe(store.goals.some((g) => g.accountIds.includes('spare')));
      await store.setGoals([]);
      if (!store.account('spare')) await store.setAccounts([...store.accounts, acct('spare', 'Spare saver')]);
    }
  });

  it.each<[string, () => Promise<unknown>, () => boolean]>([
    ['a goal', () => store.setGoals([{ ...goal('car', ['spare']), createdAt: stamp, updatedAt: stamp }]), () => store.goals.some((g) => g.accountIds.includes('spare'))],
    ['a rule', () => store.setRules([rainyDay('spare')]), () => store.rules.some((r) => r.set.counterpartyAccountId === 'spare')],
    ['a job', () => store.upsertEmployment({ ...job, pensionAccountId: 'spare' }), () => store.employments.some((e) => e.pensionAccountId === 'spare')],
    ['an agreement', () => store.upsertAgreement(agreement), () => store.agreements.some((a) => a.accountId === 'spare')],
    ['money set aside', () => store.setEarmarks({ everyday: ['main'], setAside: ['spare'], pots: [{ id: 'bills', name: 'Bills', start: '2026-01-01', opening: 0, rules: [], checks: [] }], decisions: {}, updatedAt: stamp }), () => Boolean(store.earmarks?.setAside.includes('spare'))],
    ['a later account', () => store.upsertAccount({ ...store.account('saver')!, continues: { accountId: 'spare', from: '2026-03-01' } }), () => store.account('saver')!.continues?.accountId === 'spare'],
  ])('never leaves %s naming it: whichever is written first, the other is refused', async (_, naming, names) => {
    const remove = () => store.deleteAccount('spare');
    expect((await Promise.allSettled([remove(), naming()])).map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(names()).toBe(false);
    await store.setAccounts([...store.accounts, acct('spare', 'Spare saver')]);
    expect((await Promise.allSettled([naming(), remove()])).map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect([names(), Boolean(store.account('spare'))]).toEqual([true, true]);
  });
});

describe('deleting an account as something is recorded for it', () => {
  const what = { date: '2026-02-01', currency: 'GBP', source: {} };
  it.each<[string, () => Promise<unknown>, () => number]>([
    ['a balance', () => store.addBalances([{ id: 'bal_0000000000000001', accountId: 'spare', balance: 10, kind: 'manual', createdAt: stamp, ...what }], 'test: balance'), () => store.balances('spare').length],
    ['a payment', () => store.addTransactions([{ id: 'tx_0000000000000001', accountId: 'spare', amount: 10, description: 'EXAMPLE', ...what }], 'test: payment'), () => store.transactions('spare').length],
    ['holdings', () => store.addHoldings([{ id: 'hld_0000000000000001', accountId: 'spare', date: '2026-02-01', holdings: [], totalValue: 10, source: {}, createdAt: stamp }], 'test: holdings'), () => store.holdings('spare').length],
  ])('never leaves %s with no account', async (_, record, count) => {
    expect((await Promise.allSettled([store.deleteAccount('spare'), record()])).map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(count()).toBe(0);
    await store.setAccounts([...store.accounts, acct('spare', 'Spare saver')]);
    expect((await Promise.allSettled([record(), store.deleteAccount('spare')])).map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(count()).toBe(1);
  });
});

describe('an agreement that names an account', () => {
  it('lets go of it, even one long over, so the account can be deleted', async () => {
    await store.setAgreements([agreement]);
    expect((await send('DELETE', '/accounts/spare')).body.error).toBe('Spare saver cannot be deleted while the agreement "Example College room" names it: change that first.');
    expect((await send('PUT', '/agreements/room', { notes: 'Kept' })).status).toBe(200);
    expect(store.agreement('room')?.accountId).toBe('spare');
    expect((await send('PUT', '/agreements/room', { accountId: null })).status).toBe(200);
    // Only the link goes: what the document said stays.
    const { accountId: _gone, ...rest } = agreement;
    expect(store.agreement('room')).toEqual({ ...rest, notes: 'Kept', updatedAt: expect.any(String) as string });
    expect((await send('DELETE', '/accounts/spare')).status).toBe(200);
  });
});

describe('a job whose pension goes into an account', () => {
  it('keeps the account until the job lets go of it', async () => {
    await store.setEmployments([job]);
    expect((await send('PUT', '/employments/halden', { pensionAccountId: 'spare' })).status).toBe(200);
    expect(await send('DELETE', '/accounts/spare')).toEqual({ status: 409, body: { error: 'Spare saver cannot be deleted while the job at Halden Systems Ltd (its pension) names it: change that first.' } });
    expect((await send('PUT', '/employments/halden', { pensionAccountId: 'spare', notes: 'Changed' })).status).toBe(200);
    expect((await send('PUT', '/employments/halden', { pensionAccountId: null })).status).toBe(200);
    expect(store.employment('halden')).not.toHaveProperty('pensionAccountId');
    expect((await send('DELETE', '/accounts/spare')).status).toBe(200);
    expect(await send('PUT', '/employments/halden', { pensionAccountId: 'spare' })).toEqual({ status: 400, body: { error: 'The job at Halden Systems Ltd: there is no account "spare".' } });
  });

  it('can still be saved when the account went before this was checked', async () => {
    await store.setEmployments([{ ...job, pensionAccountId: 'spare' }]);
    await lose('spare');
    expect((await send('PUT', '/employments/halden', { pensionAccountId: 'spare', notes: 'Changed' })).status).toBe(200);
    expect((await send('PUT', '/employments/halden', { pensionAccountId: null })).status).toBe(200);
  });
});

describe('changing an account as it is deleted', () => {
  it.each(['changed first', 'deleted first'])('never brings it back: %s', async (order) => {
    for (let i = 0; i < 5; i++) {
      const change = () => send('PATCH', '/accounts/spare', { name: `Renamed ${i}` });
      const remove = () => send('DELETE', '/accounts/spare');
      const [a, b] = await Promise.all(order === 'changed first' ? [change(), remove()] : [remove(), change()]);
      const [changed, gone] = order === 'changed first' ? [a, b] : [b, a];
      expect(gone.status).toBe(200);
      expect([200, 404]).toContain(changed.status);
      expect(store.account('spare')).toBeUndefined();
      await store.setAccounts([...store.accounts, acct('spare', 'Spare saver')]);
    }
  });

  it('keeps both of two changes made at once', async () => {
    const both = await Promise.all([send('PATCH', '/accounts/spare', { name: 'Holiday saver' }), send('PATCH', '/accounts/spare', { notes: 'For the summer' })]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(store.account('spare')).toMatchObject({ name: 'Holiday saver', notes: 'For the summer' });
  });
});

describe('a company whose shares or director’s loan an account holds', () => {
  beforeEach(async () => {
    await store.setCompanies([{ ...studio, accountId: 'spare' }]);
  });

  it('keeps the account until the company lets go of it, and nothing else about it changes', async () => {
    expect(await send('DELETE', '/accounts/spare')).toEqual({ status: 409, body: { error: 'Spare saver cannot be deleted while Example Studio Ltd (your shares in it) names it: change that first.' } });
    expect((await send('PUT', '/companies/studio', { notes: 'Kept' })).status).toBe(200);
    expect(store.company('studio')?.accountId).toBe('spare');
    expect((await send('PUT', '/companies/studio', { accountId: null })).status).toBe(200);
    expect(store.company('studio')).toEqual({ ...studio, notes: 'Kept', updatedAt: expect.any(String) as string });
    // Linked again by mistake undone, then gone for good: it cannot be named after that.
    expect((await send('PUT', '/companies/studio', { accountId: 'spare' })).status).toBe(200);
    expect((await send('PUT', '/companies/studio', { accountId: null })).status).toBe(200);
    expect((await send('DELETE', '/accounts/spare')).status).toBe(200);
    expect(await send('PUT', '/companies/studio', { accountId: 'spare' })).toEqual({ status: 400, body: { error: 'Your shares in Example Studio Ltd: there is no account "spare".' } });
  });

  it('is never left naming one deleted as it is written', async () => {
    await store.setCompanies([studio]);
    const naming = () => store.upsertCompany({ ...studio, accountId: 'spare' });
    expect((await Promise.allSettled([store.deleteAccount('spare'), naming()])).map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    await store.setAccounts([...store.accounts, acct('spare', 'Spare saver')]);
    expect((await Promise.allSettled([naming(), store.deleteAccount('spare')])).map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect([store.company('studio')?.accountId, Boolean(store.account('spare'))]).toEqual(['spare', true]);
  });

  it('can still be saved when the account went before this was checked', async () => {
    await lose('spare');
    expect((await send('PUT', '/companies/studio', { notes: 'Changed' })).status).toBe(200);
    expect((await send('PUT', '/companies/studio', { accountId: null })).status).toBe(200);
  });

  it('lets go of its director’s loan account too', async () => {
    const added = (await send('POST', '/companies/studio/director-loan', {})).body as { account?: Account };
    const id = added.account!.id;
    expect((await send('DELETE', `/accounts/${id}`)).status).toBe(409);
    expect((await send('PUT', '/companies/studio', { directorLoanAccountId: null })).status).toBe(200);
    expect((await send('DELETE', `/accounts/${id}`)).status).toBe(200);
  });
});

describe('a company’s journal that names its account', () => {
  beforeEach(async () => {
    await store.setCompanies([studio]);
    await store.setAccounts([...store.accounts, acct('studio-bank', 'Studio bank', { type: 'current', companyId: 'studio', includeInNetWorth: false })]);
  });

  it('keeps the account, so the journal can still be edited, until it is taken away', async () => {
    const journal: Journal = { id: 'jnl_000000000001', companyId: 'studio', ...opening('Shares issued'), createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
    await store.putJournal(journal, 'test: journal');
    expect(await send('DELETE', '/accounts/studio-bank')).toEqual({ status: 409, body: { error: 'Studio bank cannot be deleted while the journal "Shares issued" of 2026-01-31 names it: change that first.' } });
    await store.putJournal({ ...journal, memo: 'Shares issued at the start' }, 'test: edited');
    // Nor can it become yours, which would refuse the journal's next change in the same way.
    await expect(store.setAccounts(store.allAccounts.map((a) => (a.id === 'studio-bank' ? { ...a, companyId: undefined } : a)))).rejects.toThrow(/cannot become yours again while the journal/);
    await store.deleteJournal(journal.id, 'test: gone');
    expect((await send('DELETE', '/accounts/studio-bank')).status).toBe(200);
  });

  it('is never left naming one deleted as it is written', async () => {
    const journal: Journal = { id: 'jnl_000000000001', companyId: 'studio', ...opening('Shares issued'), createdBy: 'owner', createdAt: stamp, updatedAt: stamp };
    const both = await Promise.allSettled([store.putJournal(journal, 'test: journal'), store.deleteAccount('studio-bank')]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(store.account('studio-bank')).toBeDefined();
  });

  it('says a few of many, not all', async () => {
    for (let i = 1; i <= 8; i++) await store.putJournal({ id: `jnl_00000000000${i}`, companyId: 'studio', ...opening(`Entry ${i}`), createdBy: 'owner', createdAt: stamp, updatedAt: stamp }, 'test: journal');
    expect((await send('DELETE', '/accounts/studio-bank')).body.error).toBe('Studio bank cannot be deleted while the journal "Entry 1" of 2026-01-31, the journal "Entry 2" of 2026-01-31, the journal "Entry 3" of 2026-01-31, the journal "Entry 4" of 2026-01-31, the journal "Entry 5" of 2026-01-31 and 3 more name it: change those first.');
  });
});

describe('what names an account, on its page', () => {
  it('lists the agreements, over or not, jobs and companies that name it, each with a way to let go', async () => {
    const file = '../src/web/components/AccountLinks';
    const { AccountLinksList } = (await import(/* @vite-ignore */ file)) as { AccountLinksList: ComponentType<{ accountId: string; agreements: Agreement[]; employments: Employment[]; companies: Company[]; busy: boolean; onUnlink: () => void }> };
    const html = (accountId: string) => renderToStaticMarkup(h(AccountLinksList, { accountId, agreements: [agreement], employments: [{ ...job, pensionAccountId: 'spare' }, { ...job, id: 'other', employer: 'Other Ltd' }], companies: [{ ...studio, accountId: 'spare' }, { ...studio, id: 'works', name: 'Example Works Ltd', directorLoanAccountId: 'loan' }], busy: false, onUnlink: () => undefined }));
    expect(html('spare')).toContain('Example College room');
    expect(html('spare')).toContain('Halden Systems Ltd');
    expect(html('spare')).not.toContain('Other Ltd');
    expect(html('spare')).toContain('Example Studio Ltd');
    expect(html('spare')).not.toContain('Example Works Ltd');
    expect(html('spare').match(/<button/g)).toHaveLength(3);
    expect(html('loan')).toContain('Example Works Ltd');
    expect(html('loan').match(/<button/g)).toHaveLength(1);
    expect(html('main')).toBe('');
  });
});

describe('a goal left naming an account that is gone', () => {
  it('does not stop goals being saved, but no goal may come to name one', async () => {
    await send('PUT', '/goals', [goal('car', ['spare', 'saver']), goal('trip', ['saver'])]);
    await lose('spare');
    expect((await send('PUT', '/goals', [goal('car', ['spare', 'saver']), { ...goal('trip', ['saver']), targetAmount: 2000 }])).status).toBe(200);
    expect(store.goals.map((g) => [g.id, g.targetAmount, g.accountIds])).toEqual([
      ['car', 1000, ['spare', 'saver']],
      ['trip', 2000, ['saver']],
    ]);
    const added = await send('PUT', '/goals', [goal('car', ['spare', 'saver']), goal('trip', ['saver', 'spare'])]);
    expect(added).toEqual({ status: 400, body: { error: 'Goal trip: there is no account "spare".' } });
    expect((await send('PUT', '/goals', [goal('car', ['saver']), goal('trip', ['saver'])])).status).toBe(200);
  });

  it('can be put right in the editor, which shows every account the goal names', async () => {
    const file = '../src/web/components/Goals';
    const { GoalAccounts } = (await import(/* @vite-ignore */ file)) as { GoalAccounts: ComponentType<{ accounts: Partial<Account>[]; named: Goal['accountIds']; onChange: () => void }> };
    const accounts = [acct('main', 'Main'), acct('old', 'Old saver', { status: 'closed' }), acct('older', 'Older saver', { status: 'closed' }), acct('owed', 'Example card', { type: 'credit_card' })];
    const words = (named: string[]) => renderToStaticMarkup(h(GoalAccounts, { accounts, named, onChange: () => undefined })).replace(/<[^>]+>/g, '|').split('|').filter(Boolean);
    expect(words(['main'])).toEqual(['Main']);
    expect(words(['old', 'gone'])).toEqual(['Main', 'Old saver (closed)', 'An account that is no longer here']);
  });
});
