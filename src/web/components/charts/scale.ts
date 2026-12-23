// The arithmetic behind the charts that is worth testing on its own: the shade of a heatmap cell,
// the reach of a value axis, and whether labels at the ends of lines have room.

import { scaleQuantile } from 'd3-scale';

/**
 * The shade of each amount, 0 to `steps - 1`, by where it ranks among the amounts there are: a
 * rent far above the rest takes the top shade and leaves the others apart, where shades by size
 * would paint every other category the same. Nothing spent has no shade (-1).
 */
export function heatSteps(values: readonly number[], steps: number): (value: number) => number {
  const spent = values.filter((v) => v > 0);
  if (!spent.length) return () => -1;
  const rank = scaleQuantile<number>()
    .domain(spent)
    .range(Array.from({ length: steps }, (_, i) => i));
  return (v) => (v > 0 ? rank(v) : -1);
}

/** The ends of a value axis: a little room past the figures, never past nothing on the side they are not on. */
export function axisDomain(lo: number, hi: number): [number, number] {
  const top = lo === hi ? lo + 1 : hi;
  const pad = (top - lo) * 0.06;
  return [lo >= 0 ? Math.max(0, lo - pad) : lo - pad, hi <= 0 && top <= 0 ? Math.min(0, top + pad) : top + pad];
}

/** The width kept at the right of a chart for its lines' names and last values, and the least chart that has it. */
export const END_LABEL_WIDTH = 118;
const END_LABELS_FROM = 640;
/** Two lines of text each: nearer than this they would overlap. */
const END_LABEL_GAP = 26;

/** Is there room for a label at the end of every line? If not, none is drawn and no width is kept for them. */
export function endLabelsFit(width: number, ends: readonly number[]): boolean {
  const sorted = [...ends].sort((a, b) => a - b);
  return width >= END_LABELS_FROM && sorted.length > 0 && sorted.every((y, i) => i === 0 || y - sorted[i - 1]! >= END_LABEL_GAP);
}
