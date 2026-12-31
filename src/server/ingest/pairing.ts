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
  const { kinds, kindOf } = kindsOfRow(rows, columns, cost);
  // Rows and columns count from 1 here: column 0 holds the row being placed.
  const rowPrice = new Float64Array(rows + 1);
  const columnPrice = new Float64Array(columns + 1);
  const rowIn = new Int32Array(columns + 1);
  const least = new Float64Array(columns + 1);
  const from = new Int32Array(columns + 1);
  const seen = new Uint8Array(columns + 1);
  // The highest price of a row of each kind looked at for the row being placed.
  const looked = new Float64Array(kinds.length);
  for (let row = 1; row <= rows; row++) {
    rowIn[0] = row;
    least.fill(Infinity);
    from.fill(0);
    seen.fill(0);
    looked.fill(-Infinity);
    let at = 0;
    // Moves rows placed already along to other columns, as cheaply as can be, until one is free.
    do {
      seen[at] = 1;
      const r = rowIn[at]!;
      const [price, kind] = [rowPrice[r]!, kindOf[r - 1]!];
      let next = 0;
      let step = Infinity;
      if (looked[kind]! >= price) {
        // One of its kind was looked at, at no lower a price: this one offers no column for less. No unseen column
        // is less than 0, and the last taken was the first at 0, so the next at 0 is after it.
        for (let c = at + 1; c <= columns && step; c++) if (!seen[c] && least[c] === 0) [step, next] = [0, c];
        for (let c = 1; c <= columns && step; c++) if (!seen[c] && least[c]! < step) [step, next] = [least[c]!, c];
      } else {
        looked[kind] = price;
        const costs = kinds[kind]!;
        for (let c = 1; c <= columns; c++) {
          if (seen[c]) continue;
          const extra = costs[c - 1]! - price - columnPrice[c]!;
          if (extra < least[c]!) {
            least[c] = extra;
            from[c] = at;
          }
          if (least[c]! < step) {
            step = least[c]!;
            next = c;
          }
        }
      }
      if (step) {
        for (let c = 0; c <= columns; c++) {
          if (seen[c]) {
            rowPrice[rowIn[c]!]! += step;
            columnPrice[c]! -= step;
          } else least[c]! -= step;
        }
        // Every row looked at went up by as much.
        for (let k = 0; k < looked.length; k++) looked[k]! += step;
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

/** Each row's costs, kept once for rows that cost the same in every column, and which of them each row has. */
function kindsOfRow(rows: number, columns: number, cost: (row: number, column: number) => number): { kinds: Float64Array[]; kindOf: number[] } {
  const kinds: Float64Array[] = [];
  const kindOf: number[] = [];
  const alike = new Map<number, number[]>();
  let costs = new Float64Array(columns);
  for (let r = 0; r < rows; r++) {
    let hash = 0;
    for (let c = 0; c < columns; c++) {
      costs[c] = cost(r, c);
      hash = (Math.imul(hash, 31) + costs[c]!) | 0;
    }
    const same = alike.get(hash) ?? alike.set(hash, []).get(hash)!;
    let kind = same.find((k) => costs.every((x, c) => x === kinds[k]![c]));
    if (kind === undefined) {
      kind = kinds.push(costs) - 1;
      same.push(kind);
      costs = new Float64Array(columns);
    }
    kindOf.push(kind);
  }
  return { kinds, kindOf };
}
