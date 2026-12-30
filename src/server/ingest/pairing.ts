// Pairs the rows of one list with those of another so that the pairs fit best all together. Taking the best
// for each row in turn can use up the one that only a later row fits.

/**
 * The pairing with the lowest total cost, as many pairs as the shorter list has: for each row, the column it is
 * given, or undefined (the Hungarian method, in rows² × columns steps). `cost` is a whole number, 0 or more.
 * Between pairings that cost the same, the same lists always give the same one.
 */
export function cheapestPairs(rows: number, columns: number, cost: (row: number, column: number) => number): (number | undefined)[] {
  if (rows > columns) {
    const out = Array<number | undefined>(rows).fill(undefined);
    cheapestPairs(columns, rows, (c, r) => cost(r, c)).forEach((r, c) => (out[r!] = c));
    return out;
  }
  const costs = Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => cost(r, c)));
  // Rows and columns count from 1 here: column 0 holds the row being placed.
  const rowPrice = Array<number>(rows + 1).fill(0);
  const columnPrice = Array<number>(columns + 1).fill(0);
  const rowIn = Array<number>(columns + 1).fill(0);
  for (let row = 1; row <= rows; row++) {
    rowIn[0] = row;
    const least = Array<number>(columns + 1).fill(Infinity);
    const from = Array<number>(columns + 1).fill(0);
    const seen = Array<boolean>(columns + 1).fill(false);
    let at = 0;
    // Moves rows placed already along to other columns, as cheaply as can be, until one is free.
    do {
      seen[at] = true;
      const r = rowIn[at]!;
      let next = 0;
      let step = Infinity;
      for (let c = 1; c <= columns; c++) {
        if (seen[c]) continue;
        const extra = costs[r - 1]![c - 1]! - rowPrice[r]! - columnPrice[c]!;
        if (extra < least[c]!) [least[c], from[c]] = [extra, at];
        if (least[c]! < step) [step, next] = [least[c]!, c];
      }
      for (let c = 0; c <= columns; c++) {
        if (seen[c]) {
          rowPrice[rowIn[c]!]! += step;
          columnPrice[c]! -= step;
        } else least[c]! -= step;
      }
      at = next;
    } while (rowIn[at] !== 0);
    while (at) {
      rowIn[at] = rowIn[from[at]!]!;
      at = from[at]!;
    }
  }
  const out = Array<number | undefined>(rows).fill(undefined);
  for (let c = 1; c <= columns; c++) if (rowIn[c]) out[rowIn[c]! - 1] = c - 1;
  return out;
}
