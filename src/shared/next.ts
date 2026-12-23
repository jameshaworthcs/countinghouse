// Where to go after signing in: a page of this app, never another site. The server (routes/auth.ts)
// and the sign-in page (web/pages/Login.tsx) both decide with this, so neither can be talked round.

/** Stands in for this site while a path is parsed: nothing is ever fetched from it. */
const HERE = 'https://finance.local';

/** Characters a browser drops or rereads in a URL ("/<tab>/evil.example" is "//evil.example"), written out or %-encoded. */
// eslint-disable-next-line no-control-regex
const RAW = /[\u0000-\u0020\u007f-\u009f\\]/;
const ENCODED = /%(?:[01][0-9a-f]|7f|5c)/i;

/** The page asked for, as a path on this site and not an API call: anything else becomes "/". */
export function safeNext(next: string | undefined | null): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || RAW.test(next)) return '/';
  let url: URL;
  try {
    url = new URL(next, HERE);
  } catch {
    return '/';
  }
  if (url.origin !== HERE || url.username || url.password) return '/';
  // Checked as parsed: "/x/..//evil.example" only becomes "//evil.example" here.
  if (url.pathname.startsWith('//') || url.pathname === '/api' || url.pathname.startsWith('/api/') || ENCODED.test(url.pathname)) return '/';
  return url.pathname + url.search + url.hash;
}
