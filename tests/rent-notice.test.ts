// Rent on Tax → Self Assessment prep (docs/FORMULAS.md §11, "Self Assessment alerts"): over the property
// allowance HMRC must hear of it by 5 October, as it must of dividends and side income over theirs. Every
// figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { selfAssessment, selfAssessmentAlerts } from '../src/server/analytics/selfassessment';
import { figureId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Figure } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';

describe('rent and telling HMRC', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-rent-notice-'));
    store = await Store.open(path.join(dir, 'data'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const rent = (amount: number, taxYear = '2025/26', extra: Partial<Figure> = {}): Figure => ({ id: figureId('rental_income', amount, taxYear, extra.payer ?? 'Example Lettings', 'rental_income', ''), kind: 'rental_income', label: 'Rental income', amount, currency: 'GBP', taxYear, payer: 'Example Lettings', source: {}, createdAt: stamp, ...extra });
  const sa = (label = '2025/26') => selfAssessment(store, label);
  const hint = (label?: string) => sa(label).mayNeedToFile.find((m) => /^Rent/.test(m.reason));
  const item = (label?: string) => sa(label).sections.flatMap((s) => s.items).find((i) => i.id === 'property');

  it('over the £1,000 allowance is a reason to tell HMRC, with an alert before 5 October', async () => {
    await store.addFigures([rent(9600)], 'test: rent');
    expect(hint()).toMatchObject({ reason: 'Rent over the £1,000 property allowance', requiresNotice: true });
    expect(hint()!.detail).toContain('£9,600.00');
    expect(hint()!.detail).toContain('5 Oct 2026');
    expect(item()).toMatchObject({ amount: 9600, status: 'check', sources: [{ type: 'figure', amount: 9600 }] });
    expect(selfAssessmentAlerts(sa(), '2026-09-25')).toMatchObject([{ id: 'sa-register-2025-26', level: 'warning' }]);
    expect(selfAssessmentAlerts(sa(), '2026-09-25')[0]!.detail).toContain('£9,600.00');
  });

  it('says a lodger’s rent within the Rent a Room limit has nothing to report', async () => {
    await store.addFigures([rent(6000)], 'test: rent');
    const said = 'Rent from a lodger is different: up to £7,500 a year for furnished rooms in your own home (£3,750 if you share the income) is tax-free under the Rent a Room Scheme, with nothing to report.';
    expect(hint()!.detail).toContain(said);
    // The records do not say who the rent is from, so HMRC's date is still given, and the alert says both.
    expect(hint()).toMatchObject({ requiresNotice: true });
    expect(hint()!.detail).toContain('5 Oct 2026');
    expect(selfAssessmentAlerts(sa(), '2026-09-25')[0]!.detail).toContain(said);
  });

  it('counts the year’s rent together, from a penny over the allowance', async () => {
    await store.addFigures([rent(600), rent(400, '2025/26', { payer: 'Example Rooms' })], 'test: rent');
    expect(hint()).toBeUndefined();
    expect(item()).toMatchObject({ amount: 1000 });
    expect(selfAssessmentAlerts(sa(), '2026-09-25')).toEqual([]);
    await store.addFigures([rent(0.01, '2025/26', { payer: 'Example Parking' })], 'test: more rent');
    expect(hint()).toMatchObject({ requiresNotice: true });
  });

  it('is of its own tax year, and before 2017/18 had no allowance', async () => {
    await store.addFigures([rent(9600, '2024/25'), rent(500, '2016/17')], 'test: rent');
    expect(hint()).toBeUndefined();
    expect(item()).toBeUndefined();
    expect(hint('2024/25')).toMatchObject({ requiresNotice: true });
    expect(hint('2016/17')).toMatchObject({ reason: 'Rent from property' });
  });

  it('in a currency with no exchange rate is said, and is no amount', async () => {
    await store.addFigures([rent(9000, '2025/26', { currency: 'USD' })], 'test: rent');
    expect(item()).toMatchObject({ amount: null, status: 'check' });
    expect(item()!.notes.join(' ')).toContain('US$9,000.00');
    expect(hint()).toBeUndefined();
    expect(sa().mayNeedToFile.find((m) => m.reason === 'Income in USD not counted')).toMatchObject({ requiresNotice: true });
  });
});
