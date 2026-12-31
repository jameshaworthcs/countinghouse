// A final-salary pension rises by its own scheme's rules, before it is paid and after (docs/FORMULAS.md §23,
// "Drawdown"): kept on the account, and followed in every path of a plan. Every name and figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { addYears, today } from '../src/shared/dates';
import { describeIncrease, INCREASE_PRESETS, increaseCode, increaseOfCode, increaseRate, rateOfPercent, ratePercent } from '../src/shared/pension-increases';
import { compareOrders, decodeScenario, drawdownPath, drawdownRange, encodeScenario, type DrawdownInputs, type PlanningDefaults, type SchemePension } from '../src/shared/planning';
import { AccountSchema, PensionDetailsSchema, type Account, type PensionIncrease } from '../src/shared/schema';
import { FULL, pieces } from './planning-fixtures';

const ON = '2026-12-23';
const LEVEL: PensionIncrease = { rule: 'fixed', rate: 0 };
const cpi = (cap: number, floor?: number): PensionIncrease => ({ rule: 'inflation_capped', cap, ...(floor === undefined ? {} : { floor }) });
const ASH = { name: 'Ashgrove scheme', annual: 7_250, age: 60 };

/** Someone of 58 who has stopped work, with cash to live on and one scheme. */
const plan = (schemes: SchemePension[], x: Partial<DrawdownInputs> = {}): DrawdownInputs => ({
  ...FULL.inputs.drawdown,
  age: 58, retireAge: 58, toAge: 72, spending: 14_000, cash: 400_000, cashRate: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, pension: 0,
  payIsa: 0, payLisa: 0, payPension: 0, statePension: 0, otherPension: 0, otherPensionAge: 58, inflation: 0.04, schemePensions: schemes,
  ...x,
});
/** What pensions pay at an age: in pounds of the day, and in today's money. */
const at = (i: DrawdownInputs, age: number) => {
  const y = drawdownPath(i, { on: ON }).years.find((x) => x.age === age)!;
  return { nominal: y.sources.otherPension, real: y.sources.otherPension / y.deflator };
};

const near = (got: { nominal: number; real: number }, nominal: number, real: number, digits: number) => {
  expect(got.nominal).toBeCloseTo(nominal, digits);
  expect(got.real).toBeCloseTo(real, digits);
};

describe('a pension being paid', () => {
  const paid = (increases: PensionIncrease | undefined, inflation: number) => plan([{ ...ASH, annual: 10_000, age: 58, increases }], { inflation });

  it('that is level stays the same in pounds, and buys less every year', () => {
    const i = paid(LEVEL, 0.04);
    for (const n of [0, 1, 5, 10]) {
      expect(at(i, 58 + n).nominal).toBeCloseTo(10_000, 6);
      expect(at(i, 58 + n).real).toBeCloseTo(10_000 / 1.04 ** n, 6);
    }
    expect(at(i, 68).real).toBeCloseTo(6_755.64, 2);
  });

  it('with a 2.5% cap rises 2.5% when inflation is 4%, 1.44% a year behind it, and 2% when it is 2%', () => {
    expect(at(paid(cpi(0.025, 0), 0.04), 59).nominal).toBeCloseTo(10_250, 6);
    expect(at(paid(cpi(0.025, 0), 0.04), 59).real).toBeCloseTo(9_855.77, 2);
    expect(at(paid(cpi(0.025, 0), 0.04), 63).real).toBeCloseTo(10_000 * (1.025 / 1.04) ** 5, 6);
    expect(at(paid(cpi(0.025, 0), 0.02), 59).nominal).toBeCloseTo(10_200, 6);
    expect(at(paid(cpi(0.025, 0), 0.02), 68).real).toBeCloseTo(10_000, 6);
  });

  it('with a fixed rise over inflation buys more every year', () => {
    near(at(paid({ rule: 'fixed', rate: 0.03 }, 0.02), 63), 10_000 * 1.03 ** 5, 10_000 * (1.03 / 1.02) ** 5, 6);
  });

  it('is held at its floor, and with none falls when prices do', () => {
    expect(at(paid(cpi(0.05, 0.03), 0.02), 59).nominal).toBeCloseTo(10_300, 6);
    expect(at(paid(cpi(0.05, 0), -0.02), 59).nominal).toBeCloseTo(10_000, 6);
    expect(at(paid(cpi(0.05), -0.02), 59).nominal).toBeCloseTo(9_800, 6);
  });
});

