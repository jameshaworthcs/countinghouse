// The unused pension allowance of each earlier year stays that year's when a plan goes to another tax year
// (docs/FORMULAS.md §23, "Where it starts"). Every figure here is invented.

import { createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fc from 'fast-check';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { compareTaxYears, decodeScenario, emptyTaxInputs, encodeScenario, inTaxYear, PLANNING_TAX_YEARS, taxOutcome, type TaxInputs } from '../src/shared/planning';

/** What 2023/24, 2024/25 and 2025/26 left unused. */
const START: TaxInputs = { ...emptyTaxInputs(2026), pay: 90_000, carryForward: [60_000, 50_000, 40_000] };

describe('a plan in another tax year', () => {
  it('has each earlier year’s own allowance, and nothing of a year it does not know', () => {
    expect(inTaxYear(START, 2025, START)).toEqual({ ...START, taxYear: 2025, carryForward: [0, 60_000, 50_000], otherCarryForward: { 2025: 40_000 } });
    expect(inTaxYear(START, 2027, START)).toEqual({ ...START, taxYear: 2027, carryForward: [50_000, 40_000, 0], otherCarryForward: { 2023: 60_000 } });
    expect(inTaxYear(START, 2026, START)).toEqual(START);
    // £175,000 into 2025/26: £60,000 of its own and £110,000 carried forward, never what 2025/26 itself left.
    expect(taxOutcome({ ...inTaxYear(START, 2025, START), employerPension: 175_000 }).pension).toMatchObject({ carriedIn: 110_000, excess: 5_000 });
  });

  it('keeps what you entered with its year, there and back', () => {
    const mine = { ...START, carryForward: [60_000, 12_345, 40_000] };
    expect(inTaxYear(mine, 2025, START).carryForward).toEqual([0, 60_000, 12_345]);
    for (const year of PLANNING_TAX_YEARS) expect(inTaxYear(inTaxYear(START, year, START), 2026, START)).toEqual(START);
    expect(inTaxYear(inTaxYear(mine, 2025, START), 2026, START)).toEqual(mine);
  });

  it('has an address that says only the year, and opens as it was', () => {
    for (const year of [2025, 2027] as const) {
      const moved = inTaxYear(START, year, START);
      expect(encodeScenario('tax', moved, START).toString()).toBe(`tab=tax&year=${year}`);
      expect(decodeScenario('tax', new URLSearchParams(`tab=tax&year=${year}`), START)).toEqual(moved);
      // The same amounts under the new year's names are a change, and are kept as one.
      for (const carryForward of [START.carryForward, [1, 2, 3]]) {
        const changed = { ...moved, carryForward };
        expect(decodeScenario('tax', encodeScenario('tax', changed, START), START)).toEqual(changed);
        expect(decodeScenario('tax', encodeScenario('tax', changed), START)).toEqual(changed);
      }
    }
  });
});

describe('the Tax tab', () => {
  type Props = { children?: ReactNode; label?: string; hint?: ReactNode; value?: unknown; onChange?: (v: string) => void; onValue?: (v: number) => void };
  let TaxTab: (props: Record<string, unknown>) => ReactNode;
  let Prefs: ComponentType<Record<string, unknown>>;
  beforeAll(async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
    const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, unknown>>;
    TaxTab = (await web('components/planning/TaxTab.tsx')).TaxTab as typeof TaxTab;
    Prefs = (await web('lib/prefs.tsx')).PrefsProvider as typeof Prefs;
  });
  /** Every element the tab returns, in its fields and through its children. */
  const elements = (node: unknown): ReactElement<Props>[] =>
    Array.isArray(node) ? node.flatMap(elements) : isValidElement<Props>(node) ? [node, ...Object.values(node.props).flatMap((v) => (Array.isArray(v) || isValidElement(v) ? elements(v) : []))] : [];
  const draw = (inputs: TaxInputs, onChange: (next: TaxInputs) => void = () => undefined) => {
    let shown: ReactNode;
    const Probe = () => {
      shown = TaxTab({ inputs, base: START, seed: { notes: [] }, onChange });
      return null;
    };
    renderToStaticMarkup(createElement(Prefs, null, createElement(Probe)));
    return elements(shown);
  };
  const unused = (inputs: TaxInputs) => draw(inputs).filter((e) => e.props.label?.startsWith('Unused from')).map((e) => [e.props.label, e.props.value, Boolean(e.props.hint)]);

  it('goes to a year with that year’s own amounts, and asks for one that is not known', () => {
    let next = START;
    draw(START, (n) => (next = n)).find((e) => e.props.label === 'Tax year')!.props.onChange!('2025');
    expect(unused(START)).toEqual([['Unused from 2023/24', 60_000, false], ['Unused from 2024/25', 50_000, false], ['Unused from 2025/26', 40_000, false]]);
    expect(unused(next)).toEqual([['Unused from 2022/23', 0, true], ['Unused from 2023/24', 60_000, false], ['Unused from 2024/25', 50_000, false]]);
  });

  it('keeps an amount you change when you go to another year and back', () => {
    let now = START;
    const field = (label: string) => draw(now, (n) => (now = n)).find((e) => e.props.label === label)!.props;
    field('Unused from 2025/26').onValue!(10_000);
    field('Tax year').onChange!('2025');
    field('Unused from 2022/23').onValue!(500);
    field('Tax year').onChange!('2027');
    field('Tax year').onChange!('2026');
    expect(unused(now).map(([, v]) => v)).toEqual([60_000, 50_000, 10_000]);
    field('Tax year').onChange!('2025');
    expect(unused(now).map(([, v]) => v)).toEqual([500, 60_000, 50_000]);
  });
});

