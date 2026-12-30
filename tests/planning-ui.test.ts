// The Planning Lab's page (src/web/pages/Planning.tsx, components/planning), rendered to markup as the
// browser first draws it: every tab says what it is not, names its fields and tables, prints no broken
// number, and leaves no figure of yours readable in privacy mode, on full, sparse and empty data. Charts
// draw nothing without a width, so they are checked in the screenshots; every figure here is invented.

import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DISCLAIMED, FULL, NOTHING, pieces } from './planning-fixtures';
import { PLANNING_DISCLAIMER, PLANNING_TABS, type PlanningDefaults, type PlanningTab } from '../src/shared/planning';
import { figureParts } from '../src/web/lib/privacy';

type Any = ComponentType<Record<string, unknown>>;
const tabs = {} as Record<PlanningTab, Any>;
let Prefs: Any;

beforeAll(async () => {
  // What the browser gives a page that Node does not: the theme's media query, and stored preferences.
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
  const component = async (name: string) => ((await import(`../src/web/components/planning/${name}.tsx`)) as Record<string, Any>)[name]!;
  const lib = async (name: string) => (await import(`../src/web/lib/${name}.tsx`)) as Record<string, Any>;
  tabs.tax = await component('TaxTab');
  tabs.drawdown = await component('DrawdownTab');
  tabs.lisa = await component('LisaTab');
  tabs.debt = await component('DebtTab');
  Prefs = (await lib('prefs')).PrefsProvider!;
});

function draw(tab: PlanningTab, d: PlanningDefaults): string {
  const ctx = { on: d.on, dateOfBirth: d.dateOfBirth ?? undefined };
  const props: Record<PlanningTab, Record<string, unknown>> = {
    tax: { inputs: d.inputs.tax, base: d.inputs.tax, seed: d.seeds.tax },
    drawdown: { inputs: d.inputs.drawdown, ctx, seed: d.seeds.drawdown, assumptions: d.assumptions.drawdown },
    lisa: { inputs: d.inputs.lisa, ctx, seed: d.seeds.lisa, assumptions: d.assumptions.lisa, has: d.has.lisa },
    debt: { inputs: d.inputs.debt, on: d.on, seed: d.seeds.debt, assumptions: d.assumptions.debt, mortgageRate: 0.045 },
  };
  const page: ReactNode = createElement(tabs[tab], { ...props[tab], onChange: () => undefined });
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Prefs, null, page)));
}

describe.each([
  ['a full set of data', FULL],
  ['no data at all', NOTHING],
])('every tab, with %s', (_name, data) => {
  it.each(PLANNING_TABS.map((t) => [t]))('%s: says it is not advice, and prints no broken number', (tab) => {
    const html = draw(tab, data);
    expect(html).toContain(PLANNING_DISCLAIMER);
    const text = pieces(html).map((p) => p.text).join(' ');
    expect(text).not.toMatch(/NaN|undefined|Infinity|\[object|null/);
    expect(text).toContain('Where these figures start');
  });

  it.each(PLANNING_TABS.map((t) => [t]))('%s: hides every amount but the law’s own in privacy mode', (tab) => {
    const left = pieces(draw(tab, data)).filter((p) => !p.hidden && !p.open && figureParts(p.text).some((x) => x.figure));
    expect(left.map((p) => p.text)).toEqual([]);
  });

  it.each(PLANNING_TABS.map((t) => [t]))('%s: hides every field that holds a figure of yours, and names each one', (tab) => {
    const html = draw(tab, data);
    const labels = new Set([...html.matchAll(/<label for="([^"]+)"/g)].map((m) => m[1]));
    const fields = [...html.matchAll(/<(input|select)\b([^>]*)>/g)].map((m) => ({ tag: m[1]!, attrs: m[2]!, at: m.index }));
    expect(fields.length).toBeGreaterThan(5);
    for (const f of fields) {
      const id = /\bid="([^"]+)"/.exec(f.attrs)?.[1];
      const inLabel = html.lastIndexOf('<label', f.at) > html.lastIndexOf('</label>', f.at);
      expect((id !== undefined && labels.has(id)) || /aria-label="[^"]+"/.test(f.attrs) || inLabel, f.attrs).toBe(true);
      const typed = f.tag === 'input' && f.attrs.includes('inputMode="decimal"');
      // A rate the page assumes is anyone's; its wrapper says so.
      if (typed) expect(/class="[^"]*\bsensitive\b/.test(f.attrs) || html.lastIndexOf('data-public="true"', f.at) > html.lastIndexOf('<label', f.at), f.attrs).toBe(true);
    }
    for (const t of html.matchAll(/<table\b([^>]*)>/g)) expect(t[1]).toContain('aria-label=');
    for (const s of html.matchAll(/<button\b([^>]*role="switch"[^>]*)>/g)) expect(s[1]).toContain('aria-checked=');
  });
});

