// Authentication.
//
// One user (FINANCE_USERNAME) and a signed, HttpOnly session cookie. The session doesn't care how
// the user proved who they are; there are two ways, and a server uses exactly one:
//
// - An OpenID Connect provider (oidc.ts) when FINANCE_OIDC_CLIENT_ID is set. Password sign-in is
//   then refused outright.
// - Otherwise a password (scrypt hash in .env, set with `npm run set-password`): the demo, the
//   screenshot run and any server without an OIDC client.
//
// A session ends after 14 days unused, 30 days after signing in, or when you sign out, here or (when it
// tells the app) at the provider: that ends every session on the server (`SessionGeneration`), so a copied
// cookie is worth nothing afterwards. When the provider's word comes late, sessions begun since are kept.
//
// Without either the app only answers direct local requests (Host: localhost and no proxy headers),
// which keeps development frictionless and a misconfigured deployment closed.

import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { atomicWrite, Mutex, readTextIfExists } from './fsutil';

function scrypt(password: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };

/**
 * "scrypt:N:r:p:salt:hash" with base64url parts: no characters that a shell, systemd or a .env
 * parser could interpret.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join(':');
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, 'base64url');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64url'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export const SESSION_COOKIE = 'finance_session';
const DAY = 86_400;
/** A session ends after this long unused… */
export const SESSION_IDLE_SECONDS = 14 * DAY;
/** …and this long after signing in, however much it is used: then you sign in again. */
export const SESSION_MAX_SECONDS = 30 * DAY;

export type AuthMethod = 'oidc' | 'password';

export interface AuthConfig {
  username?: string | undefined;
  passwordHash?: string | undefined;
  /**
   * Set when sign-in goes through OIDC: what identifies that setup (issuer, client and the
   * allowed addresses). Changing any of it signs every session out, as a new password does.
   */
  oidcIdentity?: string | undefined;
  secret: Buffer;
  /** Which sessions still count; signing out moves it on. Without one (tests), it lives in memory. */
  generation?: SessionGeneration | undefined;
  /** Who each session is at the OIDC provider, for the provider to end them. Without one (tests), it lives in memory. */
  providerSessions?: ProviderSessions | undefined;
}

export interface Session {
  user: string;
  expiresAt: number;
  /** When the password or the provider was last asked: carried through each refresh. */
  signedInAt: number;
}

/**
 * The number every session cookie carries, kept in the work area (0600). Signing out moves it on, and
 * a cookie with another number is refused, so sessions end on the server and not only in the browser.
 *
 * It counts in seconds since 1970, so a lost file never brings a signed-out session back: the number
 * made in its place is later than any before it (and everyone signs in once more).
 *
 * A second line, when there is one, is a time: sessions of this generation signed in by then are over, and later
 * ones are not. A version that does not know of it takes the file for a damaged one, so going back to it signs
 * everyone out rather than letting ended sessions in.
 */
export class SessionGeneration {
  private readonly saving = new Mutex();
  /** What the file says. */
  private written: string;

  constructor(
    private value = Math.floor(Date.now() / 1000),
    private readonly file?: string,
    private until = 0,
  ) {
    this.written = this.text;
  }

  static async open(workDir: string): Promise<SessionGeneration> {
    const file = path.join(workDir, 'session-generation');
    const text = (await readTextIfExists(file))?.trim() ?? '';
    const [, value, until] = /^(\d{1,15})(?:\n(\d{1,15}))?$/.exec(text) ?? [];
    if (value) return new SessionGeneration(Number(value), file, Number(until ?? 0));
    const made = new SessionGeneration(undefined, file);
    await made.save();
    return made;
  }

  get current(): number {
    return this.value;
  }

  /** Sessions signed in at this second or before are over, whatever their generation. 0: none by this. */
  get endedUntil(): number {
    return this.until;
  }

  private get text(): string {
    return this.until ? `${this.value}\n${this.until}\n` : `${this.value}\n`;
  }

  /** Whether what was last ended is written down, to hold after a restart. */
  get saved(): boolean {
    return this.written === this.text;
  }

  /** End every session so far. At once here; false when it could not be written for after a restart. */
  advance(): Promise<boolean> {
    this.value = Math.max(this.value + 1, Math.floor(Date.now() / 1000));
    this.until = 0;
    return this.trySave();
  }

  /**
   * End the sessions signed in at `second` or before, as `advance` does. When that is every one so far the generation
   * moves on instead, so that signing in again straight away gives a session that counts.
   */
  endUntil(second: number): Promise<boolean> {
    if (second >= Math.floor(Date.now() / 1000)) return this.advance();
    this.until = Math.max(this.until, second);
    return this.trySave();
  }

