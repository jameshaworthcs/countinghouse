import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { hashPassword } from '../src/server/auth';
import { loadConfig } from '../src/server/config';
import { oidcSettingsFromEnv } from '../src/server/oidc';
import { safeNext } from '../src/shared/next';
import { startMockIdp, type MockIdp } from './mock-idp';

const HOST = 'finance.example.test';
const REDIRECT = `https://${HOST}/api/auth/oidc/callback`;
const CSRF = { 'x-finance-csrf': '1' };

describe('OIDC settings', () => {
  const base = { FINANCE_USERNAME: 'james', FINANCE_OIDC_ISSUER: 'https://auth.example.com/', FINANCE_OIDC_CLIENT_ID: 'finance', FINANCE_OIDC_CLIENT_SECRET: 's3cret', FINANCE_OIDC_ALLOWED_EMAILS: ' James@EXAMPLE.com , ' };

  it('is off without a client id, and derives the rest from the allowed host', () => {
    expect(oidcSettingsFromEnv({}, [HOST])).toBeNull();
    expect(oidcSettingsFromEnv(base, [HOST])).toEqual({
      issuer: 'https://auth.example.com',
      name: 'auth.example.com',
      clientId: 'finance',
      clientSecret: 's3cret',
      redirectUri: REDIRECT,
      allowedEmails: ['james@example.com'],
    });
  });

  it('names the provider as you say, else by its host', () => {
    expect(oidcSettingsFromEnv({ ...base, FINANCE_OIDC_NAME: ' Example ID ' }, [HOST])!.name).toBe('Example ID');
  });

  it('fails closed when half configured', () => {
    // No issuer is assumed: whoever runs it names their own provider.
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_OIDC_ISSUER: '' }, [HOST])).toThrow(/FINANCE_OIDC_ISSUER/);
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_OIDC_ISSUER: 'http://auth.example.com' }, [HOST])).toThrow(/https/);
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_OIDC_ISSUER: 'not a url' }, [HOST])).toThrow(/URL/);
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_OIDC_CLIENT_SECRET: '' }, [HOST])).toThrow(/FINANCE_OIDC_CLIENT_SECRET/);
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_OIDC_ALLOWED_EMAILS: ' , ' }, [HOST])).toThrow(/FINANCE_OIDC_ALLOWED_EMAILS/);
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_USERNAME: '' }, [HOST])).toThrow(/FINANCE_USERNAME/);
    expect(() => oidcSettingsFromEnv(base, [])).toThrow(/REDIRECT_URI/);
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_OIDC_REDIRECT_URI: `http://${HOST}/api/auth/oidc/callback` }, [HOST])).toThrow(/https/);
    expect(() => oidcSettingsFromEnv({ ...base, FINANCE_OIDC_REDIRECT_URI: `https://${HOST}/callback` }, [HOST])).toThrow(/must end in/);
  });

  it('only follows on to a path on this site', () => {
    expect(safeNext('/accounts?x=1')).toBe('/accounts?x=1');
    for (const bad of [null, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/api/summary']) expect(safeNext(bad)).toBe('/');
    expect(safeNext('/transactions?q=a%20b&from=2026-10-01#row-3')).toBe('/transactions?q=a%20b&from=2026-10-01#row-3');
  });

  it('is not talked round by characters a browser drops or rereads', () => {
    const tab = new URLSearchParams('next=/%09/evil.example').get('next')!;
    expect(new URL(tab, 'https://finance.example.test').host).toBe('evil.example'); // what a browser makes of it
    const bad = [
      tab,
      '/%09/evil.example',
      '/\n/evil.example',
      '/\r\n/evil.example',
      '/\t\\evil.example',
      '/%5Cevil.example',
      '/\u0000/evil.example',
      '/\u0085/evil.example',
      '/ /evil.example',
      '/.//evil.example',
      '/a/..//evil.example',
      '///evil.example',
      '/x/../api/summary',
      '/api',
      'javascript:alert(1)',
      'evil.example',
    ];
    for (const next of bad) expect(safeNext(next), JSON.stringify(next)).toBe('/');
  });
});

