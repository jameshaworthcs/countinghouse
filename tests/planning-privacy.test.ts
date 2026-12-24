// The Planning Lab in privacy mode (src/web/components/planning): what is left readable must be the same
// whoever the figures are, or it says something about them. So each tab is drawn for people as unlike as
// can be, charts and their tables included, and what can be read is compared. Every figure is invented.

import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { FULL, NOTHING, pieces } from './planning-fixtures';
import { emptyTaxInputs, type DebtInputs, type DrawdownInputs, type LisaInputs, type PlanningDefaults, type PlanningTab, type TaxInputs } from '../src/shared/planning';
import { addYears } from '../src/shared/dates';

type Any = ComponentType<Record<string, unknown>>;
type Row = { table?: unknown; children?: ReactNode; title?: ReactNode; subtitle?: ReactNode };

// A chart has no width without a browser, and shows its table or its plot: here it has one, and shows both.
vi.mock('../src/web/components/charts/common', async (original) => {
  const real = await original<Record<string, unknown>>();
  const { createElement: h } = await import('react');
  return {
    ...real,
    useWidth: () => [{ current: null }, 800],
    ChartFrame: ({ table, children, title, subtitle }: Row) => h('figure', null, title, subtitle, table ? h(real.DataTable as Any, { table }) : null, children),
  };
});

const tabs = {} as Record<PlanningTab, Any>;
let Prefs: Any;

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'finance.privacy' ? 'on' : null), setItem: () => undefined });
  const module = async (name: string) => (await import(`../src/web/components/planning/${name}.tsx`)) as Record<string, Any>;
  tabs.tax = (await module('TaxTab')).TaxTab!;
  tabs.drawdown = (await module('DrawdownTab')).DrawdownTab!;
  tabs.lisa = (await module('LisaTab')).LisaTab!;
  tabs.debt = (await module('DebtTab')).DebtTab!;
  Prefs = ((await import(`../src/web/lib/${'prefs'}.tsx`)) as Record<string, Any>).PrefsProvider!;
});

const page = (tab: PlanningTab, props: Record<string, unknown>) => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Prefs, null, createElement(tabs[tab], { ...props, onChange: () => undefined }))));
/** What privacy mode leaves to read, piece by piece. */
const readable = (html: string) => pieces(html).filter((p) => !p.hidden && p.text.trim()).map((p) => p.text.trim());
/** Titles and labels are never blurred, so they may hold no figure at all: only the tax years' names. */
const labelled = (html: string) => [...html.matchAll(/\s(?:title|aria-label|aria-valuetext)="([^"]*)"/g)].map((m) => m[1]!).filter((t) => /£|\d/.test(t.replace(/\b20\d\d\/\d\d\b/g, '')));

const taxTab = (x: Partial<TaxInputs>, d: PlanningDefaults = FULL) => {
  const inputs = { ...emptyTaxInputs(2026), ...x };
  return page('tax', { inputs, base: inputs, seed: d.seeds.tax });
};
const EARNERS: [string, Partial<TaxInputs>][] = [
  ['nothing', {}],
  ['pay of £31,400', { pay: 31_400, pension: 2_000 }],
  ['pay of £43,250', { pay: 43_250, pension: 2_000, interest: 1_640.5 }],
  ['Child Benefit being taken back', { pay: 68_200, pension: 1_500, pensionMethod: 'net-pay', children: 3, studentLoan: 'plan2' }],
  ['the allowance taper', { ...FULL.inputs.tax }],
  ['the pension taper, and more paid in than it allows', { pay: 312_600, employerPension: 71_300, pension: 9_000, pensionMethod: 'relief-at-source', scottish: true }],
  ['a pension already drawn on', { pay: 57_900, pension: 60_000, flexiblyAccessed: true, ukDividends: 8_120 }],
];

describe('privacy mode: tax', () => {
  it.each(EARNERS)('says the same of someone with %s as of anyone', (_name, x) => {
    const html = taxTab(x);
    expect(readable(html)).toEqual(readable(taxTab({ pay: 52_000 })));
    expect(labelled(html)).toEqual([]);
  });

  it('draws no rate along pay or a contribution, and no personal range slider', () => {
    const html = taxTab({ pay: 43_250, pension: 2_000 });
    expect(html).not.toContain('chart-svg');
    expect(html).not.toMatch(/type="range"[^>]*sensitive|sensitive[^>]*type="range"/);
    expect(html).not.toContain('Extra a month, slider');
    expect(html).not.toMatch(/By contribution|Where the rate changes/);
    expect(readable(html)).toContain('Your marginal rates are hidden');
  });
});

const lisaTab = (dateOfBirth: string | undefined, x: Partial<LisaInputs> = {}) => page('lisa', { inputs: { ...FULL.inputs.lisa, ...x }, ctx: { on: FULL.on, dateOfBirth }, seed: FULL.seeds.lisa, assumptions: FULL.assumptions.lisa, has: true });

