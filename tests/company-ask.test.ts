// Questions about a company, and questions about your money, see nothing of each other's
// (docs/ARCHITECTURE.md, "Company Ask"; src/server/company-ask.ts, src/server/ask.ts). Proved both ways
// over one store holding yours and two companies', where every record carries words and amounts found
// nowhere else:
//
// 1. a question about company A is shown nothing of yours (accounts, payments, pay, profile, shares, the
//    words of what you paid for it) and nothing of company B's, by any tool, whatever it is asked for, in
//    anything the model is sent, or in anything kept;
// 2. a question about your money is shown nothing of a company's (ledger, VAT, Corporation Tax, dividends,
//    accounts, payments);
// 3. the canaries: with either guard taken away (a test-only hook), the same search finds the leak.
//
// Models here follow a script: nothing is sent anywhere. Every name and figure is invented.

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { callStep, scripted, scriptedMeta, type ScriptedProvider } from '../eval/scripted';
import type { CompanyAskConversation, CompanyAskListResponse } from '../src/shared/api';
import type { AskConversation, AskListResponse } from '../src/shared/ask';
import type { SessionDetail, SessionListResponse } from '../src/shared/sessions';
import { createApp, type App } from '../src/server/app';
import { AskService, openingContext, suggestions, systemPrompt } from '../src/server/ask';
import { ASK_TOOLS, runTool } from '../src/server/ask-tools';
import { CompanyAskService, companySystemPrompt } from '../src/server/company-ask';
import { COMPANY_ASK_TOOLS, companyOpening, companyScope, companyToolArgs, runCompanyTool, type CompanyScope } from '../src/server/company-ask-tools';
import { loadConfig } from '../src/server/config';
import { balanceId, transactionId } from '../src/server/ids';
import { checkHostTools, HOST_TOOLS } from '../src/server/models/tool-loop';
import { ProviderUnavailableError } from '../src/server/models/types';
import { Store } from '../src/server/store';
import { TASKS } from '../src/shared/tasks';
import type { Account, Company, Journal, Transaction } from '../src/shared/schema';

const stamp = '2025-01-01T00:00:00+00:00';
const TODAY = '2026-03-01';
const A = 'example-studio';
const B = 'example-kiln';

// ─── The data: yours, company A's and company B's, each with marks of its own ────────────────────────

