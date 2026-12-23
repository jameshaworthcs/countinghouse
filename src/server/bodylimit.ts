// How much of a request's body is read. The limit is counted as the body arrives, not taken from
// Content-Length, which a chunked request does not send; and a body nothing asks for is never read,
// so one sent signed out (refused by the auth gate before any route) costs nothing.

import type { Context, MiddlewareHandler } from 'hono';

const KB = 1024;
const MB = 1024 * KB;

export const BODY_LIMITS = {
  /** Signing in, the one body read before anyone is signed in: a name and a password. */
  auth: 16 * KB,
  /** Files (the proxy's own limit is 250 MB: docs/SELF_HOSTING.md), with room for the form around them. */
  upload: 256 * MB,
  /** An import's draft, whole: every row of a long statement. */
  draft: 64 * MB,
  /** Any other JSON. */
  json: 8 * MB,
};

const UPLOADS = [/^\/api\/imports\/?$/, /^\/api\/transactions\/[^/]+\/receipts$/];
const DRAFT = /^\/api\/imports\/[^/]+\/draft$/;

export function bodyLimitFor(method: string, pathname: string): number {
  if (pathname.startsWith('/api/auth/')) return BODY_LIMITS.auth;
  if (method === 'POST' && UPLOADS.some((re) => re.test(pathname))) return BODY_LIMITS.upload;
  if (DRAFT.test(pathname)) return BODY_LIMITS.draft;
  return BODY_LIMITS.json;
}

/** Thrown into whatever is reading a body that has gone past its limit. */
export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`This is too big: the limit is ${limit >= MB ? `${limit / MB} MB` : `${limit / KB} KB`}.`);
  }
}

export const tooLarge = (c: Context, err: BodyTooLargeError) => c.json({ error: err.message, code: 'too_large' }, 413);

/** Refuses a body over its route's limit: at once when it says its size, else as soon as it passes it. */
export function limitBodies(): MiddlewareHandler {
  return async (c, next) => {
    const body = c.req.method === 'GET' || c.req.method === 'HEAD' ? null : (c.req.raw.body as ReadableStream<Uint8Array> | null);
    if (!body) return next();
    const limit = bodyLimitFor(c.req.method, c.req.path);
    const declared = c.req.header('content-length');
    if (declared !== undefined && !(Number(declared) <= limit)) return tooLarge(c, new BodyTooLargeError(limit));
    // A size given without chunking is one the HTTP parser holds the sender to.
    if (declared !== undefined && c.req.header('transfer-encoding') === undefined) return next();

    let over: BodyTooLargeError | undefined;
    let read = 0;
    const reader = body.getReader();
    const counted = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) return controller.close();
          read += value.byteLength;
          if (read <= limit) return controller.enqueue(value);
          over = new BodyTooLargeError(limit);
          controller.error(over);
          void reader.cancel(over).catch(() => undefined);
        },
        cancel: (reason) => reader.cancel(reason),
      },
      // Nothing is pulled until something reads.
      { highWaterMark: 0 },
    );
    c.req.raw = new Request(c.req.raw, { body: counted, duplex: 'half' });
    await next();
    // Whatever the route made of a body that stopped short, this is why.
    if (over) c.res = tooLarge(c, over);
  };
}
