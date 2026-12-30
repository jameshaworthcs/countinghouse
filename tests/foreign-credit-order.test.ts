// Foreign Tax Credit Relief on dividends from five countries or more (HS263): the claims go one after another, in
// whichever order gives the most. Every figure is invented.

import { describe, expect, it } from 'vitest';
import { computeTax, type ForeignSource, type TaxCalcInput } from '../src/shared/taxcalc';
import { taxYear } from '../src/shared/uk';

const relief = (input: Omit<TaxCalcInput, 'ty'>) => -(computeTax({ ty: taxYear(2025), ...input }).reducers.find((r) => r.id === 'foreign-tax-credit')?.tax ?? 0);
const from = (...rows: [number, number][]): ForeignSource[] => rows.map(([amount, taxTaken], n) => ({ label: `Country ${n + 1}`, amount, taxTaken }));
const total = (list: ForeignSource[]) => list.reduce((s, x) => s + x.amount, 0);

/** The most relief of any order, each tried: each claim the lower of its foreign tax and the UK tax it adds. */
function mostRelief(input: Omit<TaxCalcInput, 'ty'>, sources: ForeignSource[]): number {
  const ukTax = (left: ForeignSource[]) => {
    const r = computeTax({ ty: taxYear(2025), ...input, foreignDividends: [], dividends: input.dividends - total(sources) + total(left) });
    return Math.round((r.incomeTaxDue + r.hicbc) * 100);
  };
  const memo = new Map<string, number>();
  const best = (left: ForeignSource[]): number => {
    const key = left.map((s) => s.label).join();
    const known = memo.get(key);
    if (known !== undefined) return known;
    const now = ukTax(left);
    const most = left.reduce((m, s) => {
      const rest = left.filter((x) => x !== s);
      return Math.max(m, Math.min(s.taxTaken * 100, Math.max(0, now - ukTax(rest))) + best(rest));
    }, 0);
    memo.set(key, most);
    return most;
  };
  return best(sources) / 100;
}

/** The relief of claiming in one given order. */
function reliefInOrder(input: Omit<TaxCalcInput, 'ty'>, order: ForeignSource[]): number {
  const ukTax = (left: ForeignSource[]) => {
    const r = computeTax({ ty: taxYear(2025), ...input, foreignDividends: [], dividends: input.dividends - total(order) + total(left) });
    return Math.round((r.incomeTaxDue + r.hicbc) * 100);
  };
  return order.reduce((sum, s, n) => sum + Math.min(s.taxTaken * 100, Math.max(0, ukTax(order.slice(n)) - ukTax(order.slice(n + 1)))), 0) / 100;
}

const paid = (employment: number, sources: ForeignSource[]) => ({ nonSavings: { employment }, savings: 0, dividends: total(sources), foreignDividends: sources });
/** Countries paying £2,000 each, with £600 and £100 of foreign tax in turn. */
const alternating = (count: number) => from(...Array.from({ length: count }, (_, n): [number, number] => [2000, n % 2 ? 100 : 600]));
/** Countries paying different amounts, at foreign rates from 5% to 35%. */
const mixed = (count: number) => from(...Array.from({ length: count }, (_, n): [number, number] => [700 + ((n * 1370) % 4100), Math.round((700 + ((n * 1370) % 4100)) * [0.3, 0.05, 0.15, 0.35, 0.1][n % 5]!)]));

describe('Foreign Tax Credit Relief from many countries', () => {
  it('claims them in the order that gives the most, for five, six and seven', () => {
    const cases: [number, ForeignSource[]][] = [
      [30_000, from([12_000, 1800], [9000, 2700], [6000, 900], [4000, 1200], [3000, 300])],
      [16_518, from([10_766, 1076], [505, 75], [9123, 2280], [3493, 873], [12_027, 3006], [17_200, 2580])],
      [14_517, from([13_019, 3905], [19_281, 2892], [741, 111], [4557, 1139], [3890, 389], [579, 144], [184, 27])],
    ];
    for (const [employment, sources] of cases) {
      const input = paid(employment, sources);
      expect(relief(input), `${sources.length} countries`).toBe(mostRelief(input, sources));
    }
  });

  it('gives £2,407.49 for ten countries paying £2,000, with £600 and £100 of foreign tax in turn', () => {
    const input = paid(35_000, alternating(10));
    expect(relief(input)).toBe(2407.49);
    expect(computeTax({ ty: taxYear(2025), ...input }).incomeTaxDue).toBe(4967.25);
  });

  it.each([10, 11, 12])('gives the most there is for %i countries', (count) => {
    for (const input of [paid(35_000, alternating(count)), paid(33_000, mixed(count))]) {
      expect(relief(input)).toBe(mostRelief(input, input.foreignDividends));
    }
  });

  it.each([13, 14, 16, 20])('gives no less for %i countries than the highest rate first, the lowest first or as listed', (count) => {
    const rate = (s: ForeignSource) => s.taxTaken / s.amount;
    for (const input of [paid(35_000, alternating(count)), paid(33_000, mixed(count))]) {
      const listed = input.foreignDividends;
      const got = relief(input);
      for (const order of [[...listed].sort((a, b) => rate(b) - rate(a)), [...listed].sort((a, b) => rate(a) - rate(b)), listed]) {
        expect(got).toBeGreaterThanOrEqual(reliefInOrder(input, order));
      }
      expect(got).toBeLessThanOrEqual(total(listed.map((s) => ({ ...s, amount: s.taxTaken }))));
    }
  });
});
