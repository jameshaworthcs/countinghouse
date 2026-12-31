import type { Context } from 'hono';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AuditActor, AuditOutcome } from '../../shared/audit';
import { safeNext } from '../../shared/next';
import { whoFrom } from '../audit';
import type { SignOutResult } from '../auth';
import { readJson, type AppContext } from '../context';
import { OidcError, type OidcFlow } from '../oidc';
import { clientAddress, isDirectLocal, isHttps } from '../security';

const FLOW_COOKIE = 'finance_oidc';
const FLOW_PATH = '/api/auth/oidc';
const FLOW_SECONDS = 10 * 60;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export function authRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  /** Signing in and out, refused attempts too, go in the audit log with where they came from. */
  const audit = async (c: Context, action: string, outcome: AuditOutcome, summary: string, user: string | null, details: Record<string, unknown> = {}) => {
    const who = await whoFrom(c, ctx.devices);
    const actor: AuditActor = user ? { type: 'owner', user, via: 'session', ...who } : { type: 'anonymous', ...who };
    ctx.audit.recordFrom({ category: 'auth', action, outcome, actor, summary, details });
  };

  app.get('/status', (c) => {
    const session = ctx.auth.sessionFrom(c);
    return c.json({
      configured: ctx.auth.configured,
      method: ctx.auth.method,
      // What the sign-in page calls the identity provider ("Sign in with …").
      provider: ctx.oidc?.settings.name ?? null,
      user: session?.user ?? null,
      // Without configured credentials only direct local access works.
      localAccess: !ctx.auth.configured && isDirectLocal(c),
      // The demo's throwaway login in a codespace (codespace.ts), for the form to show. Never set otherwise.
      demoLogin: ctx.demoLogin ?? null,
      // The hosted demo has no sign-in at all (publicdemo.ts).
      publicDemo: ctx.publicDemo,
    });
  });

  app.post('/login', async (c) => {
    const body = await readJson(c, z.object({ username: z.string().max(200), password: z.string().max(500) }));
    const result = await ctx.auth.login(body.username.trim(), body.password, clientAddress(c));
    if (result === 'ok') {
      ctx.auth.setSessionCookie(c, body.username.trim(), isHttps(c));
      await audit(c, 'auth.sign-in', 'ok', 'Signed in with the password', body.username.trim(), { method: 'password' });
      return c.json({ ok: true, user: body.username.trim() });
    }
    const why = { 'use-oidc': 'password sign-in is off', throttled: 'too many attempts', 'not-configured': 'no login is configured', invalid: 'wrong username or password' }[result] ?? result;
    await audit(c, 'auth.sign-in', 'refused', `Sign-in refused: ${why}`, null, { method: 'password', reason: result });
    if (result === 'use-oidc') return c.json({ error: `Password sign-in is off. Sign in with ${ctx.oidc?.settings.name ?? 'your identity provider'}.`, code: 'use_oidc' }, 403);
    // A small constant delay blunts guessing and timing differences.
    await new Promise((r) => setTimeout(r, 400));
    if (result === 'throttled') return c.json({ error: 'Too many attempts. Try again in 15 minutes.' }, 429);
    if (result === 'not-configured') return c.json({ error: 'Login is not configured on this server.' }, 403);
    return c.json({ error: 'Wrong username or password.' }, 401);
  });

  // Signing out ends every session, on every device: a cookie copied from this browser stops working too.
  app.post('/logout', async (c) => {
    const user = ctx.auth.sessionFrom(c)?.user;
    if (user) {
      const saved = await ctx.auth.revokeSessions();
      await audit(c, 'auth.sign-out', saved ? 'ok' : 'failed', saved ? 'Signed out, on every device' : 'Signed out, but that could not be saved: a restart would let earlier sessions back in', user);
    }
    ctx.auth.clearSessionCookie(c, isHttps(c));
    return c.json({ ok: true });
  });

  // OIDC. Both are top-level browser navigations, so they answer with redirects, and every
  // failure lands on the sign-in page with a short code it explains (never the provider's own text).
  const fail = (c: Context, code: string) => c.redirect(`/login?error=${code}`, 302);

  app.get('/oidc/login', async (c) => {
    const oidc = ctx.oidc;
    if (!oidc) return c.json({ error: 'Not found' }, 404);
    try {
      const { url, flow } = await oidc.start(safeNext(c.req.query('next')));
      // Lax, not Strict: the callback arrives as a navigation from the provider, and a Strict
      // cookie would not be sent with it.
      setCookie(c, FLOW_COOKIE, ctx.auth.seal(flow, FLOW_SECONDS), { httpOnly: true, secure: isHttps(c), sameSite: 'Lax', path: FLOW_PATH, maxAge: FLOW_SECONDS });
      return c.redirect(url, 302);
    } catch (err) {
      console.error(`[auth] ${(err as Error).message}`);
      return fail(c, err instanceof OidcError ? err.code : 'idp_unreachable');
    }
  });

  app.get('/oidc/callback', async (c) => {
    const oidc = ctx.oidc;
    if (!oidc) return c.json({ error: 'Not found' }, 404);
    const flow = ctx.auth.unseal(getCookie(c, FLOW_COOKIE)) as OidcFlow | null;
    deleteCookie(c, FLOW_COOKIE, { path: FLOW_PATH, secure: isHttps(c), sameSite: 'Lax', httpOnly: true });
    // No flow: it expired, it was started in another tab, or this is a replayed callback URL.
    if (!flow?.state || !flow.nonce || !flow.verifier) {
      await audit(c, 'auth.sign-in', 'refused', `Sign-in with ${oidc.settings.name} refused: the sign-in had expired or was started elsewhere`, null, { method: 'oidc', reason: 'flow_expired' });
      return fail(c, 'flow_expired');
    }
    try {
      const who = await oidc.finish(new URL(c.req.url).searchParams, flow);
      const remembered = ctx.auth.rememberProviderSession(who);
      ctx.auth.setSessionCookie(c, ctx.auth.username!, isHttps(c));
      await remembered;
      console.log(`[auth] signed in as ${ctx.auth.username} via ${oidc.settings.name} (${who.email})`);
      await audit(c, 'auth.sign-in', 'ok', `Signed in with ${oidc.settings.name} as ${who.email}`, ctx.auth.username!, { method: 'oidc', email: who.email });
    } catch (err) {
      console.error(`[auth] ${(err as Error).message}`);
      const code = err instanceof OidcError ? err.code : 'invalid_response';
      await audit(c, 'auth.sign-in', 'refused', `Sign-in with ${oidc.settings.name} refused (${code})`, null, { method: 'oidc', reason: code });
      return fail(c, code);
    }
    // The session cookie is SameSite=Strict, and this response ends a navigation that began at
    // the provider: a redirect would still count as cross-site, the cookie would be left off, and
    // the app would send you back to sign in. A page that moves on by itself is a same-site
    // navigation, so the cookie goes with it. (A meta refresh, since the CSP allows no inline script.)
    const next = escapeHtml(safeNext(flow.next));
    return c.html(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${next}"><title>Signing in…</title><body style="font-family:system-ui;padding:2rem"><p>Signing in… <a href="${next}">Continue</a></p></body></html>`,
    );
  });

  // OpenID Connect Back-Channel Logout 1.0: the provider's server says you signed out there. The signed token is all
  // that counts (no cookie, no CSRF header: security.ts), and it ends every session from before then. A 400 is final to
  // the provider, so it is only for a bad token or request; for what may work later, a 503 has it send the notice again.
  app.post('/oidc/backchannel-logout', async (c) => {
    const oidc = ctx.oidc;
    if (!oidc) return c.json({ error: 'Not found' }, 404);
    const refused = (why: string) => c.json({ error: 'invalid_request', error_description: why }, 400);
    const later = (why: string) => c.json({ error: 'temporarily_unavailable', error_description: why }, 503);
    const form = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase() === 'application/x-www-form-urlencoded';
    const tokens = form ? new URLSearchParams(await c.req.text()).getAll('logout_token') : [];
    if (tokens.length !== 1 || !tokens[0]) return refused('Send one logout_token, as a form.');
    let ended: SignOutResult;
    try {
      ended = await oidc.takeLogoutToken(tokens[0], (notice) => ctx.auth.endProviderSession(notice));
    } catch (err) {
      if (!(err instanceof OidcError)) throw err;
      console.error(`[auth] ${err.message}`);
      if (err.code === 'idp_unreachable') {
        await audit(c, 'auth.sign-out', 'failed', `Sign-out notice from ${oidc.settings.name} not checked: its settings or signing keys could not be had`, null, { method: 'oidc', reason: err.code });
        return later('The logout token could not be checked. Send it again.');
      }
      await audit(c, 'auth.sign-out', 'refused', `Sign-out notice from ${oidc.settings.name} refused: it could not be verified`, null, { method: 'oidc', reason: err.code });
      return refused('The logout token could not be verified.');
    }
    // Someone else's, or already over: there is nothing to end, which is what was asked for.
    if (ended === 'none') return c.body(null, 200);
    const saved = ended === 'ended';
    await audit(c, 'auth.sign-out', saved ? 'ok' : 'failed', saved ? `Signed out at ${oidc.settings.name}, so signed out here on every device signed in before then` : `Signed out at ${oidc.settings.name} and here, but that could not be saved: a restart would let earlier sessions back in`, null, { method: 'oidc' });
    return saved ? c.body(null, 200) : later('The sign-out could not be saved. Send it again.');
  });

  return app;
}
