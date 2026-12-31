// Sign-in through an OpenID Connect provider of your choosing (FINANCE_OIDC_ISSUER), named in the UI by
// FINANCE_OIDC_NAME.
//
// Authorization code flow with PKCE, state and nonce. openid-client verifies the ID token (its
// signature against the provider's JWKS, issuer, audience, expiry, nonce). The provider may decide who
// can reach this client at all; this module then accepts only a verified email address on
// FINANCE_OIDC_ALLOWED_EMAILS and signs it in as FINANCE_USERNAME, the one user this app has. The
// session that follows is the ordinary one from auth.ts.
//
// The provider can also tell the app that you signed out of it (OpenID Connect Back-Channel Logout 1.0):
// it posts a signed logout token, checked here, and routes/auth.ts ends the sessions it is about.
//
// Privacy: the server talks to the provider only for discovery, the token exchange, its signing keys
// and (if the ID token lacks an email) userinfo. Nothing about the finances goes there.

import { createRemoteJWKSet, decodeJwt, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import * as client from 'openid-client';
import { SESSION_MAX_SECONDS, type ProviderSignOut, type SignOutResult } from './auth';
import { isLoopbackHost } from './config';
import { Mutex } from './fsutil';

export const OIDC_SCOPES = 'openid profile email';
export const CALLBACK_PATH = '/api/auth/oidc/callback';
export const LOGIN_PATH = '/api/auth/oidc/login';
export const BACKCHANNEL_LOGOUT_PATH = '/api/auth/oidc/backchannel-logout';

const LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
/** How far apart the provider's clock and this one may be. */
const CLOCK_SECONDS = 60;

export interface OidcSettings {
  issuer: string;
  /** What the sign-in page calls the provider ("Sign in with …"): FINANCE_OIDC_NAME, else the issuer's host. */
  name: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Lower-cased. Only these (verified) addresses may sign in. */
  allowedEmails: string[];
}

/**
 * OIDC is on when FINANCE_OIDC_CLIENT_ID is set. Anything missing around it is a startup error, so a
 * half-configured deployment fails closed instead of falling back to another way in.
 */
export function oidcSettingsFromEnv(env: NodeJS.ProcessEnv, allowedHosts: string[]): OidcSettings | null {
  const clientId = env.FINANCE_OIDC_CLIENT_ID?.trim();
  if (!clientId) return null;
  const missing = (name: string) => new Error(`FINANCE_OIDC_CLIENT_ID is set, so ${name} is required.`);
  const clientSecret = env.FINANCE_OIDC_CLIENT_SECRET?.trim();
  if (!clientSecret) throw missing('FINANCE_OIDC_CLIENT_SECRET');
  if (!env.FINANCE_USERNAME?.trim()) throw missing('FINANCE_USERNAME (the user an OIDC sign-in maps to)');
  const allowedEmails = (env.FINANCE_OIDC_ALLOWED_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!allowedEmails.length) throw missing('FINANCE_OIDC_ALLOWED_EMAILS');
  const issuer = env.FINANCE_OIDC_ISSUER?.trim().replace(/\/+$/, '');
  if (!issuer) throw missing("FINANCE_OIDC_ISSUER (your provider's issuer URL)");
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(issuer);
  } catch {
    throw new Error('FINANCE_OIDC_ISSUER must be a URL.');
  }
  if (issuerUrl.protocol !== 'https:' && !isLoopbackHost(issuerUrl.hostname)) throw new Error('FINANCE_OIDC_ISSUER must be https.');
  const name = env.FINANCE_OIDC_NAME?.trim() || issuerUrl.hostname;
  let redirectUri = env.FINANCE_OIDC_REDIRECT_URI?.trim();
  if (!redirectUri) {
    if (!allowedHosts[0]) throw missing('FINANCE_OIDC_REDIRECT_URI (or FINANCE_ALLOWED_HOSTS to derive it)');
    redirectUri = `https://${allowedHosts[0]}${CALLBACK_PATH}`;
  }
  const redirect = new URL(redirectUri);
  if (redirect.pathname !== CALLBACK_PATH) throw new Error(`FINANCE_OIDC_REDIRECT_URI must end in ${CALLBACK_PATH}.`);
  if (redirect.protocol !== 'https:' && !isLoopbackHost(redirect.hostname)) throw new Error('FINANCE_OIDC_REDIRECT_URI must be https.');
  return { issuer, name, clientId, clientSecret, redirectUri, allowedEmails };
}

/** What the login step stores (signed, in a short-lived cookie) for the callback to check. */
export interface OidcFlow {
  state: string;
  nonce: string;
  verifier: string;
  next: string;
}

export type OidcFailure = 'idp_unreachable' | 'idp_denied' | 'invalid_response' | 'not_allowed';