  /** Write down what was ended; false when it could not be. */
  async trySave(): Promise<boolean> {
    try {
      await this.save();
      return true;
    } catch (err) {
      console.error(`[auth] signing out could not be saved: ${(err as Error).message}`);
      return false;
    }
  }

  /** One write at a time, each of the latest number, so two sign-outs together never leave the older one. */
  private save(): Promise<void> {
    return this.saving.run(async () => {
      const text = this.text;
      if (this.file) await atomicWrite(this.file, text, 0o600);
      this.written = text;
    });
  }
}

/** The provider's word that someone signed out there: the user, the provider's session, or both, and when. */
export interface ProviderSignOut {
  sub?: string | undefined;
  sid?: string | undefined;
  /** Seconds since 1970, by the provider's clock. The notice itself may come much later. */
  at: number;
}

/** `none`: no session here was theirs. `not-saved`: over here, but a restart would let them back in. */
export type SignOutResult = 'ended' | 'not-saved' | 'none';

/** A session this little newer than a sign-out at the provider is taken as from before it: two clocks, whole seconds. */
const SIGN_OUT_SLACK_SECONDS = 5;

/** A sign-in through the OIDC provider: whose it was there, and which sessions here it is among. */
interface ProviderSession {
  sub: string;
  sid?: string;
  generation: number;
  epoch: string;
  /** Seconds since 1970. */
  at: number;
}

/** Which sign-ins still count: of this generation and epoch, since `endedUntil`, and not too old by `at`, now. */
type Counting = Pick<ProviderSession, 'generation' | 'epoch' | 'at'> & { endedUntil: number };

/**
 * Who signed in through the OIDC provider, kept in the work area (0600), so that the provider's word that someone
 * signed out there ends sessions only when it is of someone signed in here. Others may have accounts there too.
 * Every sign-in is kept, not only the latest: a sign-out may be older than that one, and end only those before it.
 */
export class ProviderSessions {
  private readonly saving = new Mutex();

  constructor(
    private list: ProviderSession[] = [],
    private readonly file?: string,
  ) {}

  /** `known` false: there is no list, or not one that can be read, so sessions from before may be in none. */
  static async open(workDir: string): Promise<{ sessions: ProviderSessions; known: boolean }> {
    const file = path.join(workDir, 'oidc-sessions.json');
    try {
      const list = JSON.parse((await readTextIfExists(file)) ?? '') as ProviderSession[];
      if (Array.isArray(list) && list.every((s) => typeof s?.sub === 'string' && typeof s.generation === 'number' && typeof s.epoch === 'string' && typeof s.at === 'number')) return { sessions: new ProviderSessions(list, file), known: true };
    } catch {
      // made again below
    }
    return { sessions: new ProviderSessions([], file), known: false };
  }

  /** At once here; false when it could not be written for after a restart. */
  async add(who: { sub: string; sid?: string | undefined }, now: Counting): Promise<boolean> {
    const { generation, epoch, at } = now;
    const live = this.live(now).filter((s) => s.sub !== who.sub || s.sid !== who.sid || s.at !== at);
    this.list = [...live, { sub: who.sub, ...(who.sid ? { sid: who.sid } : {}), generation, epoch, at }];
    try {
      await this.save();
      return true;
    } catch (err) {
      console.error(`[auth] who signed in could not be saved: ${(err as Error).message}`);
      return false;
    }
  }

  /** Whether any session that still counts, signed in by `until`, is this user's, or this provider session's. Neither may say otherwise. */
  has(who: { sub?: string | undefined; sid?: string | undefined }, until: number, now: Counting): boolean {
    return this.live(now).some((s) => {
      if (s.at > until) return false;
      const [sub, sid] = [who.sub !== undefined && s.sub === who.sub, who.sid !== undefined && s.sid === who.sid];
      return (sub || sid) && (sub || who.sub === undefined) && (sid || who.sid === undefined || s.sid === undefined);
    });
  }

  private live(now: Counting): ProviderSession[] {
    return this.list.filter((s) => s.generation === now.generation && s.epoch === now.epoch && s.at > now.endedUntil && s.at + SESSION_MAX_SECONDS >= now.at);
  }

  save(): Promise<void> {
    return this.saving.run(async () => {
      if (this.file) await atomicWrite(this.file, `${JSON.stringify(this.list)}\n`, 0o600);
    });
  }
}

