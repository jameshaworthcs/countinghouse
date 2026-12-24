// A part of a page that is loaded when it is needed: the import review's bigger editors, which few
// documents call for. While one is on its way the page is there without it, so whoever decides
// something about the whole (the Commit button) is told to wait.

import { Component, Suspense, useLayoutEffect, type ReactNode } from 'react';
import { classifyFailure } from '../lib/errors';
import { Button, Callout, Loading } from './ui';

/** Called when a part is missing from the page; what it returns is called when it is there. */
export type Hold = () => () => void;

function Missing({ hold, children }: { hold: Hold; children: ReactNode }) {
  // Before the page is painted, so nothing can be pressed in between.
  useLayoutEffect(() => hold(), [hold]);
  return children;
}

/**
 * A part whose file could not be fetched (offline, or the app was updated since this page opened)
 * says so in its place. Without this the whole page would be replaced, and what you changed on it
 * lost. Any other failure is a fault in the page and goes to the page's own error screen.
 */
class PartError extends Component<{ children: ReactNode; fallback: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  override render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    if (classifyFailure(error) !== 'stale-build') throw error;
    return this.props.fallback;
  }
}

/** `name`: what it shows, for its messages ("the payslip in full"). */
export function LazyPart({ name, hold, children }: { name: string; hold: Hold; children: ReactNode }) {
  return (
    <PartError
      fallback={
        <Missing hold={hold}>
          <Callout
            tone="bad"
            title={`Couldn’t load ${name}`}
            action={
              <Button size="sm" onClick={() => location.reload()}>
                Reload
              </Button>
            }
          >
            Save your changes for later if you made any, then reload the page. It can’t be committed until you can see all of it.
          </Callout>
        </Missing>
      }
    >
      <Suspense
        fallback={
          <Missing hold={hold}>
            <div className="rounded-xl border border-line bg-panel px-5">
              <Loading label={`Loading ${name}…`} />
            </div>
          </Missing>
        }
      >
        {children}
      </Suspense>
    </PartError>
  );
}
