// The next thing to decide opens as the last one is decided (a proposal, an import): for a moment its
// buttons wait, so a second click, or a key still held down, meant for the one before lands on nothing.

import { useEffect, useState } from 'react';

/** How long they wait. The line that fills meanwhile (index.css, `pause-fill`) takes the same. */
export const ARRIVAL_PAUSE_MS = 1200;

/** False for a moment after arriving from a decision; true straight away otherwise. */
export function useArmed(arriving: boolean): boolean {
  const [armed, setArmed] = useState(!arriving);
  useEffect(() => {
    if (armed) return;
    const t = setTimeout(() => setArmed(true), ARRIVAL_PAUSE_MS);
    return () => clearTimeout(t);
  }, [armed]);
  return armed;
}
