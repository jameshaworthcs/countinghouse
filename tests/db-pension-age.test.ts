// A final-salary pension is paid from its own scheme's age (docs/FORMULAS.md §7 and §23, "Drawdown"): kept on
// the account, and followed scheme by scheme in a drawdown plan. Every name and figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { computeTax } from '../src/shared/taxcalc';
import { decodeScenario, drawdownPath, drawdownRange, encodeScenario, type DrawdownInputs, type PlanningDefaults } from '../src/shared/planning';
import { AccountSchema, type Account } from '../src/shared/schema';
import { ageOn, taxYear, taxYearOf } from '../src/shared/uk';
import { addYears, today } from '../src/shared/dates';
import { FULL, pieces } from './planning-fixtures';

const ON = '2026-12-23';
const ASH = { name: 'Ashgrove scheme', annual: 7_250, age: 60 };
const ELM = { name: 'Elmfield scheme', annual: 4_600, age: 65 };

/** Someone of 58 who has stopped work, with cash to live on and the two schemes. */
const plan = (x: Partial<DrawdownInputs> = {}): DrawdownInputs => ({
  ...FULL.inputs.drawdown,
  age: 58, retireAge: 58, toAge: 70, spending: 14_000, cash: 400_000, cashRate: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, pension: 0,
  payIsa: 0, payLisa: 0, payPension: 0, statePension: 0, otherPension: 0, otherPensionAge: 58, inflation: 0, schemePensions: [ASH, ELM],
  ...x,
});
const paid = (i: DrawdownInputs) => Object.fromEntries(drawdownPath(i, { on: ON }).years.map((y) => [y.age, Math.round((y.sources.otherPension / y.deflator) * 100) / 100]));

describe('two final-salary pensions in a plan', () => {
  it('each start in the year its own scheme pays from, and not before', () => {
    expect(paid(plan())).toEqual({ 58: 0, 59: 0, 60: 7_250, 61: 7_250, 62: 7_250, 63: 7_250, 64: 7_250, 65: 11_850, 66: 11_850, 67: 11_850, 68: 11_850, 69: 11_850 });
  });

  it('come on top of any with no age of its own, which start at the plan’s', () => {
    expect(paid(plan({ otherPension: 1_000, otherPensionAge: 62 }))).toMatchObject({ 59: 0, 60: 7_250, 61: 7_250, 62: 8_250, 64: 8_250, 65: 12_850 });
  });

  it('are paid from the start when their age has passed, and only once you have stopped work', () => {
    expect(paid(plan({ age: 67, retireAge: 68, toAge: 70 }))).toEqual({ 67: 0, 68: 11_850, 69: 11_850 });
  });

  it('rise with prices, and are taxed as income in each year they are paid', () => {
    for (const bands of ['inflation', 'frozen'] as const) {
      const years = drawdownPath(plan({ inflation: 0.03, bands, schemePensions: [{ ...ASH, annual: 17_250 }, ELM] }), { on: ON }).years;
      for (const y of years) {
        const income = ((y.age >= 60 ? 17_250 : 0) + (y.age >= 65 ? 4_600 : 0)) * 1.03 ** (y.age - 58);
        expect(y.sources.otherPension).toBeCloseTo(income, 6);
        // The allowance and bands rise with prices, or stay in pounds.
        const k = bands === 'inflation' ? 1.03 ** (y.age - 58) : 1;
        const pensions = Math.round((income / k) * 100) / 100;
        const due = computeTax({ ty: taxYear(taxYearOf(ON).startYear + y.age - 58), nonSavings: { employment: 0, pensions }, savings: 0, dividends: 0 }).incomeTaxDue * k;
        expect(y.tax).toBeCloseTo(due, 1);
      }
      expect(years.find((y) => y.age === 59)!.tax).toBe(0);
      expect(years.find((y) => y.age === 60)!.tax).toBeGreaterThan(0);
      expect(years.find((y) => y.age === 65)!.tax).toBeGreaterThan(years.find((y) => y.age === 64)!.tax * 1.5);
    }
  });

  it('paid from one age are the same as their sum in the plan’s own field, in the range too', () => {
    const [apart, together] = [plan({ spending: 30_000, cash: 90_000, isa: 60_000, schemePensions: [ASH, { ...ELM, age: 60 }] }), plan({ spending: 30_000, cash: 90_000, isa: 60_000, schemePensions: [], otherPension: 11_850, otherPensionAge: 60 })];
    expect(drawdownPath(apart, { on: ON })).toEqual(drawdownPath(together, { on: ON }));
    expect(drawdownRange(apart, { on: ON }, { paths: 20 })).toEqual(drawdownRange(together, { on: ON }, { paths: 20 }));
  });
});