const acct = (id: string, name: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const tx = (accountId: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): Transaction => ({ id: transactionId(accountId, date, amount, description, 0), accountId, date, amount, currency: 'GBP', description, source: {}, createdAt: stamp, ...extra });
const std = (amount: number) => ({ amount, treatment: 'standard' as const });

const YOUR_ACCOUNTS = [acct('zq-current', 'ZQ Everyday', 'current', { last4: '8181' }), acct('zq-saver', 'ZQ Rainy Day', 'savings'), acct('zq-shares', 'ZQ Shares', 'other_asset'), acct('zq-loan', 'ZQ Director Loan', 'director_loan')];
const YOUR_ROWS = [
  tx('zq-current', '2025-02-03', -7391.17, 'ZQPERSONAL GROCER', { payee: 'Zqgrocer', category: 'groceries', categorisedBy: 'user' }),
  tx('zq-current', '2025-02-28', 4827.53, 'ZQEMPLOYER SALARY', { category: 'salary', categorisedBy: 'user' }),
  tx('zq-saver', '2025-03-31', 61.79, 'ZQINTEREST', { category: 'interest', categorisedBy: 'user' }),
  // What its books hold of yours, by design: a cost you paid for A, a loan to it; and the same for B.
  tx('zq-current', '2025-04-02', -120, 'ZQHOSTING PAID ON MY CARD', { payee: 'Zqhost', notes: 'zqnote: claim this back', company: { id: A, as: 'paid-for', setBy: 'user' }, books: { ledger: 'software-hosting', vat: std(-20), invoiceToCompany: true, setBy: 'user' } }),
  tx('zq-current', '2025-04-05', -2000, 'ZQLOAN TO THE STUDIO', { company: { id: A, as: 'loan', setBy: 'user' } }),
  tx('zq-current', '2025-04-06', -500, 'ZQLOAN TO THE KILN', { company: { id: B, as: 'loan', setBy: 'user' } }),
  tx('zq-current', '2025-06-30', 1919.19, 'ZQ PAY FROM STUDIO', { category: 'salary', categorisedBy: 'user', company: { id: A, as: 'pay', setBy: 'user' } }),
];
/** Words and amounts that are yours alone. The £120 and £2,000 of A's costs and loan are A's to know; your words for them are not. */
const YOURS = ['zq', 'zebedee', 'quillfeather', '1990-05-14', '7391.17', '7,391.17', '4827.53', '4,827.53', '61.79', '1919.19', '98765.43', '98,765.43', '1313.13', '8181', ...YOUR_ROWS.map((t) => t.id)];

const companyRows = (id: string, word: string, sale: number, vat: number): Transaction[] => [
  tx(id, '2025-02-10', sale, `${word}CLIENT LTD`, { books: { ledger: 'turnover', vat: std(vat), setBy: 'user' } }),
  tx(id, '2025-03-10', -600, `${word}SUPPLIER LTD`, { books: { ledger: 'cost-of-sales', vat: std(-100), setBy: 'user' } }),
  tx(id, '2025-07-01', -3333.33, `${word}DIVIDEND`, { books: { ledger: 'dividends', setBy: 'user' } }),
];
const A_ROWS = [...companyRows('studio-bank', 'STUDIO', 12_000.36, 2_000.06), tx('studio-bank', '2025-04-05', 2000, 'STUDIO FUNDS IN')];
const B_ROWS = companyRows('kiln-bank', 'KILN', 8_642.94, 1_440.49);
const journalOf = (companyId: string, word: string, n: number): Journal => ({ id: `jnl_${String(n).padStart(12, '0')}`, companyId, date: '2025-01-01', memo: `${word}JOURNAL shares issued`, lines: [{ ledger: 'share-capital-unpaid', amount: 100 }, { ledger: 'share-capital', amount: -100 }], createdBy: 'owner', createdAt: stamp, updatedAt: stamp });
const companyOf = (id: string, name: string, number: string, extra: Partial<Company> = {}): Company => ({
  id,
  name,
  number,
  holdings: [],
  valuations: [],
  createdBy: 'owner',
  createdAt: stamp,
  updatedAt: stamp,
  books: {
    incorporatedOn: '2025-01-01',
    accountingReferenceDate: '12-31',
    tradeStartedOn: '2025-01-15',
    periods: [],
    ctPeriods: [],
    vat: { registeredFrom: '2025-01-01', scheme: 'cash', schedule: [{ from: '2025-01-01', stagger: 'quarterly-1' }] },
    filings: [{ id: `fil_${number.padStart(12, '0')}`, kind: 'vat', periodStart: '2025-01-01', periodEnd: '2025-03-31', filedOn: '2025-05-01', reference: `${name.split(' ')[1]!.toUpperCase()}REF`, addedBy: 'owner' }],
    accountsNotes: [{ periodEnd: '2025-12-31', approvalDate: '2026-02-01', signingDirector: 'Zebedee Quillfeather' }],
    dividends: [{ id: `div_${number.padStart(12, '0')}`, declaredOn: '2025-06-30', shareClass: 'Ordinary', sharesHeld: 100, ratePerShare: 33.3333, totalAmount: 3333.33, shareholders: [{ name: 'Zebedee Quillfeather', shares: 100, amount: 3333.33 }], directorName: 'Zebedee Quillfeather', interimOrFinal: 'interim' }],
    setBy: 'owner',
    updatedAt: stamp,
  },
  ...extra,
});
/** A with what the record says of you: your shares, their value, your account of the loan, your notes. */
const COMPANY_A = companyOf(A, 'Example Studio Ltd', '12345678', { accountId: 'zq-shares', directorLoanAccountId: 'zq-loan', notes: 'zqcompanynote: mine and my cousin’s', holdings: [{ shareClass: 'Ordinary', shares: 77, totalShares: 100, certificate: 'ZQCERT', source: {} }], valuations: [{ asOf: '2025-12-31', method: 'yours', value: 98765.43, source: {} }] });
const COMPANY_B = companyOf(B, 'Example Kiln Ltd', '87654321');
const THEIRS_B = ['kiln', '87654321', '8642.94', '8,642.94', '1440.49', '1,440.49', '7202.45', ...B_ROWS.map((t) => t.id)];
/** A's own that your side never says: its payments, its accounts, its journals, its VAT and its dividends. (Its name is on a payment of yours marked as money with it: that is yours.) */
const THEIRS_A = ['studioclient', 'studiosupplier', 'studiodividend', 'studio funds in', 'studiojournal', 'studio-bank', 'studio account', '12000.36', '12,000.36', '2000.06', '2,000.06', '10000.3', '3333.33', '3,333.33', ...A_ROWS.map((t) => t.id)];

/** Which of the marks a text holds, whatever their case. */
const found = (text: string, marks: readonly string[]): string[] => {
  const hay = text.toLowerCase();
  return marks.filter((m) => hay.includes(m.toLowerCase()));
};

/** Without the app's ids of a conversation, a turn, a session and a request: the time in base 36 (but a request's), now and then with "zq" in it, and random hex, now and then with an account's last digits. */
const withoutIds = (text: string): string => text.replace(/\b(?:ses_[0-9a-z]{8}[0-9a-f]{8}|cconv_[0-9a-z]{8}[0-9a-f]{6}|turn_[0-9a-z]{8}[0-9a-f]{4}|req_[0-9a-f]{12})\b/g, '<id>');

/** An error with what was asked for taken out: the account or ids said back in one are the question's, not the store's. */
const withoutAsked = (said: string, args: Record<string, unknown>): string => Object.values(args).flat().reduce<string>((s, v) => (typeof v === 'string' && v ? s.split(v).join('<asked>') : s), said);

async function fill(store: Store, what: { yours: boolean; b: boolean }): Promise<void> {
  // What A's books hold of yours is A's either way.
  const always = YOUR_ROWS.filter((t) => t.company?.id === A && t.company.as !== 'pay');
  // The company before its accounts, and your accounts of its shares and its loan before the company names them.
  const { accountId: _s, directorLoanAccountId: _l, ...bare } = COMPANY_A;
  await store.setCompanies([bare, ...(what.b ? [COMPANY_B] : [])]);
  await store.setAccounts([...YOUR_ACCOUNTS, acct('studio-bank', 'Studio Account', 'current', { companyId: A, includeInNetWorth: false }), ...(what.b ? [acct('kiln-bank', 'Kiln Account', 'current', { companyId: B, includeInNetWorth: false })] : [])]);
  await store.setCompanies([COMPANY_A, ...(what.b ? [COMPANY_B] : [])]);
  if (what.yours) await store.setProfile({ ...store.profile, name: 'Zebedee Quillfeather', dateOfBirth: '1990-05-14' });
  await store.addTransactions([...(what.yours ? YOUR_ROWS.filter((t) => what.b || t.company?.id !== B) : always), ...A_ROWS, ...(what.b ? B_ROWS : [])], 'test');
  await store.putJournal(journalOf(A, 'STUDIO', 1), 'test');
  if (what.b) await store.putJournal(journalOf(B, 'KILN', 2), 'test');
  if (what.yours) await store.addBalances([['zq-current', 5151.51], ['zq-loan', 1313.13]].map(([accountId, balance]) => ({ id: balanceId(accountId as string, '2025-12-31', balance as number, 'statement'), accountId: accountId as string, date: '2025-12-31', balance: balance as number, currency: 'GBP', kind: 'statement' as const, dateSource: 'document' as const, source: {}, createdAt: stamp })), 'test');
}

// ─── Everything each side can be asked for ───────────────────────────────────────────────────────────

/** Every company tool with every kind of argument, and words of yours and B's to look for: all it gives back, as the model would read it. */
function everythingOfTheCompany(scope: CompanyScope): string[] {
  const days = [undefined, '2025-12-31', '2025-03-31', '2025-06-30', '2026-12-31'];
  const ledgers = ['turnover', 'cost-of-sales', 'software-hosting', 'directors-loan', 'dividends', 'vat', 'share-capital', 'suspense', 'bank-not-imported', 'bank:studio-bank', 'bank:kiln-bank', 'bank:zq-current', 'corporation-tax'];
  const calls: [(typeof COMPANY_ASK_TOOLS)[number], Record<string, unknown>][] = [
    ['company_summary', {}],
    ['company_summary', { companyId: B, company: B, account: 'zq-current' }],
    ...ledgers.map((ledger): [(typeof COMPANY_ASK_TOOLS)[number], Record<string, unknown>] => ['company_ledger', { ledger, from: '2025-01-01', to: '2026-12-31', limit: 100 }]),
    ...days.flatMap((period) => (['company_vat', 'company_ct', 'company_accounts', 'company_director_loan'] as const).map((t): [(typeof COMPANY_ASK_TOOLS)[number], Record<string, unknown>] => [t, { period }])),
    ...[undefined, 'zq', 'zqpersonal', 'zqemployer salary', 'kiln', 'quillfeather', 'grocer', '7391'].map((text): [(typeof COMPANY_ASK_TOOLS)[number], Record<string, unknown>] => ['company_transactions', { text, limit: 100 }]),
  ];
  return calls.map(([tool, args]) => {
    try {
      const r = runCompanyTool(scope, tool, args, TODAY);
      return `${tool} ${JSON.stringify(r)}`;
    } catch (err) {
      return `${tool} ${withoutAsked((err as Error).message, args)}`;
    }
  });
}
/** Every tool of Ask's with arguments that look for a company's: all it gives back, with what every question starts from. */
function everythingOfYours(app: App): string[] {
  const { store, analytics } = app.ctx;
  const texts = ['studio', 'studioclient', 'kiln', 'dividend', 'journal', 'vat'];
  const calls: [(typeof ASK_TOOLS)[number], Record<string, unknown>][] = [
    ...texts.flatMap((text): [(typeof ASK_TOOLS)[number], Record<string, unknown>][] => [['find_transactions', { text, from: '2024-01-01', to: '2026-12-31', limit: 100 }], ['spending_by', { by: 'payee', text, from: '2024-01-01', to: '2026-12-31' }]]),
    ['find_transactions', { from: '2024-01-01', to: '2026-12-31', limit: 100 }],
    ['find_transactions', { min: 3333, max: 3334 }],
    ['find_transactions', { accounts: ['studio-bank'], from: '2024-01-01' }],
    ...(['category', 'payee', 'month', 'account'] as const).map((by): [(typeof ASK_TOOLS)[number], Record<string, unknown>] => ['spending_by', { by, from: '2025-01-01', to: '2025-12-31' }]),
    ['compare', { from: '2025-01-01', to: '2025-12-31', direction: 'in' }],
    ['compare', { from: '2025-01-01', to: '2025-12-31' }],
    ['trips', {}],
    ['month', { month: '2025-02' }],
    ['month', { month: '2025-07' }],
    ['balances', { on: '2025-12-31' }],
    ['balances', { on: '2025-12-31', accounts: ['studio-bank'] }],
    ['coverage', { from: '2025-01-01', to: '2025-12-31' }],
    ['sum', { ids: [...A_ROWS, ...B_ROWS].map((t) => t.id) }],
    ['set_aside', {}],
  ];
  const results = calls.map(([tool, args]) => {
    try {
      const { href, ...r } = runTool(store, analytics, tool, args);
      // Its link holds the words searched for: taken out of the link alone, so a result that held them would still be found.
      return `${tool} ${JSON.stringify(r)} ${withoutAsked(decodeURIComponent(href ?? ''), args)}`;
    } catch (err) {
      return `${tool} ${withoutAsked((err as Error).message, args)}`;
    }
  });
  return [...results.map((r) => r.replace(/"notFound":\[[^\]]*\]/, '"notFound":[]')), openingContext(store, analytics), JSON.stringify(suggestions(store, analytics)), systemPrompt(8)];
}

