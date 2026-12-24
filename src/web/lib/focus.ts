// Where the keyboard is after a button has done its work. A button that waits is disabled, and one whose
// row or form has gone is gone with it: either way the browser leaves the focus on the page itself, and
// whoever uses the keyboard or a screen reader starts again from the top.

import { useEffect, useRef } from 'react';

/** Whether the focus is on nothing, or on a button that waits, which it leaves only as the next frame is drawn. Never taken from something you have moved on to. */
const lost = (): boolean => !document.activeElement || document.activeElement === document.body || document.activeElement.matches(':disabled');

/** Gives a lost focus to `el`. */
export function refocus(el: HTMLElement | null | undefined): void {
  if (el && lost()) el.focus();
}

/** Once `busy` is over (a save on its way, a form open), puts the focus where `to` says, if it was lost. */
export function useFocusAfter(busy: boolean, to: () => HTMLElement | null | undefined): void {
  const was = useRef(busy);
  useEffect(() => {
    if (was.current && !busy) refocus(to());
    was.current = busy;
  });
}