/** Load (or create) the HMAC secret used to sign session cookies. */
export async function loadSessionSecret(env: NodeJS.ProcessEnv, workDir: string): Promise<Buffer> {
  if (env.FINANCE_SESSION_SECRET && env.FINANCE_SESSION_SECRET.length >= 32) return Buffer.from(env.FINANCE_SESSION_SECRET, 'utf8');
  const file = path.join(workDir, 'session-secret');
  try {
    const hex = (await readFile(file, 'utf8')).trim();
    if (hex.length >= 64) return Buffer.from(hex, 'hex');
  } catch {
    // create below
  }
  const secret = randomBytes(32);
  await mkdir(workDir, { recursive: true });
  await writeFile(file, secret.toString('hex'), { mode: 0o600 });
  return secret;
}

/** A password attempt that counts against the limit: from before it is checked until 15 minutes on. */
interface Attempt {
  at: number;
  /** Still being checked: it counts as a failure until it turns out not to be one. */
  checking: boolean;
}

const THROTTLE_MS = 15 * 60_000;
const MAX_PER_CLIENT = 10;
const MAX_OVERALL = 50;

export class Auth {
  private readonly attempts = new Map<string, Attempt[]>();
  private overall: Attempt[] = [];
  private readonly generation: SessionGeneration;
  private readonly providerSessions: ProviderSessions;

  constructor(private readonly cfg: AuthConfig) {
    this.generation = cfg.generation ?? new SessionGeneration();
    this.providerSessions = cfg.providerSessions ?? new ProviderSessions();
  }

  /** How this server signs people in, or null when it has no login (local access only). */
  get method(): AuthMethod | null {
    if (!this.cfg.username) return null;
    if (this.cfg.oidcIdentity) return 'oidc';
    return this.cfg.passwordHash ? 'password' : null;
  }

  get configured(): boolean {
    return this.method !== null;
  }

  get username(): string | undefined {
    return this.cfg.username;
  }