describe('privacy mode: Lifetime ISA', () => {
  it('gives no birthday away: not in the day you are 60, a chart’s dates, nor its table', () => {
    const html = lisaTab('1990-05-14', { age: 36 });
    const text = readable(html).join(' | ');
    expect(text).not.toMatch(/2050|14 May/);
    // Its own dates (the day the charge fell) are the law's.
    expect(readable(html).filter((t) => /\b20\d\d\b/.test(t)).every((t) => /October 2026|Oct 2026/.test(t))).toBe(true);
    expect(pieces(html).filter((p) => p.hidden && /14 May 2050/.test(p.text)).length).toBeGreaterThanOrEqual(1);
  });

  it('hides the year-by-year chart and personal sliders so the bend at 50 or end at 60 cannot reveal a birthday', () => {
    const html = lisaTab('1990-05-14', { age: 36 });
    expect(html).not.toContain('chart-svg');
    expect(html).not.toMatch(/type="range"[^>]*sensitive|sensitive[^>]*type="range"/);
    expect(html).not.toContain('Extra a month, slider');
    expect(readable(html)).toContain('Your year-by-year chart is hidden');
  });

  it('says the same at any age and any price', () => {
    const one = readable(lisaTab('1990-05-14', { age: 36 }));
    expect(readable(lisaTab('1997-11-02', { age: 29, price: 310_000 }))).toEqual(one);
    expect(readable(lisaTab(undefined, { age: 62, buyOn: '2027-01-04' }))).toEqual(one);
  });
});

describe('privacy mode: drawdown', () => {
  const tab = (age: number, x: Partial<DrawdownInputs> = {}) => page('drawdown', { inputs: { ...FULL.inputs.drawdown, age, ...x }, ctx: { on: FULL.on, dateOfBirth: addYears(FULL.on, -age) }, seed: FULL.seeds.drawdown, assumptions: FULL.assumptions.drawdown });

  it('shows no age, in words, on an axis or in a table', () => {
    for (const age of [31, 45, 53]) {
      const left = readable(tab(age)).filter((t) => /^\d+$|\bage \d|\b(55|57|66|67|68)\b/i.test(t));
      expect(left).toEqual([]);
    }
  });

  it('hides the ages the law gives you too, which say when you were born', () => {
    // A pension opens at 55 for one and 57 for the other, and the State Pension starts at 67 or 68.
    for (const [age, opens, starts] of [[53, '55', '67'], [31, '57', '68']] as const) {
      const html = tab(age);
      const hidden = new Set(pieces(html).filter((p) => p.hidden).map((p) => p.text.trim()));
      expect([opens, starts].filter((v) => hidden.has(v))).toEqual([opens, starts]);
      expect(readable(html).join(' ')).toMatch(/A private pension opens at\s+for you/);
      // Nor may the row it opens in be told: the rows above it count back to your age.
      expect(readable(html).filter((t) => /^(Working|Before your pension opens|Pension open|With State Pension)$/.test(t))).toEqual([]);
    }
  });
  it('hides the drawdown charts and personal sliders so bars cannot reveal age or retirement age', () => {
    const html = tab(36);
    expect(html).not.toContain('chart-svg');
    expect(html).not.toMatch(/type="range"[^>]*sensitive|sensitive[^>]*type="range"/);
    expect(html).not.toContain('Extra a month, slider');
    expect(readable(html)).toContain('Your drawdown charts are hidden');
  });
});

const debtTab = (x: Partial<DebtInputs>) => page('debt', { inputs: { ...FULL.inputs.debt, ...x }, on: FULL.on, seed: FULL.seeds.debt, assumptions: FULL.assumptions.debt, mortgageRate: 0.045 });

describe('privacy mode: debts', () => {
  const [home, card] = FULL.inputs.debt.debts;

  it('shows no time to clear a debt, hides the payoff chart, and draws no personal slider', () => {
    const html = debtTab({});
    const slow = readable(html);
    expect(html).not.toContain('chart-svg');
    expect(html).not.toMatch(/type="range"[^>]*sensitive|sensitive[^>]*type="range"/);
    expect(html).not.toContain('Extra a month, slider');
    expect(slow).toContain('Your debt payoff chart is hidden');
    expect(slow.filter((t) => /\b\d+(\.\d+)?\s?(years?|months?|y|m)\b/i.test(t))).toEqual([]);
    expect(readable(debtTab({ debts: [{ ...home!, payment: 3_400 }, { ...card!, payment: 700 }] }))).toEqual(slow);
  });

  it('does not say which payments fall short of the interest', () => {
    expect(readable(debtTab({ debts: [{ ...home!, payment: 200 }, card!] })).join(' ')).not.toMatch(/cover|within|do not clear/);
  });
});

describe('a debt with no payment recorded', () => {
  const tab = (debts: DebtInputs['debts']) => pieces(debtTab({ debts })).map((p) => p.text).join(' ');
  const [home, card] = FULL.inputs.debt.debts;

  it('is asked about, not said never to clear', () => {
    const only = tab([{ ...home!, payment: null }]);
    expect(only).toContain('What do you pay a month?');
    expect(only).toContain('Not recorded: enter it');
    expect(only).not.toMatch(/not within|cover its interest|does not cover|do not clear/i);
    expect(only).not.toContain('Ways to clear what you owe');
    // Its field is empty, with no £0 in it.
    expect(debtTab({ debts: [{ ...home!, payment: null }] })).toMatch(/placeholder="Not recorded"[^>]*value=""/);
  });

  it('is left out of the comparison of the others, and said to be', () => {
    const both = tab([{ ...home!, payment: null }, card!]);
    expect(both).toContain('A monthly payment is missing');
    expect(both).toContain('Ways to clear what you owe');
    expect(both).not.toMatch(/not within/);
  });
});

it('draws a page with nothing in it the same way', () => {
  expect(readable(taxTab({}, NOTHING)).join(' ')).toContain('Your marginal rates are hidden');
});
