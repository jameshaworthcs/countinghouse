// What went wrong when a page failed to show, so the error screen can fix it instead of printing it.

/**
 * - `signed-out`: the session ended (an API call answered 401).
 * - `stale-build`: a deploy replaced the page bundles this tab was built against, so loading one it
 *   hadn't opened yet fails (the old hashed file is gone). A reload picks up the new build.
 * - `other`: anything else, a bug or a failed request.
 */
export type PageFailure = 'signed-out' | 'stale-build' | 'other';

// How each browser words a dynamic import (or its preload) that could not be fetched or run.
const STALE_BUILD = [
  /Failed to fetch dynamically imported module/i, // Chrome, Edge
  /error loading dynamically imported module/i, // Firefox
  /Importing a module script failed/i, // Safari
  /Unable to preload CSS/i, // Vite's preload helper
  /is not a valid JavaScript MIME type/i, // Safari, when index.html comes back in place of the file
];

export function classifyFailure(error: unknown): PageFailure {
  if (typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 401) return 'signed-out';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (STALE_BUILD.some((re) => re.test(message))) return 'stale-build';
  return 'other';
}

/** One field the server's check refused, as it says it: "schemeHistory.0.flatRatePercent: Invalid input". A sentence starts with a capital. */
const REFUSED_FIELD = /^(?:[a-z]\w*(?:\.\w+)*)?: /;

/**
 * A refusal in the page's own words. The server's check of what a form sends names fields by their place in
 * the request, which means nothing on the page: `names` says what each is called there, by the last word of
 * its place. Any other message is written for you already, and is given as it is.
 */
export function plainRefusal(message: string, names: Record<string, string>): string {
  if (!REFUSED_FIELD.test(message)) return message;
  const fields = message.split('; ').flatMap((m) => {
    const place = REFUSED_FIELD.exec(m)?.[0].slice(0, -2).split('.');
    const name = place?.reverse().map((k) => names[k]).find(Boolean);
    return name ? [name] : [];
  });
  return fields.length ? `Check ${[...new Set(fields)].map((f) => `“${f}”`).join(' and ')}, then try again.` : 'Something here is not in a form that can be used. Check each field, then try again.';
}

/** The sign-in page, coming back to `here` (a path plus query) afterwards. */
export function signInPath(here: string): string {
  return `/login?next=${encodeURIComponent(here)}`;
}