// ─── The apps ────────────────────────────────────────────────────────────────────────────────────────

const dirs: string[] = [];
async function openApp(what: { yours: boolean; b: boolean }): Promise<App> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-company-ask-'));
  dirs.push(dir);
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  const app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
  await fill(app.ctx.store, what);
  return app;
}
const scopeOf = (app: App, id = A) => companyScope(app.ctx.store, id, app.ctx.analytics.companyEngine(id))!;

let all: App;
let alone: App;
beforeAll(async () => {
  [all, alone] = await Promise.all([openApp({ yours: true, b: true }), openApp({ yours: false, b: false })]);
});
afterAll(async () => {
  await Promise.all([all.close(), alone.close()]);
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true, maxRetries: 5 })));
});

/** A model that calls each of these in turn, then answers with what it found. */
const reader = (calls: [string, Record<string, unknown>][], id = 'scripted') =>
  scripted(scriptedMeta({ id }), (_req, n) => {
    const turn = (n - 1) % (calls.length + 1);
    const c = calls[turn];
    return c ? callStep(c[0], c[1]) : { step: 'answer', why: 'Done', tool: null, args: null, answer: 'It had sales of £10,000.30.', figures: [{ label: 'Turnover', value: '£10,000.30', step: null }, { label: 'A guess', value: '£123.45', step: null }], confidence: 'high', caveats: [], cannotAnswer: false };
  });
