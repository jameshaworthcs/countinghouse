// Proposed fixes (src/server/proposals.ts): an agent proposes with its token, the owner applies or
// dismisses; every proposal is checked against the data when it is made, shown and applied. All data
// here is invented.

import { execFileSync } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProposalCheckResponse, ProposalDecision, ProposalListResponse, ProposalView } from '../src/shared/api';
import type { Account, Company, ProposalInput, Transaction } from '../src/shared/schema';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { GitCommitter } from '../src/server/git';
import { termsId, transactionId, transferGroupId } from '../src/server/ids';
import { ProposalService } from '../src/server/proposals';
import { Store, type ChangeEvent } from '../src/server/store';

const CSRF = { 'x-finance-csrf': '1', 'content-type': 'application/json' };
const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const tx = (accountId: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({
  id: transactionId(accountId, date, amount, description, 0),
  accountId,
  date,
  amount,
  currency: 'GBP',
  description,
  source: {},
  createdAt: stamp,
  ...extra,
});

// October: £1,000 from the bank to the saver, £1,000 from the easy-access account to the bank, and a
// £1,000 card payment to a platform. The saver's £1,000 was linked to the platform payment: wrong.
const toSaver = tx('bank', '2026-03-03', -1000, 'BILL PAYMENT TO A N OTHER REFERENCE SAVING');
const platform = tx('bank', '2026-03-03', -1000, 'EXAMPLE PLATFORM (VIA APPLE PAY)');
const saverIn = tx('saver', '2026-03-02', 1000, 'From A N OTHER - SAVING');
const easyOut = tx('easy', '2026-03-02', -1000, 'To 12-34-56 00012345678');
const bankIn = tx('bank', '2026-03-02', 1000, 'FASTER PAYMENTS RECEIPT FROM EXAMPLE BANK');
const wrongLink = transferGroupId(platform.id, saverIn.id);
// A deposit of £400 and £10,100.50, and the letter that confirmed it as one £10,500.50.
const letter = tx('fixed', '2024-02-01', 10500.5, 'Confirmation of deposit to your savings account');
const part1 = tx('fixed', '2024-02-02', 400, 'Faster Payment Posted: 01/02/2024');
const part2 = tx('fixed', '2024-02-02', 10100.5, 'Faster Payment');
const accounts = [acct('bank', 'current'), acct('saver', 'savings'), acct('easy', 'savings'), acct('fixed', 'savings', { openedOn: '2024-02-01', status: 'closed', closedOn: '2026-02-03' })];
const transactions = [
  toSaver,
  { ...platform, category: 'savings-transfer', categorisedBy: 'transfer' as const, transferGroup: wrongLink, counterpartyAccountId: 'saver' },
  { ...saverIn, category: 'savings-transfer', categorisedBy: 'transfer' as const, transferGroup: wrongLink, counterpartyAccountId: 'bank' },
  { ...easyOut, category: 'transfer', categorisedBy: 'transfer' as const },
  bankIn,
  letter,
  part1,
  part2,
];

let app: App;
let dir: string;
let agent: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-proposals-'));
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  app = await createApp(config, { version: 'test', env: {}, inbox: false });
  const { store } = app.ctx;
  await store.setAccounts(accounts);
  await store.addTransactions(transactions, 'test');
  agent = `Bearer ${(await app.ctx.tokens.create({ name: 'Test agent', scopes: ['records'], days: 1 })).token}`;
});
afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const req = (p: string, init: RequestInit = {}) => app.app.request(`http://localhost${p}`, { ...init, headers: { host: 'localhost', ...(init.headers ?? {}) } });
const propose = (body: unknown, authorization = agent) => req('/api/proposals', { method: 'POST', headers: { ...CSRF, authorization }, body: JSON.stringify(body) });
const owner = (p: string, body: unknown = {}) => req(p, { method: 'POST', headers: CSRF, body: JSON.stringify(body) });
const relink: ProposalInput = {
  title: 'Re-link the October transfers',
  summary: 'The saver’s £1,000 came from the bank’s SAVING payment, not the platform card payment.',
  provenance: { model: 'test-model' },
  changes: [
    { key: 'unlink', kind: 'unlink_transfer', transaction: saverIn.id, why: 'The card payment names a platform, not the saver.' },
    { key: 'saver', kind: 'link_transfer', from: toSaver.id, to: saverIn.id, why: 'Both name the owner and SAVING; the same £1,000 a day apart.' },
    { key: 'easy', kind: 'link_transfer', from: easyOut.id, to: bankIn.id, why: 'The easy-access row names the bank’s account number.' },
  ],
};