describe('what you entered for a year the plan does not show', () => {
  /** A year's £60,000 leaves £140,000 of this for the years before it. */
  const PLAN: TaxInputs = { ...START, pay: 150_000, employerPension: 200_000 };
  const charge = (i: TaxInputs) => taxOutcome(i).pension.charge;
  const reopened = (i: TaxInputs) => decodeScenario('tax', new URLSearchParams(encodeScenario('tax', i, PLAN).toString()), PLAN);

  it('is there when you come back: 2025/26’s, by way of 2025/26', () => {
    const mine = { ...PLAN, carryForward: [60_000, 50_000, 10_000] };
    expect([charge(PLAN), charge(mine)]).toEqual([0, 9_000]);
    const back = inTaxYear(inTaxYear(mine, 2025, PLAN), 2026, PLAN);
    expect(back).toEqual(mine);
    expect(charge(back)).toBe(9_000);
  });

  it('is there for 2023/24 by way of 2027/28, and for 2022/23, which only a plan for 2025/26 has', () => {
    const mine = { ...PLAN, carryForward: [5_000, 50_000, 40_000] };
    expect(inTaxYear(inTaxYear(mine, 2027, PLAN), 2026, PLAN)).toEqual(mine);
    const first = { ...inTaxYear(PLAN, 2025, PLAN), carryForward: [7_000, 60_000, 50_000] };
    for (const by of [2026, 2027] as const) expect(inTaxYear(inTaxYear(first, by, PLAN), 2025, PLAN)).toEqual(first);
  });

  it('is kept at nothing too, and goes when you put back what was there', () => {
    const none = inTaxYear({ ...PLAN, carryForward: [60_000, 50_000, 0] }, 2025, PLAN);
    expect(inTaxYear(none, 2026, PLAN).carryForward).toEqual([60_000, 50_000, 0]);
    expect(inTaxYear(reopened(none), 2026, PLAN).carryForward).toEqual([60_000, 50_000, 0]);
    expect(encodeScenario('tax', inTaxYear(inTaxYear(PLAN, 2025, PLAN), 2027, PLAN), PLAN).toString()).toBe('tab=tax&year=2027');
  });

  it('is in the address, so it is there after a reload', () => {
    const away = inTaxYear({ ...PLAN, carryForward: [60_000, 50_000, 10_000] }, 2025, PLAN);
    expect(encodeScenario('tax', away, PLAN).toString()).toBe('tab=tax&year=2025&cfo=2025_10000');
    expect(reopened(away)).toEqual(away);
    expect(inTaxYear(reopened(away), 2026, PLAN).carryForward).toEqual([60_000, 50_000, 10_000]);
  });

  it('is in a copied link, which opens the same over anyone’s figures', () => {
    const theirs: TaxInputs = { ...emptyTaxInputs(2027), carryForward: [1_000, 2_000, 3_000] };
    for (const amounts of [[60_000, 50_000, 10_000], [0, 50_000, 40_000]]) {
      const mine = { ...PLAN, carryForward: amounts };
      for (const year of PLANNING_TAX_YEARS) {
        const sent = inTaxYear(mine, year, PLAN);
        const opened = decodeScenario('tax', new URLSearchParams(encodeScenario('tax', sent).toString()), theirs);
        for (const to of PLANNING_TAX_YEARS) expect(inTaxYear(opened, to, theirs).carryForward).toEqual(inTaxYear(sent, to, PLAN).carryForward);
      }
    }
  });

  it('is not taken from an address that is wrong about it', () => {
    for (const bad of ['2025', '2025_-1', '2021_5', '2027_5', '2025_1~2025_2', '2025_1_2', 'x_1', '', '2025.5_1']) {
      expect(decodeScenario('tax', new URLSearchParams({ tab: 'tax', year: '2025', cfo: bad }), PLAN)).toEqual(inTaxYear(PLAN, 2025, PLAN));
    }
    // A year the plan shows is what `cf` says it is.
    expect(decodeScenario('tax', new URLSearchParams('tab=tax&cf=1_2_3&cfo=2025_9~2022_4'), PLAN)).toEqual({ ...PLAN, carryForward: [1, 2, 3], otherCarryForward: { 2022: 4 } });
  });

  it('survives any changes of year and any edits, by its year', () => {
    const step = fc.record({ to: fc.constantFrom(...PLANNING_TAX_YEARS), slot: fc.integer({ min: 0, max: 2 }), amount: fc.option(fc.constantFrom(0, 1, 12_345.67, 60_000), { nil: null }), reload: fc.boolean() });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 8 }), (steps) => {
        const left = new Map([[2022, 0], [2023, 60_000], [2024, 50_000], [2025, 40_000], [2026, 0]]);
        let i = PLAN;
        for (const s of steps) {
          i = inTaxYear(i, s.to, PLAN);
          if (s.amount !== null) {
            left.set(s.to - 3 + s.slot, s.amount);
            i = { ...i, carryForward: i.carryForward.map((v, n) => (n === s.slot ? s.amount! : v)) };
          }
          if (s.reload) i = reopened(i);
          expect(i.carryForward).toEqual([3, 2, 1].map((back) => left.get(s.to - back)));
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe('the same income in two tax years', () => {
  const PLAN: TaxInputs = { ...START, pay: 150_000, employerPension: 200_000 };

  it('counts each year’s own three years before it, whichever year the plan is for', () => {
    for (const year of PLANNING_TAX_YEARS) {
      const i = inTaxYear(PLAN, year, PLAN);
      const { from, to } = compareTaxYears(i, 2026, 2027, PLAN);
      // £140,000 over the year's own: £150,000 carried into 2026/27 covers it, and £90,000 into 2027/28 leaves £50,000 at 45%.
      expect([from.pension.charge, to.pension.charge]).toEqual([0, 22_500]);
      expect([from, to]).toEqual([taxOutcome(inTaxYear(i, 2026, PLAN)), taxOutcome(inTaxYear(i, 2027, PLAN))]);
    }
  });

  it('counts what you entered for a year the plan does not show', () => {
    const away = inTaxYear({ ...PLAN, carryForward: [60_000, 50_000, 10_000] }, 2025, PLAN);
    const { from, to } = compareTaxYears(away, 2026, 2027, PLAN);
    expect([from.pension.charge, to.pension.charge]).toEqual([9_000, 36_000]);
  });
});
