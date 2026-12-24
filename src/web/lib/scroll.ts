import { useEffect } from 'react';
import { useLocation } from 'react-router';

/**
 * Goes to the part of the page its address names (`/spending#budgets`), once the page has it: it is
 * drawn after its data arrives, too late for the browser's own jump. Again when it is asked for again.
 */
export function useHashPart(ready: boolean): void {
  const { hash, key } = useLocation();
  useEffect(() => {
    if (ready && hash.length > 1) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [ready, hash, key]);
}

/** Scroll the page, and any inner scroller marked `data-scroll-top`, back to the top. */
export function scrollToTop(): void {
  const behavior: ScrollBehavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  window.scrollTo({ top: 0, behavior });
  for (const el of document.querySelectorAll<HTMLElement>('[data-scroll-top]')) el.scrollTo({ top: 0, behavior });
}
