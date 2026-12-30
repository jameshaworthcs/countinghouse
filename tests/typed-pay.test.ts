// Pay figures typed in Settings → Tax documents beside a job's own documents (docs/FORMULAS.md §11, "One
// source per employer and year"): one job, one Employment page, its income counted once. All invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { employerYears } from '../src/server/analytics/sources';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { figureId } from '../src/server/ids';
import { ProposalService } from '../src/server/proposals';
import { Store } from '../src/server/store';
import type { Company, Employment, Figure, ReturnEntry } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';

const stamp = '2026-05-01T00:00:00+00:00';
const job = (id: string, employer: string, extra: Partial<Employment> = {}): Employment => ({ id, employer, aliases: [], payrollNumbers: [], owed: [], pensionArrangements: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, ...extra });
let n = 0;
const figure = (kind: Figure['kind'], amount: number, payer: string, extra: Partial<Figure> = {}): Figure => ({ id: figureId(kind, amount, '2025/26', payer, kind, String(n++)), kind, label: kind, amount, currency: 'GBP', taxYear: '2025/26', payer, source: {}, createdAt: stamp, ...extra });
/** A payslip's figures for March 2026, under a job. */
const march = (employmentId: string, payer: string, gross: number, tax: number) =>
  ([['gross_pay', gross], ['tax_deducted', tax]] as const).map(([kind, amount]) => figure(kind, amount, payer, { employmentId, periodStart: '2026-03-01', periodEnd: '2026-03-31' }));
/** A P60's pay and tax as Settings keeps them when typed: under no job. */
const typed = (payer: string, gross: number, tax: number, extra: Partial<Figure> = {}) => [figure('gross_pay', gross, payer, extra), figure('tax_deducted', tax, payer, extra)];

describe('a P60 typed by hand for a job with payslips', () => {
  let dir: string;
  let store: Store;
  const years = () => employerYears(store, taxYear(2025)).map((y) => [y.key, y.chosen.gross_pay?.amount, y.chosen.tax_deducted?.amount]);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-typed-pay-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd', { aliases: ['Oak Group Payroll'], payeReference: '111/AL123' }), job('maple', 'Maple Studio Ltd')]);
    await store.addFigures(march('oak', 'Oak Fabrication Ltd', 2500, 290), 'test: payslip');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('is that job’s figure: one Employment page, and its pay taxed once', async () => {
    await store.addFigures(typed('OAK FABRICATION LIMITED', 30_000, 3_486), 'test: typed P60');
    const r = taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    const pages = r.pages.filter((p) => p.id === 'SA102');
    expect(pages.map((p) => [p.keyPrefix, p.boxes.find((b) => b.box === '1')!.entered, p.boxes.find((b) => b.box === '2')!.entered])).toEqual([['SA102:job-oak', '30000.00', '3486.00']]);
    // By hand: (£30,000 − £12,570) × 20% = £3,486, all of it taken off already.
    expect(r.owed).toMatchObject({ liability: 3486, deductedAtSource: 3486, balance: 0 });
    // The payslip is still there, as another source of the same figure.
    expect(employerYears(store, taxYear(2025))[0]!.sources.gross_pay!.map((s) => [s.kind, s.amount])).toEqual([['yours', 30_000], ['payslips', 2500]]);
  });

  it('is found by another name the job goes by, or by its PAYE reference', async () => {
    await store.addFigures([...typed('Oak Group Payroll', 30_000, 3_486).slice(0, 1), ...typed('OAK HOLDINGS', 30_000, 3_486, { payerReference: '111 AL123' }).slice(1)], 'test: typed P60');
    expect(years()).toEqual([['job:oak', 30_000, 3486]]);
  });

  it('stays apart when it is another employer’s, or the same name under another PAYE reference', async () => {
    await store.addFigures([...typed('Birch Joinery Ltd', 9_000, 0), ...typed('Oak Fabrication Ltd', 8_000, 0, { payerReference: '456/HW12' })], 'test: typed P60s');
    expect(years()).toHaveLength(3);
    expect(years()).toContainEqual(['job:oak', 2500, 290]);
  });

  it('stays apart when two jobs share its name, as which one it is of is not known', async () => {
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd'), job('oak-2', 'Oak Fabrication Ltd')]);
    await store.addFigures([...march('oak-2', 'Oak Fabrication Ltd', 1_000, 0), ...typed('Oak Fabrication Ltd', 30_000, 3_486)], 'test: two spells');
    expect(years()).toHaveLength(3);
  });

  it('keeps its own page, and what you gave there, when the job has nothing else in the year', async () => {
    await store.addFigures(typed('Maple Studio Ltd', 12_000, 0), 'test: typed P60');
    expect(years()).toContainEqual(['name:n:maplestudio', 12_000, 0]);
  });
});

