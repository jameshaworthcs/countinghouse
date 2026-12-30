// Relief at source that only a pension statement shows (docs/FORMULAS.md §11 and §20): it goes in TR 4 box 1 and
// widens the basic rate band, whatever kind of pension it is on. Everything here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, pensionTotals } from '../src/server/analytics/allowances';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { figureId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Account, Figure, Transaction } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';

const stamp = '2026-05-01T00:00:00+00:00';
const NOW = '2026-11-25';
const account = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: `Example ${id}`, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2020-01-01', createdAt: stamp, updatedAt: stamp, ...extra });
const figure = (kind: Figure['kind'], amount: number, payer: string, extra: Partial<Figure> = {}): Figure => ({ id: figureId(kind, amount, '2025/26', payer, kind, extra.accountId ?? ''), kind, label: kind, amount, currency: 'GBP', taxYear: '2025/26', payer, periodStart: '2025-04-06', periodEnd: '2026-04-05', source: {}, createdAt: stamp, ...extra });

let n = 0;
const row = (accountId: string, date: string, amount: number, category: string): Transaction => ({ id: `tx_${String(n++).padStart(16, '0')}`, accountId, date, amount, currency: 'GBP', description: 'PAYMENT', category, source: {} });

describe('relief at source on a pension statement', () => {
  let dir: string;
  let store: Store;
  const view = () => taxReturn(store, '2025/26', undefined, NOW)!;
  const box = () => view().pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR4:1')!;
  const statement = (paid: number, relief: number, extra: Partial<Figure> = {}) => [figure('pension_contribution_employee', paid, 'Example Pensions', extra), figure('pension_tax_relief', relief, 'Example Pensions', extra)];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-statement-relief-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.addFigures([figure('gross_pay', 60_000, 'Oak Fabrication Ltd'), figure('tax_deducted', 11_432, 'Oak Fabrication Ltd')], 'test: P60');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('of a pension with no account here is claimed, not a nil', async () => {
    // £37,700 × 20% + £9,730 × 40% = £11,432.
    expect(view().owed.liability).toBe(11_432);
    await store.addFigures(statement(800, 200), 'test: statement');
    expect(box()).toMatchObject({ state: 'records', entered: '1000.00', trace: [{ label: 'Example Pensions', amount: 1000 }] });
    expect(box().basis).toContain('What you paid into personal pensions yourself');
    // £1,000 moves from 40% to 20%: £200 back.
    expect(view().owed).toMatchObject({ liability: 11_232, balance: -200 });
    // The year's band and the prep's own item agree with the return.
    expect(allowances(store, '2025/26', NOW).taxBand.lines.find((l) => l.kind === 'extension')).toMatchObject({ amount: 1000 });
    expect(selfAssessment(store, '2025/26').sections.flatMap((s) => s.items).find((i) => i.id === 'pension-ras')).toMatchObject({ amount: 1000, status: 'check', sources: [{ type: 'figure', amount: 800 }, { type: 'figure', amount: 200 }] });
  });

  it('of a workplace pension not marked as relief at source is claimed too, beside a SIPP’s, each once', async () => {
    await store.setAccounts([account('workplace', 'workplace_pension'), account('sipp', 'sipp')]);
    await store.addFigures([...statement(800, 200, { accountId: 'workplace' }), ...statement(1_600, 400, { accountId: 'sipp' })], 'test: statements');
    expect(box()).toMatchObject({ entered: '3000.00' });
    expect(box().trace.map((t) => t.label).sort()).toEqual(['Example sipp', 'Example workplace']);
    // £3,000 from 40% to 20%.
    expect(view().owed.liability).toBe(10_832);
  });

  it('is not claimed where the statement shows none: contributions taken from pay before tax', async () => {
    await store.setAccounts([account('workplace', 'workplace_pension')]);
    await store.addFigures([...statement(800, 0, { accountId: 'workplace' }), figure('pension_contribution_employee', 500, 'Other Pensions')], 'test: net pay');
    expect(box()).toMatchObject({ state: 'nil', entered: '' });
    expect(view().owed.liability).toBe(11_432);
  });

  describe('that names no account, beside a SIPP with the money on its own rows', () => {
    const vanguard = { id: 'vanguard', name: 'Vanguard', kind: 'investment_platform' as const };
    const paid = (net: number, relief: number, accountId = 'sipp') => store.addTransactions([row(accountId, '2025-09-01', net, 'contribution'), row(accountId, '2025-10-20', relief, 'tax-relief')], 'test: rows');
    const total = () => pensionTotals(store, taxYear(2025)).personalGross;

    it('is the same money: claimed once, whether it was typed or imported', async () => {
      await store.setAccounts([account('sipp', 'sipp')]);
      await paid(800, 200);
      expect(box()).toMatchObject({ entered: '1000.00' });
      await store.addFigures(statement(800, 200), 'test: typed');
      expect(box()).toMatchObject({ state: 'records', entered: '1000.00', trace: [{ label: 'Example sipp' }] });
      // £1,000 from 40% to 20%, not £2,000.
      expect(view().owed.liability).toBe(11_232);
      expect(total()).toBe(100_000);
      await store.addFigures(statement(800, 200, { source: { importId: 'imp_statement' }, label: 'Imported' }).map((f, i) => ({ ...f, id: `fig_000000000000000${i}` })), 'test: imported');
      expect(box()).toMatchObject({ state: 'records', entered: '1000.00' });
      expect(total()).toBe(100_000);
    });

    it('is that of the one relief at source account at its provider, when it has all the rows do', async () => {
      await store.setInstitutions([vanguard]);
      await store.setAccounts([account('sipp', 'sipp', { institutionId: 'vanguard' })]);
      await paid(800, 200);
      await store.addFigures(statement(1_600, 400, { payer: 'Vanguard' }), 'test: typed');
      expect(box()).toMatchObject({ state: 'records', entered: '2000.00', trace: [{ label: 'Example sipp' }] });
    });

    it('is not added, and is to check, when it may be the same money', async () => {
      await store.setAccounts([account('sipp', 'sipp')]);
      await paid(1_600, 400);
      await store.addFigures(statement(800, 200), 'test: typed');
      expect(box()).toMatchObject({ state: 'check', entered: '2000.00' });
      expect(box().check).toContain('£1,000.00 on a statement from Example Pensions is not in this figure');
      expect(box().check).toContain('Example sipp');
      expect(view().owed.liability).toBe(11_032);
      expect(selfAssessment(store, '2025/26').sections.flatMap((s) => s.items).find((i) => i.id === 'pension-ras')!.notes.join(' ')).toContain('is not in this figure');
    });

    it('is another pension’s when its provider is another: both are claimed', async () => {
      await store.setInstitutions([vanguard]);
      await store.setAccounts([account('sipp', 'sipp', { institutionId: 'vanguard' })]);
      await paid(800, 200);
      await store.addFigures(statement(800, 200, { payer: 'Aviva' }), 'test: typed');
      expect(box()).toMatchObject({ state: 'records', entered: '2000.00' });
    });
  });

  it.each(['net_pay', 'salary_sacrifice'] as const)('is not claimed on an account you marked as %s, and that is said', async (method) => {
    await store.setAccounts([account('workplace', 'workplace_pension', { pension: { method } })]);
    await store.addFigures(statement(800, 200, { accountId: 'workplace' }), 'test: statement');
    expect(box()).toMatchObject({ state: 'check', value: null });
    expect(box().check).toContain('Example workplace');
    expect(box().check).toContain(method === 'net_pay' ? 'net pay' : 'salary sacrifice');
    expect(view().owed.liability).toBe(11_432);
    expect(view().readiness.blockers.map((b) => b.key)).toContain('TR4:1');
    expect(allowances(store, '2025/26', NOW).taxBand.lines.some((l) => l.kind === 'extension')).toBe(false);
    expect(selfAssessment(store, '2025/26').sections.flatMap((s) => s.items).find((i) => i.id === 'pension-ras')).toMatchObject({ amount: null, status: 'check' });
    // Your own figure settles it.
    await store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: { 'TR4:1': { value: 1000, updatedAt: stamp } }, updatedAt: stamp }], 'test: yours');
    expect(box()).toMatchObject({ state: 'yours', value: 1000 });
  });
});