export class OidcError extends Error {
  constructor(
    readonly code: OidcFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface OidcIdentity {
  sub: string;
  /** The provider's own session, when it names it: a logout token may say only this. */
  sid?: string | undefined;
  email: string;
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export class OidcClient {
  private configPromise: Promise<client.Configuration> | null = null;
  private keys: { uri: string; get: JWTVerifyGetKey } | null = null;
  /** The logout tokens taken, by id, and when (seconds) each has expired, so could not be taken again anyway. */
  private readonly spent = new Map<string, number>();
  private readonly taking = new Mutex();

  constructor(readonly settings: OidcSettings) {}

  /**
   * Discovery is lazy and memoised; a failure is forgotten so the next sign-in retries. ID tokens are
   * expected signed with RS256 (OIDC's default) when the provider offers it, else with the first
   * algorithm it lists (ES256, say).
   */
  private config(): Promise<client.Configuration> {
    if (!this.configPromise) {
      const { issuer, clientId, clientSecret } = this.settings;
      // Plain http only for a provider on this machine (the tests' stand-in).
      const insecure = new URL(issuer).protocol === 'http:' && isLoopbackHost(new URL(issuer).hostname);
      this.configPromise = client
        .discovery(new URL(issuer), clientId, undefined, client.ClientSecretBasic(clientSecret), insecure ? { execute: [client.allowInsecureRequests] } : {})
        .then((found) => {
          const algs = found.serverMetadata().id_token_signing_alg_values_supported ?? [];
          if (!algs.length || algs.includes('RS256')) return found;
          const config = new client.Configuration(found.serverMetadata(), clientId, { id_token_signed_response_alg: algs[0] }, client.ClientSecretBasic(clientSecret));
          if (insecure) client.allowInsecureRequests(config);
          return config;
        })
        .catch((err: unknown) => {
          this.configPromise = null;
          throw new OidcError('idp_unreachable', `${this.settings.name}: discovery failed: ${(err as Error).message}`);
        });
    }
    return this.configPromise;
  }

  /**
   * The provider's signing keys, fetched when first needed and kept by jose, which asks again for a key it has not seen.
   * Not getting them says nothing of the token, so that is `idp_unreachable`. So is a key it has not seen when it asked
   * less than 30 seconds ago and will not yet again: the provider may have just changed its keys.
   */
  private signingKeys(uri: string | undefined): JWTVerifyGetKey {
    const unavailable = (why: string) => new OidcError('idp_unreachable', `${this.settings.name}'s signing keys could not be had: ${why}`);
    if (!uri || !URL.canParse(uri)) throw unavailable('it gives no address for them');
    if (this.keys?.uri !== uri) {
      const url = new URL(uri);
      if (url.protocol !== 'https:' && !(isLoopbackHost(url.hostname) && isLoopbackHost(new URL(this.settings.issuer).hostname))) throw unavailable('they are not at an https address');
      const remote = createRemoteJWKSet(url);
      const get: JWTVerifyGetKey = async (header, token) => {
        const askedJustNow = remote.coolingDown;
        try {
          return await remote(header, token);
        } catch (err) {
          const noSuchKey = err instanceof errors.JWKSNoMatchingKey && !askedJustNow;
          if (noSuchKey || err instanceof errors.JWKSMultipleMatchingKeys || err instanceof errors.JOSENotSupported) throw err;
          throw unavailable((err as Error).message);
        }
      };
      this.keys = { uri, get };
    }
    return this.keys.get;
  }

  /**
   * Check a logout token and act on it (`end`), once: an OidcError if it was taken before. One whose sign-out could not
   * be saved was not taken, so it can be sent again. One at a time, so the same token sent twice at once is taken once.
   */
  async takeLogoutToken(token: string, end: (notice: ProviderSignOut) => Promise<SignOutResult>, now = Date.now()): Promise<SignOutResult> {
    const { notice, jti, exp } = await this.verifyLogoutToken(token, now);
    return this.taking.run(async () => {
      const seconds = Math.floor(now / 1000);
      for (const [id, until] of this.spent) if (until < seconds) this.spent.delete(id);
      if (this.spent.has(jti)) throw this.refusal('it was used before');
      const result = await end(notice);
      if (result !== 'not-saved') this.spent.set(jti, exp + CLOCK_SECONDS);
      return result;
    });
  }

  private refusal(why: string): OidcError {
    return new OidcError('invalid_response', `${this.settings.name} sign-out refused: ${why}`);
  }

  /**
   * OpenID Connect Back-Channel Logout 1.0, section 2.6: signed by the provider as its ID tokens are, for this client,
   * not expired, saying it is a sign-out and whose, with no nonce (an ID token has one, and must not pass for this).
   * Anything else is an OidcError: `idp_unreachable` when the provider could not be asked, so the token may yet be good.
   *
   * `exp` says whether it is fresh. `iat` may be long past: a provider that could not get through sends the notice again
   * for days, each time with a new `exp` and `jti` and the `iat` of the sign-out itself.
   */
  private async verifyLogoutToken(token: string, now: number): Promise<{ notice: ProviderSignOut; jti: string; exp: number }> {
    const refuse = (why: string) => this.refusal(why);
    // Anyone can post here: what is plainly not for this client asks the provider nothing.
    try {
      const { aud } = decodeJwt(token);
      if (!(Array.isArray(aud) ? aud : [aud]).includes(this.settings.clientId)) throw refuse('the token is for another client');
    } catch (err) {
      throw err instanceof OidcError ? err : refuse('not a signed token');
    }
    const config = await this.config();
    const server = config.serverMetadata();
    const own = config.clientMetadata().id_token_signed_response_alg;
    const listed = (server.id_token_signing_alg_values_supported ?? []).filter((a) => a !== 'none' && !a.startsWith('HS'));
    let claims: JWTPayload;
    try {
      const verified = await jwtVerify(token, this.signingKeys(server.jwks_uri), {
        issuer: server.issuer,
        audience: this.settings.clientId,
        algorithms: own ? [own] : listed.length ? listed : ['RS256'],
        requiredClaims: ['exp', 'iat'],
        clockTolerance: CLOCK_SECONDS,
        currentDate: new Date(now),
      });
      claims = verified.payload;
    } catch (err) {
      throw err instanceof OidcError ? err : refuse((err as Error).message);
    }
    const [iat, exp, seconds] = [claims.iat!, claims.exp!, Math.floor(now / 1000)];
    if (iat > seconds + CLOCK_SECONDS) throw refuse('it is from the future');
    // No session is as old as this: the time is a mistake, and there is nothing it could end.
    if (iat < seconds - SESSION_MAX_SECONDS - CLOCK_SECONDS) throw refuse('it is of a sign-out too long ago');
    if ('nonce' in claims) throw refuse('it has a nonce');
    if (!isObject(claims.events) || !isObject(claims.events[LOGOUT_EVENT])) throw refuse('it does not say it is a sign-out');
    for (const k of ['sub', 'sid']) if (claims[k] !== undefined && !text(claims[k])) throw refuse(`its ${k} is not text`);
    const notice: ProviderSignOut = { sub: text(claims.sub), sid: text(claims.sid), at: iat };
    if (!notice.sub && !notice.sid) throw refuse('it does not say whose');
    const jti = text(claims.jti);
    if (!jti) throw refuse('it has no id');
    return { notice, jti, exp };
  }

  /** The provider's authorize URL, and the checks the callback must match. */
  async start(next: string): Promise<{ url: string; flow: OidcFlow }> {
    const config = await this.config();
    const verifier = client.randomPKCECodeVerifier();
    const flow: OidcFlow = { state: client.randomState(), nonce: client.randomNonce(), verifier, next };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.settings.redirectUri,
      scope: OIDC_SCOPES,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state: flow.state,
      nonce: flow.nonce,
    });
    return { url: url.href, flow };
  }

  /**
   * Exchange the code and check who came back. `query` is the callback's query string. The URL handed
   * to openid-client is rebuilt on the registered redirect URI: behind Caddy the request URL says
   * http://, and the token request's redirect_uri must match the registration exactly.
   */
  async finish(query: URLSearchParams, flow: OidcFlow): Promise<OidcIdentity> {
    if (query.has('error')) throw new OidcError('idp_denied', `${this.settings.name} returned ${query.get('error')}`);
    const config = await this.config();
    const current = new URL(this.settings.redirectUri);
    current.search = query.toString();
    let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
    try {
      tokens = await client.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: flow.verifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      });
    } catch (err) {
      throw new OidcError('invalid_response', `${this.settings.name} sign-in could not be verified: ${(err as Error).message}`);
    }
    const claims = tokens.claims();
    if (!claims?.sub) throw new OidcError('invalid_response', `${this.settings.name} returned no subject`);
    let email = claims.email;
    let verified = claims.email_verified;
    if (typeof email !== 'string') {
      try {
        const info = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
        email = info.email;
        verified = info.email_verified;
      } catch (err) {
        throw new OidcError('invalid_response', `${this.settings.name} userinfo failed: ${(err as Error).message}`);
      }
    }
    if (typeof email !== 'string' || !email) throw new OidcError('not_allowed', `${this.settings.name} returned no email address`);
    const normalised = email.trim().toLowerCase();
    // An unverified address is only something someone typed; it proves nothing.
    if (verified !== true) throw new OidcError('not_allowed', `${normalised} is not verified at ${this.settings.name}`);
    if (!this.settings.allowedEmails.includes(normalised)) throw new OidcError('not_allowed', `${normalised} is not in FINANCE_OIDC_ALLOWED_EMAILS`);
    return { sub: claims.sub, sid: text(claims.sid), email: normalised };
  }
}