describe('an agent proposes, the owner decides', () => {
  it('shows the rows each change is about, and applies what the owner keeps', async () => {
    const res = await propose(relink);
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.proposal).toMatchObject({ status: 'pending', provenance: { setBy: 'agent', model: 'test-model', session: 'Test agent' } });
    expect(view).toMatchObject({ ready: 3, problems: 0 });
    // How each link leaves its rows.
    expect(view.changes.find((c) => c.change.key === 'easy')!.after).toEqual({ [easyOut.id]: { category: 'transfer', transferWith: 'bank' }, [bankIn.id]: { category: 'savings-transfer', transferWith: 'easy' } });
    // The unlinked row's partner is shown in full, with where each row came from.
    expect(view.rows[saverIn.id]!.partner?.id).toBe(platform.id);
    expect(view.rows[platform.id]).toMatchObject({ accountId: 'bank', amount: -1000 });
    expect(view.accounts.saver!.name).toBe('saver');

    const list = (await (await req('/api/proposals')).json()) as ProposalListResponse;
    expect(list.pending.map((v) => v.proposal.id)).toEqual([view.proposal.id]);

    // Left out, the unlink leaves the saver's row linked, so its new link no longer fits.
    const check = (await (await owner(`/api/proposals/${view.proposal.id}/check`, { leaveOut: ['unlink'] })).json()) as ProposalCheckResponse;
    expect(check.changes.find((c) => c.key === 'saver')!.problem).toMatch(/is linked with .*: include change 1, which undoes that link/);
    expect(check).toMatchObject({ ready: 1, problems: 1 });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`, { leaveOut: ['unlink'] })).status).toBe(409);

    // A token can neither apply nor dismiss.
    for (const action of ['apply', 'dismiss']) expect((await req(`/api/proposals/${view.proposal.id}/${action}`, { method: 'POST', headers: { ...CSRF, authorization: agent }, body: '{}' })).status).toBe(403);

    const applied = await owner(`/api/proposals/${view.proposal.id}/apply`, { leaveOut: ['easy'] });
    expect(applied.status).toBe(200);
    const { store } = app.ctx;
    const s = store.transaction(saverIn.id)!;
    const p = store.transaction(platform.id)!;
    expect(s.transferGroup).toBe(transferGroupId(toSaver.id, saverIn.id));
    expect(store.transaction(toSaver.id)).toMatchObject({ transferGroup: s.transferGroup, counterpartyAccountId: 'saver', category: 'savings-transfer', categorisedBy: 'transfer' });
    expect(p.transferGroup).toBeUndefined();
    expect(p.counterpartyAccountId).toBeUndefined();
    // Left out: untouched.
    expect(store.transaction(easyOut.id)!.transferGroup).toBeUndefined();

    // Kept in the data, with what it changed as it was before.
    const kept = (await (await req(`/api/proposals/${view.proposal.id}`)).json()) as ProposalView;
    expect(kept.proposal).toMatchObject({ status: 'applied', applied: ['unlink', 'saver'] });
    const file = JSON.parse(await readFile(path.join(dir, 'data', store.proposals[0]!.path), 'utf8')) as { before: { transactions: Transaction[] } };
    expect(file.before.transactions.find((x) => x.id === platform.id)!.transferGroup).toBe(wrongLink);
    // The page shows the rows as they were: the saver's row still with its old partner.
    expect(kept.rows[saverIn.id]!.partner?.id).toBe(platform.id);
    expect(((await (await req('/api/proposals')).json()) as ProposalListResponse).pending).toEqual([]);
  });

  it('removes a duplicate whose rows add up to it, and sets an account’s dates', async () => {
    const res = await propose({
      title: 'The fixed-rate account',
      summary: 'A letter restated the deposit; the account’s money moved on 2 Feb 2026.',
      changes: [
        { kind: 'remove_duplicate', transaction: letter.id, sameAs: [part1.id, part2.id], why: 'The letter confirms the two Faster Payments as one deposit.' },
        { kind: 'set_account_dates', account: 'fixed', closedOn: '2026-02-01', why: 'It matured on 2 Feb 2026, when its money moved.' },
      ],
    });
    expect(res.status).toBe(201);
    const { proposal } = (await res.json()) as ProposalView;
    expect(proposal.changes.map((c) => c.key)).toEqual(['c1', 'c2']);
    expect((await owner(`/api/proposals/${proposal.id}/apply`)).status).toBe(200);
    const { store } = app.ctx;
    expect(store.transaction(letter.id)).toBeUndefined();
    expect(store.transaction(part1.id)).toBeDefined();
    expect(store.account('fixed')).toMatchObject({ status: 'closed', closedOn: '2026-02-01', openedOn: '2024-02-01' });
  });

  it('removes a row read with the wrong sign that another document records the right way round', async () => {
    const { store } = app.ctx;
    await store.setAccounts([...accounts, acct('card', 'credit_card')]);
    // An export read a £12.34 payment to the card as money out, and the statement recorded it as money in.
    const misread = tx('card', '2026-05-06', -12.34, 'DIRECT DEBIT PAYMENT - TH', { category: 'credit-card-payment', categorisedBy: 'user', source: { importId: 'imp_export', documentId: 'doc_export' } });
    const statement = tx('card', '2026-05-06', 12.34, 'DIRECT DEBIT PAYMENT - THANK YOU', { category: 'credit-card-payment', source: { importId: 'imp_statement', documentId: 'doc_statement' } });
    const sameDoc = tx('card', '2026-05-07', 12.34, 'PAYMENT RECEIVED', { source: { importId: 'imp_export', documentId: 'doc_export' } });
    const typed = tx('card', '2026-05-08', -12.34, 'Typed in by hand');
    await store.addTransactions([misread, statement, sameDoc, typed], 'test: a card payment read both ways round');
    const one = (change: Record<string, unknown>) => propose({ title: 'The card payment', summary: 'A test.', changes: [{ kind: 'remove_wrong_sign', why: 'A test.', ...change }] });
    const problem = async (change: Record<string, unknown>) => ((await (await one(change)).json()) as { problems: { problem: string }[] }).problems[0]!.problem;

    expect(await problem({ transaction: misread.id, recordedAs: [sameDoc.id] })).toMatch(/same document/);
    expect(await problem({ transaction: misread.id, recordedAs: [toSaver.id] })).toMatch(/another account/);
    expect(await problem({ transaction: typed.id, recordedAs: [statement.id] })).toMatch(/not read from a document/);
    await store.updateTransactions([{ id: statement.id, patch: { amount: 12.43 } }], 'test: a different amount');
    expect(await problem({ transaction: misread.id, recordedAs: [statement.id] })).toMatch(/add up to £12.43, not £12.34/);
    await store.updateTransactions([{ id: statement.id, patch: { amount: 12.34 } }, { id: misread.id, patch: { notes: 'checked' } }], 'test: a note on it');
    expect(await problem({ transaction: misread.id, recordedAs: [statement.id] })).toMatch(/something of yours on it/);
    await store.updateTransactions([{ id: misread.id, patch: { notes: undefined } }], 'test: no note');

    // The category the owner gave the misread row does not stop it: the statement's row keeps its own.
    const res = await one({ transaction: misread.id, recordedAs: [statement.id] });
    expect(res.status).toBe(201);
    const { proposal } = (await res.json()) as ProposalView;
    expect((await owner(`/api/proposals/${proposal.id}/apply`)).status).toBe(200);
    expect(store.transaction(misread.id)).toBeUndefined();
    expect(store.transaction(statement.id)).toMatchObject({ amount: 12.34, category: 'credit-card-payment' });
  });

  it('removes a move inside an account when the balances either side add up only without it', async () => {
    const { store } = app.ctx;
    await store.setAccounts([...accounts, acct('spaces', 'current')]);
    const screen = { importId: 'imp_screen', documentId: 'doc_screen' };
    const payer = tx('spaces', '2026-06-03', 4, 'Example Payer', { source: screen });
    const holiday = tx('spaces', '2026-06-03', 1, 'Holiday', { source: screen, category: 'savings-transfer', categorisedBy: 'ai' });
    const shop = tx('spaces', '2026-06-04', -6, 'Example Shop', { source: screen });
    const late = tx('spaces', '2026-07-02', 2, 'Holiday', { source: screen });
    // The same £1 spent from the bank that day, linked to the Space move: wrong.
    const exchange = tx('bank', '2026-06-03', -1, 'EXAMPLE EXCHANGE LTD');
    const group = transferGroupId(exchange.id, holiday.id);
    await store.addTransactions([payer, { ...holiday, transferGroup: group, counterpartyAccountId: 'bank' }, shop, late, { ...exchange, transferGroup: group, counterpartyAccountId: 'spaces' }], 'test: a Space move');
    const snap = (id: string, date: string, balance: number, kind: 'statement' | 'manual') => ({ id, accountId: 'spaces', date, balance, currency: 'GBP', kind, source: {}, createdAt: stamp });
    await store.addBalances([snap('bal_00000000000000c1', '2026-05-31', 2, 'statement'), snap('bal_00000000000000c2', '2026-06-30', 0, 'manual')], 'test');
    const move = (transaction: string, key = 'move') => ({ key, kind: 'remove_internal_move', transaction, why: 'A move to the Holiday Space.' });
    const problem = async (changes: Record<string, unknown>[]) => ((await (await propose({ title: 'Space moves', summary: 'A test.', changes })).json()) as { problems: { problem: string }[] }).problems[0]!.problem;

    expect(await problem([move(holiday.id)])).toMatch(/is linked with .*: undo that link first/);
    // Taking away a real payment leaves the balances short.
    expect(await problem([move(payer.id)])).toMatch(/still do not add up: £2.00 on 31 May 2026 to £0.00 on 30 Jun 2026 leaves £3.00 unexplained/);
    expect(await problem([move(late.id)])).toMatch(/no statement or balance of yours on each side/);

    const res = await propose({ title: 'Space moves', summary: 'A test.', changes: [{ key: 'unlink', kind: 'unlink_transfer', transaction: holiday.id, why: 'The exchange is not the Space.' }, move(holiday.id)] });
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.changes.find((c) => c.change.key === 'move')!.between).toEqual({ from: { date: '2026-05-31', balance: 2 }, to: { date: '2026-06-30', balance: 0 } });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(store.transaction(holiday.id)).toBeUndefined();
    expect(store.transaction(exchange.id)!.transferGroup).toBeUndefined();
  });

  it('a balance read into the wrong account moves to the one whose balances it adds up with', async () => {
    const { store } = app.ctx;
    // The fixed account matured into an easy-access one on 4 Feb 2026, the day after it closed. The
    // maturity letter's balance (the new account's first) was read into the fixed account.
    await store.setAccounts([...store.accounts, acct('access', 'savings', { openedOn: '2026-02-04' })]);
    await store.addTransactions(
      [tx('access', '2026-02-04', 120, 'Interest Added', { balanceAfter: 10620.5 }), tx('access', '2026-03-05', -10000, 'To 12-34-56 00012345678', { balanceAfter: 620.5 })],
      'test: the easy-access account',
    );
    const snap = (id: string, accountId: string, balance: number, kind: 'statement' | 'manual' = 'statement') => ({ id, accountId, date: '2026-02-04', balance, currency: 'GBP', kind, source: kind === 'manual' ? {} : { importId: 'imp_20260301_090000_0001' }, createdAt: stamp });
    await store.addBalances([snap('bal_00000000000000d1', 'fixed', 10620.5), snap('bal_00000000000000d2', 'fixed', 9999), snap('bal_00000000000000d3', 'fixed', 10620.5, 'manual')], 'test: balances');
    // The letter's rate, read with its balance into the fixed account.
    const letter = { importId: 'imp_20260301_090000_0001' };
    await store.upsertRecords('terms', [{ id: termsId('fixed', '2026-02-04', letter), accountId: 'fixed', asOf: '2026-02-04', rates: [{ applies: 'interest', rate: 2.1, basis: 'AER' }], source: letter, createdAt: stamp }], 'test: terms');
    const move = (balance: string, to = 'access') => ({ kind: 'move_balance', balance, to, why: 'The maturity letter names the easy-access account.' });
    const problem = async (change: Record<string, unknown>) => ((await (await propose({ title: 'A balance', summary: 'A test.', changes: [change] })).json()) as { problems: { problem: string }[] }).problems[0]!.problem;

    expect(await problem(move('bal_00000000000000d1', 'saver'))).toMatch(/saver has no statement, running or own balance either side of 4 Feb 2026/);
    expect(await problem(move('bal_00000000000000d2'))).toMatch(/In access it does not add up with £620.50 on 5 Mar 2026: £621.50 is unexplained/);
    expect(await problem(move('bal_00000000000000d3'))).toMatch(/You gave this balance yourself/);
    expect(await problem(move('bal_00000000000000d1', 'fixed'))).toMatch(/already says this/);

    const res = await propose({ title: 'The maturity balance', summary: 'A test.', changes: [move('bal_00000000000000d1')] });
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.balances.bal_00000000000000d1).toMatchObject({ accountId: 'fixed', balance: 10620.5, interestRate: 2.1, source: { importId: 'imp_20260301_090000_0001' } });
    expect(view.accounts.access).toBeDefined();
    expect(view.changes[0]!.moved).toEqual({ misfit: 'fixed closed on 3 Feb 2026, before it.', beside: [{ date: '2026-03-05', balance: 620.5 }] });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(store.balances('access').map((b) => b.id)).toEqual(['bal_00000000000000d1']);
    expect(store.balances('access')[0]).toMatchObject({ balance: 10620.5, kind: 'statement' });
    // Its rate went with it.
    expect(store.terms('fixed')).toEqual([]);
    expect(store.terms('access')).toMatchObject([{ id: termsId('access', '2026-02-04', letter), asOf: '2026-02-04', rates: [{ applies: 'interest', rate: 2.1 }] }]);
    expect(store.balances('fixed').map((b) => b.id).sort()).toEqual(['bal_00000000000000d2', 'bal_00000000000000d3']);
    // Kept with the balance as it was, and shown from that once decided.
    const file = JSON.parse(await readFile(path.join(dir, 'data', store.proposals[0]!.path), 'utf8')) as { before: { balances: { accountId: string }[]; terms: { accountId: string }[] } };
    expect(file.before.balances).toEqual([expect.objectContaining({ id: 'bal_00000000000000d1', accountId: 'fixed' })]);
    expect(file.before.terms).toEqual([expect.objectContaining({ accountId: 'fixed' })]);
    const decided = (await (await req(`/api/proposals/${view.proposal.id}`)).json()) as ProposalView;
    expect(decided.balances.bal_00000000000000d1!.accountId).toBe('fixed');
  });

  it('every terms record its document gave a moved balance’s account goes with it, beside what the other account has', async () => {
    const { store } = app.ctx;
    await store.setAccounts([...store.accounts, acct('access', 'savings', { openedOn: '2026-02-04' })]);
    await store.addTransactions([tx('access', '2026-02-04', 120, 'Interest Added', { balanceAfter: 10620.5 }), tx('access', '2026-03-05', -10000, 'Withdrawal', { balanceAfter: 620.5 })], 'test: the easy-access account');
    const letter = { importId: 'imp_20260301_090000_0001' };
    const day = '2026-02-04';
    // Two readings of its balance, moved together, and a limit and a rate from the one letter and day.
    const ids = ['bal_00000000000000f1', 'bal_00000000000000f2'];
    await store.addBalances(ids.map((id) => ({ id, accountId: 'fixed', date: day, balance: 10620.5, currency: 'GBP', kind: 'statement' as const, source: letter, createdAt: stamp })), 'test: balances');
    const record = (accountId: string, id: string, says: { limit?: number; rate?: number }) => ({ id, accountId, asOf: day, rates: says.rate === undefined ? [] : [{ applies: 'interest' as const, rate: says.rate, basis: 'AER' as const }], ...(says.limit !== undefined ? { limit: says.limit } : {}), source: letter, createdAt: stamp });
    const there = record('access', termsId('access', day, letter), { limit: 900 });
    await store.upsertRecords('terms', [record('fixed', termsId('fixed', day, letter), { limit: 500 }), record('fixed', 'trm_00000000000000f1', { rate: 2.1 }), record('fixed', 'trm_00000000000000f2', { limit: 900 }), there], 'test: terms');

    const res = await propose({ title: 'The maturity balance', summary: 'A test.', changes: ids.map((balance, i) => ({ key: `move-${i}`, kind: 'move_balance', balance, to: 'access', why: 'The maturity letter names the easy-access account.' })) });
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    // The rate shown with the balance is the reading's, whichever record has it.
    expect.soft(view.balances[ids[0]!]).toMatchObject({ interestRate: 2.1 });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(store.terms('fixed')).toEqual([]);
    const moved = store.terms('access');
    // Each once: the £900 that both accounts had is one record, as it was.
    expect(moved.map((t) => [t.limit ?? null, t.rates.map((r) => r.rate)])).toEqual([[900, []], [500, []], [null, [2.1]]]);
    expect(moved[0]).toEqual(there);
    expect(new Set(moved.map((t) => t.id)).size).toBe(3);
  });

  it('a balance that fits where it is is not moved', async () => {
    const { store } = app.ctx;
    await store.setAccounts([...store.accounts, acct('access', 'savings')]);
    await store.addTransactions([tx('access', '2026-03-05', -100, 'To 12-34-56 00012345678', { balanceAfter: 400 })], 'test');
    // The fixed account's statement balance after its deposit, which its rows add up to.
    await store.addBalances([{ id: 'bal_00000000000000e1', accountId: 'fixed', date: '2024-02-02', balance: 21001, currency: 'GBP', kind: 'statement', source: { importId: 'imp_20260301_090000_0002' }, createdAt: stamp }], 'test');
    const res = await propose({ title: 'A balance', summary: 'A test.', changes: [{ kind: 'move_balance', balance: 'bal_00000000000000e1', to: 'access', why: 'A guess.' }] });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { problems: { problem: string }[] }).problems[0]!.problem).toMatch(/Nothing shows it is not fixed’s/);
  });

  it('a row that stops being a transfer stops naming your account, and its payee is worked out again', async () => {
    const { store } = app.ctx;
    const cash = tx('bank', '2026-03-10', -50, 'Cash withdrawal, Example Bank, Faro', { payee: 'saver', category: 'savings-transfer', categorisedBy: 'transfer', counterpartyAccountId: 'saver' });
    const named = tx('bank', '2026-03-11', -20, 'To saver', { payee: 'My name for it', payeeSetBy: 'user', category: 'savings-transfer', categorisedBy: 'transfer', counterpartyAccountId: 'saver' });
    // Named after your account, without saying which.
    const loose = tx('bank', '2026-03-12', -30, 'Cash withdrawal, Example Bank, Faro', { payee: 'easy', category: 'transfer', categorisedBy: 'transfer' });
    await store.addTransactions([cash, named, loose], 'test: rows taken for transfers');
    const res = await propose({
      title: 'Cash, not transfers',
      summary: 'A test.',
      changes: [
        { kind: 'set_category', transaction: cash.id, category: 'cash-withdrawal', why: 'Cash from a machine.' },
        { kind: 'set_category', transaction: named.id, category: 'gifts', why: 'A present.' },
        { kind: 'set_category', transaction: loose.id, category: 'cash-withdrawal', why: 'Cash from a machine.' },
      ],
    });
    expect(res.status).toBe(201);
    const { proposal } = (await res.json()) as ProposalView;
    expect((await owner(`/api/proposals/${proposal.id}/apply`)).status).toBe(200);
    const after = store.transaction(cash.id)!;
    expect(after).toMatchObject({ category: 'cash-withdrawal', categorisedBy: 'user' });
    expect(after.counterpartyAccountId).toBeUndefined();
    expect(after.payee).not.toBe('saver');
    // A payee you set stays.
    expect(store.transaction(named.id)).toMatchObject({ category: 'gifts', payee: 'My name for it' });
    expect(store.transaction(named.id)!.counterpartyAccountId).toBeUndefined();
    expect(store.transaction(loose.id)!.payee).not.toBe('easy');
  });

  it('notes what a payment was for, and never replaces a note of yours', async () => {
    const res = await propose({
      title: 'What the deposit paid for',
      summary: 'The confirmation letter names the account and the term.',
      changes: [
        { key: 'cat', kind: 'set_category', transaction: part1.id, category: 'rent', why: 'The first instalment for the room, from the offer letter.' },
        { key: 'note', kind: 'set_note', transaction: part1.id, note: 'Room 4, Example Court: instalment 1 of 3, 13 Sep 2025 to 20 Jun 2026', why: 'The amount and due date are the offer letter’s first instalment.' },
      ],
    });
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view).toMatchObject({ ready: 2, problems: 0 });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(app.ctx.store.transaction(part1.id)).toMatchObject({ category: 'rent', categorisedBy: 'user', notes: 'Room 4, Example Court: instalment 1 of 3, 13 Sep 2025 to 20 Jun 2026' });
    // A note there already (yours, or one you applied) is left to you.
    const again = await propose({ title: 'Another note', summary: 'A test.', changes: [{ kind: 'set_note', transaction: part1.id, note: 'Something else', why: 'A test.' }] });
    expect(again.status).toBe(422);
    expect(((await again.json()) as { problems: { problem: string }[] }).problems[0]!.problem).toMatch(/has a note already/);
  });

  it('dismissed, it is kept with the reason, and the same proposal is refused after', async () => {
    const { proposal } = (await (await propose(relink)).json()) as ProposalView;
    // The same again while it waits.
    expect((await propose(relink)).status).toBe(409);
    const res = await owner(`/api/proposals/${proposal.id}/dismiss`, { reason: 'That £1,000 was the platform.' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ProposalView).proposal).toMatchObject({ status: 'dismissed', dismissedReason: 'That £1,000 was the platform.' });
    expect(app.ctx.store.transaction(saverIn.id)!.transferGroup).toBe(wrongLink);
    const again = await propose(relink);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toMatch(/dismissed the same proposal .*That £1,000 was the platform/);
  });

  it('an agent withdraws its own proposal; the owner dismisses instead', async () => {
    const { proposal } = (await (await propose(relink)).json()) as ProposalView;
    expect((await req(`/api/proposals/${proposal.id}`, { method: 'DELETE', headers: CSRF })).status).toBe(405);
    expect((await req(`/api/proposals/${proposal.id}`, { method: 'DELETE', headers: { ...CSRF, authorization: agent } })).status).toBe(200);
    expect(app.ctx.proposals.pendingCount).toBe(0);
    expect(app.ctx.store.proposals).toEqual([]);
  });

  it('waits across restarts in the work area, not in the data', async () => {
    const { proposal } = (await (await propose(relink)).json()) as ProposalView;
    const fresh = ProposalService.forWorkDir(app.ctx.store, path.join(dir, 'work'));
    await fresh.init();
    expect(fresh.pendingCount).toBe(1);
    expect(app.ctx.store.proposals).toEqual([]);
    expect(JSON.parse(await readFile(path.join(dir, 'work', 'proposals', `${proposal.id}.json`), 'utf8'))).toMatchObject({ id: proposal.id, status: 'pending' });
  });
});

describe('a proposal must fit the data', () => {
  const one = (change: Record<string, unknown>) => propose({ title: 'One change', summary: 'A test.', changes: [{ why: 'A test.', ...change }] });
  const problem = async (change: Record<string, unknown>) => {
    const res = await one(change);
    expect(res.status).toBe(422);
    return ((await res.json()) as { problems: { problem: string }[] }).problems[0]!.problem;
  };

  it('refuses a change that does not', async () => {
    expect(await problem({ kind: 'link_transfer', from: toSaver.id, to: bankIn.id })).toMatch(/Both are in bank/);
    expect(await problem({ kind: 'link_transfer', from: bankIn.id, to: saverIn.id })).toMatch(/is money in/);
    expect(await problem({ kind: 'link_transfer', from: toSaver.id, to: saverIn.id })).toMatch(/is linked with .*: undo that link first/);
    expect(await problem({ kind: 'link_transfer', from: toSaver.id, to: 'tx_0000000000000000' })).toMatch(/no longer in your data/);
    expect(await problem({ kind: 'remove_duplicate', transaction: letter.id, sameAs: [part1.id] })).toMatch(/add up to £400.00, not £10,500.50/);
    expect(await problem({ kind: 'remove_duplicate', transaction: letter.id, sameAs: [toSaver.id] })).toMatch(/another account/);
    expect(await problem({ kind: 'set_account_dates', account: 'fixed', closedOn: '2020-01-01' })).toMatch(/close .* before it opened/);
    // An account carries on from another only after that one closed, and never from itself.
    expect(await problem({ kind: 'link_accounts', account: 'easy', continues: 'easy', from: '2026-02-04' })).toMatch(/cannot carry on from itself/);
    expect(await problem({ kind: 'link_accounts', account: 'easy', continues: 'fixed', from: '2026-02-01' })).toMatch(/was still open on/);
    expect(await problem({ kind: 'link_accounts', account: 'easy', continues: 'gone', from: '2026-02-04' })).toMatch(/no longer in your data/);
    expect(await problem({ kind: 'set_category', transaction: toSaver.id, category: 'no-such-category' })).toMatch(/no category/);
    expect(await problem({ kind: 'set_category', transaction: saverIn.id, category: 'groceries' })).toMatch(/transfer category, not/);
    // Yours wins: a category you set, or a copy with your note on it.
    await app.ctx.store.updateTransactions([{ id: toSaver.id, patch: { category: 'gifts', categorisedBy: 'user' } }, { id: letter.id, patch: { notes: 'the confirmation letter' } }], 'test');
    expect(await problem({ kind: 'set_category', transaction: toSaver.id, category: 'transfer' })).toMatch(/You set its category yourself/);
    expect(await problem({ kind: 'remove_duplicate', transaction: letter.id, sameAs: [part1.id, part2.id] })).toMatch(/something of yours on it/);
    // What the data says already is not a change.
    expect(await problem({ kind: 'set_account_dates', account: 'fixed', closedOn: '2026-02-03' })).toMatch(/already says this/);
  });

  describe('an account changed while a proposal on it is applied', () => {
    const closes = (account: string): ProposalInput => ({ title: 'Close it', summary: 'A test.', changes: [{ kind: 'link_transfer', from: easyOut.id, to: bankIn.id, why: 'The same £1,000.' }, { kind: 'set_account_dates', account, closedOn: '2026-02-01', why: 'It matured then.' }] });
    const made = async (account: string) => ((await (await propose(closes(account))).json()) as ProposalView).proposal.id;

    it('keeps the change, and leaves the proposal to be looked at again', async () => {
      const id = await made('fixed');
      const { store } = app.ctx;
      const [, res] = await Promise.all([store.updateAccount('fixed', (a) => ({ ...a, name: 'Renamed meanwhile' })), owner(`/api/proposals/${id}/apply`)]);
      expect(store.account('fixed')).toMatchObject({ name: 'Renamed meanwhile', closedOn: '2026-02-03' });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/Renamed meanwhile changed while this was being applied/);
      // Nothing else of it was done, and it can be applied to the account as it is now.
      expect(store.transaction(easyOut.id)!.transferGroup).toBeUndefined();
      expect((await owner(`/api/proposals/${id}/apply`)).status).toBe(200);
      expect(store.account('fixed')).toMatchObject({ name: 'Renamed meanwhile', closedOn: '2026-02-01' });
      expect(store.transaction(easyOut.id)!.transferGroup).toBeDefined();
    });

    it('keeps one made after its own', async () => {
      const id = await made('fixed');
      const { store } = app.ctx;
      const update = store.updateTransactions.bind(store);
      vi.spyOn(store, 'updateTransactions').mockImplementationOnce(async (...args) => {
        await store.updateAccount('fixed', (a) => ({ ...a, notes: 'Added meanwhile' }));
        return update(...args);
      });
      expect((await owner(`/api/proposals/${id}/apply`)).status).toBe(200);
      expect(store.account('fixed')).toMatchObject({ notes: 'Added meanwhile', closedOn: '2026-02-01' });
    });

    it('does not bring back one deleted', async () => {
      const { store } = app.ctx;
      await store.setAccounts([...store.accounts, acct('spare', 'savings', { openedOn: '2024-02-01' })]);
      const id = await made('spare');
      const [, res] = await Promise.all([store.deleteAccount('spare'), owner(`/api/proposals/${id}/apply`)]);
      expect(res.status).toBe(409);
      expect(store.account('spare')).toBeUndefined();
      expect(store.transaction(easyOut.id)!.transferGroup).toBeUndefined();
    });
  });

  describe('an account a proposal records to, made another kind of account meanwhile', () => {
    const letterOf = { importId: 'imp_00000000000000e1' };
    const PATCHES: [string, Record<string, unknown>][] = [
      ['currency', { currency: 'USD' }],
      ['type', { type: 'current' }],
      ['company', { companyId: 'example-studio', includeInNetWorth: false }],
    ];
    const patch = (id: string, body: object) => req(`/api/accounts/${id}`, { method: 'PATCH', headers: CSRF, body: JSON.stringify(body) });
    /** A balance read into the wrong account, moved to one the proposal does not itself change. */
    const start = async () => {
      const { store } = app.ctx;
      await store.setAccounts([...store.accounts, acct('access', 'savings', { openedOn: '2026-02-04' })]);
      await store.setCompanies([{ id: 'example-studio', name: 'EXAMPLE STUDIO LTD', createdAt: stamp, updatedAt: stamp } as Company]);
      await store.addTransactions([tx('access', '2026-02-04', 120, 'Interest Added', { balanceAfter: 10620.5 }), tx('access', '2026-03-05', -10000, 'To 12-34-56 00012345678', { balanceAfter: 620.5 })], 'test: rows');
      await store.addBalances([{ id: 'bal_00000000000000d1', accountId: 'fixed', date: '2026-02-04', balance: 10620.5, currency: 'GBP', kind: 'statement', source: letterOf, createdAt: stamp }], 'test: balance');
      const res = await propose({ title: 'Move it', summary: 'A test.', changes: [{ kind: 'move_balance', balance: 'bal_00000000000000d1', to: 'access', why: 'The letter names it.' }] });
      expect(res.status, await res.clone().text()).toBe(201);
      return { store, id: ((await res.json()) as ProposalView).proposal.id };
    };

    it.each(PATCHES)('stops when its %s changed before anything was written', async (_, body) => {
      const { store, id } = await start();
      // A populated account's currency can now differ only after an external edit.
      // Give the proposal that changed account when it checks under the write lock.
      const edit = (a: Account) => ({ ...a, ...body });
      if (body.currency) {
        const update = store.updateAccounts.bind(store);
        vi.spyOn(store, 'updateAccounts').mockImplementationOnce((change, message, opts) =>
          update((current) => change(current.map((a) => (a.id === 'access' ? edit(a) : a))), message, opts),
        );
      }
      const [, res] = await Promise.all([body.currency ? undefined : store.updateAccount('access', edit), owner(`/api/proposals/${id}/apply`)]);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/access changed while this was being applied/);
      expect(store.balances('access')).toEqual([]);
      expect(store.balances('fixed')).toHaveLength(1);
    });

    it.each(PATCHES)('refuses another %s until it is applied, and takes a new name', async (_, body) => {
      const { store, id } = await start();
      const move = store.moveBalances.bind(store);
      const answers: number[] = [];
      vi.spyOn(store, 'moveBalances').mockImplementationOnce(async (...args) => {
        for (const sent of [body, { name: 'Renamed meanwhile' }]) answers.push((await patch('access', sent)).status);
        return move(...args);
      });
      expect((await owner(`/api/proposals/${id}/apply`)).status).toBe(200);
      expect(answers).toEqual([409, 200]);
      expect(store.account('access')).toMatchObject({ name: 'Renamed meanwhile', type: 'savings', currency: 'GBP' });
      expect(store.balances('access')).toMatchObject([{ balance: 10620.5, currency: 'GBP' }]);
      // Applied: it can be changed again.
      expect((await patch('access', { type: 'current' })).status).toBe(200);
    });
  });

  describe('one of two accounts changed while a proposal on both is applied', () => {
    const FIRST = { closedOn: '2026-02-03' };
    const start = async () => {
      const { store } = app.ctx;
      await store.setAccounts([...store.accounts, acct('spare', 'savings', { openedOn: '2024-02-01' })]);
      const res = await propose({ title: 'Close both', summary: 'A test.', changes: ['fixed', 'spare'].map((account) => ({ kind: 'set_account_dates', account, closedOn: '2026-02-01', why: 'It matured then.' })) });
      return { store, id: ((await res.json()) as ProposalView).proposal.id };
    };

    it('writes neither when the second is edited, and both when applied again', async () => {
      const { store, id } = await start();
      const [, res] = await Promise.all([store.updateAccount('spare', (a) => ({ ...a, name: 'Renamed meanwhile' })), owner(`/api/proposals/${id}/apply`)]);
      expect(res.status).toBe(409);
      expect(store.account('fixed')).toMatchObject(FIRST);
      expect(store.account('spare')).toMatchObject({ name: 'Renamed meanwhile' });
      expect(store.account('spare')!.closedOn).toBeUndefined();
      expect((await owner(`/api/proposals/${id}/apply`)).status).toBe(200);
      expect(['fixed', 'spare'].map((a) => store.account(a)!.closedOn)).toEqual(['2026-02-01', '2026-02-01']);
    });

    it('writes neither when the second is deleted', async () => {
      const { store, id } = await start();
      const [, res] = await Promise.all([store.deleteAccount('spare'), owner(`/api/proposals/${id}/apply`)]);
      expect(res.status).toBe(409);
      expect(store.account('fixed')).toMatchObject(FIRST);
      expect(store.account('spare')).toBeUndefined();
    });
  });

  it('links an account to the one it carries on from', async () => {
    const link = { title: 'Easy access carries on from the fixed rate', summary: 'A test.', changes: [{ kind: 'link_accounts', account: 'easy', continues: 'fixed', from: '2026-02-04', why: 'The same number; the fixed rate matured into it.' }] };
    const dry = await propose({ ...link, dryRun: true });
    expect(dry.status).toBe(200);
    expect(((await dry.json()) as ProposalView).ready).toBe(1);
    const made = (await (await propose(link)).json()) as ProposalView;
    expect((await owner(`/api/proposals/${made.proposal.id}/apply`)).status).toBe(200);
    expect(app.ctx.store.account('easy')?.continues).toEqual({ accountId: 'fixed', from: '2026-02-04' });
  });

  it('checks without keeping it on a dry run, and only a token proposes', async () => {
    const res = await propose({ ...relink, dryRun: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ProposalView).ready).toBe(3);
    expect(app.ctx.proposals.pendingCount).toBe(0);
    expect((await req('/api/proposals', { method: 'POST', headers: CSRF, body: JSON.stringify(relink) })).status).toBe(403);
  });

  it('shows a change that stopped fitting after it was made, and applies the rest', async () => {
    const { proposal } = (await (await propose(relink)).json()) as ProposalView;
    // The owner deletes the bank's receipt meanwhile.
    await app.ctx.store.deleteTransactions([bankIn.id], 'test');
    const view = (await (await req(`/api/proposals/${proposal.id}`)).json()) as ProposalView;
    expect(view.changes.find((c) => c.change.key === 'easy')!.problem).toMatch(/no longer in your data/);
    expect(view.rows[bankIn.id]).toMatchObject({ missing: true });
    const refused = await owner(`/api/proposals/${proposal.id}/apply`);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { problems: { key: string }[] }).problems.map((p) => p.key)).toEqual(['easy']);
    expect((await owner(`/api/proposals/${proposal.id}/apply`, { leaveOut: ['easy'] })).status).toBe(200);
  });

  it('carries one pattern across many rows', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => tx('bank', `2025-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`, -(10 + i), `TO A N OTHER REFERENCE POT ${i}`));
    await app.ctx.store.addTransactions(rows, 'test');
    const res = await propose({ title: 'Payments to your own name', summary: 'A test.', changes: rows.map((t) => ({ kind: 'set_category', transaction: t.id, category: 'transfer', why: 'Paid to you by name.' })) });
    expect(res.status).toBe(201);
    const { proposal, ready } = (await res.json()) as ProposalView;
    expect(ready).toBe(120);
    expect((await owner(`/api/proposals/${proposal.id}/apply`, { leaveOut: ['c1'] })).status).toBe(200);
    expect(app.ctx.store.transaction(rows[1]!.id)).toMatchObject({ category: 'transfer', categorisedBy: 'user' });
    expect(app.ctx.store.transaction(rows[0]!.id)!.category).toBeUndefined();
  });

  it('a job proposes through the same service, as itself', async () => {
    const view = await app.ctx.proposals.create(
      { title: 'From a job', summary: 'A test.', changes: [{ kind: 'link_transfer', from: easyOut.id, to: bankIn.id, why: 'A test.' }] },
      { setBy: 'agent', model: 'test-model', promptVersion: 'check-data-1', jobId: 'job_0123456789ab' },
    );
    expect(view.proposal.provenance).toEqual({ setBy: 'agent', model: 'test-model', promptVersion: 'check-data-1', jobId: 'job_0123456789ab' });
    expect(app.ctx.proposals.pendingCount).toBe(1);
  });
});

describe('one your data comes to say all of closes as already done', () => {
  const linkEasy: ProposalInput = { title: 'Link the easy-access move', summary: 'A test.', changes: [{ kind: 'link_transfer', from: easyOut.id, to: bankIn.id, why: 'The easy-access row names the bank’s account number.' }] };
  // What an import does when it links the same two rows first.
  const importLinks = () => {
    const group = transferGroupId(easyOut.id, bankIn.id);
    return app.ctx.store.updateTransactions(
      [
        { id: easyOut.id, patch: { transferGroup: group, counterpartyAccountId: 'bank', category: 'transfer', categorisedBy: 'transfer' } },
        { id: bankIn.id, patch: { transferGroup: group, counterpartyAccountId: 'easy', category: 'savings-transfer', categorisedBy: 'transfer' } },
      ],
      'import: a statement',
    );
  };
  const unlinkEasy = () => app.ctx.store.updateTransactions([easyOut.id, bankIn.id].map((id) => ({ id, patch: { transferGroup: undefined, counterpartyAccountId: undefined } })), 'test');

  it('by itself once the data changes, and that is not a no', async () => {
    const { proposal } = (await (await propose(linkEasy)).json()) as ProposalView;
    await importLinks();
    // Meanwhile it shows as already done, with nothing to apply.
    const view = (await (await req(`/api/proposals/${proposal.id}`)).json()) as ProposalView;
    expect(view).toMatchObject({ alreadyDone: true, ready: 0, problems: 0 });
    await vi.waitFor(() => expect(app.ctx.proposals.pendingCount).toBe(0), { timeout: 5000 });
    const list = (await (await req('/api/proposals')).json()) as ProposalListResponse;
    expect(list.decided[0]).toMatchObject({ id: proposal.id, status: 'superseded', applied: 0 });
    const file = JSON.parse(await readFile(path.join(dir, 'data', app.ctx.store.proposals[0]!.path), 'utf8')) as Record<string, unknown>;
    expect(file).toMatchObject({ status: 'superseded' });
    expect(Object.keys(file)).not.toContain('dismissedReason');
    expect(Object.keys(file)).not.toContain('before');
    // Deciding it again says why not.
    const again = await owner(`/api/proposals/${proposal.id}/dismiss`);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toMatch(/closed already: your data came to say all of it/);
    // Were the link undone, an agent may propose it again: only a dismissal refuses that.
    await unlinkEasy();
    expect((await propose(linkEasy)).status).toBe(201);
  });

  it('when you close it, or apply it after an import got there first', async () => {
    const { proposal } = (await (await propose(linkEasy)).json()) as ProposalView;
    const early = await owner(`/api/proposals/${proposal.id}/close`);
    expect(early.status).toBe(409);
    expect(((await early.json()) as { error: string }).error).toMatch(/would still change your data/);
    expect((await req(`/api/proposals/${proposal.id}/close`, { method: 'POST', headers: { ...CSRF, authorization: agent }, body: '{}' })).status).toBe(403);
    await importLinks();
    const closed = await owner(`/api/proposals/${proposal.id}/close`);
    expect(closed.status).toBe(200);
    expect(((await closed.json()) as ProposalDecision).proposal.status).toBe('superseded');

    await unlinkEasy();
    const { proposal: second } = (await (await propose(linkEasy)).json()) as ProposalView;
    await importLinks();
    const applied = await owner(`/api/proposals/${second.id}/apply`);
    expect(applied.status).toBe(200);
    expect(((await applied.json()) as ProposalDecision).proposal.status).toBe('superseded');
    expect(app.ctx.store.proposals.filter((d) => d.status === 'superseded')).toHaveLength(2);
  });

  it('when applying another does all it asked, even by undoing and redoing a link', async () => {
    const { proposal: first } = (await (await propose(relink)).json()) as ProposalView;
    // The same moves in another order: another proposal, which the owner applies.
    const { proposal: second } = (await (await propose({ ...relink, title: 'The October moves, again', changes: [relink.changes[0]!, relink.changes[2]!, relink.changes[1]!] })).json()) as ProposalView;
    const res = await owner(`/api/proposals/${second.id}/apply`);
    expect(res.status).toBe(200);
    const decision = (await res.json()) as ProposalDecision;
    expect(decision.proposal).toMatchObject({ status: 'applied', applied: ['unlink', 'easy', 'saver'] });
    // The first would now undo the saver's new link and make it again: that changes nothing.
    expect(decision.alsoDone).toEqual([{ id: first.id, title: relink.title }]);
    expect(app.ctx.proposals.pendingCount).toBe(0);
  });

  it('is never proposed: changes that undo each other are refused', async () => {
    await importLinks();
    const res = await propose({ title: 'Undo and redo', summary: 'A test.', changes: [{ kind: 'unlink_transfer', transaction: easyOut.id, why: 'A test.' }, { kind: 'link_transfer', from: easyOut.id, to: bankIn.id, why: 'A test.' }] });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toMatch(/undo each other/);
  });
});

describe('each decision is a commit of its own', () => {
  it('the proposal applied, then another it finished', async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), 'finance-proposals-git-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      const store = await Store.open(path.join(repo, 'data'));
      const committer = await GitCommitter.create(path.join(repo, 'data'), () => true, 60_000);
      store.on('change', (e: ChangeEvent) => committer.queue(e));
      await store.setAccounts(accounts, 'test: accounts');
      await store.addTransactions(transactions, 'test: transactions');
      await committer.flush();
      const svc = ProposalService.forWorkDir(store, path.join(repo, 'work'), () => committer.flush());
      await svc.init();
      const made = { setBy: 'agent' as const, model: 'test-model' };
      await svc.create(relink, made);
      const again = await svc.create({ ...relink, title: 'The October moves, again', changes: [relink.changes[0]!, relink.changes[2]!, relink.changes[1]!] }, made);
      await svc.apply(again.proposal.id);
      expect(git('log', '--format=%s').trim().split('\n').slice(0, 2)).toEqual(['proposal: Re-link the October transfers (already done)', 'proposal: The October moves, again (3 changes applied)']);
      expect(git('status', '--porcelain', '--', 'data')).toBe('');
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('rules, categories and guesses', () => {
  const problems = async (changes: unknown[]) => {
    const res = await propose({ title: 'A test', summary: 'A test.', changes, dryRun: true });
    return res.status === 200 ? [] : ((await res.json()) as { problems: { problem: string }[] }).problems.map((p) => p.problem);
  };

  it('makes a rule: it categorises what it catches now and the next ones, and leaves yours', async () => {
    const { store } = app.ctx;
    // The bank pads its descriptions; the rule's words are the payee's, singly spaced.
    const a = tx('bank', '2026-03-01', -4.5, 'EXAMPLE CAFE         YORK');
    const b = tx('bank', '2026-03-08', -4.5, 'EXAMPLE CAFE         YORK', { category: 'eating-out', categorisedBy: 'ai' });
    const mine = tx('bank', '2026-03-15', -4.5, 'EXAMPLE CAFE         YORK', { category: 'groceries', categorisedBy: 'user' });
    await store.addTransactions([a, b, mine], 'test');
    const rule = { key: 'cafe', kind: 'add_rule', why: 'Coffee most weeks.', rule: { match: { field: 'description', op: 'contains', value: 'Example Cafe York', caseSensitive: false, direction: 'out' }, category: 'coffee' } };
    const res = await propose({ title: 'A rule for the café', summary: 'Coffee most weeks.', changes: [rule] });
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.changes[0]!.rule).toMatchObject({ count: 2, amount: -9, settles: 0, yours: 1 });
    expect(view.changes[0]!.rule!.examples.map((e) => [e.id, e.category])).toEqual([
      [b.id, 'eating-out'],
      [a.id, undefined],
    ]);
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    const made = store.rules.find((r) => r.match.value === 'Example Cafe York')!;
    expect(made).toMatchObject({ enabled: true, priority: 100, set: { category: 'coffee' } });
    expect(made.name).toMatch(/^Example Cafe York → /);
    expect(store.transaction(a.id)).toMatchObject({ category: 'coffee', categorisedBy: 'rule', ruleId: made.id });
    expect(store.transaction(b.id)).toMatchObject({ category: 'coffee', categorisedBy: 'rule', ruleId: made.id });
    // Yours stays as you set it.
    expect(store.transaction(mine.id)).toMatchObject({ category: 'groceries', categorisedBy: 'user' });
    // The same rule again is so already; the same words for another category: yours wins.
    expect(await problems([rule])).toEqual([expect.stringMatching(/already says this/)]);
    expect(await problems([{ ...rule, rule: { ...rule.rule, category: 'eating-out' } }])).toEqual([expect.stringMatching(/catches the same payments and puts them in/)]);
    expect(await problems([{ ...rule, rule: { ...rule.rule, category: 'no-such-category' } }])).toEqual([expect.stringMatching(/no category/)]);
  });

  it('a rule after a category in the same proposal leaves that row to it', async () => {
    const { store } = app.ctx;
    const a = tx('bank', '2026-04-01', -12, 'EXAMPLE BOOKS LTD');
    const b = tx('bank', '2026-04-09', -8, 'EXAMPLE BOOKS LTD');
    await store.addTransactions([a, b], 'test');
    const view = (await (
      await propose({
        title: 'Books',
        summary: 'Books, and one present.',
        changes: [
          { key: 'present', kind: 'set_category', why: 'A present.', transaction: a.id, category: 'gifts' },
          { key: 'books', kind: 'add_rule', why: 'Books.', rule: { match: { value: 'EXAMPLE BOOKS' }, category: 'books' } },
        ],
      })
    ).json()) as ProposalView;
    expect(view.changes[1]!.rule).toMatchObject({ count: 1, yours: 1 });
    // A guess in the rule's category already is settled: the rule's from then on.
    const guessed = tx('bank', '2026-04-20', -6, 'EXAMPLE BOOKS LTD', { category: 'books', categorisedBy: 'ai' });
    await store.addTransactions([guessed], 'test');
    const again = (await (await propose({ title: 'Books again', summary: 'Books.', changes: [{ kind: 'add_rule', why: 'Books.', rule: { match: { value: 'EXAMPLE BOOKS LTD' }, category: 'books' } }], dryRun: true })).json()) as ProposalView;
    expect(again.changes[0]!.rule).toMatchObject({ count: 2, settles: 1 });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(store.transaction(a.id)).toMatchObject({ category: 'gifts', categorisedBy: 'user' });
    expect(store.transaction(b.id)).toMatchObject({ category: 'books', categorisedBy: 'rule' });
  });

  it('adds a group and moves a category into it, and a later change can use them', async () => {
    const { store } = app.ctx;
    await store.setCategories([...store.categories, { id: 'advertising', name: 'Advertising', kind: 'expense' }]);
    const ad = tx('bank', '2026-02-08', -60, 'EXAMPLE ADS');
    await store.addTransactions([ad], 'test');
    const res = await propose({
      title: 'Business',
      summary: 'A group for business costs, with Advertising in it.',
      changes: [
        { key: 'group', kind: 'add_category', why: 'A group for business costs.', category: { id: 'business', name: 'Business', kind: 'expense' } },
        { key: 'move', kind: 'change_category', why: 'Advertising was made a group by mistake.', category: 'advertising', parent: 'business' },
        { key: 'ad', kind: 'set_category', why: 'An ad.', transaction: ad.id, category: 'advertising' },
      ],
    });
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.changes.find((c) => c.change.key === 'move')!.category).toEqual({ group: 'Business', was: { name: 'Advertising' } });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(store.categories.filter((c) => c.id === 'business' || c.id === 'advertising')).toEqual([
      { id: 'advertising', name: 'Advertising', kind: 'expense', parent: 'business' },
      { id: 'business', name: 'Business', kind: 'expense' },
    ]);
    expect(store.transaction(ad.id)).toMatchObject({ category: 'advertising', categorisedBy: 'user' });
    // What it changed, as it was.
    const file = JSON.parse(await readFile(path.join(dir, 'data', store.proposals[0]!.path), 'utf8')) as { before: { categories: unknown[] } };
    expect(file.before.categories).toEqual([{ id: 'advertising', name: 'Advertising', kind: 'expense' }]);
  });

  it('a category goes in a group of its kind, and a group with categories in it stays a group', async () => {
    expect(await problems([{ kind: 'add_category', why: 'w', category: { id: 'climbing', name: 'Climbing', kind: 'expense', parent: 'groceries' } }])).toEqual([expect.stringMatching(/not a group/)]);
    expect(await problems([{ kind: 'add_category', why: 'w', category: { id: 'tips', name: 'Tips', kind: 'income', parent: 'food' } }])).toEqual([expect.stringMatching(/holds expense categories/)]);
    expect(await problems([{ kind: 'change_category', why: 'w', category: 'food', parent: 'housing' }])).toEqual([expect.stringMatching(/only a category goes in a group/)]);
    expect(await problems([{ kind: 'change_category', why: 'w', category: 'no-such', name: 'X' }])).toEqual([expect.stringMatching(/no category/)]);
    expect(await problems([{ kind: 'add_category', why: 'w', category: { id: 'groceries', name: 'Groceries', kind: 'expense', parent: 'food' } }])).toEqual([expect.stringMatching(/already says this/)]);
    // A rename alone, and a group's category moved to another group of its kind, fit.
    expect(await problems([{ kind: 'change_category', why: 'w', category: 'food', name: 'Food and drink' }])).toEqual([]);
    expect(await problems([{ kind: 'change_category', why: 'w', category: 'coffee', parent: 'shopping' }])).toEqual([]);
  });

  it('removes a rule: what it categorised goes back to what the app makes of it', async () => {
    const { store } = app.ctx;
    const stampNow = '2026-01-01T00:00:00+00:00';
    await store.setRules([{ id: 'rule_cabs', name: 'Cabs', enabled: true, priority: 100, match: { field: 'description', op: 'contains', value: 'UBER', caseSensitive: false }, set: { category: 'taxis' }, createdAt: stampNow, updatedAt: stampNow }]);
    // The rule put a food order in Taxis; the merchant list says takeaway.
    const order = tx('bank', '2026-05-05', -26.66, 'UBER EATS', { category: 'taxis', categorisedBy: 'rule', ruleId: 'rule_cabs' });
    const mine = tx('bank', '2026-05-06', -20, 'UBER TRIP', { category: 'holidays', categorisedBy: 'user' });
    await store.addTransactions([order, mine], 'test');
    const res = await propose({ title: 'Remove the cabs rule', summary: 'The merchant list knows these.', changes: [{ key: 'cabs', kind: 'remove_rule', why: 'The merchant list files Uber already.', rule: 'rule_cabs' }] });
    expect(res.status).toBe(201);
    const view = (await res.json()) as ProposalView;
    expect(view.rules?.rule_cabs).toMatchObject({ name: 'Cabs', match: { value: 'UBER' }, category: 'taxis' });
    expect(view.changes[0]!.removes).toMatchObject({ count: 1, examples: [{ id: order.id, category: 'taxis', after: 'takeaway' }] });
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(store.rules).toEqual([]);
    expect(store.transaction(order.id)).toMatchObject({ category: 'takeaway', categorisedBy: 'builtin' });
    expect(store.transaction(order.id)?.ruleId).toBeUndefined();
    expect(store.transaction(mine.id)).toMatchObject({ category: 'holidays', categorisedBy: 'user' });
    // Kept as it was, and a rule gone already is so.
    const file = JSON.parse(await readFile(path.join(dir, 'data', store.proposals[0]!.path), 'utf8')) as { before: { rules: { id: string }[] } };
    expect(file.before.rules.map((r) => r.id)).toEqual(['rule_cabs']);
    expect(await problems([{ kind: 'remove_rule', why: 'w', rule: 'rule_cabs' }])).toEqual([expect.stringMatching(/already says this/)]);
  });

  it('confirms a guess: the same category the reader gave becomes yours', async () => {
    const { store } = app.ctx;
    const guessed = tx('bank', '2026-05-02', -30, 'EXAMPLE TRATTORIA', { category: 'eating-out', categorisedBy: 'ai' });
    const yours = tx('bank', '2026-05-03', -30, 'EXAMPLE TRATTORIA', { category: 'eating-out', categorisedBy: 'user' });
    await store.addTransactions([guessed, yours], 'test');
    expect(await problems([{ kind: 'set_category', why: 'w', transaction: yours.id, category: 'eating-out' }])).toEqual([expect.stringMatching(/already says this/)]);
    const view = (await (await propose({ title: 'Right guesses', summary: 'Checked.', changes: [{ kind: 'set_category', why: 'A restaurant.', transaction: guessed.id, category: 'eating-out' }] })).json()) as ProposalView;
    expect(view.ready).toBe(1);
    expect((await owner(`/api/proposals/${view.proposal.id}/apply`)).status).toBe(200);
    expect(store.transaction(guessed.id)).toMatchObject({ category: 'eating-out', categorisedBy: 'user' });
  });
});