describe('sign-in with an OIDC provider', () => {
  let idp: MockIdp;
  let app: App;
  let dir: string;

  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
  });
  afterAll(async () => {
    await idp.close();
  });

  async function makeApp(extra: Record<string, string> = {}): Promise<App> {
    const env = {
      FINANCE_USERNAME: 'james',
      FINANCE_SESSION_SECRET: 'x'.repeat(40),
      FINANCE_OIDC_ISSUER: idp.issuer,
      FINANCE_OIDC_CLIENT_ID: idp.clientId,
      FINANCE_OIDC_CLIENT_SECRET: idp.clientSecret,
      FINANCE_OIDC_ALLOWED_EMAILS: 'james@example.com',
      ...extra,
    };
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0', FINANCE_ALLOWED_HOSTS: HOST });
    config.webDist = path.join(dir, 'no-web');
    return createApp(config, { version: 'test', env, inbox: false });
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-oidc-'));
    idp.user = { sub: 'user-1', email: 'james@example.com', email_verified: true };
    idp.denyWith = null;
    idp.emailOnlyInUserinfo = false;
    idp.requests = [];
    idp.failing = null;
    idp.keyId = 'test-key';
    app = await makeApp();
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // As Caddy forwards it: over https, from a tailnet address.
  const req = (p: string, init: RequestInit = {}) =>
    app.app.request(`http://${HOST}${p}`, { ...init, headers: { host: HOST, 'x-forwarded-for': '100.64.0.2', 'x-forwarded-proto': 'https', ...(init.headers ?? {}) } });
  const cookieOf = (res: Response, name: string) =>
    res.headers
      .getSetCookie()
      .find((c) => c.startsWith(`${name}=`))
      ?.split(';')[0];

  /** Start at /api/auth/oidc/login and go round the provider; returns the callback's response. */
  async function signIn(next = '/accounts'): Promise<{ res: Response; flowCookie: string; callback: string }> {
    const start = await req(`/api/auth/oidc/login?next=${encodeURIComponent(next)}`);
    expect(start.status).toBe(302);
    const flowCookie = cookieOf(start, 'finance_oidc')!;
    const authorize = await fetch(start.headers.get('location')!, { redirect: 'manual' });
    const callback = new URL(authorize.headers.get('location')!);
    expect(callback.origin + callback.pathname).toBe(REDIRECT);
    const res = await req(callback.pathname + callback.search, { headers: { cookie: flowCookie } });
    return { res, flowCookie, callback: callback.pathname + callback.search };
  }

  it('reports the method, and refuses password sign-in even with a password configured', async () => {
    await app.close();
    app = await makeApp({ FINANCE_PASSWORD_HASH: await hashPassword('correct horse'), FINANCE_OIDC_NAME: 'Example ID' });
    const status = (await (await req('/api/auth/status')).json()) as { configured: boolean; method: string; provider: string | null; user: string | null };
    expect(status).toMatchObject({ configured: true, method: 'oidc', provider: 'Example ID', user: null });
    const res = await req('/api/auth/login', { method: 'POST', headers: { ...CSRF, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'james', password: 'correct horse' }) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('Password sign-in is off. Sign in with Example ID.');
    expect(cookieOf(res, 'finance_session')).toBeUndefined();
  });

  it('sends a signed-out page load to the provider, but not the API, files or /login', async () => {
    const page = await req('/accounts?tab=1');
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe(`/api/auth/oidc/login?next=${encodeURIComponent('/accounts?tab=1')}`);
    expect((await req('/')).headers.get('location')).toBe('/api/auth/oidc/login?next=%2F');
    expect((await req('/login?error=not_allowed')).status).toBe(200);
    expect((await req('/favicon.svg')).status).not.toBe(302);
    expect((await req('/api/summary')).status).toBe(401);
  });

  it('asks for the code flow with PKCE, state and nonce, in a Lax, HttpOnly, Secure flow cookie', async () => {
    const start = await req('/api/auth/oidc/login?next=/spending');
    const url = new URL(start.headers.get('location')!);
    expect(url.origin + url.pathname).toBe(`${idp.issuer}/oauth/authorize`);
    const p = url.searchParams;
    expect(p.get('response_type')).toBe('code');
    expect(p.get('client_id')).toBe(idp.clientId);
    expect(p.get('redirect_uri')).toBe(REDIRECT);
    expect(p.get('scope')).toBe('openid profile email');
    expect(p.get('code_challenge_method')).toBe('S256');
    for (const k of ['code_challenge', 'state', 'nonce']) expect(p.get(k)?.length).toBeGreaterThanOrEqual(20);
    const cookie = start.headers.getSetCookie().find((c) => c.startsWith('finance_oidc='))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/api\/auth\/oidc/);
  });

  it('signs the allowed address in as the one user, and moves on with a same-site page', async () => {
    const { res } = await signIn('/accounts?tab=1');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('content="0;url=/accounts?tab=1"');
    const session = cookieOf(res, 'finance_session')!;
    expect(session).toBeTruthy();
    expect(res.headers.getSetCookie().find((c) => c.startsWith('finance_session='))).toMatch(/SameSite=Strict/);
    // The flow cookie is used up.
    expect(res.headers.getSetCookie().find((c) => c.startsWith('finance_oidc='))).toMatch(/Max-Age=0/);
    expect((await req('/api/summary', { headers: { cookie: session } })).status).toBe(200);
    const status = (await (await req('/api/auth/status', { headers: { cookie: session } })).json()) as { user: string };
    expect(status.user).toBe('james');
    expect((await req('/accounts', { headers: { cookie: session } })).status).not.toBe(302);
  });

  it('matches the address whatever its case, and asks userinfo when the ID token has none', async () => {
    idp.user = { sub: 'user-1', email: 'James@Example.COM', email_verified: true };
    idp.emailOnlyInUserinfo = true;
    const { res } = await signIn();
    expect(res.status).toBe(200);
    expect(cookieOf(res, 'finance_session')).toBeTruthy();
  });

  it('refuses any other address, and an unverified one', async () => {
    for (const user of [
      { sub: 'user-2', email: 'someone@example.com', email_verified: true },
      { sub: 'user-3', email: 'james@example.com', email_verified: false },
      { sub: 'user-4' },
    ]) {
      idp.user = user;
      const { res } = await signIn();
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/login?error=not_allowed');
      expect(cookieOf(res, 'finance_session')).toBeUndefined();
    }
  });

  it('explains a refusal at the provider without echoing its text', async () => {
    idp.denyWith = 'access_denied';
    const { res } = await signIn();
    expect(res.headers.get('location')).toBe('/login?error=idp_denied');
  });

  it('refuses a callback without its flow cookie, a replayed one, and a swapped state', async () => {
    const { callback, flowCookie } = await signIn();
    // Replayed: the code is spent and the cookie cleared in the browser; without the cookie it is refused.
    expect((await req(callback)).headers.get('location')).toBe('/login?error=flow_expired');
    // Replayed with the old cookie: the provider refuses the spent code.
    expect((await req(callback, { headers: { cookie: flowCookie } })).headers.get('location')).toBe('/login?error=invalid_response');
    // A forged flow cookie is not accepted.
    expect((await req(callback, { headers: { cookie: `${flowCookie}x` } })).headers.get('location')).toBe('/login?error=flow_expired');

    // A code from another sign-in (someone else's state) against this browser's flow.
    const mine = await req('/api/auth/oidc/login?next=/');
    const theirs = await req('/api/auth/oidc/login?next=/');
    const authorize = await fetch(theirs.headers.get('location')!, { redirect: 'manual' });
    const cb = new URL(authorize.headers.get('location')!);
    const res = await req(cb.pathname + cb.search, { headers: { cookie: cookieOf(mine, 'finance_oidc')! } });
    expect(res.headers.get('location')).toBe('/login?error=invalid_response');
    expect(cookieOf(res, 'finance_session')).toBeUndefined();
  });

  it('signs sessions out when the allowed addresses change', async () => {
    const session = cookieOf((await signIn()).res, 'finance_session')!;
    expect((await req('/api/summary', { headers: { cookie: session } })).status).toBe(200);
    await app.close();
    app = await makeApp({ FINANCE_OIDC_ALLOWED_EMAILS: 'someone@example.com' });
    expect((await req('/api/summary', { headers: { cookie: session } })).status).toBe(401);
  });

  it('does not accept a session from password sign-in', async () => {
    await app.close();
    app = await makeApp({ FINANCE_OIDC_CLIENT_ID: '', FINANCE_PASSWORD_HASH: await hashPassword('correct horse') });
    const login = await req('/api/auth/login', { method: 'POST', headers: { ...CSRF, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'james', password: 'correct horse' }) });
    const session = cookieOf(login, 'finance_session')!;
    expect((await req('/api/summary', { headers: { cookie: session } })).status).toBe(200);
    await app.close();
    app = await makeApp({ FINANCE_PASSWORD_HASH: await hashPassword('correct horse') });
    expect((await req('/api/summary', { headers: { cookie: session } })).status).toBe(401);
  });

  it('sends you back to sign in, not an error page, when the provider is unreachable', async () => {
    await app.close();
    app = await makeApp({ FINANCE_OIDC_ISSUER: 'http://127.0.0.1:1' });
    const res = await req('/api/auth/oidc/login?next=/');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login?error=idp_unreachable');
  });

  // ─── Back-channel logout: the provider tells the app you signed out there ──────────────────────

  const NOTICE = '/api/auth/oidc/backchannel-logout';
  /** As the provider's server posts it: a form, no cookie and no CSRF header. */
  const notify = (token: string, init: RequestInit = {}) => req(NOTICE, { method: 'POST', body: new URLSearchParams({ logout_token: token }), ...init });
  const session = async () => cookieOf((await signIn()).res, 'finance_session')!;
  const statusOf = async (cookie: string) => (await req('/api/summary', { headers: { cookie } })).status;

  it('a logout token ends every session at once, and after a restart', async () => {
    const [laptop, phone] = [await session(), await session()];
    expect([await statusOf(laptop), await statusOf(phone)]).toEqual([200, 200]);
    const res = await notify(await idp.logoutToken());
    expect([res.status, res.headers.get('cache-control'), await res.text()]).toEqual([200, 'no-store', '']);
    expect([await statusOf(laptop), await statusOf(phone)]).toEqual([401, 401]);
    await app.close();
    app = await makeApp();
    expect(await statusOf(laptop)).toBe(401);
    // Signing in again works, and is written down with nobody else able to read it.
    expect(await statusOf(await session())).toBe(200);
    expect((await stat(path.join(dir, 'work', 'oidc-sessions.json'))).mode & 0o777).toBe(0o600);
  });

  it('is in the audit log, without the token', async () => {
    await session();
    const token = await idp.logoutToken();
    await notify(token);
    await notify(token);
    const cookie = await session();
    const log = await (await req('/api/audit?limit=20', { headers: { cookie } })).text();
    const { entries } = JSON.parse(log) as { entries: { action: string; outcome: string; summary: string }[] };
    expect(entries.filter((e) => e.action === 'auth.sign-out').map((e) => e.outcome)).toEqual(['refused', 'ok']);
    expect(log).not.toContain(token.split('.')[1]);
  });

  it('refuses a token that is not the provider’s sign-out for this client, and ends nothing', async () => {
    const cookie = await session();
    const now = Math.floor(Date.now() / 1000);
    const event = 'http://schemas.openid.net/event/backchannel-logout';
    const [header, payload, signature] = (await idp.logoutToken()).split('.') as [string, string, string];
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const bad: Record<string, string> = {
      'a bad signature': `${header}.${payload}.${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`,
      'another key': await idp.logoutToken({}, { forged: true }),
      'claims changed after signing': `${header}.${encode({ ...(JSON.parse(Buffer.from(payload, 'base64url').toString()) as object), jti: 'changed' })}.${signature}`,
      'no signature': `${encode({ alg: 'none' })}.${payload}.`,
      'another issuer': await idp.logoutToken({ iss: 'https://evil.example' }),
      'another client': await idp.logoutToken({ aud: 'another-client' }),
      'no audience': await idp.logoutToken({ aud: undefined }),
      'a nonce': await idp.logoutToken({ nonce: 'n' }),
      'an empty nonce': await idp.logoutToken({ nonce: '' }),
      'no events': await idp.logoutToken({ events: undefined }),
      'another event': await idp.logoutToken({ events: { 'https://example.com/event': {} } }),
      'an event that is not an object': await idp.logoutToken({ events: { [event]: true } }),
      'events as a list': await idp.logoutToken({ events: [event] }),
      'no user or session': await idp.logoutToken({ sub: undefined }),
      'a user that is not text': await idp.logoutToken({ sub: 7 }),
      'no id': await idp.logoutToken({ jti: undefined }),
      'no time': await idp.logoutToken({ iat: undefined }),
      'no expiry': await idp.logoutToken({ exp: undefined }),
      'an expiry that is not a number': await idp.logoutToken({ exp: 'later' }),
      'a time that is not a number': await idp.logoutToken({ iat: 'now' }),
      'of a sign-out longer ago than any session': await idp.logoutToken({ iat: now - 31 * 86_400 }),
      expired: await idp.logoutToken({ iat: now - 200, exp: now - 100 }),
      'from the future': await idp.logoutToken({ iat: now + 120 }),
      'not a token': 'nonsense',
    };
    for (const [what, token] of Object.entries(bad)) {
      const res = await notify(token);
      expect([res.status, res.headers.get('cache-control')], what).toEqual([400, 'no-store']);
      expect(await res.json(), what).toMatchObject({ error: 'invalid_request' });
    }
    expect(await statusOf(cookie)).toBe(200);
    // What it took none of the ids of: the real one is still good.
    expect((await notify(`${header}.${payload}.${signature}`)).status).toBe(200);
    expect(await statusOf(cookie)).toBe(401);
  });

  it('takes a token once: replayed, or sent twice together, it ends no later session', async () => {
    await session();
    const token = await idp.logoutToken();
    expect((await Promise.all([notify(token), notify(token)])).map((r) => r.status).sort()).toEqual([200, 400]);
    const later = await session();
    expect((await notify(token)).status).toBe(400);
    expect(await statusOf(later)).toBe(200);
    // By the time its id is forgotten it has expired.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 400_000 });
    try {
      await notify(await idp.logoutToken({ sub: 'someone-else' }));
      expect((await notify(token)).status).toBe(400);
      expect(await statusOf(later)).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('remembers a token until it expires, however long that is, and the minute the clocks may differ by', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const token = await idp.logoutToken({ exp: Math.floor(start / 1000) + 3600 });
      expect((await notify(token)).status).toBe(200);
      for (const seconds of [400, 3500, 3630, 3700]) {
        vi.setSystemTime(start + seconds * 1000);
        await notify(await idp.logoutToken({ sub: 'someone-else' }));
        expect((await notify(token)).status, `${seconds} seconds on`).toBe(400);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a notice sent again hours or days later ends the sessions from before the sign-out, and none since', async () => {
    const start = Date.now();
    const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const old = await session();
      const signedOut = Math.floor(start / 1000) + 600;
      at(606);
      const justAfter = await session();
      at(3600);
      const newer = await session();
      const retried = (iat = signedOut) => idp.logoutToken({ iat });
      at(6 * 86_400);
      expect((await notify(await retried())).status).toBe(200);
      const all = async () => [await statusOf(old), await statusOf(justAfter), await statusOf(newer)];
      expect(await all()).toEqual([401, 200, 200]);
      // Sent once more, as when the answer was lost: there is nothing left to end.
      expect((await notify(await retried())).status).toBe(200);
      expect(await all()).toEqual([401, 200, 200]);
      await app.close();
      app = await makeApp();
      expect(await all()).toEqual([401, 200, 200]);
      // An older one arriving after it brings nothing back.
      expect((await notify(await retried(signedOut - 300))).status).toBe(200);
      expect(await all()).toEqual([401, 200, 200]);
      // The next sign-out ends the rest, and signing in straight after it works.
      expect((await notify(await idp.logoutToken())).status).toBe(200);
      expect(await all()).toEqual([401, 401, 401]);
      expect(await statusOf(await session())).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes a session begun within 5 seconds of the sign-out as from before it', async () => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const within = await session();
      vi.setSystemTime(start + 1000);
      const after = await session();
      vi.setSystemTime(start + 60_000);
      expect((await notify(await idp.logoutToken({ iat: start / 1000 - 5 }))).status).toBe(200);
      expect([await statusOf(within), await statusOf(after)]).toEqual([401, 200]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a late notice ends nothing when only newer sessions are left', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const cookie = await session();
      const file = path.join(dir, 'work', 'session-generation');
      const before = await readFile(file, 'utf8');
      vi.setSystemTime(start + 60_000);
      expect((await notify(await idp.logoutToken({ iat: Math.floor(start / 1000) - 600 }))).status).toBe(200);
      expect(await statusOf(cookie)).toBe(200);
      expect(await readFile(file, 'utf8')).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['discovery', 'keys', 'keys-damaged'] as const)('asks for the notice again (503) when the provider fails: %s', async (failing) => {
    const cookie = await session();
    await app.close();
    app = await makeApp();
    const token = await idp.logoutToken();
    idp.failing = failing;
    const res = await notify(token);
    expect([res.status, res.headers.get('cache-control')]).toEqual([503, 'no-store']);
    expect(await res.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(await statusOf(cookie)).toBe(200);
    // The same token is still good once the provider answers.
    idp.failing = null;
    expect((await notify(token)).status).toBe(200);
    expect(await statusOf(cookie)).toBe(401);
  });

  it('asks again for a key it has not seen and may not look for yet, and refuses one that is not there', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      await session();
      expect((await notify(await idp.logoutToken({ sub: 'someone-else' }))).status).toBe(200);
      const cookie = await session();
      idp.keyId = 'next-key';
      const token = await idp.logoutToken();
      expect((await notify(token)).status).toBe(503);
      vi.setSystemTime(start + 40_000);
      expect((await notify(token)).status).toBe(200);
      expect(await statusOf(cookie)).toBe(401);
      idp.keyId = 'unpublished';
      const unknown = await idp.logoutToken();
      idp.keyId = 'next-key';
      vi.setSystemTime(start + 80_000);
      expect((await notify(unknown)).status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 600])('asks for the notice again (503) when the sign-out cannot be saved, and takes the same token then (%i seconds late)', async (late) => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    try {
      const cookie = await session();
      const file = path.join(dir, 'work', 'session-generation');
      const before = await readFile(file, 'utf8');
      vi.setSystemTime(start + late * 1000);
      const token = await idp.logoutToken({ iat: Math.floor(start / 1000) });
      // A directory in its place cannot be written over.
      await rm(file);
      await mkdir(path.join(file, 'in-the-way'), { recursive: true });
      expect((await notify(token)).status).toBe(503);
      // Over here at once all the same, and still not saved the next time.
      expect(await statusOf(cookie)).toBe(401);
      expect((await notify(token)).status).toBe(503);
      await rm(file, { recursive: true });
      await writeFile(file, before);
      expect((await notify(token)).status).toBe(200);
      expect((await notify(token)).status).toBe(400);
      await app.close();
      app = await makeApp();
      expect(await statusOf(cookie)).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes only a form with one token, and only a POST', async () => {
    const cookie = await session();
    const token = await idp.logoutToken();
    const json = { 'content-type': 'application/json' };
    expect((await notify('', { headers: json, body: JSON.stringify({ logout_token: token }) })).status).toBe(400);
    expect((await notify('', { body: new URLSearchParams([['logout_token', token], ['logout_token', token]]) })).status).toBe(400);
    expect((await notify('', { body: new URLSearchParams() })).status).toBe(400);
    expect((await notify('x'.repeat(20_000))).status).toBe(413);
    expect((await req(`${NOTICE}?logout_token=${token}`)).status).toBe(404);
    expect(await statusOf(cookie)).toBe(200);
  });

  it('ends nothing for another of the provider’s users, whom it lets in nowhere here', async () => {
    const cookie = await session();
    expect((await notify(await idp.logoutToken({ sub: 'user-2' }))).status).toBe(200);
    expect(await statusOf(cookie)).toBe(200);
  });

  it('goes by the provider’s session when it is given', async () => {
    idp.user = { ...idp.user, sid: 'session-a' };
    let cookie = await session();
    // Another browser's session at the provider, another user under this one's, and one known by its session alone.
    for (const other of [{ sid: 'session-b' }, { sub: 'user-2', sid: 'session-a' }, { sub: undefined, sid: 'session-b' }]) expect((await notify(await idp.logoutToken(other))).status).toBe(200);
    expect(await statusOf(cookie)).toBe(200);
    for (const mine of [{ sid: 'session-a' }, { sub: undefined, sid: 'session-a' }, {}]) {
      expect((await notify(await idp.logoutToken(mine))).status).toBe(200);
      expect(await statusOf(cookie), JSON.stringify(mine)).toBe(401);
      cookie = await session();
    }
    // A provider that names no session when you sign in, and one when you sign out.
    idp.user = { sub: 'user-1', email: 'james@example.com', email_verified: true };
    await notify(await idp.logoutToken({ sid: 'session-a' }));
    cookie = await session();
    await notify(await idp.logoutToken({ sid: 'session-c' }));
    expect(await statusOf(cookie)).toBe(401);
  });

  it('asks the provider nothing for a token that is plainly not for this client, and for its keys once', async () => {
    idp.keyRequests = 0;
    await notify('nonsense');
    await notify(await idp.logoutToken({ aud: 'another-client' }));
    expect(idp.keyRequests).toBe(0);
    for (let i = 0; i < 5; i++) await notify(await idp.logoutToken({ sub: 'user-2' }));
    await notify(await idp.logoutToken({}, { forged: true }));
    expect(idp.keyRequests).toBe(1);
  });

  it('signs out sessions it has no list of, so none is left that the provider cannot end', async () => {
    const cookie = await session();
    await app.close();
    app = await makeApp();
    expect(await statusOf(cookie)).toBe(200);
    expect(await readFile(path.join(dir, 'work', 'oidc-sessions.json'), 'utf8')).toContain('user-1');
    await app.close();
    await rm(path.join(dir, 'work', 'oidc-sessions.json'));
    app = await makeApp();
    expect(await statusOf(cookie)).toBe(401);
  });

  it('is not there without an OIDC provider', async () => {
    await app.close();
    app = await makeApp({ FINANCE_OIDC_CLIENT_ID: '', FINANCE_PASSWORD_HASH: await hashPassword('correct horse') });
    expect((await notify(await idp.logoutToken())).status).toBe(404);
  });
});
