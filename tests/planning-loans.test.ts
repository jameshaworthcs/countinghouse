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

it('starts the tax plan with both loans recorded on the return', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'planning-loans-'));
  const store = await Store.open(path.join(dir, 'data'));
  try {
    const on = '2026-01-01';
    const updatedAt = '2026-01-01T00:00:00+00:00';
    await store.setProfile({ ...store.profile, grossSalary: 41_000 });
    await store.setReturns([{ id: '2025-26', taxYear: '2025/26', updatedAt, entries: { 'q:student-loan': { value: 'plan2', updatedAt }, 'q:postgraduate-loan': { value: true, updatedAt } } }]);
    const engine = new BalanceEngine(store);
    const { tax } = planningDefaults(store, engine, { allowances: (y) => allowances(store, y, on, engine), investments: () => investments(store, engine), coverage: new Coverage(store) }, on).inputs;
    expect(tax.studentLoan).toBe('plan2');
    expect(taxOutcome(tax).studentLoan - taxOutcome({ ...tax, postgraduateLoan: false }).studentLoan).toBe(1_200);
  } finally {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
