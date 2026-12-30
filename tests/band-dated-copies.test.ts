// A tax-year figure and a copy of it that gives only its days are one amount in the tax band and on Planning, as
// they are in Settings → Tax documents (docs/FORMULAS.md §11, "Tax band"). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, giftAid } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { Coverage } from '../src/server/analytics/coverage';
import { investments } from '../src/server/analytics/investments';
import { planningDefaults } from '../src/server/analytics/planning';
import { taxDocuments } from '../src/server/analytics/taxdocuments';
import { Store } from '../src/server/store';
import type { Figure } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';

const stamp = '2026-06-01T09:00:00+01:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
const DAYS = { periodStart: '2025-04-06', periodEnd: '2026-04-05' };
const OAK = 'Oak Fabrication Ltd';
let n = 0;
const fig = (kind: Figure['kind'], amount: number, label: string, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${(++n).toString(16).padStart(16, '0')}`, kind, label, amount, currency: 'GBP', source: {}, createdAt: stamp, ...extra });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-band-copies-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.addFigures([fig('gross_pay', 30_000, 'P60 pay', { payer: OAK, taxYear: YEAR }), fig('tax_deducted', 3_486, 'P60 tax', { payer: OAK, taxYear: YEAR })], 'test: pay');
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const add = (...figures: Figure[]) => store.addFigures(figures, 'test: figures');
const line = (label: RegExp) => allowances(store, YEAR, NOW).taxBand.lines.find((l) => label.test(l.label))?.amount ?? 0;
const planned = () => {
  const engine = new BalanceEngine(store);
  return planningDefaults(store, engine, { allowances: (y) => allowances(store, y, NOW, engine), investments: () => investments(store, engine), coverage: new Coverage(store) }, NOW).inputs.tax;
};
const inSettings = (kind: Figure['kind']) => taxDocuments(store, YEAR, NOW).other.find((g) => g.kind === kind)!.total;
const benefits = () => line(/^Benefits in kind/);

/** Each kind, its line in the band for £4,000 of it, and what Planning takes for it. */
const KINDS = [
  { kind: 'benefit_in_kind', label: 'Medical cover', payer: OAK, line: /^Benefits in kind/, once: 4000, plan: () => planned().pay, planOnce: 34_000 },
  { kind: 'rental_income', label: 'Rent', payer: 'Example Lettings', line: /^Rent$/, once: 4000, plan: () => planned().property, planOnce: 4000 },
  // Less the £1,000 trading allowance.
  { kind: 'self_employment_income', label: 'Design work', payer: 'Example Studio', line: /^Side income/, once: 3000, plan: () => planned().selfEmployment, planOnce: 3000 },
  // Widened by the gross amount: £4,000 ÷ 80%.
  { kind: 'gift_aid_donation', label: 'Donation', payer: 'Example Charity', line: /^Gift Aid/, once: 5000, plan: () => planned().giftAid, planOnce: 4000 },
] as const;

describe('a tax-year figure and a dated copy of it', () => {
  it.each(KINDS)('is one amount in the band and on Planning: $kind', async (k) => {
    await add(fig(k.kind, 4000, k.label, { payer: k.payer, taxYear: YEAR }), fig(k.kind, 4000, k.label, { payer: k.payer, ...DAYS }));
    expect([line(k.line), k.plan(), inSettings(k.kind)]).toEqual([k.once, k.planOnce, 4000]);
  });

  it.each(KINDS)('counts a dated figure alone, and one that is another amount or from someone else: $kind', async (k) => {
    await add(fig(k.kind, 4000, k.label, { payer: k.payer, ...DAYS }));
    expect(line(k.line)).toBe(k.once);
    await add(fig(k.kind, 1000, k.label, { payer: k.payer, taxYear: YEAR }), fig(k.kind, 4000, k.label, { payer: 'Sample Other', taxYear: YEAR }));
    expect(inSettings(k.kind)).toBe(9000);
    expect(line(k.line)).toBe({ benefit_in_kind: 9000, rental_income: 9000, self_employment_income: 8000, gift_aid_donation: 11_250 }[k.kind]);
  });

  it('is what was paid under Gift Aid once, with one document in the list', async () => {
    const named = fig('gift_aid_donation', 100, 'Donation', { payer: 'Example Charity', taxYear: YEAR });
    await add(named, fig('gift_aid_donation', 100, 'Donation', { payer: 'Example Charity', date: '2025-07-01' }));
    expect(giftAid(store, taxYear(2025))).toMatchObject({ paid: 100, figures: [{ id: named.id }] });
  });

  it('is two when they are of different things or days', async () => {
    const oak = { payer: OAK, taxYear: YEAR };
    await add(fig('benefit_in_kind', 600, 'Medical cover', oak), fig('benefit_in_kind', 600, 'Gym', { payer: OAK, ...DAYS }));
    expect(benefits()).toBe(1200);
    await add(fig('benefit_in_kind', 600, 'Medical cover', { payer: OAK, periodStart: '2025-07-01', periodEnd: '2025-09-30' }));
    expect(benefits()).toBe(1800);
    // No payer on either: nothing says they are one.
    await add(fig('benefit_in_kind', 50, 'Voucher', { taxYear: YEAR }), fig('benefit_in_kind', 50, 'Voucher', DAYS));
    expect(benefits()).toBe(1900);
  });
});

describe('two jobs at one employer', () => {
  const cover = (extra: Partial<Figure>) => fig('benefit_in_kind', 1200, 'Medical cover', { payer: OAK, ...extra });

  it.each([
    ['job', { employmentId: 'oak-days' }, { employmentId: 'oak-nights' }],
    ['PAYE reference', { payerReference: '123/AB456' }, { payerReference: '123/CD789' }],
  ])('keep a benefit each when the %s differs', async (_what, first, second) => {
    await add(cover({ taxYear: YEAR, ...first }), cover({ ...DAYS, ...second }));
    expect(benefits()).toBe(2400);
    // A copy of each is still a copy.
    await add(cover({ ...DAYS, ...first }), cover({ ...DAYS, ...second }));
    expect(benefits()).toBe(2400);
  });

  it('read one PAYE reference however it is printed', async () => {
    await add(cover({ taxYear: YEAR, payerReference: '123/AB456' }), cover({ ...DAYS, payerReference: '123 ab456' }));
    expect(benefits()).toBe(1200);
  });
});
