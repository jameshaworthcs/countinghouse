// The income Tax → Allowances tapers the pension allowance by, for contributions of more than you earn
// (docs/FORMULAS.md §11, "Taper"), the same as the Planning Lab's (§23). Every figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, pensionTaperIncome } from '../src/server/analytics/allowances';
import { Store } from '../src/server/store';
import { defaultCategories } from '../src/shared/categories';
import { emptyTaxInputs, taxOutcome, type TaxInputs } from '../src/shared/planning';
import type { Account, Figure } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const YEAR = '2025/26';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
let n = 0;
const fig = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${(n++).toString(16).padStart(16, '0')}`, kind, label: kind, amount, currency: 'GBP', taxYear: YEAR, source: {}, createdAt: stamp, ...extra });
const p60 = (amount: number) => fig('gross_pay', amount, { payer: 'Example Ltd', label: 'P60', periodStart: '2025-04-06', periodEnd: '2026-04-05' });
/** What you paid into the SIPP, with its relief, and what an employer did. */
const paid = (gross: number, employer = 0) => [fig('pension_contribution_employee', gross, { accountId: 'sipp', payer: 'Example SIPP' }), ...(employer ? [fig('pension_contribution_employer', employer, { accountId: 'sipp', payer: 'Example SIPP' })] : [])];
const dividends = (amount: number) => fig('dividends_paid', amount, { payer: 'Example plc' });

describe('threshold income on Tax → Allowances', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-ti-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setCategories(defaultCategories());
    await store.setAccounts([acct('sipp', 'sipp')]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const pension = (label = YEAR) => allowances(store, label, '2026-12-20').pension;
  const plan = (x: Partial<TaxInputs>) => taxOutcome({ ...emptyTaxInputs(2025), pensionMethod: 'relief-at-source', ...x }).pension;

  it('keeps contributions above earnings, which have no relief, so the allowance is tapered as Planning has it', async () => {
    await store.addFigures([p60(12_570), dividends(230_000), ...paid(60_000, 40_000)], 'test');
    // £242,570 less the £12,570 that has relief; £282,570 with the employer's is £22,570 over £260,000.
    const p = pension();
    expect(p).toMatchObject({ total: 100_000, annualAllowance: 48_715 });
    expect(p.annualAllowance).toBe(plan({ pay: 12_570, ukDividends: 230_000, pension: 60_000, employerPension: 40_000 }).allowance);
    expect(p.notes[0]).toContain('your threshold income about £230,000, over £200,000');
  });

  it('draws more of what earlier years left when that taper leaves the year over', async () => {
    const before = [fig('pension_contribution_employer', 5_000, { taxYear: '2024/25', accountId: 'sipp', payer: 'Example SIPP' }), fig('gross_pay', 50_000, { taxYear: '2024/25', payer: 'Example Ltd', label: 'P60', periodStart: '2024-04-06', periodEnd: '2025-04-05' })];
    await store.addFigures([...before, p60(12_570), dividends(230_000), ...paid(60_000, 40_000)], 'test');
    // £100,000 is £51,285 over £48,715, taken from the £55,000 that 2024/25 left.
    expect(pension('2026/27').carryForward.find((c) => c.taxYear === '2024/25')!.unused).toBe(3_715);
  });

  it('counts what pay known only in part could be as earnings too, so relief on it raises no doubt', async () => {
    await store.setAccounts([...store.accounts, acct('current', 'current')]);
    await store.addTransactions([{ id: 'tx_00000000000000aa', accountId: 'current', date: '2025-09-30', amount: 50_000, currency: 'GBP', description: 'EXAMPLE EMPLOYER', category: 'salary', source: {} }], 'test');
    await store.addFigures([dividends(160_000), ...paid(90_000, 40_000)], 'test');
    // At most £94,339 of pay: all £90,000 has relief then, and threshold income is £164,339, not £204,339.
    const p = pension();
    expect(p.annualAllowance).toBe(60_000);
    expect(p.notes.join(' ')).not.toContain('The tapered annual allowance may apply');
  });

  it('does not count rent as earnings, but does count profits', async () => {
    await store.addFigures([p60(10_000), fig('rental_income', 220_000, { payer: 'Example Lettings' }), ...paid(50_000, 60_000)], 'test');
    expect(pension()).toMatchObject({ annualAllowance: 45_000 });
    // £51,000 of trading income is £50,000 over the trading allowance: all £50,000 paid in now has relief.
    await store.addFigures([fig('self_employment_income', 51_000)], 'test');
    expect(pension().notes[0]).toContain('your threshold income about £230,000');
  });

  it('makes no taper of contributions within what you earn', async () => {
    await store.addFigures([p60(230_000), ...paid(40_000, 60_000)], 'test');
    expect(pension()).toMatchObject({ annualAllowance: 60_000 });
  });

  it('takes the salary in Settings less what is taken from it before tax as what you earn', () => {
    const scheme = (key: string, x: object) => ({ key, accountId: key, label: key, personal: 0, personalGross: 0, employer: 0, relief: 0, reliefAtSource: false, source: 'transactions' as const, transactionIds: [], figureIds: [], ...x });
    const method = { net: 'net_pay', swap: 'salary_sacrifice' } as Record<string, string>;
    const store = { account: (id: string) => ({ pension: { method: method[id] } }), profile: { grossSalary: 50_000 } } as unknown as Parameters<typeof pensionTaperIncome>[0];
    const schemes = [scheme('net', { personal: 1_000_000 }), scheme('swap', { personal: 500_000 }), scheme('sipp', { reliefAtSource: true, personal: 4_800_000, personalGross: 6_000_000 })];
    // £50,000 less £10,000 and £5,000 is £35,000 of pay to have relief on: £300,000 − £10,000 − £35,000.
    expect(pensionTaperIncome(store, { basis: 'estimate', total: 300_000, earnings: 50_000 }, { schemes, employer: 0 }).threshold).toBe(255_000);
    // A P60's pay is after both already: £285,000 − £35,000 + the £5,000 given up.
    expect(pensionTaperIncome(store, { basis: 'documents', total: 285_000, earnings: 35_000 }, { schemes, employer: 0 }).threshold).toBe(255_000);
  });

  it('has the same threshold and adjusted income as Planning, for any income and contribution', () => {
    const pounds = fc.integer({ min: 0, max: 300_000 });
    const store = { account: () => undefined, profile: {} } as unknown as Parameters<typeof pensionTaperIncome>[0];
    fc.assert(
      fc.property(pounds, pounds, pounds, pounds, pounds, pounds, (pay, selfEmployment, property, ukDividends, pension, employerPension) => {
        const schemes = [{ key: 'sipp', label: 'sipp', personal: pension * 80, personalGross: pension * 100, employer: employerPension * 100, relief: pension * 20, reliefAtSource: true, source: 'transactions' as const, transactionIds: [], figureIds: [] }];
        const app = pensionTaperIncome(store, { basis: 'documents', total: pay + selfEmployment + property + ukDividends, earnings: pay + selfEmployment }, { schemes, employer: employerPension * 100 });
        const lab = plan({ pay, selfEmployment, property, ukDividends, pension, employerPension });
        expect([app.threshold, app.adjusted]).toEqual([lab.thresholdIncome, lab.adjustedIncome]);
      }),
      { numRuns: 300 },
    );
  });
});
