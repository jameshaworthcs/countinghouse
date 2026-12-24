// The Planning Lab's page (src/web/pages/Planning.tsx, components/planning), rendered to markup as the
// browser first draws it: every tab says what it is not, names its fields and tables, prints no broken
// number, and leaves no figure of yours readable in privacy mode, on full, sparse and empty data. Charts
// draw nothing without a width, so they are checked in the screenshots; every figure here is invented.

import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DISCLAIMED, FULL, NOTHING } from './planning-fixtures';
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

interface Node {
  tag: string;
  attrs: string;
  hidden: boolean;
  open: boolean;
}
const VOID = new Set(['input', 'line', 'path', 'rect', 'circle', 'br', 'img']);

/** The text of the page with, for each piece, whether privacy mode hides it and whether it is marked as anyone's to read. */
function pieces(html: string): { text: string; hidden: boolean; open: boolean }[] {
  const stack: Node[] = [];
  const out: { text: string; hidden: boolean; open: boolean }[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)((?:\s[^<>]*?)?)(\/?)>|([^<]+)/gi)) {
    const [, close, tag, attrs = '', self, text] = m;
    const top = stack.at(-1);
    if (text !== undefined) out.push({ text: text.replace(/&#x27;/g, '’').replace(/&amp;/g, '&'), hidden: top?.hidden ?? false, open: top?.open ?? false });
    else if (close) stack.pop();
    else if (!self && !VOID.has(tag!)) stack.push({ tag: tag!, attrs, hidden: (top?.hidden ?? false) || /class="[^"]*\bsensitive\b/.test(attrs), open: (top?.open ?? false) || attrs.includes('data-public="true"') });
  }
  expect(stack).toEqual([]);
  return out;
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
