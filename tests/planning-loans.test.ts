import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { Coverage } from '../src/server/analytics/coverage';
import { investments } from '../src/server/analytics/investments';
import { planningDefaults } from '../src/server/analytics/planning';
import { Store } from '../src/server/store';
import { taxOutcome } from '../src/shared/planning';

/** The tax plan a return of these answers starts, for 2025/26. */
async function planFrom(answers: Record<string, string | number | boolean>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'planning-loans-'));
  const store = await Store.open(path.join(dir, 'data'));
  try {
    const on = '2026-01-01';
    const updatedAt = '2026-01-01T00:00:00+00:00';
    await store.setProfile({ ...store.profile, grossSalary: 41_000 });
    await store.setReturns([{ id: '2025-26', taxYear: '2025/26', updatedAt, entries: Object.fromEntries(Object.entries(answers).map(([k, value]) => [k, { value, updatedAt }])) }]);
    const engine = new BalanceEngine(store);
    return planningDefaults(store, engine, { allowances: (y) => allowances(store, y, on, engine), investments: () => investments(store, engine), coverage: new Coverage(store) }, on).inputs.tax;
  } finally {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

it('starts the tax plan with both loans recorded on the return', async () => {
  const tax = await planFrom({ 'q:student-loan': 'plan2', 'q:postgraduate-loan': true });
  expect(tax.studentLoan).toBe('plan2');
  expect(taxOutcome(tax).studentLoan - taxOutcome({ ...tax, postgraduateLoan: false }).studentLoan).toBe(1_200);
});

it('starts it with the pensions on the return apart from other income, as a student loan counts them', async () => {
  // The State Pension, another pension and Jobseeker's Allowance, which is not earned.
  const tax = await planFrom({ 'q:pensions-benefits': true, 'TR3:8': 9_000, 'TR3:11': 3_000, 'TR3:15': 700 });
  expect(tax).toMatchObject({ pensionIncome: 12_000, other: 700, selfEmployment: 0 });
});
