// Thin, typed wrapper over the HTTP API, plus query hooks.

import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useState } from 'react';
import { signInPath } from './errors';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** The whole answer, for a refusal that says more than its message. */
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export type Json = Record<string, unknown> | unknown[];

export async function api<T>(path: string, init: { method?: string; body?: Json | FormData | undefined; signal?: AbortSignal } = {}): Promise<T> {
  const headers: Record<string, string> = { 'x-finance-csrf': '1' };
  let body: BodyInit | undefined;
  if (init.body instanceof FormData) body = init.body;
  else if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method: init.method ?? (body ? 'POST' : 'GET'), headers, body, credentials: 'same-origin', ...(init.signal ? { signal: init.signal } : {}) });
  } catch (err) {
    // Offline, or the server restarting mid-deploy: say so, not the browser's "Failed to fetch".
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('Couldn’t reach Counting House. Check your connection, then try again.', 0, 'network');
  }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    if (!location.pathname.startsWith('/login')) location.assign(signInPath(location.pathname + location.search));
    throw new ApiError('Not signed in', 401, 'unauthenticated');
  }
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('application/json') ? ((await res.json()) as unknown) : await res.text();
  if (!res.ok) {
    const err = data as { error?: string; code?: string };
    throw new ApiError(err?.error ?? `Request failed (${res.status})`, res.status, err?.code, data);
  }
  return data as T;
}

export function qs(params: Record<string, string | number | boolean | undefined | null | string[]>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
    sp.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** Whether a failed GET is worth asking again: a dropped connection or a server's own trouble may pass, but a refusal (4xx) is the answer, and is said at once. */
export const worthRetrying = (failures: number, err: unknown): boolean => {
  const status = (err as { status?: number }).status ?? 0;
  return failures < 2 && !(status >= 400 && status < 500);
};

/** GET with caching; keeps the previous data on screen while refetching (no layout jump). */
/** `refetchInterval` may depend on the data and on how the last try ended: refetch while something is still under way. */
/** `body`: asked for by POST, for a question too long for the address (a rule's preview). */
export function useApi<T>(key: QueryKey, path: string | null, opts: { body?: Json; refetchInterval?: number | false | ((data: T | undefined, error: ApiError | null) => number | false); enabled?: boolean } = {}) {
  return useQuery<T, ApiError>({
    queryKey: key,
    queryFn: ({ signal }) => api<T>(path!, { signal, ...(opts.body ? { body: opts.body } : {}) }),
    enabled: path !== null && opts.enabled !== false,
    placeholderData: keepPreviousData,
    ...(opts.refetchInterval !== undefined ? { refetchInterval: typeof opts.refetchInterval === 'function' ? (q: { state: { data: T | undefined; error: ApiError | null } }) => (opts.refetchInterval as (d: T | undefined, e: ApiError | null) => number | false)(q.state.data, q.state.error) : opts.refetchInterval } : {}),
  });
}

/**
 * Whether a page should wait for these before it is drawn, so that what they fill does not push the rest down.
 * Only for the first try of each: one that has failed is asked for again (on a timer, when the window is
 * returned to, by a part of the page that reads it too), and `isLoading` is true for every one of those. A page
 * that went back to waiting would close what is open on it, lose what is typed and, where a part of it asks
 * again as it is drawn, never stop. Once a page has been drawn it stays.
 */
export function useFirstTry(...queries: { isLoading: boolean; isFetched: boolean; failureCount: number }[]): boolean {
  const waiting = queries.some((q) => q.isLoading && !q.isFetched && q.failureCount === 0);
  const [drawn, setDrawn] = useState(false);
  if (!waiting && !drawn) setDrawn(true);
  return waiting && !drawn;
}

/** Mutation that refreshes everything afterwards (data changes ripple through every view). */
export function useApiMutation<TVars, TResult = unknown>(fn: (vars: TVars) => Promise<TResult>, opts: { onSuccess?: (r: TResult, v: TVars) => void; onError?: (e: ApiError, v: TVars) => void } = {}) {
  const qc = useQueryClient();
  return useMutation<TResult, ApiError, TVars>({
    mutationFn: fn,
    onSuccess: (r, v) => {
      void qc.invalidateQueries();
      opts.onSuccess?.(r, v);
    },
    ...(opts.onError
      ? {
          onError: (e: ApiError, v: TVars) => {
            void qc.invalidateQueries();
            opts.onError?.(e, v);
          },
        }
      : {}),
  });
}

// ─── A PDF's pages, drawn by the server (GET /imports/:id/pages) ─────────────────────────────────
// Typed here until the routes are in shared/api.ts. A server without them, a document that is not a
// PDF, and a PDF it cannot draw all answer with an error: the viewer then shows the file itself.

export interface DocumentPages {
  pageCount: number;
  /** Each page's size, in points: only its shape is used. */
  pages: { width: number; height: number }[];
}

/** Lines of a page's text that hold what was asked for, as fractions (0 to 1) of the page. */
export interface PageLines {
  page: number;
  lines: { x: number; y: number; w: number; h: number; text: string }[];
}

/** What the reader may say of a draft's row beside what schema.ts has. */
export interface SourceHints {
  /** The page it was read from, counted from 1. */
  sourcePage?: number;
  /** Its figures that are not in the PDF's own text (or simply that some are not). */
  notInText?: string[] | boolean;
}

/** What the reader may say of a whole draft: that it read nothing, and how many of the figures it looked for are in the PDF's own text. */
export interface DraftHints {
  nothingRead?: boolean;
  textLayer?: { checked: number; found: number };
}

export const pageImage = (id: string, page: number) => `/api/imports/${id}/pages/${page}`;
