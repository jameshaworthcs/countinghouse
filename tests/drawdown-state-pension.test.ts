// When the State Pension starts in a drawdown plan (docs/FORMULAS.md §23, "Drawdown"): the day HMRC's forecast
// gives, as Investments has it, else the timetable's. Every figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { Coverage } from '../src/server/analytics/coverage';
import { investments } from '../src/server/analytics/investments';
import { planningDefaults } from '../src/server/analytics/planning';
import { hmrcId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { drawdownAges, drawdownPath, type DrawdownContext, type DrawdownInputs } from '../src/shared/planning';
import { FULL, pieces } from './planning-fixtures';

const ON = '2026-12-23';
const BORN = '1990-03-01';
const FORECAST = '2063-03-01';
const stamp = '2026-01-01T00:00:00+00:00';

describe('a drawdown plan', () => {
  const plan: DrawdownInputs = { ...FULL.inputs.drawdown, age: 36, retireAge: 66, toAge: 80, statePension: 12_000, statePensionGrowth: 0, inflation: 0 };
  const ctx: DrawdownContext = { on: ON, dateOfBirth: BORN, statePensionFrom: FORECAST };
  /** The first age some State Pension is paid at. */
  const paidFrom = (i: DrawdownInputs, c: DrawdownContext) => drawdownPath(i, c).years.find((y) => y.sources.statePension > 0)?.age;

  it('pays the State Pension from the day of the forecast, not five years before it', () => {
    expect(drawdownAges(36, ctx)).toMatchObject({ statePensionFrom: FORECAST, statePensionAge: 73 });
    // The plan's years start in December: the one begun at 72 has it from March.
    expect(paidFrom(plan, ctx)).toBe(72);
    const years = drawdownPath(plan, ctx).years;
    expect(years.filter((y) => y.age >= 66 && y.age < 72).every((y) => y.sources.statePension === 0 && y.phase !== 'state-pension')).toBe(true);
    expect(years.find((y) => y.age === 73)!.sources.statePension).toBeCloseTo(12_000, 6);
  });

  it('goes by the timetable with no forecast, at an age that is not yours, or with no date of birth', () => {
    expect(drawdownAges(36, { on: ON, dateOfBirth: BORN })).toMatchObject({ statePensionFrom: '2058-03-01', statePensionAge: 68 });
    expect(paidFrom(plan, { on: ON, dateOfBirth: BORN })).toBe(67);
    expect(drawdownAges(50, ctx)).toEqual(drawdownAges(50, { on: ON }));
    expect(drawdownAges(36, { on: ON, statePensionFrom: FORECAST })).toEqual(drawdownAges(36, { on: ON }));
  });

  it('pays all of it from the start when the forecast’s day has passed', () => {
    const c = { on: ON, dateOfBirth: '1958-03-01', statePensionFrom: '2024-03-01' };
    expect(drawdownPath({ ...plan, age: 68, retireAge: 68 }, c).years[0]!.sources.statePension).toBeCloseTo(12_000, 6);
  });
});

describe('where the plan starts', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-sp-start-'));
    store = await Store.open(path.join(dir, 'data'));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const start = () => {
    const engine = new BalanceEngine(store);
    return planningDefaults(store, engine, { allowances: (y) => allowances(store, y, ON, engine), investments: () => investments(store, engine), coverage: new Coverage(store) }, ON);
  };

  it('has the day Investments gives: the forecast’s, else the timetable’s, else none', async () => {
    expect(start().statePensionFrom).toBeNull();
    await store.setProfile({ ...store.profile, dateOfBirth: BORN });
    expect(start().statePensionFrom).toBe('2058-03-01');
    const forecast = { type: 'state-pension-forecast' as const, asOf: '2026-10-01', weekly: 230.25, annual: 12_006.75, payableFrom: FORECAST };
    await store.upsertRecords('hmrc', [{ ...forecast, id: hmrcId(forecast), source: {}, createdAt: stamp }], 'test');
    const d = start();
    expect(d.statePensionFrom).toBe(FORECAST);
    expect(d.inputs.drawdown.statePension).toBe(12_006.75);
  });

  it('is what the page works the plan out with', async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
    const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, ComponentType<Record<string, unknown>>>;
    const Planning = (await web('pages/Planning.tsx')).default!;
    const { PrefsProvider } = await web('lib/prefs.tsx');
    const { ToastProvider } = await web('components/ui.tsx');
    const client = new QueryClient();
    client.setQueryData(['planning', 'defaults'], { ...FULL, on: ON, dateOfBirth: BORN, statePensionFrom: FORECAST, inputs: { ...FULL.inputs, drawdown: { ...FULL.inputs.drawdown, age: 36 } } });
    const page = createElement(PrefsProvider!, null, createElement(ToastProvider!, null, createElement(Planning)));
    const html = renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ['/planning?tab=drawdown'] }, createElement(QueryClientProvider, { client }, page)));
    expect(pieces(html).map((p) => p.text).join('').replace(/\s+/g, ' ')).toContain('The State Pension starts at 73:');
  });
});