describe('a plan with them as an address', () => {
  const at = (query: string) => decodeScenario('drawdown', new URLSearchParams(query), plan());

  it('comes back as it was, with no scheme’s name in it', () => {
    const sent = encodeScenario('drawdown', plan()).toString();
    expect(sent).not.toMatch(/Ashgrove|Elmfield|scheme/);
    expect(at(sent)).toEqual(plan());
    // Someone else’s have a general name.
    expect(decodeScenario('drawdown', new URLSearchParams(sent), plan({ schemePensions: [] })).schemePensions).toEqual([{ ...ASH, name: 'Final-salary pension' }, { ...ELM, name: 'Final-salary pension' }]);
    expect(encodeScenario('drawdown', plan({ schemePensions: [ASH, { ...ELM, age: 66 }] }), plan()).toString()).toBe('tab=drawdown&dbs=7250_60%7E4600_66');
    expect(at('tab=drawdown&dbs=none').schemePensions).toEqual([]);
  });

  it('made before schemes had ages counts its one total, not the schemes again', () => {
    expect(at('tab=drawdown&db=11850&dbage=60')).toMatchObject({ otherPension: 11_850, otherPensionAge: 60, schemePensions: [] });
    // One made now says both, so the schemes stay.
    const changed = plan({ otherPension: 900 });
    expect(decodeScenario('drawdown', encodeScenario('drawdown', changed, plan()), plan())).toEqual(changed);
  });

  it.each(['abc', '', '-5'])('keeps the schemes when its total is not an amount: db=%s', (bad) => {
    expect(at(`tab=drawdown&db=${bad}`)).toEqual(plan());
  });

  it('keeps what it says of the schemes when its total is not an amount', () => {
    expect(at('tab=drawdown&db=abc&dbs=7250_61')).toEqual(plan({ schemePensions: [{ ...ASH, age: 61 }] }));
  });

  it.each(['junk', '', '7250_49'])('counts its total once when what it says of the schemes cannot be read: dbs=%s', (bad) => {
    expect(at(`tab=drawdown&db=13150&dbs=${bad}`)).toEqual(plan({ otherPension: 13_150, schemePensions: [] }));
  });

  it('with an age and no total moves only the pensions with no age of their own', () => {
    expect(at('tab=drawdown&dbage=65')).toEqual(plan({ otherPensionAge: 65 }));
  });

  it('ignores ages and amounts that are not ones', () => {
    for (const bad of ['7250_49', '7250_101', '7250_60.5', '-1_60', '7250', '7250_60_1', 'x_60', '']) expect(at(`tab=drawdown&dbs=${bad}`).schemePensions).toEqual([ASH, ELM]);
  });
});

