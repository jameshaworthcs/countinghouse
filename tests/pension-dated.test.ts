// A pension statement that gives its days and no tax year: Settings → Tax documents lists it by the day it ends, and
// the allowance and the return count it there too, once (docs/FORMULAS.md §11). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, pensionTotals, reliefAtSource } from '../src/server/analytics/allowances';
import { taxDocuments } from '../src/server/analytics/taxdocuments';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { Store } from '../src/server/store';
import { EmploymentSchema, type Account, type Figure, type Transaction } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';

const stamp = '2026-06-01T09:00:00+01:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
const [YOURS, EMPLOYER, RELIEF] = ['pension_contribution_employee', 'pension_contribution_employer', 'pension_tax_relief'] as const;
const DAYS = { periodStart: '2025-04-06', periodEnd: '2026-04-05' };
const Q2 = { periodStart: '2025-07-01', periodEnd: '2025-09-30' };
let n = 0;
const hex = () => (++n).toString(16).padStart(16, '0');
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: `Example ${id}`, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2020-01-01', createdAt: stamp, updatedAt: stamp, ...extra });
const fig = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'GBP', payer: 'Example Pensions', source: {}, createdAt: stamp, ...extra });
const tx = (date: string, amount: number, category: string): Transaction => ({ id: `tx_${hex()}`, accountId: 'sipp', date, amount, currency: 'GBP', description: category, category, source: {} });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-pension-dated-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('sipp', 'sipp')]);
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const sipp = { accountId: 'sipp' };
const add = (...figures: Figure[]) => store.addFigures(figures, 'test: figures');
const pension = (year = YEAR) => allowances(store, year, NOW).pension;
/** What Settings → Tax documents has in total, over the pension kinds. */
const listed = (year = YEAR) => taxDocuments(store, year, NOW).other.filter((g) => g.kind.startsWith('pension_')).reduce((x, g) => x + g.total, 0);
const claimed = () => reliefAtSource(store, taxYear(2025)).personalGross;
const box = () => taxReturn(store, YEAR, undefined, NOW)!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR4:1')!;

describe('a pension statement with its days and no tax year', () => {
  it('counts in the year its last day is in, on Allowances and the return as in Tax documents', async () => {
    await add(fig(YOURS, 4000, { ...sipp, ...DAYS }), fig(RELIEF, 1000, { ...sipp, ...DAYS }), fig(EMPLOYER, 600, { ...sipp, ...DAYS }));
    expect(listed()).toBe(5600);
    expect(pension()).toMatchObject({ personal: 4000, relief: 1000, employer: 600, total: 5600 });
    expect(claimed()).toBe(5000);
    expect(box().value).toBe(5000);
    // Its days are all of the year, so the year is known.
    expect(pension()).toMatchObject({ missing: [] });
    expect(pension('2026/27')).toMatchObject({ total: 0 });
    expect(pension('2026/27').carryForward.at(-1)).toMatchObject({ taxYear: YEAR, unused: 54_400 });
  });

  it('counts once beside the figures that name the year, whichever of them says the account', async () => {
    const named = { ...sipp, taxYear: YEAR };
    await add(fig(YOURS, 4000, named), fig(RELIEF, 1000, named));
    for (const who of [sipp, {}, { ...sipp, payer: 'Example Pensions Scheme' }]) await add(fig(YOURS, 4000, { ...who, ...DAYS }), fig(RELIEF, 1000, { ...who, ...DAYS }));
    // A quarter of it is in it too.
    await add(fig(YOURS, 900, { ...sipp, ...Q2 }));
    expect(pension()).toMatchObject({ personal: 4000, relief: 1000, total: 5000 });
    expect([listed(), claimed()]).toEqual([5000, 5000]);
  });

  it('counts once when no copy names the year, and adds up quarters', async () => {
    await add(fig(YOURS, 300, { ...sipp, ...Q2 }), fig(YOURS, 300, { ...sipp, ...Q2 }), fig(YOURS, 200, { ...sipp, periodStart: '2025-10-01', periodEnd: '2025-12-31' }));
    expect([pension().total, listed()]).toEqual([500, 500]);
  });

  it('stands for its account’s own payments when it has the days of all of them', async () => {
    await store.addTransactions([tx('2025-06-10', 4000, 'contribution'), tx('2025-08-20', 1000, 'tax-relief')], 'test');
    await add(fig(YOURS, 4000, { ...sipp, ...DAYS }), fig(RELIEF, 1000, { ...sipp, ...DAYS }));
    expect(pension().total).toBe(5000);
    expect(listed()).toBe(5000);
  });

  it('never takes the place of payments on days it is not for', async () => {
    await store.addTransactions([tx('2025-05-10', 800, 'contribution'), tx('2025-06-20', 200, 'tax-relief'), tx('2025-08-10', 800, 'contribution'), tx('2025-09-20', 200, 'tax-relief')], 'test');
    await add(fig(YOURS, 800, { ...sipp, ...Q2 }), fig(RELIEF, 200, { ...sipp, ...Q2 }));
    expect(pension().total).toBe(2000);
    expect(pension().notes.join(' ')).toContain('for only some of the days with payments on Example sipp');
    expect(box()).toMatchObject({ value: 2000, state: 'check' });
  });

  it('is left out, and said, when its days are in two tax years or it has only a date', async () => {
    await add(fig(YOURS, 1200, { ...sipp, periodStart: '2025-01-01', periodEnd: '2025-12-31' }), fig(RELIEF, 70, { ...sipp, date: '2025-09-01' }));
    expect([pension().total, pension('2024/25').total]).toEqual([0, 0]);
    for (const why of ['its days are in more than one.', 'only a date']) expect(pension().notes.join(' ')).toContain(why);
    // What cannot count keeps nothing else out: a quarter inside those days does.
    await add(fig(YOURS, 300, { ...sipp, ...Q2 }));
    expect(pension().total).toBe(300);
    // A total since the pension was opened is of no year, as before.
    await add(fig(YOURS, 9000, { ...sipp, periodEnd: '2025-09-01' }));
    expect(pension().total).toBe(300);
  });

  it('leaves the year unknown when it is for only part of it', async () => {
    await add(fig(YOURS, 300, { ...sipp, ...Q2 }));
    expect(pension()).toMatchObject({ total: 300 });
    expect(pension().missing).not.toEqual([]);
    expect(pension('2026/27').carryForward.at(-1)).toMatchObject({ taxYear: YEAR, unused: null });
    await store.setAccounts([]);
    expect(pension('2026/27').carryForward.at(-1)).toMatchObject({ unused: null, basis: expect.stringContaining('not fully known') as string });
  });

  it('is not added to the pension on payslips, which it may be', async () => {
    await store.setEmployments([EmploymentSchema.parse({ id: 'oak', employer: 'Oak Fabrication Ltd', createdAt: stamp, updatedAt: stamp })]);
    await add(fig(YOURS, 150, { employmentId: 'oak', payer: 'Oak Fabrication Ltd', taxYear: YEAR, periodStart: '2025-08-01', periodEnd: '2025-08-31', date: '2025-08-31' }), fig(YOURS, 450, Q2));
    expect(pension()).toMatchObject({ total: 150 });
    expect(pension().notes.join(' ')).toContain('may be for the pension on your payslips');
    expect(pensionTotals(store, taxYear(2025)).unsure).toHaveLength(1);
  });
});
