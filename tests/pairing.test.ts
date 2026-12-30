// The pairing with the lowest total cost (src/server/ingest/pairing.ts), against every pairing there is.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cheapestPairs } from '../src/server/ingest/pairing';

/** The least any pairing costs, by trying them all. */
function least(costs: number[][], row = 0, taken: readonly number[] = []): number {
  if (row === costs.length) return 0;
  return Math.min(...costs[row]!.flatMap((x, c) => (taken.includes(c) ? [] : [x + least(costs, row + 1, [...taken, c])])));
}
const turned = (costs: number[][]) => costs[0]!.map((_, c) => costs.map((row) => row[c]!));

describe('the cheapest pairs', () => {
  it('cost as little as any pairing can, with each row and column used once', () => {
    const table = fc.tuple(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 5 })).chain(([rows, columns]) => fc.array(fc.array(fc.nat(6), { minLength: columns, maxLength: columns }), { minLength: rows, maxLength: rows }));
    fc.assert(
      fc.property(table, (costs) => {
        const [rows, columns] = [costs.length, costs[0]!.length];
        const pairs = cheapestPairs(rows, columns, (r, c) => costs[r]![c]!);
        const used = pairs.filter((c) => c !== undefined);
        expect(pairs).toHaveLength(rows);
        expect(new Set(used).size).toBe(Math.min(rows, columns));
        expect(used).toHaveLength(Math.min(rows, columns));
        expect(pairs.reduce<number>((x, c, r) => x + (c === undefined ? 0 : costs[r]![c]!), 0)).toBe(least(rows <= columns ? costs : turned(costs)));
      }),
    );
  });

  it('are in the order listed when nothing tells them apart, and none of nothing', () => {
    expect(cheapestPairs(3, 4, () => 1)).toEqual([0, 1, 2]);
    expect(cheapestPairs(3, 2, () => 1)).toEqual([0, 1, undefined]);
    expect(cheapestPairs(2, 0, () => 1)).toEqual([undefined, undefined]);
    expect(cheapestPairs(0, 2, () => 1)).toEqual([]);
  });
});