describe('what you answered on the Employment page it had before the job had figures of its own', () => {
  const NAME = 'SA102:name-n-oakfabrication';
  const JOB = 'SA102:job-oak';
  const LATER = '2026-06-01T00:00:00+00:00';
  type Answers = Record<string, ReturnEntry['value'] | ReturnEntry>;
  let dir: string;
  let app: App;
  let store: Store;
  const view = () => taxReturn(store, '2025/26', undefined, '2026-11-25')!;
  const box = (no: string) => view().pages.flatMap((p) => p.boxes).find((b) => b.key === `${JOB}:${no}`);
  const answer = (entries: Answers) =>
    store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, v !== null && typeof v === 'object' ? v : { value: v, updatedAt: stamp }])), updatedAt: stamp }], 'test: answers');
  const stored = () => Object.keys(store.taxReturn('2025/26')!.entries).sort();
  const put = async (body: Record<string, unknown>) =>
    (await app.app.request('http://127.0.0.1/api/self-assessment/entry', { method: 'PUT', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ taxYear: '2025/26', ...body }) })).status;
  const p60 = (extra: Partial<Figure> = {}) => store.addFigures(typed('Oak Fabrication Ltd', 30_000, 3_486, extra), 'test: typed P60');
  const payslip = () => store.addFigures(march('oak', 'Oak Fabrication Ltd', 2500, 290), 'test: payslip');

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-typed-answers-'));
    app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    store = app.ctx.store;
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd')]);
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('goes with it to the job’s page', async () => {
    await p60();
    await answer({ 'q:benefits-expenses': true, [`${NAME}:6`]: false, [`${NAME}:17`]: 400 });
    // (£30,000 − £400 − £12,570) × 20% = £3,406.
    expect(view().owed.liability).toBe(3406);
    await payslip();
    expect(view().pages.filter((p) => p.id === 'SA102').map((p) => p.keyPrefix)).toEqual([JOB]);
    expect(view().owed.liability).toBe(3406);
    expect(box('6')).toMatchObject({ value: false, state: 'yours' });
    expect(box('17')).toMatchObject({ value: 400, state: 'yours' });
    // Changed there, the old page's answer is not brought back, nor when it is cleared.
    expect(await put({ key: `${JOB}:17`, value: 250 })).toBe(200);
    expect(box('17')).toMatchObject({ value: 250, state: 'yours' });
    expect(await put({ key: `${JOB}:17`, clear: true })).toBe(200);
    expect(box('17')).toMatchObject({ value: null, state: 'blank' });
    expect(stored()).toEqual([`${NAME}:6`, 'q:benefits-expenses']);
  });

  it('is found under the PAYE reference it was kept by', async () => {
    await p60({ payer: undefined, payerReference: '111/AL123' });
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd', { payeReference: '111/AL123' })]);
    await answer({ 'SA102:name-r-111-al123:6': true });
    expect(view().pages.find((p) => p.id === 'SA102')!.boxes.find((b) => b.box === '6')).toMatchObject({ value: true });
    await payslip();
    expect(box('6')).toMatchObject({ value: true, state: 'yours' });
  });

  it('does not let a page you set to nothing, as the second for one job, hide the P60', async () => {
    await payslip();
    await p60();
    for (const zeroed of [JOB, NAME]) {
      await answer({ [`${zeroed}:1`]: 0, [`${zeroed}:2`]: 0 });
      expect(box('1')).toMatchObject({ value: 30_000, state: 'check' });
      expect(box('2')).toMatchObject({ value: 3486, state: 'check' });
      expect(box('1')!.check).toContain('You gave £0.00');
      expect(view().owed).toMatchObject({ liability: 3486, balance: 0 });
      expect(view().readiness.blockers.map((b) => b.key)).toEqual(expect.arrayContaining([`${JOB}:1`, `${JOB}:2`]));
      // Clearing it settles it.
      expect(await put({ key: `${JOB}:1`, clear: true })).toBe(200);
      expect(box('1')).toMatchObject({ value: 30_000, state: 'records' });
    }
    // "None" for the tax is the same.
    await answer({ [`${JOB}:2`]: null });
    expect(box('2')).toMatchObject({ value: 3486, state: 'check' });
  });

  it('has you check it where the two pages had different answers, until you give one', async () => {
    await payslip();
    await p60();
    await answer({ 'q:benefits-expenses': true, [`${NAME}:6`]: true, [`${JOB}:6`]: { value: false, updatedAt: LATER }, [`${NAME}:17`]: 400, [`${JOB}:17`]: { value: 0, updatedAt: LATER }, [`${NAME}:5`]: 'Oak', [`${JOB}:5`]: 'Oak', [`${NAME}:4`]: '111/AL123', [`${JOB}:4`]: '456/HW12' });
    // The later answer, but never a nil over a figure.
    expect(box('6')).toMatchObject({ value: false, state: 'check' });
    expect(box('6')!.check).toContain('Yes and No');
    expect(box('17')).toMatchObject({ value: 400, state: 'check' });
    expect(view().owed.liability).toBe(3406);
    // Words you typed are not repeated, as privacy mode would show them.
    expect(box('4')).toMatchObject({ state: 'check' });
    expect(box('4')!.check).not.toMatch(/111|456/);
    // The same answer twice is one answer.
    expect(box('5')).toMatchObject({ value: 'Oak', state: 'yours' });
    expect(await put({ key: `${JOB}:6`, value: false })).toBe(200);
    expect(box('6')).toMatchObject({ value: false, state: 'yours' });
    expect(stored()).not.toContain(`${NAME}:6`);
  });

  it('is an answer an agent cannot propose over', async () => {
    await payslip();
    await p60();
    await answer({ [`${NAME}:6`]: true });
    const proposals = new ProposalService(store, path.join(dir, 'proposals'));
    const change = { kind: 'set_return_entry' as const, taxYear: '2025/26', entry: `${JOB}:6`, value: false, why: 'A test.' };
    await expect(proposals.create({ title: 'x', summary: 'x', changes: [change] }, { setBy: 'agent' })).rejects.toThrow(/do not fit/);
  });

  it('leaves alone a nil on a page that was always the job’s, and answers that may be another job’s', async () => {
    await payslip();
    await answer({ [`${JOB}:1`]: 0 });
    expect(box('1')).toMatchObject({ value: 0, state: 'yours' });
    // Two jobs of that name: whose answers they were is not known, so neither page takes them.
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd'), job('oak-2', 'Oak Fabrication Ltd')]);
    await store.addFigures(march('oak-2', 'Oak Fabrication Ltd', 1_000, 0), 'test: two spells');
    await answer({ [`${NAME}:6`]: true });
    expect(view().pages.filter((p) => p.id === 'SA102').map((p) => p.boxes.find((b) => b.box === '6')!.state)).toEqual(['missing', 'missing']);
  });
});

