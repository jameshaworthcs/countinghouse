// What privacy mode hides, beyond <Money>: amounts inside a sentence, and inside a hover title.
// Every private figure sits in `.sensitive`; a public one (a statutory limit, a rule's threshold)
// says so with `data-public`, so a check of the page can tell a limit from a leak.

import { Fragment, type ReactNode } from 'react';
import { usePrefs } from '../lib/prefs';
import { figureParts, withoutFigures } from '../lib/privacy';
import { isStatutory } from '../lib/statutory';

/**
 * A sentence whose amounts are blurred in privacy mode, and whose words stay readable. `rules`: it
 * is about a rule, so the rule's own amounts (lib/statutory.ts) stay readable too.
 */
export function PrivateText({ children, rules = false }: { children: string | null | undefined; rules?: boolean }) {
  if (!children) return null;
  return (
    <>
      {figureParts(children).map((p, i) =>
        p.figure && rules && isStatutory(p.text) ? (
          <PublicFigure key={i} className="whitespace-nowrap tabular-nums">
            {p.text}
          </PublicFigure>
        ) : p.figure ? (
          <span key={i} className="sensitive whitespace-nowrap tabular-nums">
            {p.text}
          </span>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
}

/** Something anyone could look up: an allowance, a threshold, a statutory limit. Never blurred. */
export function PublicFigure({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span data-public="true" className={className}>
      {children}
    </span>
  );
}

/** For a `title`: the browser shows it unblurred, so in privacy mode its amounts are taken out. */
export function usePrivateTitle(): (title: string | undefined) => string | undefined {
  const { privacy } = usePrefs();
  return (title) => (title && privacy ? withoutFigures(title) : title);
}
