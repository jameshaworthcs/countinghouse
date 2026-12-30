// When a pension opens (docs/UK_RULES.md, "Normal minimum pension age"): 55 before 6 April 2028 and 57 from
// then (FA 2004 s279(1)), so a pension not opened by then shuts again for someone who is 55 or 56 that day.

import { describe, expect, it } from 'vitest';
import { DRAW_ORDERS, drawdownAges, drawdownPath, type DrawdownInputs } from '../src/shared/planning';
import { pensionAccessDate } from '../src/shared/uk';

const ON = '2026-12-23';
/** £20,000 a year from a pension alone, with no growth, inflation or other money. */
const plan = (x: Partial<DrawdownInputs>): DrawdownInputs => ({
  age: 54, retireAge: 56, toAge: 60, spending: 20_000, cash: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, pension: 600_000,
  payCash: 0, payIsa: 0, payLisa: 0, payGia: 0, payPension: 0, giaYield: 0, statePension: 0, schemePensions: [], otherPension: 0, otherPensionAge: 65,
  lumpSumTaken: 0, order: 'basic-band', taxFree: 'each-withdrawal', bands: 'inflation', scottish: false, expectedReturn: 0,
  returnUncertainty: 0, volatility: 0, fee: 0, cashRate: 0, inflation: 0, contributionGrowth: 0, statePensionGrowth: 0, ...x,
});
const years = (i: DrawdownInputs, dateOfBirth: string) =>
  drawdownPath(i, { on: ON, dateOfBirth }).years.map((y) => [y.age, y.phase, Math.round(y.shortfall), y.locked, y.sources.pensionTaxed > 0]);

describe('the day a pension opens', () => {
  it('is the 57th birthday, asked from 6 April 2028, for anyone 55 or 56 that day', () => {
    expect(pensionAccessDate('1972-06-01', '2028-04-05')).toBe('2027-06-01');
    expect(pensionAccessDate('1972-06-01', '2028-04-06')).toBe('2029-06-01');
    // 55 on the last day before, and 57 on the day itself.
    expect(pensionAccessDate('1973-04-05', '2028-04-06')).toBe('2030-04-05');
    expect(pensionAccessDate('1971-04-06', '2028-04-06')).toBe('2026-04-06');
    expect(pensionAccessDate('1971-04-07', '2028-04-06')).toBe('2028-04-07');
    // Too late for 55 at all.
    expect(pensionAccessDate('1973-04-06', '2027-01-01')).toBe('2030-04-06');
  });
});

/** £40,000 a year from £160,000, with tax-free cash first: £69,720 is left in drawdown after the year at 55. */
const staged = (x: Partial<DrawdownInputs> = {}) =>
  drawdownPath(plan({ retireAge: 55, spending: 40_000, pension: 160_000, taxFree: 'phased', ...x }), { on: ON, dateOfBirth: '1972-06-01' }).years;

