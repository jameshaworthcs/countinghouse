// Where a model service's address is: on the owner's own machines (loopback, private and tailnet
// addresses), or anywhere else, and so whether it may be reached over plain http. It imports nothing of
// the drivers', so the service's own client (src/server/inference.ts) can use it too.

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** True when an IP literal is loopback, RFC 1918 private, Tailscale CGNAT (100.64/10), or IPv6 ULA. */
export function isLocalIp(rawIp: string): boolean {
  let ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');
  if (ip.startsWith('::ffff:')) ip = ip.slice('::ffff:'.length);
  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC 1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale CGNAT
    return false;
  }
  if (kind === 6) {
    return ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd');
  }
  return false;
}

/** Validate and synchronously classify an HTTP(S) URL by literal IP/localhost (`external` until DNS resolves). */
export function classifyUrlLocality(urlStr: string): 'local' | 'external' {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error(`Invalid provider baseUrl: ${urlStr}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported provider URL protocol "${url.protocol}": expected http or https.`);
  }
  if (url.username || url.password) {
    throw new Error('Provider baseUrl must not contain embedded credentials (use apiKeyEnv instead).');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost') return 'local';
  if (isIP(host)) return isLocalIp(host) ? 'local' : 'external';
  // DNS hostnames remain external until resolved via `resolveUrlLocality()` to exclusively local IPs.
  return 'external';
}

export type LookupAllFn = (host: string, opts: { all: true }) => Promise<{ address: string; family: number }[]>;

/** Resolve DNS for hostname-based endpoints and return `local` ONLY if every resolved IP is local. */
export async function resolveUrlLocality(urlStr: string, lookupFn: LookupAllFn = dnsLookup): Promise<'local' | 'external'> {
  const sync = classifyUrlLocality(urlStr);
  if (sync === 'local') return 'local';
  const host = new URL(urlStr).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(host)) return 'external';
  try {
    const addrs = await Promise.race([
      lookupFn(host, { all: true }),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error('DNS lookup timed out')), 3000);
        t.unref();
      }),
    ]);
    return addrs.length > 0 && addrs.every((a) => isLocalIp(a.address)) ? 'local' : 'external';
  } catch {
    return 'external';
  }
}

/** Why this endpoint may not be used: plain http to an address that is not the owner's own. */
export function insecureTransport(urlStr: string, locality: 'local' | 'external'): string | undefined {
  const url = new URL(urlStr);
  if (locality === 'local' || url.protocol === 'https:') return undefined;
  return `${url.host} is not on this machine or your own network, so it must be reached over https (http is only for loopback, private and tailnet addresses).`;
}