describe('a pension still to come', () => {
  const both = { ...ASH, revaluation: cpi(0.05, 0), increases: cpi(0.025, 0) };

  it('changes from one rule to the other at its own scheme’s age', () => {
    expect(at(plan([both]), 59).nominal).toBe(0);
    near(at(plan([both]), 60), 7_841.6, 7_250, 2);
    near(at(plan([both]), 61), 8_037.64, 7_145.43, 2);
    // Inflation over both caps holds back the wait as well.
    expect(at(plan([both], { inflation: 0.06 }), 60).nominal).toBeCloseTo(7_250 * 1.05 ** 2, 6);
    expect(at(plan([both], { inflation: 0.06 }), 63).nominal).toBeCloseTo(7_250 * 1.05 ** 2 * 1.025 ** 3, 6);
  });

  it('changes at that age also when you are still working then', () => {
    expect(at(plan([both], { retireAge: 64 }), 63).nominal).toBe(0);
    expect(at(plan([both], { retireAge: 64 }), 64).nominal).toBeCloseTo(7_250 * 1.04 ** 2 * 1.025 ** 4, 6);
  });

  it('is only increased, not revalued, once its age has passed', () => {
    expect(at(plan([{ ...both, revaluation: LEVEL }], { age: 65, retireAge: 65 }), 68).nominal).toBeCloseTo(7_250 * 1.025 ** 3, 6);
  });

  it('is one of several, each by its own rules', () => {
    const elm = { name: 'Elmfield scheme', annual: 4_600, age: 65, revaluation: LEVEL };
    const i = plan([both, elm], { otherPension: 1_000 });
    expect(at(i, 66).nominal).toBeCloseTo(7_250 * 1.04 ** 2 * 1.025 ** 6 + 4_600 * 1.04 + 1_000 * 1.04 ** 8, 6);
  });
});

describe('the whole plan', () => {
  it('is exactly as it was with no rules, or with ones that say inflation', () => {
    const wealth = { spending: 30_000, cash: 90_000, isa: 60_000, pension: 120_000, inflation: 0.027 };
    const [none, said] = [plan([ASH], wealth), plan([{ ...ASH, revaluation: { rule: 'inflation' }, increases: { rule: 'inflation' } }], wealth)];
    const old = plan([], { ...wealth, otherPension: ASH.annual, otherPensionAge: ASH.age });
    expect(drawdownPath(said, { on: ON })).toEqual(drawdownPath(none, { on: ON }));
    // The plan's own field has no rules at all: this is the sum as it was before there were any.
    expect(drawdownPath(none, { on: ON })).toEqual(drawdownPath(old, { on: ON }));
    expect(drawdownRange(none, { on: ON }, { paths: 20 })).toEqual(drawdownRange(old, { on: ON }, { paths: 20 }));
    for (const y of drawdownPath(none, { on: ON }).years.filter((x) => x.age >= 60)) expect(y.sources.otherPension).toBe(ASH.annual * y.deflator);
  });

  it('runs down sooner on a level pension: the central path, the range, every order and the tax', () => {
    const wealth = { spending: 24_000, cash: 60_000, isa: 90_000, toAge: 90 };
    const ash = { ...ASH, annual: 17_250 };
    const [level, linked] = [plan([{ ...ash, increases: LEVEL }], wealth), plan([ash], wealth)];
    const [a, b] = [drawdownPath(level, { on: ON }), drawdownPath(linked, { on: ON })];
    expect(a.shortAge).toBeLessThan(b.shortAge ?? 999);
    expect(a.taxToday).toBeLessThan(b.taxToday);
    const [ra, rb] = [drawdownRange(level, { on: ON }, { paths: 40 }), drawdownRange(linked, { on: ON }, { paths: 40 })];
    expect(ra.bands[12]!.p50).toBeLessThan(rb.bands[12]!.p50);
    expect(ra.shortBy.p50).toBeLessThan(rb.shortBy.p50 ?? 999);
    compareOrders(level, { on: ON }).forEach((o, n) => expect(o.path.shortAge).toBeLessThan(compareOrders(linked, { on: ON })[n]!.path.shortAge ?? 999));
  });

  it('never pays more than inflation would under a cap, nor less than level when prices rise', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 50, max: 70 }), (inflation, cap, age) => {
        const rule = cpi(cap / 1000, 0);
        const real = (r?: PensionIncrease) => drawdownPath(plan([{ ...ASH, age, revaluation: r, increases: r }], { inflation: inflation / 1000 }), { on: ON }).years.map((y) => y.sources.otherPension);
        const [level, capped, linked] = [real(LEVEL), real(rule), real()];
        capped.forEach((v, n) => {
          expect(v).toBeGreaterThanOrEqual(level[n]! - 1e-6);
          expect(v).toBeLessThanOrEqual(linked[n]! + 1e-6);
        });
      }),
      { numRuns: 60 },
    );
  });
});

