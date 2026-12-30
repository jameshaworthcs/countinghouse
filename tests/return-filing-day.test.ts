// What a return says on the day it is sent: which pages TR 2 asks for, that rent is in no figure of the tax, and
// that X in TR 6 box 2 leaves no tax code to pay through (docs/FORMULAS.md §20). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { figureId } from '../src/server/ids';
import type { SelfAssessmentResponse } from '../src/shared/api';
import type { Figure, ReturnEntry } from '../src/shared/schema';

const YEAR = '2025/26';
const stamp = '2026-10-01T09:00:00+01:00';
const OAK = 'Oak Fabrication Ltd';
const fig = (kind: Figure['kind'], amount: number, payer = OAK): Figure => ({ id: figureId(kind, amount, YEAR, payer, kind, ''), kind, label: kind, amount, currency: 'GBP', taxYear: YEAR, periodStart: '2025-04-06', periodEnd: '2026-04-05', payer, source: {}, createdAt: stamp });

let dir: string;
let app: App;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T12:00:00Z') });
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-filing-day-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** £40,000 of pay taxed in full and £9,000 of interest: under £3,000 to pay, which a tax code can collect. */
const records = () => app.ctx.store.addFigures([fig('gross_pay', 40_000), fig('tax_deducted', 5_486), fig('interest_paid', 9_000, 'Example Savings')], 'test: figures');
const get = (query = '') => app.app.request(`http://localhost/api/self-assessment?taxYear=${YEAR}${query}`, { headers: { host: 'localhost' } });
const csv = async () => (await get('&format=csv')).text();
/** The return with these answers. */
const answered = async (answers: Record<string, ReturnEntry['value']>) => {
  const entries = Object.fromEntries(Object.entries(answers).map(([key, value]): [string, ReturnEntry] => [key, { value, updatedAt: stamp }]));
  await app.ctx.store.setReturns([{ id: '2025-26', taxYear: YEAR, entries, updatedAt: stamp }], 'test: return');
  const view = ((await (await get()).json()) as SelfAssessmentResponse).taxReturn!;
  return { view, box: (key: string) => view.pages.flatMap((p) => p.boxes).find((b) => b.key === key) };
};
/** The page as it is drawn. */
const page = async (r: unknown) => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, ComponentType<Record<string, unknown>>>>;
  const [TaxReturn, Prefs] = [(await web('components/TaxReturn.tsx')).TaxReturn!, (await web('lib/prefs.tsx')).PrefsProvider!];
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Prefs, null, createElement(TaxReturn, { r })))));
  vi.unstubAllGlobals();
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
};

describe('TR 2 question 5, Foreign', () => {
  beforeEach(records);

  it('is Yes when you had other income from abroad, whatever its page', async () => {
    const { view, box } = await answered({ 'q:foreign-other': true });
    expect(box('TR2:Q5')).toMatchObject({ value: true, entered: 'Yes', basis: expect.stringContaining('SA106') as string });
    expect(view.readiness.blockers.find((b) => b.key === 'q:foreign-other')).toMatchObject({ kind: 'not-covered' });
    expect(await csv()).toMatch(/^SA100,TR 2,,Q5,[^\n]*,Yes,Yes,/m);
  });

  it('is No when you had none', async () => {
    expect((await answered({ 'q:foreign-other': false })).box('TR2:Q5')).toMatchObject({ value: false, entered: 'No' });
  });

  it('is open while TR 3 box 3 may be all of it, as up to £2,000 of untaxed interest needs no Foreign pages', async () => {
    const { box } = await answered({ 'q:foreign-other': true, 'TR3:3': 2_000 });
    expect(box('TR2:Q5')).toMatchObject({ state: 'missing', value: null, basis: expect.stringContaining('TR 3 box 3') as string });
    // Box 3 shows it, so nothing from abroad is left off these pages.
    expect((await answered({ 'q:foreign-other': false, 'TR3:3': 2_000 })).box('TR2:Q5')).toMatchObject({ value: false });
    expect((await answered({ 'q:foreign-other': true, 'TR3:3': 2_000.01 })).box('TR2:Q5')).toMatchObject({ value: true });
  });

  it('is Yes for it when nothing says which country some dividends are from', async () => {
    await app.ctx.store.addFigures([{ ...fig('dividends_paid', 700, 'Example Holdings'), currency: 'USD' }], 'test: a voucher');
    expect((await answered({ 'q:foreign-other': false })).box('TR2:Q5')).toMatchObject({ state: 'missing' });
    expect((await answered({ 'q:foreign-other': true })).box('TR2:Q5')).toMatchObject({ value: true });
  });
});

describe('TR 2 question 1, the number of Employment pages', () => {
  it('counts a directorship with no page here, and says it is at least that many', async () => {
    await records();
    expect((await answered({ 'q:other-directorships': false })).box('TR2:Q1 number')).toMatchObject({ value: 1, state: 'records', basis: 'One per job or directorship' });
    const { box } = await answered({ 'q:other-directorships': true });
    expect(box('TR2:Q1')).toMatchObject({ value: true });
    expect(box('TR2:Q1 number')).toMatchObject({ value: 2, state: 'check', basis: expect.stringContaining('at least') as string });
    expect(await csv()).toMatch(/^SA100,TR 2,,Q1 number,[^\n]*,2,2,check,/m);
  });

  it('is there with no job at all', async () => {
    const { box } = await answered({ 'q:employment': true, 'q:other-directorships': true });
    expect(box('TR2:Q1')).toMatchObject({ value: true, basis: expect.not.stringContaining('No employment') as string });
    expect(box('TR2:Q1 number')).toMatchObject({ value: 1, state: 'check' });
  });
});