  /**
   * Changing the password, or the OIDC setup, changes this, which invalidates every existing
   * session. Switching between the two methods does too.
   */
  private get epoch(): string {
    const basis = this.method === 'oidc' ? `oidc:${this.cfg.oidcIdentity}` : (this.cfg.passwordHash ?? 'none');
    return createHmac('sha256', this.cfg.secret).update(basis).digest('hex').slice(0, 12);
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.cfg.secret).update(`${payload}.${this.epoch}`).digest('base64url');
  }

  /** When a session signed in at `signedInAt` (seconds) ends, if it is used now. */
  private expiry(signedInAt: number, now: number): number {
    return Math.min(Math.floor(now / 1000) + SESSION_IDLE_SECONDS, signedInAt + SESSION_MAX_SECONDS);
  }

  /** A session cookie: for signing in now, or (`signedInAt`, ms) for carrying a session on. */
  issue(user: string, now = Date.now(), signedInAt = now): string {
    const iat = Math.floor(signedInAt / 1000);
    const payload = `v2.${Buffer.from(user).toString('base64url')}.${this.expiry(iat, now)}.${iat}.${this.generation.current}`;
    return `${payload}.${this.sign(payload)}`;
  }

  verify(token: string | undefined, now = Date.now()): Session | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 6 || parts[0] !== 'v2') return null;
    const payload = parts.slice(0, 5).join('.');
    const given = Buffer.from(parts[5]!, 'base64url');
    const expected = Buffer.from(this.sign(payload), 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const exp = Number(parts[2]) * 1000;
    const signedInAt = Number(parts[3]) * 1000;
    if (!Number.isFinite(exp) || exp < now) return null;
    if (!Number.isFinite(signedInAt) || signedInAt + SESSION_MAX_SECONDS * 1000 < now) return null;
    if (Number(parts[4]) !== this.generation.current || Number(parts[3]) <= this.generation.endedUntil) return null;
    const user = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    if (this.cfg.username && user !== this.cfg.username) return null;
    return { user, expiresAt: exp, signedInAt };
  }

  /** Sign every session out, now and after a restart (false when it could not be saved for then). */
  revokeSessions(): Promise<boolean> {
    return this.generation.advance();
  }

  private get nowHere(): Counting {
    return { generation: this.generation.current, endedUntil: this.generation.endedUntil, epoch: this.epoch, at: Math.floor(Date.now() / 1000) };
  }

  /** Remember whose the session being signed in is at the provider. Call it as the cookie is set, with nothing awaited between. */
  rememberProviderSession(who: { sub: string; sid?: string | undefined }): Promise<boolean> {
    return this.providerSessions.add(who, this.nowHere);
  }

  /**
   * The provider says this user, or this session of theirs, signed out: every session from before then ends, and one
   * begun since stays. An earlier sign-out that could not be saved is saved now, as the provider sends that one again.
   */
  async endProviderSession(who: ProviderSignOut): Promise<SignOutResult> {
    const until = Math.floor(who.at) + SIGN_OUT_SLACK_SECONDS;
    const theirs = this.providerSessions.has(who, until, this.nowHere);
    if (!theirs && this.generation.saved) return 'none';
    return (await (theirs ? this.generation.endUntil(until) : this.generation.trySave())) ? 'ended' : 'not-saved';
  }

  /** Throttle: 10 failures per client per 15 minutes, 50 overall, counting attempts still being checked. */
  isThrottled(clientKey: string, now = Date.now()): boolean {
    const recent = (list: Attempt[]) => list.filter((a) => a.checking || a.at > now - THROTTLE_MS);
    const mine = recent(this.attempts.get(clientKey) ?? []);
    if (mine.length) this.attempts.set(clientKey, mine);
    else this.attempts.delete(clientKey);
    this.overall = recent(this.overall);
    return mine.length >= MAX_PER_CLIENT || this.overall.length >= MAX_OVERALL;
  }

  async login(username: string, password: string, clientKey: string): Promise<'ok' | 'invalid' | 'throttled' | 'not-configured' | 'use-oidc'> {
    if (this.method === 'oidc') return 'use-oidc';
    if (this.method !== 'password') return 'not-configured';
    if (this.isThrottled(clientKey)) return 'throttled';
    // Counted before the check, which takes a while: attempts sent together would otherwise all be
    // let in before the first had failed. Nothing is awaited between the look above and this.
    const attempt: Attempt = { at: Date.now(), checking: true };
    this.attempts.set(clientKey, [...(this.attempts.get(clientKey) ?? []), attempt]);
    this.overall.push(attempt);
    try {
      const userOk = timingSafeEqualStr(username, this.cfg.username!);
      const passOk = await verifyPassword(password, this.cfg.passwordHash!);
      if (!userOk || !passOk) return 'invalid';
      // Right: this attempt was no failure, and the client's earlier ones are forgiven. Those still
      // being checked go on counting.
      this.overall = this.overall.filter((a) => a !== attempt);
      const checking = (this.attempts.get(clientKey) ?? []).filter((a) => a !== attempt && a.checking);
      if (checking.length) this.attempts.set(clientKey, checking);
      else this.attempts.delete(clientKey);
      return 'ok';
    } finally {
      attempt.checking = false;
    }
  }

  /** Set the cookie: for signing in, or (`from`) to carry a session on without signing in again. */
  setSessionCookie(c: Context, user: string, secure: boolean, from?: Session): void {
    const now = Date.now();
    const signedInAt = from?.signedInAt ?? now;
    setCookie(c, SESSION_COOKIE, this.issue(user, now, signedInAt), {
      httpOnly: true,
      secure,
      sameSite: 'Strict',
      path: '/',
      maxAge: this.expiry(Math.floor(signedInAt / 1000), now) - Math.floor(now / 1000),
    });
  }

  clearSessionCookie(c: Context, secure: boolean): void {
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure, sameSite: 'Strict', httpOnly: true });
  }

  /**
   * A signed, expiring value for a short-lived cookie (the OIDC flow's state, nonce and PKCE
   * verifier). Tamper-proof, not secret: it stays in the browser that started the sign-in.
   */
  seal(value: unknown, ttlSeconds: number, now = Date.now()): string {
    const payload = `s1.${Buffer.from(JSON.stringify(value)).toString('base64url')}.${Math.floor(now / 1000) + ttlSeconds}`;
    return `${payload}.${this.sign(payload)}`;
  }

  unseal(token: string | undefined, now = Date.now()): unknown {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== 's1') return null;
    const payload = parts.slice(0, 3).join('.');
    const given = Buffer.from(parts[3]!, 'base64url');
    const expected = Buffer.from(this.sign(payload), 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    if (!(Number(parts[2]) * 1000 >= now)) return null;
    try {
      return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
  }

  sessionFrom(c: Context): Session | null {
    return this.verify(getCookie(c, SESSION_COOKIE));
  }

  /** Re-issue the cookie when less than half its unused time remains, unless it is as late as it can be. */
  shouldRefresh(session: Session, now = Date.now()): boolean {
    const last = session.signedInAt + SESSION_MAX_SECONDS * 1000;
    return session.expiresAt < last && session.expiresAt - now < (SESSION_IDLE_SECONDS / 2) * 1000;
  }
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}
