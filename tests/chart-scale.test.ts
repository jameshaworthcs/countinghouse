// The arithmetic behind the charts (src/web/components/charts/scale.ts).

import { describe, expect, it } from 'vitest';
import { axisDomain, endLabelsFit, heatSteps } from '../src/web/components/charts/scale';

describe('heatmap shades', () => {
  it('keeps the other categories apart beside one far larger', () => {
    const small = [20, 40, 60, 80, 100, 120, 140, 160, 180, 200, 220, 240];
    const step = heatSteps([1800, 1800, ...small], 7);
    expect(step(1800)).toBe(6);
    // By size, every one of these would be the palest of the seven.
    expect(new Set(small.map(step)).size).toBeGreaterThanOrEqual(5);
  });

  it('never gives a larger amount a lower shade, and nothing spent has none', () => {
    const values = [5, 5, 9, 12, 12, 40, 300];
    const steps = values.map(heatSteps(values, 7));
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    expect(heatSteps(values, 7)(0)).toBe(-1);
    expect(heatSteps([], 7)(10)).toBe(-1);
  });
});

describe('a value axis', () => {
  it('never goes below nothing for figures that never do', () => {
    expect(axisDomain(5_000, 2_000_000)[0]).toBe(0);
    expect(axisDomain(0, 100)[0]).toBe(0);
  });

  it('keeps close to figures far from nothing, and leaves room past those below it', () => {
    expect(axisDomain(500, 520)).toEqual([498.8, 521.2]);
    expect(axisDomain(-100, 100)).toEqual([-112, 112]);
    expect(axisDomain(-500, -20)[1]).toBe(0);
  });

  it('has a height for figures all the same', () => {
    for (const v of [0, 250, -250]) {
      const [lo, hi] = axisDomain(v, v);
      expect(hi, String(v)).toBeGreaterThan(lo);
    }
  });
});

describe('labels at the ends of lines', () => {
  it('have room on a wide chart whose lines end apart', () => {
    expect(endLabelsFit(900, [40, 120])).toBe(true);
    expect(endLabelsFit(900, [120, 40])).toBe(true);
  });

  it('are left out, and their width with them, on a phone or where they would overlap', () => {
    expect(endLabelsFit(358, [40, 120])).toBe(false);
    expect(endLabelsFit(900, [100, 110])).toBe(false);
    expect(endLabelsFit(900, [])).toBe(false);
  });
});
