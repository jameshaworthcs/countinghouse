// The hosted demo's own words: the notice on every page, and what stands in for a page it leaves out.

import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useEffect } from 'react';
import { Link } from 'react-router';
import { useToast } from './ui';

export const REPOSITORY = 'https://github.com/jameshaworthcs/countinghouse';

/** Demo data says so on every page, so no screenshot of it can pass for anyone's real finances. */
export function DemoNotice({ publicDemo }: { publicDemo: boolean }) {
  return (
    <div role="note" className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-ink px-3 py-2 text-[13px] text-ink-inverse">
      <span className="rounded bg-ink-inverse/15 px-1.5 py-0.5 text-xs font-semibold">Demo data</span>
      {publicDemo ? (
        <>
          <span>Invented data. Read-only.</span>
          <a href={REPOSITORY} className="inline-flex items-center gap-1 underline underline-offset-2">
            Run it yourself <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </>
      ) : (
        <span>An invented person with made-up figures: nothing here is real.</span>
      )}
    </div>
  );
}

/**
 * Says so whenever the hosted demo refuses a change, whatever form or button sent it: the ones left on
 * its pages show how the app is used, and not all of them say why nothing happened.
 */
export function useReadOnlyRefusals(): void {
  const cache = useQueryClient().getMutationCache();
  const toast = useToast();
  useEffect(
    () =>
      cache.subscribe((e) => {
        if (e.type !== 'updated' || e.action.type !== 'error') return;
        const err = e.action.error as Error & { code?: string };
        if (err.code === 'demo_read_only') toast({ tone: 'neutral', text: err.message });
      }),
    [cache, toast],
  );
}

/** For an address the hosted demo leaves out: a link shared from a copy that has it, or one typed. */
export function NotInDemo() {
  return (
    <div className="mx-auto max-w-md py-20 text-center text-sm text-ink-3">
      <h1 className="mb-1.5 text-lg font-semibold text-ink">Not part of this demo</h1>
      <p className="mb-3">It needs a copy of your own: this one is read-only.</p>
      <p className="flex flex-wrap justify-center gap-x-4 gap-y-1">
        <Link to="/" className="text-accent hover:underline">
          Go to Overview
        </Link>
        <a href={REPOSITORY} className="text-accent hover:underline">
          Run it yourself
        </a>
      </p>
    </div>
  );
}