describe('rent the tax leaves out', () => {
  const SAID = /leave out your rent from UK property/;
  beforeEach(records);

  it('is said beside what you owe, on the page and in the CSV, with the £3,000 a tax code can collect', async () => {
    const without = await answered({ 'q:property': false });
    expect(without.view.owed.leftOut).toBeUndefined();
    expect(await csv()).not.toMatch(SAID);
    expect(await page(without.view)).not.toMatch(SAID);

    const { view } = await answered({ 'q:property': true });
    // It is in no figure, which is what has to be said.
    expect(view.owed.balance).toBe(without.view.owed.balance);
    expect(view.owed.withCoding).not.toBeNull();
    for (const said of [view.owed.leftOut, await csv(), await page(view)]) {
      expect(said).toMatch(SAID);
      expect(said).toContain('£3,000');
    }
    expect(view.readiness.blockers.find((b) => b.key === 'q:property')!.text).toContain('the tax worked out here leaves the rent out');
  });

  it('is said when your records give the rent, until you say it is not to be reported', async () => {
    await app.ctx.store.addFigures([fig('rental_income', 6_000, 'Example Lettings')], 'test: rent');
    expect((await answered({})).view.owed.leftOut).toMatch(SAID);
    expect((await answered({ 'q:property': false })).view.owed.leftOut).toBeUndefined();
  });

  it('says a lodger’s rent within the Rent a Room limit adds nothing, on the page, in the CSV and by the question', async () => {
    await app.ctx.store.addFigures([{ ...fig('rental_income', 7_400, 'Example Lodger'), label: 'Lodger rent (Rent a Room)' }], 'test: a lodger');
    // Suggested by the records, then answered Yes, as the question speaks of renting a room.
    for (const answers of [{}, { 'q:property': true }] as Record<string, boolean>[]) {
      const { view } = await answered(answers);
      // Each amount is an element of its own, which leaves a space beside it.
      const drawn = (await page(view)).replace(/\( /g, '(').replace(/ ([,.:)])/g, '$1');
      for (const said of [view.owed.leftOut, await csv(), drawn]) {
        expect(said).toMatch(SAID);
        expect(said).toMatch(/£7,500 or less for the year \(£3,750 if you share the income\), it is tax-free under the Rent a Room Scheme: add nothing, and answer No to the question on UK property/);
        expect(said).toContain('For any other rent over £1,000, work out the tax');
      }
      const help = view.questions.find((q) => q.key === 'q:property')!.help!;
      expect(help).toMatch(/£7,500 or less for the year \(£3,750 if you share the income\).*answer No/);
      expect(drawn).toContain(help);
    }

    const { view } = await answered({ 'q:property': false });
    expect(view.owed.leftOut).toBeUndefined();
    expect(view.readiness.blockers.find((b) => b.key === 'q:property')).toBeUndefined();
    expect(await csv()).not.toMatch(SAID);
    expect(await page(view)).not.toMatch(SAID);
  });

  it('gives the exception by the question with no rent in your records', async () => {
    const help = (await answered({})).view.questions.find((q) => q.key === 'q:property')!.help;
    expect(help).toContain('£7,500');
    expect(help).toContain('£3,750');
  });

  it('says nothing of the tax code when you refuse it', async () => {
    const { view } = await answered({ 'q:property': true, 'TR6:2': true });
    expect(view.owed.leftOut).toMatch(SAID);
    expect(view.owed.leftOut).not.toContain('tax code');
  });
});

describe('TR 6 box 2, against paying through your tax code', () => {
  beforeEach(records);

  it('leaves only what to pay HMRC directly, on the page and in the CSV', async () => {
    const blank = await answered({});
    expect(blank.view.owed.withCoding).toMatchObject({ coded: blank.view.owed.balance, by: '2026-12-30' });
    expect(await csv()).toContain('Through your tax code (return sent online by 30 Dec 2026)');
    expect(await page(blank.view)).toContain('Pay through your tax code');

    const { view, box } = await answered({ 'TR6:2': true });
    expect(box('TR6:2')).toMatchObject({ entered: 'X' });
    expect(view.owed.withCoding).toBeNull();
    expect(view.owed.withoutCoding).toEqual(blank.view.owed.withoutCoding);
    const file = await csv();
    expect(file).not.toContain('Through your tax code (return sent online');
    expect(file).toContain('Paid to HMRC directly,Left to pay for 2025/26');
    const drawn = await page(view);
    expect(drawn).not.toContain('Pay through your tax code');
    expect(drawn).toContain('What to pay HMRC');
  });

  it('left blank on purpose is as it was', async () => {
    expect((await answered({ 'TR6:2': null })).view.owed.withCoding).not.toBeNull();
  });
});
