// One figure for the tax year is one job's: it stands for the dated copies of that job, and not for another
// job's benefit of the same amount (docs/FORMULAS.md §11). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { Coverage } from '../src/server/analytics/coverage';
import { investments } from '../src/server/analytics/investments';
import { planningDefaults } from '../src/server/analytics/planning';
import { figuresOnce, payeReference, repeats } from '../src/server/analytics/sources';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { taxDocuments } from '../src/server/analytics/taxdocuments';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { Store } from '../src/server/store';
import type { Employment, Figure } from '../src/shared/schema';
import { taxYearOf } from '../src/shared/uk';

const stamp = '2026-06-01T09:00:00+01:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
const TY = taxYearOf('2025-06-01');
const DAYS = { periodStart: '2025-04-06', periodEnd: '2026-04-05' };
const OAK = 'Oak Fabrication Ltd';
const [A, B] = ['123/AB456', '123/CD654'] as const;
const [JOB_A, JOB_B] = [{ employmentId: 'job-a' }, { employmentId: 'job-b' }];

let n = 0;
const fig = (kind: Figure['kind'], amount: number, label: string, extra: Partial<Figure>): Figure => ({ id: `fig_${(++n).toString(16).padStart(16, '0')}`, kind, label, amount, currency: 'GBP', source: {}, createdAt: stamp, ...extra });
const cover = (extra: Partial<Figure>) => fig('benefit_in_kind', 1_200, 'Medical cover', { payer: OAK, ...extra });
const job = (id: string, payeReference?: string): Employment => ({ id, employer: OAK, aliases: [], ...(payeReference ? { payeReference } : {}), payrollNumbers: [], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-copy-jobs-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setEmployments([job('job-a', A), job('job-b', B)]);
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** What the benefits come to for the return, its preparation and Settings, which must agree. */
async function total(...figures: Figure[]): Promise<number> {
  await store.addFigures(figures, 'test: figures');
  const once = figuresOnce(store, TY, 'benefit_in_kind').reduce((s, f) => s + f.amount, 0);
  expect(taxDocuments(store, YEAR, NOW).other.find((g) => g.kind === 'benefit_in_kind')!.total).toBe(once);
  expect(selfAssessment(store, YEAR).sections.flatMap((s) => s.items).find((i) => i.id === 'bik')!.amount).toBe(once);
  return once;
}

/** Every order of a list. */
const orders = <T>(list: readonly T[]): T[][] => (list.length < 2 ? [[...list]] : list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));

/** A store of its own, with these figures added in this order. */
const fresh = async (figures: Figure[]) => {
  store.stopWatching();
  store = await Store.open(path.join(dir, `data-${++n}`));
  await store.setEmployments([job('job-a', A), job('job-b', B)]);
  await store.addFigures(figures, 'test: figures');
};

describe('a figure for the year that names no job', () => {
  it.each([
    ['job', JOB_A, JOB_B],
    ['PAYE reference', { payerReference: A }, { payerReference: B }],
    ['job, and the other its PAYE reference', JOB_A, { payerReference: B }],
  ])('is a copy of one of two jobs’ benefits, not both, when each gives its %s', async (_what, a, b) => {
    expect(await total(cover({ taxYear: YEAR }), cover({ ...DAYS, ...a }), cover({ ...DAYS, ...b }))).toBe(2_400);
  });

  it('still stands for every copy of the one job, and for those that name none', async () => {
    expect(await total(cover({ taxYear: YEAR }), cover({ ...DAYS, ...JOB_A }), cover({ ...DAYS, ...JOB_A }), cover({ ...DAYS, payerReference: A }), cover(DAYS))).toBe(1_200);
  });

  it('is left for the job with no figure of its own, whichever was added first', async () => {
    expect(await total(cover({ taxYear: YEAR }), cover({ taxYear: YEAR, ...JOB_A }), cover({ ...DAYS, ...JOB_A }), cover({ ...DAYS, ...JOB_B }))).toBe(2_400);
  });
});

it('a figure that names no account is a copy of one account’s, not of two', () => {
  const isa = (extra: Partial<Figure>) => fig('interest_paid', 50, 'Interest', { payer: 'Example Bank', ...extra });
  const [year, one, two] = [isa({ taxYear: YEAR }), isa({ ...DAYS, accountId: 'isa-one' }), isa({ ...DAYS, accountId: 'isa-two' })];
  expect([...repeats([year, one, two], TY, []).keys()]).toEqual([one]);
});

describe('one figure that names the job and one that gives a PAYE reference', () => {
  it('are two when the reference is another job’s', async () => {
    expect(await total(cover({ taxYear: YEAR, ...JOB_A }), cover({ ...DAYS, payerReference: B }))).toBe(2_400);
  });

  it('are two the other way round', async () => {
    expect(await total(cover({ taxYear: YEAR, payerReference: B }), cover({ ...DAYS, ...JOB_A }))).toBe(2_400);
  });

  it('are one when it is that job’s, however it is written', async () => {
    expect(await total(cover({ taxYear: YEAR, ...JOB_A }), cover({ ...DAYS, payerReference: '123AB456' }))).toBe(1_200);
  });

  it('are one when the job’s reference is not known, or the figure’s is no PAYE reference', async () => {
    await store.setEmployments([job('job-a'), job('job-b', B)]);
    expect(await total(cover({ taxYear: YEAR, ...JOB_A }), cover({ ...DAYS, payerReference: A }))).toBe(1_200);
    expect(await total(cover({ taxYear: YEAR, ...JOB_B, amount: 90 }), cover({ ...DAYS, payerReference: 'Scheme 7', amount: 90 }))).toBe(1_290);
  });

  it('are one when both name the job, and one gives a reference it had before', async () => {
    expect(await total(cover({ taxYear: YEAR, ...JOB_A, payerReference: '123/EF789' }), cover({ ...DAYS, ...JOB_A }))).toBe(1_200);
  });
});

describe('a figure of one job’s with a reference that is not a PAYE one', () => {
  const linked = { taxYear: YEAR, ...JOB_A, payerReference: 'Scheme 7' };

  it('is not a copy of the other job’s, in either order', async () => {
    for (const order of orders([linked, { ...DAYS, payerReference: B }])) {
      await fresh([]);
      expect(await total(...order.map(cover))).toBe(2_400);
    }
  });

  it('is not one either when its own job’s PAYE reference is not known', async () => {
    for (const a of [linked, { taxYear: YEAR, ...JOB_A }])
      for (const order of orders([a, { ...DAYS, payerReference: B }])) {
        await fresh([]);
        await store.setEmployments([job('job-a'), job('job-b', B)]);
        expect(await total(...order.map(cover))).toBe(2_400);
      }
  });

  it('is still one with a copy that gives its own job’s', async () => {
    for (const order of orders([linked, { ...DAYS, payerReference: A }])) {
      await fresh([]);
      expect(await total(...order.map(cover))).toBe(1_200);
    }
  });
});

describe('a PAYE reference with nothing between its parts', () => {
  it.each(['123AB456', '123ab456', ' 123AB456 '])('%s is 123/AB456', (text) => expect(payeReference(text)).toBe(A));
  it('may end in a letter, or have one letter', () => {
    expect(payeReference('123A45678')).toBe('123/A45678');
    expect(payeReference('123AB456X')).toBe('123/AB456X');
  });
  // A company number, a tax reference, HMRC's Accounts Office reference (with either ending), and words.
  it.each(['01234567', '1234567890', '123PA00012345', '123PA0001234X', '123ABCDEF', '123', '123AB'])('%s is not one', (text) => expect(payeReference(text)).toBeUndefined());
});

describe('the order the figures were added in changes nothing', () => {
  /** What they come to everywhere that adds them up, for each order of them. */
  const everyOrder = async (list: readonly Partial<Figure>[]) => {
    const totals = new Set<string>();
    for (const order of orders(list)) {
      await fresh([fig('gross_pay', 30_000, 'P60 pay', { payer: OAK, taxYear: YEAR, ...JOB_A }), ...order.map(cover)]);
      const engine = new BalanceEngine(store);
      const planned = planningDefaults(store, engine, { allowances: (y) => allowances(store, y, NOW, engine), investments: () => investments(store, engine), coverage: new Coverage(store) }, NOW).inputs.tax.pay;
      const band = allowances(store, YEAR, NOW).taxBand.lines.find((l) => /^Benefits in kind/.test(l.label))!.amount;
      totals.add(JSON.stringify({ once: await total(), band, planned: planned - 30_000 }));
    }
    return [...totals].map((t) => JSON.parse(t) as unknown);
  };
  const all = (n: number) => [{ once: n, band: n, planned: n }];

  it('for one benefit whose copies give a scheme, its job and its PAYE reference', async () => {
    expect(await everyOrder([{ taxYear: YEAR }, { ...DAYS, payerReference: 'Scheme 7' }, { ...DAYS, ...JOB_A }, { ...DAYS, payerReference: '123AB456' }])).toEqual(all(1_200));
  });

  it('when the copies give other days', async () => {
    expect(await everyOrder([{ taxYear: YEAR }, { ...DAYS, payerReference: 'Scheme 7' }, { date: '2026-03-31', ...JOB_A }, { date: '2026-03-30', payerReference: '123AB456' }])).toEqual(all(1_200));
  });

  it('for copies with no figure for the year', async () => {
    expect(await everyOrder([{ ...DAYS, payerReference: 'Scheme 7' }, { ...DAYS, ...JOB_A }, { ...DAYS, payerReference: '123AB456' }, DAYS])).toEqual(all(1_200));
  });

  it('for two jobs’ benefits', async () => {
    expect(await everyOrder([{ taxYear: YEAR }, { ...DAYS, payerReference: 'Scheme 7' }, { ...DAYS, ...JOB_A }, { ...DAYS, payerReference: B }])).toEqual(all(2_400));
  });
});

describe('the Employment page a benefit goes on', () => {
  /** Box 15 of each job's page, and the benefits asked about as on none. */
  const placed = async (figures: Figure[], jobs?: Employment[]) => {
    await fresh([fig('gross_pay', 30_000, 'P60 pay', { payer: OAK, taxYear: YEAR, ...JOB_A }), fig('gross_pay', 20_000, 'P60 pay', { payer: OAK, taxYear: YEAR, ...JOB_B }), ...figures]);
    if (jobs) await store.setEmployments(jobs);
    await store.setReturns([{ id: '2025-26', taxYear: YEAR, entries: { 'q:benefits-expenses': { value: true, updatedAt: stamp } }, updatedAt: stamp }], 'test: return');
    const r = taxReturn(store, YEAR, undefined, NOW)!;
    const on = (id: string) => r.pages.flatMap((p) => p.boxes).find((b) => b.key === `SA102:job-${id}:15`)?.value ?? 0;
    return { a: on('job-a'), b: on('job-b'), asked: r.questions.filter((q) => q.key.startsWith('q:benefit-placed:')).length };
  };

  it('is that of the job whose copy it stands for, in every order', async () => {
    for (const order of orders([cover({ taxYear: YEAR }), cover({ ...DAYS, ...JOB_A }), cover({ ...DAYS, payerReference: B })])) expect(await placed(order)).toEqual({ a: 1_200, b: 1_200, asked: 0 });
  });

  it('is the other’s when the copy gives its PAYE reference', async () => {
    expect(await placed([cover({ taxYear: YEAR }), cover({ ...DAYS, payerReference: B })])).toEqual({ a: 0, b: 1_200, asked: 0 });
  });

  it('is each one’s own when one gives its job and a scheme, and the other its PAYE reference, in either order', async () => {
    for (const order of orders([cover({ taxYear: YEAR, ...JOB_A, payerReference: 'Scheme 7' }), cover({ ...DAYS, payerReference: B })])) expect(await placed(order)).toEqual({ a: 1_200, b: 1_200, asked: 0 });
  });

  it('is none, and is asked about, when two jobs have the name and the PAYE reference it gives', async () => {
    const shared = [job('job-a', A), job('job-b', A)];
    expect(await placed([cover({ taxYear: YEAR, payerReference: A })], shared)).toEqual({ a: 0, b: 0, asked: 1 });
    expect(await placed([cover({ taxYear: YEAR }), cover({ ...DAYS, payerReference: A })], shared)).toEqual({ a: 0, b: 0, asked: 1 });
  });

  it('is none, and is asked about, when nothing says which of two jobs gave it', async () => {
    expect(await placed([cover({ taxYear: YEAR })])).toEqual({ a: 0, b: 0, asked: 1 });
    // Another benefit's PAYE reference is not this one's.
    expect(await placed([cover({ taxYear: YEAR, payerReference: B }), cover({ taxYear: YEAR, label: 'Company car', amount: 500 })])).toEqual({ a: 0, b: 1_200, asked: 1 });
  });
});