describe('a pension already in drawdown when the age rises', () => {
  it('still pays at 56, taxed, with nothing moved into drawdown and no tax-free cash', () => {
    const [, at55, at56, at57] = staged();
    expect(at55!.inDrawdown).toBeCloseTo(69_720, 0);
    expect(at56).toMatchObject({ age: 56, phase: 'pension', shortfall: 0, locked: false });
    expect(at56!.sources.pensionTaxFree).toBe(0);
    expect(at56!.sources.pensionTaxed - at56!.tax).toBeCloseTo(40_000, 1);
    expect(at56!.inDrawdown).toBeCloseTo(at55!.inDrawdown - at56!.sources.pensionTaxed, 2);
    // The untouched part is as it was, and gives tax-free cash again at 57.
    expect(at56!.close.pension - at56!.inDrawdown).toBeCloseTo(at55!.close.pension - at55!.inDrawdown, 2);
    expect(at56!.lumpSumLeft).toBe(at55!.lumpSumLeft);
    expect(at57!.sources.pensionTaxFree).toBeGreaterThan(0);
  });

  it('is short, and locked, once what is in drawdown runs out while the rest is untouched', () => {
    // Half of the year at 55 comes from cash, so less goes into drawdown than the next year needs.
    const [, at55, at56] = staged({ pension: 400_000, cash: 20_000, order: 'isa-first' });
    expect(at55!.inDrawdown).toBeCloseTo(9_720, 0);
    expect(at56).toMatchObject({ locked: true, inDrawdown: 0, phase: 'pension', sources: { pensionTaxFree: 0 } });
    expect(at56!.sources.pensionTaxed).toBeCloseTo(9_720, 0);
    expect(at56!.shortfall).toBeCloseTo(30_280, 0);
  });

  it.each(DRAW_ORDERS)('is drawn on in the order chosen: %s', (order) => {
    const [, at55, at56] = staged({ order, isa: 80_000 });
    // These two put it in drawdown at 55, and leave the ISA alone; the others leave nothing in drawdown.
    const pensionFirst = order === 'basic-band' || order === 'pension-first';
    expect(at55!.inDrawdown > 0).toBe(pensionFirst);
    expect(at56).toMatchObject({ shortfall: 0, close: { isa: pensionFirst ? 80_000 : expect.any(Number) as number }, sources: { pensionTaxFree: 0 } });
    expect(at56!.sources.pensionTaxed > 0).toBe(pensionFirst);
  });

  it('gives nothing at 56 to a plan that takes a quarter of each withdrawal tax-free', () => {
    expect(staged({ taxFree: 'each-withdrawal' })[2]).toMatchObject({ shortfall: 40_000, locked: true, inDrawdown: 0, phase: 'bridge' });
  });
});

describe('drawdown across the change', () => {
  it('cannot pay for a year at 56 after it from a pension', () => {
    expect(years(plan({}), '1972-06-01')).toEqual([
      [54, 'working', 0, false, false],
      [55, 'working', 0, false, false],
      [56, 'bridge', 20_000, true, false],
      [57, 'pension', 0, false, true],
      [58, 'pension', 0, false, true],
      [59, 'pension', 0, false, true],
    ]);
    expect(drawdownPath(plan({}), { on: ON, dateOfBirth: '1972-06-01' }).shortAge).toBe(56);
    expect(drawdownAges(54, { on: ON, dateOfBirth: '1972-06-01' }, 56)).toMatchObject({ pensionFrom: '2029-06-01', pensionAge: 57 });
  });

  it('opens at 55 before it, shuts, and opens again at 57', () => {
    expect(years(plan({ retireAge: 55 }), '1972-06-01').slice(1, 4)).toEqual([
      [55, 'pension', 0, false, true],
      [56, 'bridge', 20_000, true, false],
      [57, 'pension', 0, false, true],
    ]);
    expect(drawdownAges(54, { on: ON, dateOfBirth: '1972-06-01' }, 55)).toMatchObject({ pensionFrom: '2027-06-01', pensionAge: 55 });
  });

  it('gives 57 when no year of the plan begins while it is open at 55', () => {
    // 55 on 1 March 2028, five weeks before the change; the plan's years begin each 23 December.
    expect(drawdownAges(53, { on: ON, dateOfBirth: '1973-03-01' }, 53)).toMatchObject({ pensionFrom: '2030-03-01', pensionAge: 57 });
  });

  it('spends savings in the shut year, and leaves everyone else as they were', () => {
    expect(years(plan({ cash: 20_000 }), '1972-06-01')[2]).toEqual([56, 'bridge', 0, false, false]);
    // 57 by then already, or never able to have it at 55.
    expect(drawdownAges(56, { on: ON, dateOfBirth: '1970-06-01' }, 56)).toMatchObject({ pensionFrom: '2025-06-01', pensionAge: 55 });
    expect(drawdownAges(51, { on: ON, dateOfBirth: '1975-06-01' }, 56)).toMatchObject({ pensionFrom: '2032-06-01', pensionAge: 57 });
  });
});
