// Turning a page by quarter turns: the box it needs, and where a mark on it ends up. Pure.

export type Turn = 0 | 90 | 180 | 270;

export const nextTurn = (t: Turn): Turn => ((t + 90) % 360) as Turn;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A page's shape once turned: width and height change places on a quarter turn. */
export const turnedShape = (s: { width: number; height: number }, turn: Turn) => (turn % 180 ? { width: s.height, height: s.width } : s);

/** A mark given as fractions of the page, as fractions of the page turned clockwise. */
export function turnedBox(b: Box, turn: Turn): Box {
  switch (turn) {
    case 90:
      return { x: 1 - b.y - b.h, y: b.x, w: b.h, h: b.w };
    case 180:
      return { x: 1 - b.x - b.w, y: 1 - b.y - b.h, w: b.w, h: b.h };
    case 270:
      return { x: b.y, y: 1 - b.x - b.w, w: b.h, h: b.w };
    default:
      return b;
  }
}