describe('a benefit in kind typed for a job', () => {
  let dir: string;
  let store: Store;
  const view = () => taxReturn(store, '2025/26', undefined, '2026-11-25')!;
  /** Each Employment page, and what is in its box 15. */
  const box15 = () => view().pages.filter((p) => p.id === 'SA102').map((p) => [p.keyPrefix, p.boxes.find((b) => b.box === '15')?.value ?? null]);
  const benefit = (payer: string, extra: Partial<Figure> = {}) => figure('benefit_in_kind', 1000, payer, extra);
  const left = () => view().readiness.blockers.filter((b) => b.key.startsWith('q:benefit'));
  const answers = (entries: Record<string, ReturnEntry['value']>) => store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: Object.fromEntries(Object.entries(entries).map(([k, value]) => [k, { value, updatedAt: stamp }])), updatedAt: stamp }], 'test: answers');

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-typed-benefit-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd', { aliases: ['Oak Group Payroll'], payeReference: '111/AL123' })]);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it.each([
    ['its name', 'Oak Fabrication Limited', {}],
    ['another name it goes by', 'Oak Group Payroll', {}],
    ['its PAYE reference', 'Oak Holdings', { payerReference: '111 AL123' }],
  ])('goes with its pay to the job’s page, by %s', async (_by, payer, extra: Partial<Figure>) => {
    await store.addFigures([...typed(payer, 30_000, 3_486, extra), benefit(payer, extra)], 'test: typed');
    // (£30,000 + £1,000 − £12,570) × 20% = £3,686.
    expect(view().owed.liability).toBe(3686);
    await store.addFigures(march('oak', 'Oak Fabrication Ltd', 2500, 290), 'test: payslip');
    expect(box15()).toEqual([['SA102:job-oak', 1000]]);
    expect(view().owed.liability).toBe(3686);
    expect(left()).toEqual([]);
  });

  it('goes with pay that has the same name when only that gives the reference, or with the name its payslips print', async () => {
    await store.addFigures([...typed('Oak Holdings', 30_000, 3_486, { payerReference: '111/AL123' }), benefit('Oak Holdings'), ...march('oak', 'Oak Trading Ltd', 2500, 290), benefit('Oak Trading Ltd')], 'test: typed');
    expect(box15()).toEqual([['SA102:job-oak', 2000]]);
  });

  it('is on one page only, and never on none without saying so', async () => {
    // Another PAYE reference under the job's name is another employer's page, and its benefit is there.
    await store.addFigures([...march('oak', 'Oak Fabrication Ltd', 2500, 290), ...typed('Oak Fabrication Ltd', 8_000, 0, { payerReference: '456/HW12' }), benefit('Oak Fabrication Ltd', { payerReference: '456/HW12' })], 'test: two employers');
    expect(box15().map(([, v]) => v).sort()).toEqual([1000, null]);
    expect(left()).toEqual([]);
    // An employer with no pay here has no page to put it on.
    await store.addFigures([benefit('Birch Joinery Ltd', { label: 'P11D' })], 'test: no page');
    expect(box15().map(([, v]) => v).sort()).toEqual([1000, null]);
    expect(left().map((b) => b.text)).toEqual([expect.stringContaining('Birch Joinery Ltd (P11D)')]);
    // Its amount is where privacy mode hides it, not in the question, whose amounts are taken for a rule's.
    expect(view().questions.find((q) => q.key === left()[0]!.key)).toMatchObject({ text: expect.not.stringContaining('£') as string, help: expect.stringContaining('£1,000.00') as string });
  });

  it('is to place yourself when two jobs share the name it gives', async () => {
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd'), job('oak-2', 'Oak Fabrication Ltd')]);
    await store.addFigures([...march('oak', 'Oak Fabrication Ltd', 2500, 290), ...march('oak-2', 'Oak Fabrication Ltd', 1000, 0), benefit('Oak Fabrication Ltd')], 'test: two spells');
    expect(box15().map(([, v]) => v)).toEqual([null, null]);
    expect(left()).toHaveLength(1);
    const asked = left()[0]!.key;
    await answers({ 'SA102:job-oak:15': 1000 });
    expect(left()).toHaveLength(1);
    await answers({ 'SA102:job-oak:15': 1000, [asked]: true });
    expect(left()).toEqual([]);
  });

  it('is not settled by what you enter for another job, nor by another benefit’s answer', async () => {
    await store.addFigures([...typed('Oak Group Payroll', 30_000, 3_486), ...march('oak', 'Oak Fabrication Ltd', 2500, 290), benefit('Oak Fabrication Ltd'), benefit('Birch Ltd', { label: 'P11D' }), benefit('Cedar Ltd', { label: 'P11D' })], 'test: no page');
    const about = (who: string) => left().some((b) => b.text.includes(who));
    const ready = () => [about('Birch Ltd'), about('Cedar Ltd')];
    expect(ready()).toEqual([true, true]);
    // A benefit of Oak's own, a nil, an answer left from a page that has gone, and Oak's benefit split as the box asks.
    for (const entries of [{ 'SA102:job-oak:11': 500 }, { 'SA102:job-oak:9': 0 }, { 'SA102:name-n-gone:15': 1000 }, { 'SA102:job-oak:11': 400, 'SA102:job-oak:15': 600 }] as Record<string, number>[]) {
      await answers(entries);
      expect(ready()).toEqual([true, true]);
      expect(view().readiness.ready).toBe(false);
    }
    const birch = left().find((b) => b.text.includes('Birch Ltd'))!.key;
    await answers({ [birch]: false });
    expect(ready()).toEqual([true, true]);
    await answers({ [birch]: true });
    expect(ready()).toEqual([false, true]);
    // With its pay here it has a page, and nothing is asked of it.
    await answers({});
    await store.addFigures(typed('Birch Ltd', 5_000, 0), 'test: its pay');
    expect(ready()).toEqual([false, true]);
    expect(box15()).toContainEqual(['SA102:name-n-birch', 1000]);
  });

  it('takes the page’s company from the job’s link, then its own name, then its other names', async () => {
    const company = (id: string, name: string, number: string, extra: Partial<Company> = {}): Company => ({ id, name, number, holdings: [{ shareClass: 'Ordinary', shares: 60, totalShares: 100, source: {} }], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, ...extra });
    const group = company('group', 'Oak Group Payroll Ltd', '22222222');
    const own = company('own', 'Oak Fabrication Ltd', '11111111');
    await store.setEmployments([job('oak', 'Oak Fabrication Ltd', { aliases: ['Oak Group Payroll', 'Oak Trading'] }), job('maple', 'Oak Trading Ltd')]);
    await store.addFigures(march('oak', 'Oak Fabrication Ltd', 30_000, 3_486), 'test: pay');
    await answers({ 'SA102:job-oak:6': true, 'SA102:job-oak:7': true });
    const boxes = async (list: Company[]) => {
      await store.setCompanies(list);
      const of = (no: string) => view().pages.flatMap((p) => p.boxes).find((b) => b.key === `SA102:job-oak:${no}`)!;
      return [of('7.1').value, of('7.2').value, of('7.1').state, of('7.2').state, of('7.4').state];
    };
    const sure = ['records', 'records', 'records'];
    const unsure = ['check', 'check', 'check'];
    expect(await boxes([group, own])).toEqual(['Oak Fabrication Ltd', '11111111', ...sure]);
    expect(await boxes([group])).toEqual(['Oak Group Payroll Ltd', '22222222', ...sure]);
    expect(await boxes([own, { ...group, employmentId: 'oak' }])).toEqual(['Oak Group Payroll Ltd', '22222222', ...sure]);
    // Two of one standing: the first, to check.
    expect(await boxes([group, own, company('own-2', 'Oak Fabrication Limited', '33333333')])).toEqual(['Oak Fabrication Ltd', '11111111', ...unsure]);
    expect(await boxes([group, company('trading', 'Oak Trading Ltd', '44444444')])).toEqual(['Oak Group Payroll Ltd', '22222222', ...unsure]);
    // One that is another job's is not this one's by a name they share.
    expect(await boxes([company('trading', 'Oak Trading Ltd', '44444444', { employmentId: 'maple' }), group])).toEqual(['Oak Group Payroll Ltd', '22222222', ...sure]);
  });

  it('keeps the page’s company, known by another of the job’s names', async () => {
    await store.setCompanies([{ id: 'oak-group', name: 'Oak Group Payroll', number: '12345678', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    await store.addFigures([...typed('Oak Group Payroll', 30_000, 3_486), ...march('oak', 'Oak Fabrication Ltd', 2500, 290)], 'test: typed');
    await store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: { 'SA102:job-oak:6': { value: true, updatedAt: stamp }, 'SA102:job-oak:7': { value: true, updatedAt: stamp } }, updatedAt: stamp }], 'test: director');
    expect(view().pages.flatMap((p) => p.boxes).find((b) => b.key === 'SA102:job-oak:7.2')).toMatchObject({ value: '12345678' });
  });
});
