// Errors of earlier accounting periods, corrected in the one they were found in (docs/FORMULAS.md §22,
// "Prior-period adjustments"; FRS 105 Section 8): the period before restated beside this one, the opening
// reserves restated and reconciled, this period's profit left alone, and nothing filed ever changed.
// Every name and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompanyAccountsResponse, PriorPeriodAdjustmentsView, FiledVatChange } from '../src/shared/api';
import { accountsIxbrl, companyFiling, filingLines } from '../src/server/analytics/accounts-filing';
import { BalanceEngine } from '../src/server/analytics/balances';
import { companyCorporationTax } from '../src/server/analytics/corporation-tax';
import { companyLedger, lockedPostingsKey, type LedgerSource } from '../src/server/analytics/ledger';
import { periodAccounts } from '../src/server/analytics/period-accounts';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { balanceId, transactionId } from '../src/server/ids';
import { priorPeriodProblem } from '../src/shared/company-books';
import { fromMinor } from '../src/shared/money';
import { JournalInputSchema, SettingsSchema, type Account, type BalanceSnapshot, type Company, type CompanyFiling, type Journal, type Transaction } from '../src/shared/schema';

const stamp = '2023-01-01T00:00:00+00:00';
const CO = 'example-works';
const TODAY = '2026-03-01';
const acct = (id: string, name: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const ACCOUNTS = [acct('works-bank', 'Works Account', 'current', { companyId: CO, includeInNetWorth: false })];
const tx = (date: string, amount: number, description: string, ledger: string): Transaction => ({ id: transactionId('works-bank', date, amount, description, 0), accountId: 'works-bank', date, amount, currency: 'GBP', description, source: {}, createdAt: stamp, books: { ledger, setBy: 'user' } });
const statement = (date: string, balance: number): BalanceSnapshot => ({ id: balanceId('works-bank', date, balance, 'statement'), accountId: 'works-bank', date, balance, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp });
/** Three years to 31 December: £5,000 made in 2023, £3,700 in 2024, £5,800 in 2025. */
const ROWS = [tx('2023-05-01', 5_000, 'EXAMPLE CLIENT LTD INV 1', 'turnover'), tx('2024-03-01', 4_000, 'EXAMPLE CLIENT LTD INV 2', 'turnover'), tx('2024-06-01', -300, 'EXAMPLE HOSTING LTD', 'software-hosting'), tx('2025-02-01', 6_000, 'EXAMPLE CLIENT LTD INV 3', 'turnover'), tx('2025-09-01', -200, 'EXAMPLE HOSTING LTD', 'software-hosting')];
const BALANCES = [statement('2023-12-31', 5_000), statement('2024-12-31', 8_700), statement('2025-12-31', 14_500)];

let n = 0;
/** A bill for 2024 never recorded, found in 2025: £450 more cost then, still owed. */
const adjustment = (forPeriodId = '2024-12-31', lines: Journal['lines'] = [{ ledger: 'professional-fees', amount: 450 }, { ledger: 'creditors:trade', amount: -450 }], extra: Partial<Journal> = {}): Journal => ({ id: `jnl_${(++n).toString(16).padStart(12, '0')}`, companyId: CO, date: '2025-04-10', memo: 'Accountant’s bill for 2024 left out', lines, priorPeriodAdjustment: { forPeriodId, reason: 'The accountant’s bill for the year was left out.' }, createdBy: 'owner', createdAt: stamp, updatedAt: stamp, ...extra });

const FILED_2024: CompanyFiling = { id: 'fil_000000000001', kind: 'accounts', periodStart: '2024-01-01', periodEnd: '2024-12-31', filedOn: '2025-03-20', figures: { A: 0, B: 0, C: 8_700, D: 0, E: 0, F: 8_700, G: 8_700, H: 0, I: 0, J: 0, K: 8_700 }, addedBy: 'owner' };
const company = (books: Partial<NonNullable<Company['books']>> = {}): Company => ({ id: CO, name: 'Example Works Ltd', number: '01234567', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, books: { incorporatedOn: '2023-01-01', accountingReferenceDate: '12-31', tradeStartedOn: '2023-01-01', periods: [], ctPeriods: [], filings: [], setBy: 'owner', updatedAt: stamp, ...books } });
const source = (c: Company, journals: Journal[], rows = ROWS): LedgerSource => ({
  balances: () => [],
  transactions: () => [],
  transaction: (id) => rows.find((t) => t.id === id),
  account: (id) => ACCOUNTS.find((a) => a.id === id),
  company: (id) => (id === CO ? c : undefined),
  companyAccounts: () => ACCOUNTS,
  companyTransactions: () => rows,
  companyJournals: () => journals,
  bookRules: () => [],
});
const engine = new BalanceEngine({ accounts: ACCOUNTS, settings: SettingsSchema.parse({}), transactions: () => ROWS, balances: () => BALANCES });
const accounts = (journals: Journal[], period: string, books: Partial<NonNullable<Company['books']>> = {}): CompanyAccountsResponse => {
  const c = company(books);
  return periodAccounts({ src: source(c, journals), company: c, engine, today: TODAY, period })!;
};
const line = (a: CompanyAccountsResponse, l: string) => a.balanceSheet.lines.find((x) => x.line === l)!;

describe('a prior-period adjustment', () => {
  const j = adjustment();
  const before = accounts([], '2025-12-31');
  const after = accounts([j], '2025-12-31');

  it('leaves this period’s profit as it was, and is in its closing balance sheet', () => {
    expect(after.profitAndLoss.profit).toBe(580_000);
    expect(after.profitAndLoss.lines.map((l) => l.amount)).toEqual(before.profitAndLoss.lines.map((l) => l.amount));
    expect(line(after, 'E').exact).toBe(45_000);
    expect(line(after, 'K').exact).toBe(line(before, 'K').exact - 45_000);
    expect(after.balanceSheet.balances).toBe(true);
    expect(after.trialBalance.debit).toBe(after.trialBalance.credit);
    expect(after.checks).toEqual([]);
  });

  it('restates the period before beside it, and says so', () => {
    expect(after.comparative).toMatchObject({ end: '2024-12-31', restated: true, label: 'Restated', before: { profit: 370_000 } });
    expect(after.profitAndLoss.prior!.profit).toBe(325_000);
    expect(line(after, 'E').prior).toBe(450);
    expect(line(after, 'K').prior).toBe(8_250);
    expect(after.balanceSheet.capital.total.prior).toBe(8_250);
    expect(after.balanceSheet.capital.reserve.prior).toBe(8_250);
    expect(after.comparative!.before!.lines.find((l) => l.line === 'K')!.whole).toBe(8_700);
    expect(before.comparative!.restated).toBeUndefined();
    expect(before.priorPeriodAdjustments).toBeUndefined();
  });

  it('reconciles the opening reserves: as first stated, the adjustment, as restated', () => {
    expect(after.priorPeriodAdjustments!.openingReserves).toEqual({ original: 870_000, adjustment: -45_000, restated: 825_000 });
    expect(after.balanceSheet.capital.reserve.opening).toBe(825_000);
    // Opening and profit make the closing reserve.
    expect(after.balanceSheet.capital.reserve.exact).toBe(825_000 + 580_000);
    expect(after.priorPeriodAdjustments!.journals).toEqual([expect.objectContaining({ journalId: j.id, forPeriodId: '2024-12-31', reserves: -45_000, lines: [{ ledger: 'professional-fees', name: 'Accountancy and legal fees', amount: 45_000 }, { ledger: 'creditors:trade', name: 'Trade creditors', amount: -45_000 }] })]);
    expect(after.priorPeriodAdjustments!.note).toBe('Prior period adjustment. The comparative figures have been restated to correct an error in an earlier period. The accountant’s bill for the year was left out (the period to 31 December 2024): reserves reduced by £450.00. Profit and loss reserve at the start of the period: £8,700.00 as first stated, less £450.00, £8,250.00 as restated.');
  });

  it('for a period before the one shown, restates that one’s balance sheet and not its profit', () => {
    const a = accounts([adjustment('2023-12-31')], '2025-12-31');
    expect(a.comparative).toMatchObject({ restated: true });
    expect(a.profitAndLoss.prior!.profit).toBe(370_000);
    expect(line(a, 'K').prior).toBe(8_250);
    expect(a.priorPeriodAdjustments!.openingReserves).toEqual({ original: 870_000, adjustment: -45_000, restated: 825_000 });
  });

  it('that only moves a figure from one line to another restates the lines and no reserve', () => {
    const a = accounts([adjustment('2024-12-31', [{ ledger: 'debtors:other', amount: 100 }, { ledger: 'creditors:other', amount: -100 }])], '2025-12-31');
    expect(a.priorPeriodAdjustments!.openingReserves).toEqual({ original: 870_000, adjustment: 0, restated: 870_000 });
    expect(a.priorPeriodAdjustments!.note).toContain('no effect on reserves');
    expect([line(a, 'C').prior, line(a, 'E').prior, line(a, 'K').prior]).toEqual([8_800, 100, 8_700]);
  });

  it('written straight to retained earnings does the same', () => {
    const a = accounts([adjustment('2024-12-31', [{ ledger: 'retained-earnings', amount: 450 }, { ledger: 'creditors:trade', amount: -450 }])], '2025-12-31');
    expect(a.priorPeriodAdjustments!.openingReserves.restated).toBe(825_000);
    expect(a.balanceSheet.capital.reserve.opening).toBe(825_000);
    expect(Math.abs(a.balanceSheet.capital.reserve.other)).toBe(0);
  });
});

describe('a period whose accounts are filed', () => {
  const books = { filings: [FILED_2024], lockedThrough: '2024-12-31' };
  const j = adjustment();
  it('is never changed by an adjustment made after it: its own accounts, its postings and what was filed stay as they were', () => {
    const filed = accounts([j], '2024-12-31', books);
    expect(filed).toEqual(accounts([], '2024-12-31', books));
    expect(filed.filing).toMatchObject({ matches: true });
    expect(filed.checks).toEqual([]);
    const c = company(books);
    expect(lockedPostingsKey(source(c, [j]), CO, '2024-12-31')).toBe(lockedPostingsKey(source(c, []), CO, '2024-12-31'));
  });
  it('is restated beside the next one, from the figures as filed', () => {
    const next = accounts([j], '2025-12-31', books);
    expect(next.comparative).toMatchObject({ sheet: 'filed', restated: true });
    expect([line(next, 'C').prior, line(next, 'E').prior, line(next, 'K').prior]).toEqual([8_700, 450, 8_250]);
    expect(next.comparative!.before!.lines.map((l) => l.whole)).toEqual(Object.values(FILED_2024.kind === 'accounts' ? FILED_2024.figures! : {}));
  });
  it('and the year after an adjustment, its period reads the same as when it was filed', () => {
    // 2025, with its adjustment, as the period before 2026.
    const c = company({ filings: [FILED_2024] });
    const y2026 = periodAccounts({ src: source(c, [j]), company: c, engine, today: '2027-02-01', period: '2026-12-31' })!;
    const y2025 = accounts([j], '2025-12-31');
    expect(y2026.comparative!.restated).toBeUndefined();
    expect(y2026.profitAndLoss.prior!.profit).toBe(y2025.profitAndLoss.profit);
    expect(line(y2026, 'K').prior).toBe(filingLines(y2025).K);
    expect(y2026.priorPeriodAdjustments).toBeUndefined();
  });
});

describe('what is made from the accounts', () => {
  const j = adjustment();
  const books: Partial<NonNullable<Company['books']>> = {
    filings: [FILED_2024],
    employees: [{ periodEnd: '2024-12-31', average: 1 }, { periodEnd: '2025-12-31', average: 1 }],
    accountsNotes: [{ periodEnd: '2025-12-31', offBalanceSheet: { none: true }, commitments: { none: true }, directors: { none: true }, notExcluded: true, particulars: { registeredIn: 'scotland', type: 'private-limited-by-shares', notWoundUp: true }, approvalDate: '2026-02-20', signingDirector: 'Jo Example', registeredOffice: '1 Example Street' }],
  };
  it('the filing sheet and the iXBRL file carry the restatement and its note', () => {
    const c = company(books);
    const v = companyFiling({ src: source(c, [j]), company: c, engine, today: TODAY, period: '2025-12-31' })!;
    expect(v.comparative).toMatchObject({ restated: true });
    expect(v.sheet.find((l) => l.key === 'K')!.prior).toBe(8_250);
    expect(v.ready).toBe(true);
    const xml = accountsIxbrl(v);
    expect(xml).toContain('31 December 2024<br/>Restated');
    expect(xml).toMatch(/core:GeneralDescriptionPriorPeriodPolicyChangeAdjustmentsTheirEffect"[^>]*>Prior period adjustment\. The comparative figures/);
    expect(xml).toMatch(/core:NetAssetsLiabilities" contextRef="prior-instant"[^>]*>8,250</);
  });
  it('Corporation Tax leaves it out of the period it was made in, and says both periods to look at', () => {
    const c = company();
    const ct = (journals: Journal[], period: string) => companyCorporationTax({ src: source(c, journals), company: c, engine, today: TODAY, period })!.computation!;
    const [with2025, without] = [ct([j], '2025-12-31'), ct([], '2025-12-31')];
    expect(with2025.tax).toEqual(without.tax);
    expect(with2025.notes.map((x) => x.text).join(' ')).toMatch(/Prior-period adjustments made in this period, less profit by £450\.00, are not in it/);
    expect(ct([j], '2024-12-31').notes.map((x) => x.text).join(' ')).toMatch(/later prior-period adjustment corrects this period’s accounts, less profit by £450\.00/);
  });
});

describe('one that does not fit', () => {
  const b = company().books!;
  const why = (j: Journal) => priorPeriodProblem(b, j);
  it('is refused in words: its own period, no such period, an opening balance, a cover, a fixed asset', () => {
    expect(why(adjustment())).toBeUndefined();
    expect(why(adjustment('2025-12-31'))).toMatch(/corrected with an ordinary journal/);
    expect(why(adjustment('2024-06-30'))).toMatch(/not an accounting period/);
    expect(why(adjustment('2024-12-31', undefined, { opening: true }))).toMatch(/one or the other/);
    expect(why(adjustment('2024-12-31', [{ ledger: 'rent', amount: 5, covers: { from: '2024-01-01', to: '2024-12-31' } }, { ledger: 'accruals', amount: -5 }]))).toMatch(/covers no period/);
    expect(why(adjustment('2024-12-31', [{ ledger: 'fixed-assets:computer:cost', amount: 500, asset: { class: 'computer', months: 36 } }, { ledger: 'small-equipment', amount: -500 }]))).toMatch(/fixed asset/);
  });
  it('left by a hand edit posts nothing, and is a check', () => {
    const c = company();
    const { postings, checks } = companyLedger(source(c, [adjustment('2025-12-31')]), CO);
    expect(postings.some((p) => p.source.kind === 'journal')).toBe(false);
    expect(checks).toEqual([expect.objectContaining({ kind: 'journal-invalid' })]);
  });
  it('an ordinary journal is as it was', () => {
    expect(JournalInputSchema.parse({ date: '2025-01-01', memo: 'x', lines: [{ ledger: 'rent', amount: 1 }, { ledger: 'accruals', amount: -1 }] })).toEqual({ date: '2025-01-01', memo: 'x', lines: [{ ledger: 'rent', amount: 1 }, { ledger: 'accruals', amount: -1 }] });
  });
});

describe('as a property', () => {
  it('any adjustments: this period’s profit and every filed period stay, the sheet balances, and original + adjustments = restated', () => {
    const codes = ['turnover', 'professional-fees', 'rent', 'debtors:other', 'creditors:trade', 'retained-earnings'] as const;
    const draw = fc.array(fc.record({ year: fc.constantFrom('2023-12-31', '2024-12-31'), a: fc.constantFrom(...codes), b: fc.constantFrom(...codes), pence: fc.integer({ min: -500_000, max: 500_000 }).filter((x) => x !== 0) }), { minLength: 1, maxLength: 5 });
    const plain = accounts([], '2025-12-31');
    fc.assert(
      fc.property(draw, (list) => {
        const js = list.map((d) => adjustment(d.year, [{ ledger: d.a, amount: fromMinor(d.pence) }, { ledger: d.b, amount: fromMinor(-d.pence) }]));
        const a = accounts(js, '2025-12-31');
        expect(a.profitAndLoss.profit).toBe(plain.profitAndLoss.profit);
        expect(a.balanceSheet.balances).toBe(true);
        const o = a.priorPeriodAdjustments!.openingReserves;
        expect(o.original).toBe(870_000);
        expect(o.original + o.adjustment).toBe(o.restated);
        expect(a.balanceSheet.capital.reserve.exact).toBe(o.restated + plain.profitAndLoss.profit);
        expect(accounts(js, '2024-12-31')).toEqual(accounts([], '2024-12-31'));
      }),
      { numRuns: 40 },
    );
  });
});

describe('through the app', () => {
  let app: App;
  let dir: string;
  const headers = { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' };
  const call = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) => app.app.request(`http://localhost${url}`, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-ppa-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
    await app.ctx.store.setCompanies([company({ filings: [FILED_2024], lockedThrough: '2024-12-31' })]);
    await app.ctx.store.setAccounts(ACCOUNTS);
    await app.ctx.store.addTransactions(ROWS, 'test');
    await app.ctx.store.addBalances(BALANCES, 'test');
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { date, memo, lines, priorPeriodAdjustment } = adjustment();
  const url = `/api/company-books/${CO}/prior-period-adjustments`;

  it('corrects a filed and locked period from a later one, and refuses to post into it', async () => {
    const filedBefore = await (await call('GET', `/api/companies/${CO}/accounts?period=2024-12-31`)).text();
    expect((await call('POST', url, { journal: { date: '2024-11-30', memo, lines, priorPeriodAdjustment: { ...priorPeriodAdjustment, forPeriodId: '2023-12-31' } } })).status).toBe(409);
    expect((await call('POST', url, { journal: { date, memo, lines } })).status).toBe(400);
    expect((await call('POST', url, { journal: { date, memo, lines, priorPeriodAdjustment: { forPeriodId: '2025-12-31', reason: 'x' } } })).status).toBe(422);
    // The journals' own route checks one too.
    expect((await call('POST', `/api/companies/${CO}/journals`, { journal: { date, memo, lines, priorPeriodAdjustment: { forPeriodId: '2025-12-31', reason: 'x' } } })).status).toBe(422);
    const made = await call('POST', url, { journal: { date, memo, lines, priorPeriodAdjustment } });
    expect(made.status).toBe(201);
    expect(await (await call('GET', `/api/companies/${CO}/accounts?period=2024-12-31`)).text()).toBe(filedBefore);
    const got = (await (await call('GET', `${url}?period=2025-12-31`)).json()) as { adjustments: PriorPeriodAdjustmentsView; comparative: { restated: boolean } };
    expect(got.adjustments.openingReserves).toEqual({ original: 870_000, adjustment: -45_000, restated: 825_000 });
    expect(got.comparative.restated).toBe(true);
    expect(((await (await call('GET', `${url}?period=2024-12-31`)).json()) as { adjustments: unknown }).adjustments).toBeNull();
    expect((await call('GET', `${url}?period=last`)).status).toBe(400);
  });

  it('sets the VAT schemes on their own, and the settings form leaves them alone', async () => {
    const vat = { registeredFrom: '2025-01-01', scheme: 'cash' as const, schedule: [{ from: '2025-01-01', stagger: 'quarterly-1' as const }] };
    const { incorporatedOn, accountingReferenceDate, tradeStartedOn } = company().books!;
    const setup = { incorporatedOn, accountingReferenceDate, tradeStartedOn, periods: [], ctPeriods: [], lockedThrough: '2024-12-31' };
    const scheme = `/api/company-books/${CO}/vat/scheme`;
    expect((await call('PUT', scheme, { scheme: 'standard', schemeHistory: [] })).status).toBe(422);
    expect((await call('PUT', `/api/companies/${CO}/books`, { books: { ...setup, vat } })).status).toBe(200);
    const history = [{ effectiveFrom: '2025-07-01', scheme: 'flat-rate', flatRateSector: 'photography' }];
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: [{ effectiveFrom: '2025-07-01', scheme: 'flat-rate' }] })).status).toBe(422);
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: history })).status).toBe(200);
    // The form knows only of cash accounting: saving it keeps the schemes.
    expect((await call('PUT', `/api/companies/${CO}/books`, { books: { ...setup, vat } })).status).toBe(200);
    const got = (await (await call('GET', scheme)).json()) as { schemeHistory: unknown; now: { scheme: string }; sectors: { id: string; percent: number }[] };
    expect(got).toMatchObject({ schemeHistory: history, now: { scheme: 'flat-rate' } });
    expect(got.sectors.find((s) => s.id === 'it-consultancy')!.percent).toBe(14.5);
    const { token } = await app.ctx.tokens.create({ name: 'Reader', scopes: ['records'], days: 7 });
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: [] }, { authorization: `Bearer ${token}` })).status).toBe(403);
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: [] })).status).toBe(200);
    expect(app.ctx.store.company(CO)!.books!.vat!.schemeHistory).toBeUndefined();
  });

  it('never moves a VAT return filed unsaid: not by the schemes, the settings or a proposal, until the owner confirms each', async () => {
    const { store } = app.ctx;
    const was = store.company(CO)!;
    const vat = { registeredFrom: '2025-01-01', scheme: 'cash' as const, schedule: [{ from: '2025-01-01', stagger: 'quarterly-1' as const }] };
    const row: Transaction = { ...tx('2025-02-20', 1_200, 'EXAMPLE CLIENT LTD INV 4', 'turnover'), books: { ledger: 'turnover', vat: { amount: 200, treatment: 'standard' }, setBy: 'user' } };
    await store.addTransactions([row], 'test');
    const filing: CompanyFiling = { id: 'fil_00000000000b', kind: 'vat', periodStart: '2025-01-01', periodEnd: '2025-03-31', filedOn: '2025-05-01', figures: { vatDueSales: 200, vatDueAcquisitions: 0, totalVatDue: 200, vatReclaimedCurrPeriod: 0, netVatDue: 200, totalValueSalesExVAT: 1_000, totalValuePurchasesExVAT: 0, totalValueGoodsSuppliedExVAT: 0, totalAcquisitionsExVAT: 0 }, addedBy: 'owner' };
    const books = { ...was.books!, vat, filings: [...was.books!.filings, filing] };
    await store.updateCompany(CO, (c) => ({ ...c!, books }), 'test');
    const scheme = `/api/company-books/${CO}/vat/scheme`;
    const kept = () => store.company(CO)!.books!.vat;
    const flat = [{ effectiveFrom: '2025-01-01', scheme: 'flat-rate', flatRateSector: 'photography' }];

    // The schemes: refused, naming the return, its scheme and its boxes; nothing written.
    const refused = await call('PUT', scheme, { scheme: 'cash', schemeHistory: flat });
    expect(refused.status).toBe(422);
    const body = (await refused.json()) as { error: string; code: string; filedPeriods: FiledVatChange[] };
    expect(body).toMatchObject({ code: 'filed-vat-periods', filedPeriods: [{ periodEnd: '2025-03-31', scheme: { before: 'cash', after: 'flat-rate' } }] });
    expect(body.filedPeriods[0]!.boxes!.find((b) => b.box === 1)).toEqual({ box: 1, before: 20_000, after: 13_200 });
    expect(body.error).toMatch(/return to 31 Mar 2025: Cash accounting would become Flat Rate Scheme, box 1 £200\.00 would become £132\.00/);
    expect(kept()).toEqual(vat);
    // Confirming another period is not confirming this one.
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: flat, confirmFiledPeriods: ['2025-06-30'] })).status).toBe(422);
    // One from after the return is nobody's to confirm.
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: [{ ...flat[0], effectiveFrom: '2025-04-01' }] })).status).toBe(200);
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: [] })).status).toBe(200);

    // The settings: registered from a later day, the return would be for no VAT period of its own. Quarters
    // that end in other months leave it as it is: a return filed keeps its own days.
    const { incorporatedOn, accountingReferenceDate, tradeStartedOn } = books;
    const setup = { incorporatedOn, accountingReferenceDate, tradeStartedOn, periods: [], ctPeriods: [], lockedThrough: '2024-12-31' };
    expect((await call('PUT', `/api/companies/${CO}/books`, { books: { ...setup, vat: { ...vat, schedule: [{ from: '2025-01-01', stagger: 'quarterly-2' as const }] } } })).status).toBe(200);
    const moved = { ...setup, vat: { ...vat, registeredFrom: '2025-02-01', schedule: [{ from: '2025-02-01', stagger: 'quarterly-1' as const }] } };
    const settings = await call('PUT', `/api/companies/${CO}/books`, { books: moved });
    expect(settings.status).toBe(422);
    expect(((await settings.json()) as { filedPeriods: FiledVatChange[] }).filedPeriods).toEqual([{ periodEnd: '2025-03-31', gone: true }]);
    expect((await call('PUT', `/api/companies/${CO}/books`, { books: { ...setup, vat } })).status).toBe(200);

    // An agent's proposal cannot, over books an agent set.
    await store.updateCompany(CO, (c) => ({ ...c!, books: { ...c!.books!, setBy: 'agent' } }), 'test');
    const { token } = await app.ctx.tokens.create({ name: 'Fixer', scopes: ['records'], days: 7 });
    const propose = (books: object) => call('POST', '/api/proposals', { title: 'VAT', summary: 'Its VAT.', changes: [{ kind: 'set_company_books', why: 'Its certificate.', company: CO, books, was: store.company(CO)!.books!.updatedAt }] }, { authorization: `Bearer ${token}` });
    const proposed = await propose({ ...setup, vat: { ...vat, schemeHistory: flat } });
    expect(proposed.status).toBe(422);
    expect(JSON.stringify(await proposed.json())).toMatch(/return to 31 Mar 2025.*Only you can confirm that/);

    // Confirmed, by the period or for all, it is written.
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: flat, confirmFiledPeriods: ['2025-03-31'] })).status).toBe(200);
    expect(kept()!.schemeHistory).toEqual(flat);
    expect((await call('PUT', scheme, { scheme: 'cash', schemeHistory: [], confirmFiledPeriods: true })).status).toBe(200);
    await store.updateCompany(CO, () => was, 'test');
  });

  it('warns on setting a flat rate with more turnover than joining it allows', async () => {
    const { store } = app.ctx;
    const was = store.company(CO)!;
    await store.updateCompany(CO, (c) => ({ ...c!, books: { ...c!.books!, vat: { registeredFrom: '2025-01-01', scheme: 'standard', schedule: [{ from: '2025-01-01', stagger: 'quarterly-1' }] } } }), 'test');
    const big: Transaction = { ...tx('2025-03-20', 180_006, 'EXAMPLE CLIENT LTD INV 5', 'turnover'), books: { ledger: 'turnover', vat: { amount: 30_001, treatment: 'standard' }, setBy: 'user' } };
    await store.addTransactions([big], 'test');
    const scheme = `/api/company-books/${CO}/vat/scheme`;
    const set = await call('PUT', scheme, { scheme: 'standard', schemeHistory: [{ effectiveFrom: '2025-07-01', scheme: 'flat-rate', flatRateSector: 'photography' }] });
    expect(set.status).toBe(200);
    expect(((await set.json()) as { warnings: string[] }).warnings).toEqual([expect.stringMatching(/joined the Flat Rate Scheme on 1 Jul 2025.*£150,000 or less/)]);
    expect(((await (await call('GET', scheme)).json()) as { warnings: string[] }).warnings).toHaveLength(1);
    await store.updateCompany(CO, () => was, 'test');
  });
});