describe('the age kept on the account', () => {
  let dir: string;
  let app: App;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-db-age-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const send = (method: string, p: string, body?: object) => app.app.request(`http://localhost/api${p}`, { method, headers: { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const scheme = async (id: string, name: string, annualIncome: number, pension?: Account['pension']) => {
    expect((await send('POST', '/accounts', { id, name, type: 'db_pension', ...(pension ? { pension } : {}) })).status).toBe(201);
    expect((await send('POST', `/accounts/${id}/balances`, { date: '2026-01-31', balance: 0, annualIncome })).status).toBeLessThan(300);
  };
  const start = async () => (await (await send('GET', '/planning/defaults')).json()) as PlanningDefaults;

  it('starts each scheme at its own, and one without at your retirement age', async () => {
    const born = addYears(today(), -57);
    await app.ctx.store.setProfile({ ...app.ctx.store.profile, dateOfBirth: born, retirementAge: 58 });
    await scheme('ash', ASH.name, ASH.annual, { payableAge: 60 });
    await scheme('elm', ELM.name, ELM.annual, { payableAge: 65 });
    await scheme('oak', 'Oakhurst scheme', 1_300);
    const d = await start();
    expect(d.inputs.drawdown.age).toBe(ageOn(born, d.on));
    const years = drawdownPath({ ...d.inputs.drawdown, inflation: 0 }, { on: d.on, dateOfBirth: born }).years;
    expect(Object.fromEntries(years.filter((y) => y.age <= 66).map((y) => [y.age, y.sources.otherPension]))).toEqual({ 57: 0, 58: 1_300, 59: 1_300, 60: 8_550, 61: 8_550, 62: 8_550, 63: 8_550, 64: 8_550, 65: 13_150, 66: 13_150 });
    expect(d.inputs.drawdown).toMatchObject({ otherPension: 1_300, otherPensionAge: 58, schemePensions: [ASH, ELM] });
    expect(d.seeds.drawdown.notes.filter((n) => n.includes('Oakhurst scheme'))).toHaveLength(1);
    // What Investments gives a year is still all of them.
    expect((await (await send('GET', '/investments')).json()) as object).toMatchObject({ retirement: { dbIncome: 13_150 } });
  });

  it('is optional: an account kept before it reads as it was, and counts as it did', async () => {
    const old = { id: 'ash', name: ASH.name, type: 'db_pension', pension: { employer: 'Example Ltd' }, createdAt: '2026-01-01T00:00:00+00:00', updatedAt: '2026-01-01T00:00:00+00:00' };
    expect(AccountSchema.parse(old).pension).toEqual({ employer: 'Example Ltd' });
    await scheme('ash', ASH.name, ASH.annual, { employer: 'Example Ltd' });
    expect((await start()).inputs.drawdown).toMatchObject({ otherPension: 7_250, schemePensions: [] });
  });

  it('is a whole number from 50 to 100, and can be changed and cleared', async () => {
    await scheme('ash', ASH.name, ASH.annual, { payableAge: 60 });
    for (const payableAge of [49, 101, 62.5, '62']) expect((await send('PATCH', '/accounts/ash', { pension: { payableAge } })).status).toBe(400);
    expect(app.ctx.store.account('ash')!.pension).toEqual({ payableAge: 60 });
    expect(await (await send('PATCH', '/accounts/ash', { pension: { payableAge: 62 } })).json()).toMatchObject({ pension: { payableAge: 62 } });
    expect(await (await send('PATCH', '/accounts/ash', { pension: null })).json()).not.toHaveProperty('pension');
  });
});

// The web app is type-checked by its own project, so its files come in by a path the checker does not follow.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, unknown>;

describe('the page', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the age typed on the account form, and says what is wrong with one', async () => {
    const { payableAgeOf } = (await web('lib/amount-forms.ts')) as { payableAgeOf: (t: string) => number | undefined | null };
    expect(['60', ' 65 ', '50', '100'].map(payableAgeOf)).toEqual([60, 65, 50, 100]);
    expect(payableAgeOf(' ')).toBeUndefined();
    for (const bad of ['49', '101', '60.5', '6e1', '-60', 'sixty', '060']) expect(payableAgeOf(bad), bad).toBeNull();
  });

  it('sends it with the rest of the pension’s details, and takes it away when cleared', async () => {
    const { detailsBody } = (await web('components/AccountForms.tsx')) as { detailsBody: (a: Partial<Account> | undefined, f: object) => object };
    const form = { institution: '', shown: '', pension: true, method: '', notes: '' };
    expect(detailsBody(undefined, { ...form, payableAge: 60 })).toEqual({ pension: { payableAge: 60 } });
    expect(detailsBody({ pension: { employer: 'Example Ltd', payableAge: 60 } }, { ...form, payableAge: 65 })).toEqual({ pension: { employer: 'Example Ltd', payableAge: 65 } });
    expect(detailsBody({ pension: { employer: 'Example Ltd', payableAge: 60 } }, form)).toEqual({ pension: { employer: 'Example Ltd' } });
    expect(detailsBody({ pension: { payableAge: 60 } }, form)).toEqual({ pension: null });
  });

  it('gives each scheme its own amount and age, hidden in privacy mode', async () => {
    for (const privacy of [false, true]) {
      vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
      vi.stubGlobal('localStorage', { getItem: (key: string) => (privacy && key === 'finance.privacy' ? 'on' : null), setItem: () => undefined });
      const Tab = (await web('components/planning/DrawdownTab.tsx')).DrawdownTab as ComponentType<Record<string, unknown>>;
      const Prefs = (await web('lib/prefs.tsx')).PrefsProvider as ComponentType<Record<string, unknown>>;
      const draw = (inputs: DrawdownInputs) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Prefs, null, createElement(Tab, { inputs, ctx: { on: ON }, seed: FULL.seeds.drawdown, assumptions: FULL.assumptions.drawdown, onChange: () => undefined }))));
      const html = draw(plan({ schemePensions: [{ ...ASH, age: 61 }, { ...ELM, age: 64 }] }));
      const text = pieces(html).map((p) => p.text).join('|');
      for (const s of [ASH, ELM]) expect(text).toContain(`${s.name}, a year`);
      const boxes = [...html.matchAll(/<input[^>]*value="(7250|4600|61|64)"[^>]*>/g)];
      expect(boxes.map((m) => m[1])).toEqual(['7250', '61', '4600', '64']);
      for (const [box] of boxes) expect(box).toMatch(/class="[^"]*\bsensitive\b/);
      if (privacy) {
        const readable = (h: string) => pieces(h).filter((p) => !p.hidden && p.text.trim()).map((p) => p.text.trim());
        expect(readable(html)).toEqual(readable(draw(plan())));
      }
    }
  });
});