describe('a rule in words, and as a code', () => {
  it('is read back as it was, and says what it is', () => {
    const all: [PensionIncrease, string, string][] = [
      [{ rule: 'inflation' }, 'i', 'Matches inflation'],
      [cpi(0.025, 0), 'c2.5-0', 'CPI capped at 2.5%'],
      [cpi(0.05, 0), 'c5-0', 'CPI capped at 5%'],
      [LEVEL, 'f0', 'Fixed 0% (level)'],
      [{ rule: 'fixed', rate: 0.0325 }, 'f3.25', 'Fixed 3.25% a year'],
      [cpi(0.05, 0.03), 'c5-3', 'CPI from 3% to 5%'],
      [cpi(0.03), 'c3', 'CPI capped at 3%, falling when prices do'],
    ];
    for (const [rule, code, words] of all) expect([increaseCode(rule), describeIncrease(rule), increaseOfCode(code)]).toEqual([code, words, rule]);
    expect(INCREASE_PRESETS).toEqual(all.slice(0, 4).map(([rule]) => rule));
    expect([increaseCode(undefined), describeIncrease(null), increaseRate(undefined, 0.031)]).toEqual(['i', 'Matches inflation', 0.031]);
    for (const bad of ['', 'x', 'f', 'f-1', 'f21', 'c21', 'c2-3', 'f3-0', 'c5-', 'i0', 'f3e1']) expect(increaseOfCode(bad), bad).toBeUndefined();
  });

  it('keeps every digit of a rate', () => {
    expect([0, 0.2, 0.025, 0.0325, 0.033333333, 0.000001, 1e-7, 1.25e-9].map(ratePercent)).toEqual(['0', '20', '2.5', '3.25', '3.3333333', '0.0001', '0.00001', '0.000000125']);
    fc.assert(
      fc.property(fc.double({ min: 0, max: 0.2, noNaN: true }), (rate) => {
        expect(rateOfPercent(ratePercent(rate))).toBe(rate + 0);
        for (const rule of [{ rule: 'fixed', rate: rate + 0 } as const, cpi(0.2, rate + 0)]) expect(increaseOfCode(increaseCode(rule))).toEqual(rule);
      }),
    );
  });

  it('goes with a scheme in an address; one that matches inflation adds nothing to it', () => {
    const capped = plan([{ ...ASH, revaluation: cpi(0.05, 0), increases: { rule: 'fixed', rate: 0.03 } }, { ...ASH, name: 'Elmfield scheme', increases: LEVEL }]);
    const sent = encodeScenario('drawdown', capped);
    expect(sent.get('dbs')).toBe('7250_60_c5-0_f3~7250_60_i_f0');
    expect(decodeScenario('drawdown', new URLSearchParams(sent.toString()), capped)).toEqual(capped);
    expect(encodeScenario('drawdown', plan([ASH])).get('dbs')).toBe('7250_60');
    // Only what changed is in the page's own address, and a rule is a change.
    expect(encodeScenario('drawdown', plan([{ ...ASH, increases: LEVEL }]), plan([ASH])).toString()).toBe('tab=drawdown&dbs=7250_60_i_f0');
    expect(encodeScenario('drawdown', plan([{ ...ASH, increases: { rule: 'inflation' } }]), plan([ASH])).toString()).toBe('tab=drawdown');
  });

  it('goes for more schemes than anyone has, with none of their income lost', () => {
    const many = plan(Array.from({ length: 13 }, (_, n) => ({ name: `Scheme ${n + 1}`, annual: 10_000, age: 60, increases: LEVEL })));
    const back = decodeScenario('drawdown', new URLSearchParams(encodeScenario('drawdown', many).toString()), many);
    expect(back).toEqual(many);
    expect(at(back, 60).real).toBeCloseTo(130_000, 6);
  });

  it('that gives no pensions leaves the account’s own, rules and all', () => {
    const now = plan([{ ...ASH, increases: LEVEL }]);
    expect(decodeScenario('drawdown', new URLSearchParams('tab=drawdown&spend=20000'), now)).toEqual({ ...now, spending: 20_000 });
  });

  it('made before there were rules still means inflation, and one with bad rules is ignored', () => {
    const now = plan([{ ...ASH, increases: LEVEL }]);
    const read = (dbs: string) => decodeScenario('drawdown', new URLSearchParams({ tab: 'drawdown', dbs }), now).schemePensions;
    expect(read('7250_61')).toEqual([{ ...ASH, age: 61 }]);
    for (const bad of ['7250_60_i', '7250_60_i_f21', '7250_60_x_i', '7250_60_i_i_i', '7250_60_i_c2-3']) expect(read(bad), bad).toEqual(now.schemePensions);
  });
});

