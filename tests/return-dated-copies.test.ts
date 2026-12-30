// A tax-year figure and a copy of it that gives only its days are one amount on the return and its preparation,
// as they are in Settings → Tax documents (docs/FORMULAS.md §11). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { taxCurrencies } from '../src/server/analytics/tax-currencies';
import { taxDocuments } from '../src/server/analytics/taxdocuments';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { figureId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Employment, Figure } from '../src/shared/schema';
import { taxYearOf } from '../src/shared/uk';

const stamp = '2026-06-01T09:00:00+01:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
const DAYS = { periodStart: '2025-04-06', periodEnd: '2026-04-05' };
const fig = (kind: Figure['kind'], amount: number, label: string, extra: Partial<Figure> = {}): Figure => ({ id: figureId(kind, amount, extra.periodEnd ?? '', '', `${label}${extra.payer ?? ''}`, 'test'), kind, label, amount, currency: 'GBP', source: {}, createdAt: stamp, ...extra });
const OAK = 'Oak Fabrication Ltd';
const ELM = 'Elm Joinery Ltd';
const PAY = [fig('gross_pay', 30_000, 'P60 pay', { payer: OAK, taxYear: YEAR }), fig('tax_deducted', 3_486, 'P60 tax', { payer: OAK, taxYear: YEAR })];

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-copies-'));
  store = await Store.open(path.join(dir, 'data'));
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** What each place says the kind comes to: Settings, the preparation, and the return (its box, or the question's own words). */
async function said(kind: Figure['kind'], figures: Figure[]) {
  await store.addFigures([...PAY, ...figures], 'test: figures');
  const settings = taxDocuments(store, YEAR, NOW).other.find((g) => g.kind === kind)!.total;
  const item = { benefit_in_kind: 'bik', rental_income: 'property', self_employment_income: 'self-employment', gift_aid_donation: 'gift-aid' }[kind as string]!;
  const prep = selfAssessment(store, YEAR).sections.flatMap((s) => s.items).find((i) => i.id === item)!.amount;
  const view = taxReturn(store, YEAR, undefined, NOW)!;
  const box = view.pages.flatMap((p) => p.boxes).find((b) => (kind === 'benefit_in_kind' ? /^SA102:.*:15$/.test(b.key) : b.key === 'TR4:5'));
  const question = view.questions.find((q) => q.key === (kind === 'rental_income' ? 'q:property' : 'q:self-employment'))!;
  const words = /£([\d,.]+)/.exec(question.inferred?.why ?? '')?.[1];
  const onReturn = kind === 'rental_income' || kind === 'self_employment_income' ? Number(words?.replaceAll(',', '')) : box!.value;
  return [settings, prep, onReturn];
}

const KINDS = [
  ['benefit_in_kind', 'Medical cover', OAK, ELM],
  ['rental_income', 'Rent', 'Example Lettings', 'Sample Lettings'],
  ['self_employment_income', 'Design work', 'Example Studio', 'Sample Studio'],
  ['gift_aid_donation', 'Donation', 'Example Trust', 'Sample Trust'],
] as const;

describe.each(KINDS)('%s: a figure for the year and one with only its days', (kind, label, payer, other) => {
  it('are one amount when one is a copy of the other', async () => {
    expect(await said(kind, [fig(kind, 1_200, label, { payer, taxYear: YEAR }), fig(kind, 1_200, label, { payer, ...DAYS })])).toEqual([1_200, 1_200, 1_200]);
  });

  it('are two amounts when they differ, or are from someone else', async () => {
    const [settings, prep, onReturn] = await said(kind, [fig(kind, 1_200, label, { payer, taxYear: YEAR }), fig(kind, 1_300, label, { payer, ...DAYS }), fig(kind, 1_200, label, { payer: other, ...DAYS })]);
    expect([settings, prep]).toEqual([3_700, 3_700]);
    // The other employer's has no job here to go on the page of: it is asked about instead.
    expect(onReturn).toBe(kind === 'benefit_in_kind' ? 2_500 : 3_700);
  });
});

describe('two jobs under one employer name', () => {
  const job = (id: string, payeReference: string): Employment => ({ id, employer: OAK, aliases: [], payeReference, payrollNumbers: [], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp });
  const [A, B] = ['123/AB456', '123/CD654'] as const;
  /** The same benefit from each job, one for the year and one with only its days: Settings, the preparation, and box 15 of each job's page. */
  const totals = async (a: Partial<Figure>, b: Partial<Figure>) => {
    await store.setEmployments([job('job-a', A), job('job-b', B)]);
    const p60 = (id: string, amount: number, payerReference: string) => fig('gross_pay', amount, 'P60 pay', { payer: OAK, taxYear: YEAR, employmentId: id, payerReference });
    const benefit = (extra: Partial<Figure>) => fig('benefit_in_kind', 1_200, 'Medical cover', { payer: OAK, ...extra });
    await store.addFigures([p60('job-a', 30_000, A), p60('job-b', 20_000, B), benefit({ taxYear: YEAR, ...a }), benefit({ ...DAYS, ...b })], 'test: figures');
    return {
      settings: taxDocuments(store, YEAR, NOW).other.find((g) => g.kind === 'benefit_in_kind')!.total,
      prep: selfAssessment(store, YEAR).sections.flatMap((s) => s.items).find((i) => i.id === 'bik')!.amount,
      boxes: taxReturn(store, YEAR, undefined, NOW)!.pages.flatMap((p) => p.boxes).filter((x) => /^SA102:.*:15$/.test(x.key)).map((x) => x.value),
    };
  };
  const BOTH = { settings: 2_400, prep: 2_400, boxes: [1_200, 1_200] };

  it('each keep their own benefit when the figures name the job', async () => {
    expect(await totals({ employmentId: 'job-a' }, { employmentId: 'job-b' })).toEqual(BOTH);
  });

  it('each keep their own benefit when the figures give the PAYE reference', async () => {
    expect(await totals({ payerReference: A }, { payerReference: B })).toEqual(BOTH);
  });

  it('have one benefit once when both figures are of one job, however its reference is written', async () => {
    expect(await totals({ employmentId: 'job-a', payerReference: A }, { employmentId: 'job-a', payerReference: '123 ab456' })).toMatchObject({ settings: 1_200, prep: 1_200 });
  });
});

it('a copy in a currency with no exchange rate is said once', async () => {
  const usd = { payer: 'Example Lettings', currency: 'USD' };
  await store.addFigures([fig('rental_income', 900, 'Rent', { ...usd, taxYear: YEAR }), fig('rental_income', 900, 'Rent', { ...usd, ...DAYS })], 'test: figures');
  const left = taxCurrencies(store, taxYearOf('2025-06-01'), {}).find((c) => c.id === 'rent')!.left;
  expect(JSON.stringify(left)).toContain('900');
  expect(JSON.stringify(left)).not.toContain('1800');
});