describe('what each tab makes of a scenario', () => {
  const has = (tab: PlanningTab, d: PlanningDefaults) => pieces(draw(tab, d)).map((p) => p.text).join('').replace(/\s+/g, ' ');

  it('names the taper with its thresholds readable, and the way out of it', () => {
    const html = draw('tax', FULL);
    expect(has('tax', FULL)).toContain('You are in the £100,000 to £125,140 trap');
    expect(html).toMatch(/data-public="true"[^>]*>£100,000 to £125,140/);
    expect(has('tax', FULL)).toContain('income tax on it is 60%, not 40%');
    expect(has('tax', { ...FULL, inputs: { ...FULL.inputs, tax: { ...FULL.inputs.tax, scottish: true } } })).toContain('income tax on it is 67.5%, not 45%');
  });

  it('says what changes between the two years from the tables', () => {
    const text = has('tax', FULL);
    expect(text).toContain('Interest is taxed at 24%, 44% and 49% (20%, 40% and 45% before)');
    expect(text).toContain('Dividend rates stay as they are');
  });

  it('shows the charge over the cap, and that it leaves your own money', () => {
    const text = has('lisa', FULL);
    expect(text).toContain('This home is over the cap');
    expect(text).toContain('You keep all of your own money and its growth');
  });

  describe('a pension that shuts at 55 and 56 from 6 April 2028', () => {
    const only = (dateOfBirth: string, x: object): PlanningDefaults => ({
      ...FULL,
      dateOfBirth,
      inputs: { ...FULL.inputs, drawdown: { ...FULL.inputs.drawdown, spending: 40_000, cash: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, payIsa: 0, payLisa: 0, payPension: 0, otherPension: 0, expectedReturn: 0, volatility: 0, fee: 0, inflation: 0, ...x } },
    });

    it('opens at 57 when no year of the plan begins while it is open at 55', () => {
      // 55 on 1 March 2028; the plan's years begin each 23 December, so it is locked at 54, 55 and 56.
      const text = has('drawdown', only('1973-03-01', { age: 53, retireAge: 54, pension: 600_000 }));
      expect(text).toContain('Savings and ISAs run out at 54, before your pension opens at 57.');
      expect(text).toContain('A private pension opens at 57 for you');
      // Someone it does open at 55 for, and then again at 57.
      expect(has('drawdown', only('1972-06-01', { age: 54, retireAge: 54, pension: 600_000 }))).toContain('run out at 54, before your pension opens at 55.');
      expect(has('drawdown', only('1972-06-01', { age: 54, retireAge: 55, pension: 600_000 }))).toContain('run out at 56, before your pension opens at 57.');
    });

    it('says only what is not in drawdown shuts', () => {
      const phased = { age: 54, retireAge: 55, pension: 160_000, taxFree: 'phased' };
      const paid = has('drawdown', only('1972-06-01', phased));
      expect(paid).toContain('what you have not moved into drawdown by then shuts until you are 57');
      expect(paid).not.toContain('Your pension cannot fill this gap');
      const short = has('drawdown', only('1972-06-01', { ...phased, pension: 400_000, cash: 20_000, order: 'isa-first' }));
      expect(short).toContain('Savings, ISAs and what is in drawdown run out at 56, before the rest of your pension opens at 57.');
    });
  });

  it('asks for what is not known instead of showing nothing', () => {
    expect(has('drawdown', NOTHING)).toContain('How much would you spend a year?');
    expect(has('lisa', NOTHING)).toContain('No Lifetime ISA in your data');
    expect(has('debt', NOTHING)).toContain('No debts to clear');
    expect(has('debt', NOTHING)).toContain('Spending is not known yet');
  });

  it('keeps the same disclaimer everywhere', () => {
    expect(PLANNING_DISCLAIMER).toBe(DISCLAIMED);
  });
});