describe('the rules kept on the account', () => {
  let dir: string;
  let app: App;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-db-rise-'));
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
  const TAKEN = 'taken to match inflation where its account does not say';

  it('are where a plan starts, with one that has a rule and no age apart from the total', async () => {
    await app.ctx.store.setProfile({ ...app.ctx.store.profile, dateOfBirth: addYears(today(), -57), retirementAge: 58 });
    await scheme('ash', ASH.name, 7_250, { payableAge: 60, revaluation: cpi(0.05, 0), increases: cpi(0.025, 0) });
    await scheme('elm', 'Elmfield scheme', 4_600, { revaluation: { rule: 'inflation' }, increases: LEVEL });
    let d = await start();
    expect(d.inputs.drawdown).toMatchObject({ otherPension: 0, otherPensionAge: 58 });
    expect(d.inputs.drawdown.schemePensions).toEqual([
      { ...ASH, revaluation: cpi(0.05, 0), increases: cpi(0.025, 0) },
      { name: 'Elmfield scheme', annual: 4_600, age: 58, increases: LEVEL },
    ]);
    expect(d.seeds.drawdown.notes.join(' ')).not.toContain(TAKEN);
    expect(d.seeds.drawdown.notes.filter((n) => n.startsWith('Elmfield scheme is counted from your retirement age.'))).toHaveLength(1);
    await scheme('oak', 'Oakhurst scheme', 1_300);
    d = await start();
    expect(d.inputs.drawdown).toMatchObject({ otherPension: 1_300, otherPensionAge: 58 });
    expect(d.inputs.drawdown.schemePensions).toHaveLength(2);
    expect(d.seeds.drawdown.notes.join(' ')).toContain(TAKEN);
    const { retirement } = (await (await send('GET', '/investments')).json()) as { retirement: { dbIncome: number; dbPensions: object[] } };
    expect(retirement.dbIncome).toBe(13_150);
    expect(retirement.dbPensions).toMatchObject([{ revaluation: cpi(0.05, 0), increases: cpi(0.025, 0) }, { revaluation: { rule: 'inflation' }, increases: LEVEL }, { revaluation: null, increases: null }]);
  });

  it('are optional: accounts kept before them read, and count, as they did', async () => {
    const old = { id: 'ash', name: ASH.name, type: 'db_pension', pension: { payableAge: 60 }, createdAt: '2026-01-01T00:00:00+00:00', updatedAt: '2026-01-01T00:00:00+00:00' };
    expect(AccountSchema.parse(old).pension).toEqual({ payableAge: 60 });
    await scheme('ash', ASH.name, 7_250, { payableAge: 60 });
    expect((await start()).inputs.drawdown.schemePensions).toEqual([ASH]);
  });

  it('can be changed and cleared, and are refused when they are not rules', async () => {
    await scheme('ash', ASH.name, 7_250, { payableAge: 60, increases: LEVEL });
    const bad = [
      { rule: 'fixed', rate: -0.01 }, { rule: 'fixed', rate: 0.21 }, { rule: 'fixed', rate: 3 }, { rule: 'fixed', rate: '0.03' }, { rule: 'fixed' }, { rule: 'fixed', rate: 0.03, cap: 0.05 },
      { rule: 'inflation_capped' }, { rule: 'inflation_capped', cap: -0.025 }, { rule: 'inflation_capped', cap: 2.5 }, { rule: 'inflation_capped', cap: 0.025, floor: 0.03 }, { rule: 'inflation_capped', cap: 0.025, floor: -0.01 },
      { rule: 'inflation', cap: 0.025 }, { rule: 'rpi' }, 'inflation',
    ];
    for (const increases of bad) {
      expect((await send('PATCH', '/accounts/ash', { pension: { payableAge: 60, increases } })).status, JSON.stringify(increases)).toBe(400);
      expect(PensionDetailsSchema.safeParse({ revaluation: increases }).success, JSON.stringify(increases)).toBe(false);
    }
    expect(app.ctx.store.account('ash')!.pension).toEqual({ payableAge: 60, increases: LEVEL });
    expect(await (await send('PATCH', '/accounts/ash', { pension: { revaluation: cpi(0.05, 0.02) } })).json()).toMatchObject({ pension: { revaluation: cpi(0.05, 0.02) } });
    expect(await (await send('PATCH', '/accounts/ash', { pension: null })).json()).not.toHaveProperty('pension');
  });
});