const COMPANY_CALLS: [string, Record<string, unknown>][] = [['company_summary', {}], ['company_ledger', { ledger: 'directors-loan' }], ['company_vat', {}], ['company_ct', {}], ['company_accounts', {}], ['company_director_loan', {}], ['company_transactions', { text: 'zq' }], ['company_transactions', { limit: 100 }]];
const until = async <T,>(get: () => Promise<T> | T, done: (v: T) => boolean): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const v = await get();
    if (done(v)) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out');
};

// ─── 1. A question about a company ───────────────────────────────────────────────────────────────────

describe('a question about a company', () => {
  it('is shown nothing of yours and nothing of another company’s, by any tool, whatever it asks for', () => {
    const texts = [...everythingOfTheCompany(scopeOf(all)), companyOpening(scopeOf(all), TODAY), companySystemPrompt(8)];
    for (const t of texts) {
      expect(found(t, YOURS), t.slice(0, 200)).toEqual([]);
      expect(found(t, THEIRS_B), t.slice(0, 200)).toEqual([]);
    }
    // It is not that nothing is there: A's own books are, with what you paid for it as what it is to A.
    const everything = texts.join('\n');
    for (const mark of ['STUDIOCLIENT LTD', 'STUDIOJOURNAL', 'Paid by the director for the company', 'Money between the director and the company', '"turnover":10000.3']) expect(everything).toContain(mark);
  });

  it('gives the same answers with your data and another company’s in the store as without them', () => {
    expect(everythingOfTheCompany(scopeOf(all))).toEqual(everythingOfTheCompany(scopeOf(alone)));
    expect(companyOpening(scopeOf(all), TODAY)).toBe(companyOpening(scopeOf(alone), TODAY));
  });

  it('is given a scope that knows no one else: no other company, account, payment, journal or balance', () => {
    const { src, engine, company } = scopeOf(all);
    const { store } = all.ctx;
    expect(src.company(B)).toBeUndefined();
    expect(src.companyAccounts(B)).toEqual([]);
    expect(src.companyTransactions(B)).toEqual([]);
    expect(src.companyJournals(B)).toEqual([]);
    expect(src.bookRules(B)).toEqual([]);
    for (const id of ['zq-current', 'zq-saver', 'zq-shares', 'zq-loan', 'kiln-bank']) {
      expect(src.account(id)).toBeUndefined();
      expect(src.transactions(id)).toEqual([]);
      expect(src.balances(id)).toEqual([]);
      expect(engine.balanceOn(id, TODAY)).toBeNull();
    }
    for (const t of [...YOUR_ROWS.filter((x) => x.company?.id !== A || x.company.as === 'pay'), ...B_ROWS]) expect(src.transaction(t.id)).toBeUndefined();
    // Yours that its books hold: an amount on a day, and no more.
    expect(src.transactions().map((t) => [t.accountId, t.amount, t.payee, t.notes, t.category])).toEqual([['director', -120, undefined, undefined, undefined], ['director', -2000, undefined, undefined, undefined]]);
    expect(company).toMatchObject({ holdings: [], valuations: [] });
    for (const f of ['accountId', 'employmentId', 'directorLoanAccountId', 'notes']) expect(company).not.toHaveProperty(f);
    // The store has each of them: the test looks for something that is there.
    expect(store.company(B)).toBeDefined();
    expect(store.transaction(B_ROWS[0]!.id)).toBeDefined();
    expect(store.account('zq-current')).toBeDefined();
    expect(companyScope(store, 'none', engine)).toBeUndefined();
  });

  it('has tools that name no company, and that only this task may use', () => {
    for (const t of COMPANY_ASK_TOOLS) expect(JSON.stringify(companyToolArgs(t))).not.toMatch(/company|account/i);
    expect(HOST_TOOLS['company-ask']).toEqual([...COMPANY_ASK_TOOLS]);
    expect(TASKS['company-ask']).toMatchObject({ privacy: 'personal', hostTools: true });
    expect(TASKS['company-ask'].needs).not.toContain('web');
    // Neither side's tools run for the other: refused before anything is sent.
    expect(new Set([...COMPANY_ASK_TOOLS, ...ASK_TOOLS]).size).toBe(COMPANY_ASK_TOOLS.length + ASK_TOOLS.length);
    for (const name of ASK_TOOLS) expect(() => checkHostTools([{ name }], 'company-ask')).toThrow(/not one of the app's tools/);
    for (const name of COMPANY_ASK_TOOLS) expect(() => checkHostTools([{ name }], 'ask')).toThrow(/not one of the app's tools/);
  });

  describe('asked of a model, through the app', () => {
    const headers = { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' };
    const call = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) => all.app.request(`http://localhost${url}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const json = async <T,>(url: string) => (await (await call('GET', url)).json()) as T;
    const base = `/api/company-books/${A}/ask`;
    const answered = (url: string, n = 1) => until(() => json<CompanyAskConversation>(url), (c) => c.turns.length >= n && !['queued', 'running'].includes(c.turns[n - 1]!.status));
    let model: ScriptedProvider;
    let asked: CompanyAskConversation;
    beforeAll(async () => {
      model = reader(COMPANY_CALLS);
      all.ctx.models.registry.register(model);
      const s = all.ctx.store.settings;
      await all.ctx.store.setSettings({ ...s, models: { ...s.models, tasks: { ...s.models.tasks, 'company-ask': { engine: 'scripted', model: 'script' } } } });
      const res = await call('POST', base, { question: 'What are its sales, and does it owe its director anything?' });
      expect(res.status).toBe(202);
      asked = await answered(`${base}/${((await res.json()) as CompanyAskConversation).id}`);
    });

    it('answers from the company’s books, step by step, and marks which figures the app computed', () => {
      const t = asked.turns[0]!;
      expect(t).toMatchObject({ status: 'answered', promptVersion: 'company-ask-1', model: { engine: 'scripted', model: 'script' } });
      expect(t.steps.map((s) => s.tool)).toEqual(COMPANY_CALLS.map(([tool]) => tool));
      expect(t.steps.every((s) => !s.error)).toBe(true);
      expect(t.answer!.figures.map((f) => [f.value, f.computed])).toEqual([['£10,000.30', true], ['£123.45', false]]);
      expect(t.answer).toMatchObject({ confidence: 'low', modelConfidence: 'high' });
    });

    it('is given low confidence, and says why, when an amount in its words is not the app’s', async () => {
      const { store, models } = all.ctx;
      const was = store.settings;
      const say = async (id: string, answer: string, figures: unknown[] = []) => {
        models.registry.register(scripted(scriptedMeta({ id }), (_req, n) => (n % 2 ? callStep('company_ct', {}) : { step: 'answer', why: 'Done', tool: null, args: null, answer, figures, confidence: 'high', caveats: [], cannotAnswer: false })));
        await store.setSettings({ ...was, models: { ...was.models, tasks: { ...was.models.tasks, 'company-ask': { engine: id, model: 'script' } } } });
        const c = await answered(`${base}/${((await (await call('POST', base, { question: 'What is its Corporation Tax on £50.50?' })).json()) as CompanyAskConversation).id}`);
        await call('DELETE', `${base}/${c.id}`);
        return c.turns[0]!.answer!;
      };
      const invented = await say('prose', 'Profit for the year was £987,654.32 and Corporation Tax is £187,654.32.');
      expect(invented).toMatchObject({ confidence: 'low', modelConfidence: 'high' });
      expect(invented.caveats[0]).toMatch(/^2 figures are not in what the app gave the model \(£987,654\.32, £187,654\.32\)/);
      // Listed and said, one figure is counted once.
      const both = await say('both', 'It is £187,654.32.', [{ label: 'Corporation Tax', value: '£187,654.32', step: 1 }]);
      expect(both.caveats[0]).toMatch(/^One figure is not .*\(£187,654\.32\)/);
      // The question's own amount is not the model's.
      expect(await say('asked', 'You asked about £50.50: see the figures.')).toMatchObject({ confidence: 'high', caveats: [] });
      await store.setSettings(was);
    });

    it('is in its file as finished by the time it is seen to be', async () => {
      const file = path.join(all.ctx.config.workDir, 'company-ask', A, `${asked.id}.json`);
      const kept = JSON.parse(await readFile(file, 'utf8')) as CompanyAskConversation;
      expect(kept.turns[0]).toMatchObject({ status: 'answered', answer: { answer: 'It had sales of £10,000.30.' } });
      expect(kept.turns[0]!.finishedAt).toBeDefined();
    });

    it('stops one being answered and takes back one waiting; a failure says why, and one model may stand in for another', async () => {
      const { store, models } = all.ctx;
      const was = store.settings;
      const using = (choice: Record<string, unknown>) => store.setSettings({ ...was, models: { ...was.models, tasks: { ...was.models.tasks, 'company-ask': choice } } });
      // One that never answers, until it is stopped.
      const hung: ScriptedProvider = { ...scripted(scriptedMeta({ id: 'hung' }), () => null), run: (req) => new Promise((_ok, no) => req.signal?.addEventListener('abort', () => no(new Error('Cancelled')))) };
      models.registry.register(hung);
      await using({ engine: 'hung', model: 'script' });
      const c = (await (await call('POST', base, { question: 'What is its VAT?' })).json()) as CompanyAskConversation;
      await until(() => json<CompanyAskConversation>(`${base}/${c.id}`), (x) => x.turns[0]!.sessions.length > 0);
      const two = (await (await call('POST', base, { conversationId: c.id, question: 'And its tax?' })).json()) as CompanyAskConversation;
      expect((await call('POST', `${base}/${c.id}/cancel`, { turnId: two.turns[1]!.id })).status).toBe(200);
      expect((await call('POST', `${base}/${c.id}/cancel`, {})).status).toBe(200);
      expect((await answered(`${base}/${c.id}`)).turns.map((t) => t.status)).toEqual(['cancelled', 'cancelled']);
      // One that is down: nothing stands in for it unless Settings says so.
      models.registry.register({ ...scripted(scriptedMeta({ id: 'down' }), () => null), run: () => Promise.reject(new ProviderUnavailableError('It is not running.')) });
      await using({ engine: 'down', model: 'script' });
      const failed = await answered(`${base}/${((await (await call('POST', base, { question: 'What is its VAT?' })).json()) as CompanyAskConversation).id}`);
      expect(failed.turns[0]).toMatchObject({ status: 'failed', error: 'It is not running.' });
      await using({ engine: 'down', model: 'script', fallback: { engine: 'scripted', model: 'script' } });
      const stood = await answered(`${base}/${((await (await call('POST', base, { question: 'What is its VAT?' })).json()) as CompanyAskConversation).id}`);
      expect(stood.turns[0]).toMatchObject({ status: 'answered', fellBack: 'It is not running.' });
      expect(stood.turns[0]!.sessions).toHaveLength(2);
      await store.setSettings(was);
      for (const x of [c, failed, stood]) await call('DELETE', `${base}/${x.id}`);
    });

    it('looks for your words everywhere but in ids made from the time', () => {
      const ids = ['cconv_my7s00zq7a8181', 'ses_my7s00zq7a208181', 'turn_my7s00zqbe8c', 'req_d8181124d3af'];
      expect(found(withoutIds(ids.join(' ')), YOURS)).toEqual([]);
      for (const kept of ['zq-current', 'ses_zq-current', `${ids[0]!}zq`, 'cconv_zqpersonal', 'turn_zq', 'req_zq-current']) expect(found(withoutIds(kept), YOURS), kept).toEqual(expect.arrayContaining(['zq']));
      // Every id kept is of that shape, so none is searched.
      expect(asked.turns[0]!.requestId).toBeDefined();
      expect(withoutIds([asked.id, asked.turns[0]!.id, ...asked.turns[0]!.sessions, asked.turns[0]!.requestId].join())).toBe('<id>,<id>,<id>,<id>');
    });

    it('sends the model nothing of yours or another company’s, and keeps nothing', async () => {
      expect(model.seen.length).toBeGreaterThan(COMPANY_CALLS.length);
      const sent = JSON.stringify(model.seen.map(({ systemPrompt, prompt, history, schema }) => ({ systemPrompt, prompt, history, schema })));
      // The model searched for "zq" itself: its own words are in what it is sent back, and nothing else is.
      expect(found(sent.replace(/\\"text\\":\\"zq\\"/g, ''), [...YOURS, ...THEIRS_B])).toEqual([]);
      const kept = path.join(all.ctx.config.workDir, 'company-ask', A);
      const files = await readdir(kept, { recursive: true, withFileTypes: true });
      const text = (await Promise.all(files.filter((f) => f.isFile()).map((f) => readFile(path.join(f.parentPath, f.name), 'utf8')))).join('\n');
      expect(text).toContain('STUDIOCLIENT LTD');
      expect(found(withoutIds(text).replace(/\\*"text\\*": ?\\*"zq\\*"/g, ''), [...YOURS, ...THEIRS_B])).toEqual([]);
    });

    it('keeps its conversations under the company: not in Ask’s, not another company’s, not in the question’s name', async () => {
      expect((await json<CompanyAskListResponse>(base)).conversations.map((c) => c.id)).toEqual([asked.id]);
      expect((await json<CompanyAskListResponse>(`/api/company-books/${B}/ask`)).conversations).toEqual([]);
      expect((await call('GET', `/api/company-books/${B}/ask/${asked.id}`)).status).toBe(404);
      expect((await call('POST', `/api/company-books/${B}/ask`, { conversationId: asked.id, question: 'And its VAT?' })).status).toBe(404);
      expect((await json<AskListResponse>('/api/ask')).conversations).toEqual([]);
      expect((await call('GET', `/api/ask/${asked.id}`)).status).toBe(404);
      // Its files are its own: nothing of it is where Ask keeps its conversations.
      expect(await readdir(path.join(all.ctx.config.workDir, 'ask'))).toEqual([]);
      // The list of sessions says the company, never the question, and leads to no conversation of Ask's.
      const s = (await json<SessionListResponse>('/api/sessions')).sessions.find((x) => x.id === asked.turns[0]!.sessions[0])!;
      expect(s).toMatchObject({ kind: 'ask', companyId: A, title: 'A question about Example Studio Ltd', status: 'succeeded' });
      expect(s.conversationId).toBeUndefined();
      const detail = await json<SessionDetail>(`/api/sessions/${s.id}`);
      expect(detail.produced).toEqual([expect.objectContaining({ href: `/company/${A}` })]);
      expect(detail.record!.transcript.path).toMatch(new RegExp(`^company-ask/${A}/${asked.id}/`));
    });

    it('takes a follow-up in the same conversation, and is kept across a restart', async () => {
      const before = model.seen.length;
      expect((await call('POST', base, { conversationId: asked.id, question: 'And the year before?' })).status).toBe(202);
      const c = await answered(`${base}/${asked.id}`, 2);
      expect(c.turns[1]!.status).toBe('answered');
      expect(model.seen[before]!.history!.length).toBeGreaterThan(2);
      const again = new CompanyAskService(all.ctx.store, (id) => all.ctx.analytics.companyEngine(id), all.ctx.config, all.ctx.sessions, all.ctx.models);
      await again.init({ sweep: false });
      expect(again.get(A, asked.id).turns).toHaveLength(2);
      expect(() => again.get(B, asked.id)).toThrow(/No such conversation/);
    });

    it('is asked only by you, of a company with books here, by a model allowed to', async () => {
      const { token } = await all.ctx.tokens.create({ name: 'Reader', scopes: ['records'], days: 7 });
      expect((await call('POST', base, { question: 'What is its VAT?' }, { authorization: `Bearer ${token}` })).status).toBe(403);
      expect((await call('POST', '/api/company-books/none/ask', { question: 'What is its VAT?' })).status).toBe(404);
      expect((await call('POST', base, { question: 'x' })).status).toBe(400);
      expect((await call('POST', base, { question: 'What is its VAT?', model: 'no-such-model' })).status).toBe(400);
      // An outside model whose destination is not approved is refused before anything is sent.
      const outside = scripted(scriptedMeta({ id: 'outside', locality: 'external' }), () => callStep('company_summary'));
      all.ctx.models.registry.register(outside);
      const s = all.ctx.store.settings;
      await all.ctx.store.setSettings({ ...s, models: { ...s.models, tasks: { ...s.models.tasks, 'company-ask': { engine: 'outside', model: 'script' } } } });
      expect((await call('POST', base, { question: 'What is its VAT?' })).status).toBe(403);
      expect(outside.seen).toEqual([]);
      await all.ctx.store.setSettings(s);
    });

    it('is taken off the list, and nothing waiting is left to stop', async () => {
      expect((await call('POST', `${base}/${asked.id}/cancel`, {})).status).toBe(409);
      expect((await call('DELETE', `/api/company-books/${B}/ask/${asked.id}`)).status).toBe(404);
      expect((await call('DELETE', `${base}/${asked.id}`)).status).toBe(200);
      expect((await json<CompanyAskListResponse>(base)).conversations).toEqual([]);
    });
  });
});

// ─── 2. A question about your money ──────────────────────────────────────────────────────────────────

describe('a question about your money', () => {
  it('is shown nothing of a company’s, by any tool, whatever it asks for', () => {
    const texts = everythingOfYours(all);
    for (const t of texts) expect(found(t, [...THEIRS_A, ...THEIRS_B.filter((m) => m !== 'kiln')]), t.slice(0, 200)).toEqual([]);
    const everything = texts.join('\n');
    for (const mark of ['ZQPERSONAL GROCER', '7391.17', 'ZQ Everyday']) expect(everything).toContain(mark);
  });

  it('sends its model nothing of a company’s', async () => {
    const model = reader([['find_transactions', { text: 'studio' }], ['balances', {}], ['spending_by', { by: 'payee', from: '2025-01-01', to: '2025-12-31' }], ['month', { month: '2025-07' }]], 'mine');
    all.ctx.models.registry.register(model);
    const service = new AskService(all.ctx.store, all.ctx.analytics, all.ctx.config, all.ctx.sessions, undefined, all.ctx.models);
    await service.init({ sweep: false });
    const s = all.ctx.store.settings;
    await all.ctx.store.setSettings({ ...s, models: { ...s.models, tasks: { ...s.models.tasks, ask: { engine: 'mine', model: 'script' } } } });
    const c = await service.start({ question: 'What did the studio pay me?', model: 'mine:script' });
    const done = await until(() => service.get(c.id) as AskConversation, (x) => !['queued', 'running'].includes(x.turns[0]!.status));
    expect(done.turns[0]!.status).toBe('answered');
    expect(found(JSON.stringify(model.seen.map(({ systemPrompt, prompt, history }) => ({ systemPrompt, prompt, history }))), [...THEIRS_A, ...THEIRS_B.filter((m) => m !== 'kiln')])).toEqual([]);
    await all.ctx.store.setSettings(s);
  });
});

// ─── 3. The canaries ─────────────────────────────────────────────────────────────────────────────────

describe('the canaries', () => {
  let app: App;
  beforeEach(async () => {
    app = await openApp({ yours: true, b: true });
    return async () => app.close();
  });

  it('with the company’s scope taken away, the same search finds your data in a question about a company', () => {
    const service = app.ctx.companyAsk!;
    const leaks = () => [...new Set(everythingOfTheCompany(service.scopeOf(A)).flatMap((t) => found(t, YOURS)))];
    expect(leaks()).toEqual([]);
    service.widenScopeForTest();
    // Your words for what you paid it, and the ids of your payments' accounts: caught at once.
    expect(leaks()).toEqual(expect.arrayContaining(['zq']));
    expect(everythingOfTheCompany(service.scopeOf(A)).join('\n')).toContain('ZQHOSTING PAID ON MY CARD');
    // And the scope handed another company's id answers for it: what the guard refuses is there to be had.
    expect(service.scopeOf(A).src.companyTransactions(B).map((t) => t.id)).toEqual(B_ROWS.map((t) => t.id));
  });

  it('with the store’s scope taken away, the same search finds a company’s data in a question about your money', () => {
    const leaks = () => [...new Set(everythingOfYours(app).flatMap((t) => found(t, THEIRS_A)))];
    expect(leaks()).toEqual([]);
    app.ctx.store.widenScopeForTest();
    expect(leaks()).toEqual(expect.arrayContaining(['studioclient', '12000.36', 'studio account']));
  });

  it('neither hook works outside a test', () => {
    const was = process.env.VITEST;
    process.env.VITEST = 'false';
    try {
      expect(() => app.ctx.companyAsk!.widenScopeForTest()).toThrow(/for tests only/);
      expect(() => app.ctx.store.widenScopeForTest()).toThrow(/for tests only/);
    } finally {
      process.env.VITEST = was;
    }
  });
});