// The web app is type-checked by its own project, so its files come in by a path the checker does not follow.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, unknown>;
type Draft = { choice: string; rate: string; cap: string; floor: string };

describe('the pages', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the rule chosen or typed on the account form, and says what is wrong with one', async () => {
    const { increaseOf, increaseDraft, increaseErrors } = (await web('lib/amount-forms.ts')) as { increaseOf: (d: Draft) => PensionIncrease | undefined | null; increaseDraft: (r?: PensionIncrease) => Draft; increaseErrors: (d: Draft) => Record<string, string | undefined> };
    const none = increaseDraft();
    expect([none.choice, increaseOf(none)]).toEqual(['', undefined]);
    for (const rule of [...INCREASE_PRESETS, { rule: 'fixed', rate: 0.03 } as const, cpi(0.03, 0), cpi(0.05, 0.03), cpi(0.025), { rule: 'fixed', rate: 0.033333333 } as const, cpi(0.0412345678, 0.0123456789)]) expect(increaseOf(increaseDraft(rule))).toEqual(rule);
    expect(increaseOf({ ...none, choice: 'fixed', rate: ' 3.25% ' })).toEqual({ rule: 'fixed', rate: 0.0325 });
    expect(increaseOf({ ...none, choice: 'capped', cap: '3' })).toEqual(cpi(0.03, 0));
    // Nothing typed yet is no rule, and no error.
    expect([increaseOf({ ...none, choice: 'fixed' }), increaseErrors({ ...none, choice: 'fixed' }).rate]).toEqual([null, undefined]);
    for (const bad of ['-1', '21', '1e1', 'three']) {
      expect(increaseOf({ ...none, choice: 'fixed', rate: bad }), bad).toBeNull();
      expect(increaseErrors({ ...none, choice: 'capped', cap: bad }).cap, bad).toBe('A percentage from 0 to 20, such as 2.5');
    }
    expect(increaseErrors({ ...none, choice: 'capped', cap: '2.5', floor: '3' }).floor).toBe('This cannot be more than the cap');
    expect(increaseOf({ ...none, choice: 'capped', cap: '2.5', floor: '3' })).toBeNull();
  });

  it('sends them with the rest of the pension’s details, and takes them away when cleared', async () => {
    const { detailsBody } = (await web('components/AccountForms.tsx')) as { detailsBody: (a: Partial<Account> | undefined, f: object) => object };
    const form = { institution: '', shown: '', pension: true, method: '', notes: '' };
    const was = { pension: { employer: 'Example Ltd', payableAge: 60, revaluation: cpi(0.05, 0), increases: LEVEL } };
    expect(detailsBody(was, { ...form, payableAge: 60, revaluation: cpi(0.05, 0), increases: cpi(0.025, 0) })).toEqual({ pension: { ...was.pension, increases: cpi(0.025, 0) } });
    expect(detailsBody(was, form)).toEqual({ pension: { employer: 'Example Ltd' } });
    expect(detailsBody({ pension: { increases: LEVEL } }, form)).toEqual({ pension: null });
  });

  it('names every field of the form, and asks for rates only for a rule that has them', async () => {
    const { increaseDraft } = (await web('lib/amount-forms.ts')) as { increaseDraft: (r?: PensionIncrease) => Draft };
    const Field = (await web('components/AccountForms.tsx')).IncreaseField as ComponentType<Record<string, unknown>>;
    const draw = (r?: PensionIncrease) => renderToStaticMarkup(createElement(Field, { label: 'Rises once it is paid', hint: 'A hint', draft: increaseDraft(r), onDraft: () => undefined }));
    expect(draw()).toContain('<option value="" selected="">Not sure (taken to match inflation)</option>');
    expect(draw(cpi(0.025, 0))).toContain('<option value="c2.5-0" selected="">CPI capped at 2.5%</option>');
    expect(draw()).not.toContain('<input');
    expect(draw({ rule: 'fixed', rate: 0.03 }).match(/<label.*?<input[^>]*value="3"/g)).toHaveLength(1);
    expect([...draw(cpi(0.05, 0.03)).matchAll(/<input[^>]*value="(\d)"/g)].map((m) => m[1])).toEqual(['5', '3']);
  });

  it('still offers the rule a scheme started with once another is chosen and the tab is drawn afresh', async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    const Tab = (await web('components/planning/DrawdownTab.tsx')).DrawdownTab as ComponentType<Record<string, unknown>>;
    const Prefs = (await web('lib/prefs.tsx')).PrefsProvider as ComponentType<Record<string, unknown>>;
    const [own, opened] = [plan([{ ...ASH, increases: { rule: 'fixed', rate: 0.03 } }]), plan([{ ...ASH, increases: cpi(0.04, 0) }])];
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Prefs, null, createElement(Tab, { inputs: plan([{ ...ASH, increases: cpi(0.025, 0) }]), starts: [own, opened], ctx: { on: ON }, seed: FULL.seeds.drawdown, assumptions: FULL.assumptions.drawdown, onChange: () => undefined }))));
    const list = /rises once paid<\/label><select.*?<\/select>/.exec(html)![0];
    expect([...list.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])).toEqual(['i', 'c2.5-0', 'c5-0', 'f0', 'f3', 'c4-0']);
    expect(list).toContain('value="c2.5-0" selected=""');
  });

  it('shows each scheme’s rules in Planning and Investments, hidden in privacy mode', async () => {
    for (const privacy of [false, true]) {
      vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
      vi.stubGlobal('localStorage', { getItem: (key: string) => (privacy && key === 'finance.privacy' ? 'on' : null), setItem: () => undefined });
      const Tab = (await web('components/planning/DrawdownTab.tsx')).DrawdownTab as ComponentType<Record<string, unknown>>;
      const Schemes = (await web('pages/Investments.tsx')).SchemePensions as ComponentType<Record<string, unknown>>;
      const Prefs = (await web('lib/prefs.tsx')).PrefsProvider as ComponentType<Record<string, unknown>>;
      const page = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Prefs, null, el)));
      const draw = (s: SchemePension) => page(createElement(Tab, { inputs: plan([s]), ctx: { on: ON }, seed: FULL.seeds.drawdown, assumptions: FULL.assumptions.drawdown, onChange: () => undefined }));
      const list = (revaluation: PensionIncrease | null, increases: PensionIncrease | null) => page(createElement(Schemes, { r: { dbIncome: 7_250, dbPensions: [{ accountId: 'ash', name: ASH.name, annual: 7_250, payableAge: 60, revaluation, increases }] } }));

      const capped = draw({ ...ASH, revaluation: cpi(0.05, 0.03), increases: cpi(0.025, 0) });
      expect(capped).toMatch(/Ashgrove scheme, rises until paid<\/label><select[^>]*class="[^"]*\bsensitive\b[^"]*"[^>]*>.*?<option value="c5-3" selected="">CPI from 3% to 5%<\/option>/);
      expect(capped).toMatch(/Ashgrove scheme, rises once paid<\/label><select[^>]*class="[^"]*\bsensitive\b[^"]*"[^>]*>.*?<option value="c2.5-0" selected="">CPI capped at 2.5%<\/option>/);
      const words = (html: string) => pieces(html).map((p) => p.text).join('');
      expect(words(list(cpi(0.05, 0), LEVEL))).toContain('Until paid: CPI capped at 5%Once paid: Fixed 0% (level)');
      expect(words(list(null, { rule: 'inflation' }))).toContain('Until paid: Matches inflation (not set)Once paid: Matches inflation');
      if (privacy) {
        const readable = (h: string) => pieces(h).filter((p) => !p.hidden && p.text.trim()).map((p) => p.text.trim());
        expect(readable(capped)).toEqual(readable(draw(ASH)));
        expect(readable(list(cpi(0.05, 0), LEVEL))).toEqual(readable(list(null, null)));
      }
    }
  });
});
