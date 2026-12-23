// The audit log (Settings → Audit log): every action that changes your data or the app's work
// area, who did it, from where, and what it changed. It sits beside git's history of data/, which
// says what changed but not who asked for it (docs/ARCHITECTURE.md, "Audit log").
//
// - Who: you (your session, with the client's address and, on the tailnet, the device's name), an
//   agent's token, an agent job, the app by itself, or a file changed outside the app. The actor
//   travels with the work through AsyncLocalStorage, so a write deep in the store knows who asked.
// - What: each request that could change something (refused ones too), each write to data/ with
//   its records' fields before and after, imports, jobs, proposals, tokens and sign-ins.
// - Kept: append-only JSONL in the work area (audit/<yyyy-mm>.jsonl, 0600), written and synced
//   before the request answers. A write that fails is retried with the next entry and reported.
// - A refused request's body is never read or kept, and refusals of one address that is not signed in
//   are listed 20 to a quarter of an hour, then counted (`recordFrom`).
// - Each entry carries sha256(previous hash + itself): a removed or altered entry breaks the chain,
//   which Settings checks on request, against the entries git's data commits name (none may be missing, or be another one now).

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { closeSync, fdatasyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Context, MiddlewareHandler } from 'hono';
import { withoutNiNumbers } from '../shared/privacy';
import { AGENT_SESSION_HEADER, isAgentSessionId } from '../shared/sessions';
import type { AuditActor, AuditActorType, AuditCategory, AuditChild, AuditEntry, AuditOutcome, AuditStatus, AuditVerifyResponse, ChangeDiff } from '../shared/audit';
import type { Auth } from './auth';
import { nowISO, randomHex, sha256 } from './fsutil';
import { clientAddress, isDirectLocal } from './security';
import type { AgentTokens } from './tokens';

// ─── Who is acting ───────────────────────────────────────────────────────────────────────────────

interface Scope {
  actor: () => AuditActor;
  requestId?: string;
  /** What the request did, for its own entry. */
  children?: AuditChild[];
  /** What the request sent, once it has been let in (auditBodies). */
  sent?: unknown;
  /** The request has answered: work it started later keeps its actor but not its request. */
  closed?: boolean;
}

const scopes = new AsyncLocalStorage<Scope>();
const BACKGROUND: AuditActor = { type: 'app', task: 'background' };

/** Run `fn` (and everything it starts) as `actor`. */
export function runAs<T>(actor: AuditActor, fn: () => T): T {
  return scopes.run({ actor: () => actor }, fn);
}

/** Who is acting here: the request's caller, the job, or the app. */
export function currentActor(): AuditActor {
  return scopes.getStore()?.actor() ?? BACKGROUND;
}

/** The request whose answer started this work (its audit row), even after it has answered. */
export function currentRequestId(): string | undefined {
  return scopes.getStore()?.requestId;
}

// ─── The log ─────────────────────────────────────────────────────────────────────────────────────

export interface AuditInput {
  category: AuditCategory;
  action: string;
  summary: string;
  outcome?: AuditOutcome;
  /** Who did it; by default whoever is acting here (currentActor). */
  actor?: AuditActor;
  /** The request it belongs to; by default the one being answered here. */
  requestId?: string | undefined;
  request?: AuditEntry['request'];
  changes?: AuditChild[];
  paths?: string[];
  targets?: string[];
  details?: Record<string, unknown>;
  diff?: ChangeDiff | undefined;
}

export interface AuditQuery {
  /** Words that must all appear (any field: names, ids, addresses, paths, values). */
  q?: string;
  categories?: AuditCategory[];
  actors?: AuditActorType[];
  outcome?: AuditOutcome;
  /** Local dates, inclusive. */
  from?: string;
  to?: string;
  /** Entries older than this sequence number (paging). */
  before?: number;
  limit?: number;
  /** Every entry, rather than one per action: a request's writes are folded into its own entry. */
  all?: boolean;
  /** Entries about any of these ids: in what they concern, or the job or token that acted. */
  about?: string[];
}

/** A data commit and the audit entries it names (git.ts): runs of their numbers, first to last. */
export interface AuditCommit {
  hash: string;
  /** When it was committed (ms since 1970, to the second). */
  at: number;
  entries: [from: number, to: number][];
}

/** How much later than its commit an entry may say it is: git keeps whole seconds, and clocks are put right. */
const COMMIT_SLACK_MS = 6000;

/**
 * Refusals of someone not signed in: this many from one address are written in full in each window,
 * and the rest are counted and written as one entry when it ends, so a flood cannot fill the disk.
 */
const REFUSALS_IN_FULL = 20;
const REFUSAL_WINDOW_MS = 15 * 60_000;
/** Addresses counted apart; any more in the same window are counted together. */
const REFUSAL_ADDRESSES = 500;
const OTHER_ADDRESSES = 'other addresses';

interface Refusals {
  since: number;
  written: number;
  held: number;
  firstHeld: string;
  lastHeld: string;
}

const GENESIS = '0'.repeat(64);
const FILE_RE = /^(\d{4}-\d{2})\.jsonl$/;
const RETRY_MS = 5000;

const monthOf = (iso: string) => iso.slice(0, 7);
/** The local calendar date of a UTC timestamp (the server's time zone, as everywhere else). */
const localDate = (iso: string) => nowISO(new Date(iso)).slice(0, 10);
const prevMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
};

/** The text an entry's hash covers: everything but the hash, as written. */
function hashed(prev: string, entry: Omit<AuditEntry, 'hash'>): string {
  return sha256(`${prev}\n${JSON.stringify(entry)}`);
}

function parseLine(line: string): AuditEntry | undefined {
  try {
    const e = JSON.parse(line) as AuditEntry;
    return typeof e.seq === 'number' && typeof e.hash === 'string' ? e : undefined;
  } catch {
    return undefined;
  }
}

export class AuditLog {
  private seq = 0;
  private last = GENESIS;
  private firstAt?: string | undefined;
  private fd?: number | undefined;
  private fdMonth?: string | undefined;
  private unwritten: { month: string; line: string }[] = [];
  private retry?: NodeJS.Timeout | undefined;
  private failures = 0;
  private lastError?: string | undefined;
  private readonly refusals = new Map<string, Refusals>();
  private sweep?: NodeJS.Timeout | undefined;

  private constructor(readonly dir: string) {}

  /** Open the log in `dir`, carrying on its chain. */
  static open(dir: string): AuditLog {
    const log = new AuditLog(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = log.files();
    if (files.length) {
      const first = readFileSync(path.join(dir, files[0]!), 'utf8').split('\n', 1)[0];
      log.firstAt = first ? parseLine(first)?.at : undefined;
    }
    for (const f of [...files].reverse()) {
      const abs = path.join(dir, f);
      const text = readFileSync(abs, 'utf8');
      // A line cut off by a crash: the next entry starts on a line of its own.
      if (text && !text.endsWith('\n')) log.unwritten.push({ month: f.slice(0, 7), line: '\n' });
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const e = lines[i] ? parseLine(lines[i]!) : undefined;
        if (!e) continue;
        log.seq = e.seq;
        log.last = e.hash;
        break;
      }
      if (log.seq) break;
    }
    log.drain();
    return log;
  }

  private files(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((f) => FILE_RE.test(f))
        .sort();
    } catch {
      return [];
    }
  }

  /** Write an entry now (synced to disk before this returns, unless the disk refuses). */
  record(input: AuditInput): AuditEntry {
    const scope = scopes.getStore();
    const live = scope && !scope.closed ? scope : undefined;
    const requestId = 'requestId' in input ? input.requestId : live?.requestId;
    const at = new Date().toISOString();
    const base: Omit<AuditEntry, 'hash'> = {
      seq: this.seq + 1,
      at,
      category: input.category,
      action: input.action,
      outcome: input.outcome ?? 'ok',
      summary: input.summary.slice(0, 500),
      actor: input.actor ?? scope?.actor() ?? BACKGROUND,
      ...(requestId ? { requestId } : {}),
      ...(input.request ? { request: input.request } : {}),
      ...(input.changes?.length ? { changes: input.changes } : {}),
      ...(input.paths?.length ? { paths: input.paths.slice(0, 200) } : {}),
      ...(input.targets?.length ? { targets: [...new Set(input.targets)].slice(0, 50) } : {}),
      ...(input.details && Object.keys(input.details).length ? { details: input.details } : {}),
      ...(input.diff && Object.keys(input.diff).length ? { diff: input.diff } : {}),
    };
    // Round-trip first, so the hash covers exactly what a reader will parse back.
    const clean = JSON.parse(JSON.stringify(base)) as Omit<AuditEntry, 'hash'>;
    const entry: AuditEntry = { ...clean, hash: hashed(this.last, clean) };
    this.seq = entry.seq;
    this.last = entry.hash;
    this.firstAt ??= at;
    if (live?.children && requestId === live.requestId && input.category !== 'request') {
      live.children.push({ seq: entry.seq, action: entry.action, summary: entry.summary, ...(entry.paths ? { paths: entry.paths.slice(0, 20) } : {}) });
    }
    this.unwritten.push({ month: monthOf(at), line: `${JSON.stringify(entry)}\n` });
    this.drain();
    return entry;
  }

  /**
   * `record`, for what a caller asked: one who is not signed in is written in full only so often from one
   * address (`REFUSALS_IN_FULL`), then counted. Undefined when this one was only counted.
   */
  recordFrom(input: AuditInput & { actor: AuditActor }): AuditEntry | undefined {
    if (input.actor.type !== 'anonymous') return this.record(input);
    const now = Date.now();
    this.writeHeld(now);
    const address = this.refusals.has(input.actor.ip) || this.refusals.size < REFUSAL_ADDRESSES ? input.actor.ip : OTHER_ADDRESSES;
    let r = this.refusals.get(address);
    if (!r) this.refusals.set(address, (r = { since: now, written: 0, held: 0, firstHeld: '', lastHeld: '' }));
    this.scheduleSweep();
    if (r.written < REFUSALS_IN_FULL) {
      r.written++;
      return this.record(input);
    }
    r.held++;
    r.lastHeld = new Date(now).toISOString();
    r.firstHeld ||= r.lastHeld;
    return undefined;
  }

  /** One entry for each address's refusals counted in a window that has ended (every one, on closing). */
  private writeHeld(now: number): void {
    for (const [ip, r] of this.refusals) {
      if (now - r.since < REFUSAL_WINDOW_MS) continue;
      this.refusals.delete(ip);
      if (!r.held) continue;
      this.record({
        category: 'request',
        action: 'request.suppressed',
        outcome: 'refused',
        actor: { type: 'anonymous', ip },
        requestId: undefined,
        summary: `Refused ${r.held} more request${r.held === 1 ? '' : 's'} from ${ip}, not signed in: counted, not listed one by one`,
        details: { requests: r.held, from: r.firstHeld, to: r.lastHeld },
      });
    }
  }

  /** A window that ends with nothing more asked still has its count written. */
  private scheduleSweep(): void {
    this.sweep ??= setTimeout(() => {
      this.sweep = undefined;
      this.writeHeld(Date.now());
      if (this.refusals.size) this.scheduleSweep();
    }, REFUSAL_WINDOW_MS + 1000).unref();
  }

  private drain(): void {
    while (this.unwritten.length) {
      const { month, line } = this.unwritten[0]!;
      try {
        if (this.fdMonth !== month || this.fd === undefined) {
          if (this.fd !== undefined) closeSync(this.fd);
          this.fd = undefined;
          this.fd = openSync(path.join(this.dir, `${month}.jsonl`), 'a', 0o600);
          this.fdMonth = month;
        }
        const buf = Buffer.from(line, 'utf8');
        let off = 0;
        while (off < buf.length) off += writeSync(this.fd, buf, off);
        fdatasyncSync(this.fd);
        this.unwritten.shift();
      } catch (err) {
        this.failures++;
        if (this.lastError !== (err as Error).message) console.error(`[audit] could not write the audit log: ${(err as Error).message}`);
        this.lastError = (err as Error).message;
        if (this.fd !== undefined) {
          try {
            closeSync(this.fd);
          } catch {
            // already gone
          }
          this.fd = undefined;
        }
        if (!this.retry) {
          this.retry = setTimeout(() => {
            this.retry = undefined;
            this.drain();
          }, RETRY_MS);
          this.retry.unref();
        }
        return;
      }
    }
    this.lastError = undefined;
  }

  close(): void {
    clearTimeout(this.sweep);
    this.sweep = undefined;
    this.writeHeld(Infinity);
    clearTimeout(this.retry);
    this.drain();
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
  }

  status(): AuditStatus {
    return {
      entries: this.seq,
      ...(this.firstAt ? { firstAt: this.firstAt } : {}),
      dir: this.dir,
      bytes: this.files().reduce((sum, f) => sum + statSync(path.join(this.dir, f)).size, 0),
      failures: this.failures,
      unwritten: this.unwritten.filter((u) => u.line !== '\n').length,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /** Entries, newest first, that match; with the git commit each data change went into. */
  async query(q: AuditQuery = {}): Promise<{ entries: AuditEntry[]; next?: number }> {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 1000);
    const out: AuditEntry[] = [];
    let next: number | undefined;
    for await (const e of this.scan(q)) {
      if (out.length === limit) {
        next = out[out.length - 1]!.seq;
        break;
      }
      out.push(e);
    }
    return next !== undefined ? { entries: out, next } : { entries: out };
  }

  /** Every matching entry, newest first (export). */
  async *scan(q: AuditQuery = {}): AsyncGenerator<AuditEntry> {
    // "#123": that one entry, folded into a request or not.
    const seqOnly = /^#(\d+)$/.exec((q.q ?? '').trim());
    const seq = seqOnly ? Number(seqOnly[1]) : undefined;
    const terms = seqOnly ? [] : (q.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const commits = new Map<number, string>();
    const fromMonth = q.from ? prevMonth(monthOf(q.from)) : undefined;
    const toMonth = q.to ? monthOf(q.to) : undefined;
    const files = (await readdir(this.dir).catch(() => [] as string[])).filter((f) => FILE_RE.test(f)).sort().reverse();
    for (const f of files) {
      const month = f.slice(0, 7);
      // A commit follows its changes within seconds, so past the range only the next month is read
      // (for the commits of changes in range).
      if (toMonth && month > toMonth && prevMonth(month) !== toMonth) continue;
      if (fromMonth && month < fromMonth) break;
      const lines = (await readFile(path.join(this.dir, f), 'utf8')).split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (!line) continue;
        if (line.includes('"git.commit"')) {
          const c = parseLine(line);
          const hash = c?.details?.hash;
          if (typeof hash === 'string') for (const s of (c!.details!.changes as number[] | undefined) ?? []) commits.set(s, hash);
        }
        const e = parseLine(line);
        if (!e) continue;
        if (q.before !== undefined && e.seq >= q.before) continue;
        if (seq !== undefined && e.seq !== seq) continue;
        if (toMonth && month > toMonth) continue;
        const day = localDate(e.at);
        if (q.to && day > q.to) continue;
        if (q.from && day < q.from) continue;
        if (!q.all && seq === undefined && ((e.requestId && e.category !== 'request') || e.action === 'git.commit')) continue;
        if (q.categories?.length && !q.categories.includes(e.category)) continue;
        if (q.actors?.length && !q.actors.includes(e.actor.type)) continue;
        if (q.outcome && e.outcome !== q.outcome) continue;
        if (q.about?.length && !concerns(e, q.about)) continue;
        const commit = commits.get(e.seq);
        if (commit) e.commit = commit;
        if (e.changes) for (const c of e.changes) if (commits.has(c.seq)) c.commit = commits.get(c.seq)!;
        if (terms.length) {
          const text = `${line.slice(0, line.lastIndexOf(',"hash"'))} ${commit ?? ''} ${(e.changes ?? []).map((c) => c.commit ?? '').join(' ')}`.toLowerCase();
          if (!terms.every((t) => text.includes(t))) continue;
        }
        yield e;
      }
    }
  }

  /**
   * Walk the whole log, oldest first, checking that every entry is whole and the chain unbroken. Entries
   * cut off the end leave a chain that is whole as far as it goes, and goes on from there; so what git's
   * data commits say of the log (`commits`, oldest first) is checked against it too (`againstCommits`).
   */
  async verify(commits: AuditCommit[] = []): Promise<AuditVerifyResponse> {
    const files = (await readdir(this.dir).catch(() => [] as string[])).filter((f) => FILE_RE.test(f)).sort();
    const problems: AuditVerifyResponse['problems'] = [];
    let prev = GENESIS;
    let seq = 0;
    let entries = 0;
    let unreadable = 0;
    /** When each data change was, and 0 for any other entry. */
    const changes = new Map<number, number>();
    for (const f of files) {
      const lines = (await readFile(path.join(this.dir, f), 'utf8')).split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line) continue;
        const e = parseLine(line);
        if (!e) {
          unreadable++;
          if (problems.length < 50) problems.push({ file: f, line: i + 1, problem: 'Not a whole entry (a write cut off by a crash?)' });
          continue;
        }
        entries++;
        const { hash, ...rest } = e;
        if (e.seq !== seq + 1 && problems.length < 50) problems.push({ file: f, line: i + 1, seq: e.seq, problem: e.seq <= seq ? `Out of order: after #${seq}` : `Entries #${seq + 1}–#${e.seq - 1} are missing` });
        if (hashed(prev, rest) !== hash && problems.length < 50) problems.push({ file: f, line: i + 1, seq: e.seq, problem: 'Its hash does not match: the entry, or one before it, was changed or removed' });
        prev = hash;
        seq = e.seq;
        changes.set(e.seq, e.action === 'data.change' ? Date.parse(e.at) : 0);
      }
    }
    problems.unshift(...againstCommits(changes, seq, commits).map((p) => ({ file: files.at(-1) ?? 'the log', ...p })));
    return { ok: problems.length === 0, entries, files: files.length, unreadable, problems };
  }
}

/**
 * What git's data commits say of the log that it does not bear out. Each names the entries of its
 * changes, once, in order, after they were written. So a log cut short is found while it is shorter than
 * a commit says, and for good after that: the numbers cut off are used again, by other entries, later
 * than the commits that named them, and named again by later commits. (Putting the work area back from an
 * older copy looks the same, and is the same loss.)
 */
function againstCommits(changes: ReadonlyMap<number, number>, last: number, commits: AuditCommit[]): { seq: number; problem: string }[] {
  const out: { seq: number; problem: string }[] = [];
  const why = 'the log was cut short, or put back from an older copy';
  let missing = 0;
  let first: { seq: number; hash: string } | undefined;
  let highest = { seq: 0, hash: '' };
  let reused: { seq: number; problem: string } | undefined;
  let other: { seq: number; problem: string } | undefined;
  for (const { hash, at, entries } of commits) {
    for (const [from, to] of entries) {
      if (!reused && from <= highest.seq) reused = { seq: from, problem: `Data commit ${hash} names entry #${from} after ${highest.hash} had named #${highest.seq}: ${why}, then went on from there` };
      for (let s = from; s <= Math.min(to, last); s++) {
        const written = changes.get(s);
        if (written === undefined) {
          missing++;
          if (!first || s < first.seq) first = { seq: s, hash };
        } else if (!other && (written === 0 || written > at + COMMIT_SLACK_MS)) {
          other = { seq: s, problem: `Entry #${s} is not the change data commit ${hash} named: it is ${written === 0 ? 'no data change' : 'later than the commit'}, so ${why}, then went on from there` };
        }
      }
      if (to > last) {
        missing += to - Math.max(last, from - 1);
        const s = Math.max(last + 1, from);
        if (!first || s < first.seq) first = { seq: s, hash };
      }
      if (to > highest.seq) highest = { seq: to, hash };
    }
  }
  if (first) out.push({ seq: first.seq, problem: `Data commits name ${missing === 1 ? 'an entry that is' : `${missing} entries that are`} not in the log, which ends at #${last} (the first is #${first.seq}, in ${first.hash}): ${why}` });
  if (reused) out.push(reused);
  if (other) out.push(other);
  return out;
}

/** Whether an entry concerns one of these ids: a target, or the job or token that acted. */
export function concerns(e: AuditEntry, ids: string[]): boolean {
  const a = e.actor;
  const actorId = a.type === 'job' ? a.jobId : a.type === 'token' ? a.tokenId : undefined;
  return ids.some((id) => e.targets?.includes(id) || id === actorId);
}

// ─── Devices on the tailnet ──────────────────────────────────────────────────────────────────────

export interface DeviceInfo {
  device?: string;
  tailnetUser?: string;
}

/**
 * The tailnet's name for an address, from the local tailscaled (`tailscale whois`): which of your
 * devices made a request. Nothing leaves this machine. Remembered for ten minutes.
 */
export class DeviceNames {
  private cache = new Map<string, { at: number; info: DeviceInfo | undefined }>();

  constructor(private readonly bin = 'tailscale') {}

  static isTailnet(ip: string): boolean {
    const v4 = /^(?:::ffff:)?100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(ip);
    if (v4) return Number(v4[1]) >= 64 && Number(v4[1]) <= 127;
    return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
  }

  async lookup(ip: string): Promise<DeviceInfo | undefined> {
    if (!DeviceNames.isTailnet(ip)) return undefined;
    const hit = this.cache.get(ip);
    if (hit && Date.now() - hit.at < 600_000) return hit.info;
    const info = await new Promise<DeviceInfo | undefined>((resolve) => {
      execFile(this.bin, ['whois', '--json', ip.replace(/^::ffff:/, '')], { timeout: 1500 }, (err, stdout) => {
        if (err) return resolve(undefined);
        try {
          const w = JSON.parse(stdout) as { Node?: { ComputedName?: string; Name?: string; Hostinfo?: { Hostname?: string } }; UserProfile?: { LoginName?: string } };
          const device = w.Node?.ComputedName || w.Node?.Name?.split('.')[0] || w.Node?.Hostinfo?.Hostname;
          const user = w.UserProfile?.LoginName;
          resolve({ ...(device ? { device } : {}), ...(user ? { tailnetUser: user } : {}) });
        } catch {
          resolve(undefined);
        }
      });
    });
    this.cache.set(ip, { at: Date.now(), info });
    return info;
  }
}

// ─── Requests ────────────────────────────────────────────────────────────────────────────────────

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** POSTs that only look: previews and checks change nothing (a live feed's "the app is open", sent every 30s, neither). */
const LOOK_ONLY = [/^\/api\/rules\/preview$/, /^\/api\/categorise\/preview$/, /^\/api\/proposals\/[^/]+\/check$/, /^\/api\/feeds\/[^/]+\/watch$/];
/** Bodies that hold a document's contents (an import's draft): kept as their shape, never their text. */
const SHAPE_ONLY = [/^\/api\/imports\/[^/]+\/draft$/];
/** Signing in and out are recorded as what they are, by the auth routes. */
const OWN_ENTRIES = /^\/api\/auth\//;
const SECRET_KEY = /pass(word)?|secret|token|hash|authori[sz]ation|cookie|credential/i;
const MAX_BODY_READ = 512 * 1024;
const MAX_BODY_KEPT = 8 * 1024;

/** Whether a request is one the audit log records. */
export function isAudited(method: string, pathname: string): boolean {
  return !SAFE_METHODS.has(method) && pathname.startsWith('/api/') && !OWN_ENTRIES.test(pathname) && !LOOK_ONLY.some((re) => re.test(pathname));
}

const last4 = (m: string) => `••••${m.replace(/[^A-Z0-9]/gi, '').slice(-4)}`;
/** GB and other countries' IBANs, run together or in the printed groups of four. */
const IBAN = /\b([A-Z]{2})\d{2}(?:[A-Z0-9]{10,30}|(?: [A-Z0-9]{4}){2,7}(?: [A-Z0-9]{1,3})?)\b/gi;
/** A UK VAT number: GB and nine digits (twelve for a branch), which the digits alone would not find. */
const VAT = /\bGB ?(\d{3} ?\d{4} ?\d{2}(?: ?\d{3})?)\b/gi;
const ISO_DATE = '(?<!\\d)(?:19|20)\\d\\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])(?!\\d)';
/**
 * A run of digits with these separators between, stepping over dates: two of them ("2026-12-01
 * 2026-12-23") have as many digits as a card, and one before or after a number is not part of it.
 */
const digitRun = (separator: string, min: number, max: number | '') => new RegExp(`${ISO_DATE}|(\\b\\d(?:(?:${separator}(?!${ISO_DATE}))?\\d){${min},${max}}\\b)`, 'g');
/** A card number (13 to 19 digits), or a sort code and account number, with hyphens or spaces between. */
const HYPHENATED = digitRun('[ -]', 12, 18);
/** An account number: 8 digits or more, together or spaced. */
const SPACED = digitRun(' ', 7, '');

/** The IBAN check (mod 97), so a word and some digits that only look like another country's is left alone. */
function ibanValid(iban: string): boolean {
  const s = (iban.slice(4) + iban.slice(0, 4)).toUpperCase();
  let rem = 0;
  for (const ch of s) for (const d of /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55)) rem = (rem * 10 + Number(d)) % 97;
  return rem === 1;
}

/** Account, card, IBAN and VAT numbers (8 digits or more) keep their last 4, as the data does; NI numbers go. */
export function maskIdentifiers(s: string): string {
  return withoutNiNumbers(s)
    .replace(IBAN, (m, country: string) => {
      // One with a digit wrong is still an account at a UK bank, so a GB one is not checked, only counted.
      const compact = m.replace(/ /g, '');
      const is = country.toUpperCase() === 'GB' ? (compact.match(/\d/g) ?? []).length >= 8 : ibanValid(compact);
      return is ? last4(m) : m;
    })
    .replace(VAT, (_m, digits: string) => `GB${last4(digits)}`)
    .replace(HYPHENATED, (m, digits?: string) => (digits ? last4(digits) : m))
    .replace(SPACED, (m, digits?: string) => (digits ? last4(digits) : m));
}

/** A value with secrets and identifiers taken out and long parts cut. */
export function redact(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') {
    const s = maskIdentifiers(v);
    return s.length > 300 ? `${s.slice(0, 300)}… (${s.length} characters)` : s;
  }
  if (v === null || typeof v !== 'object') return v;
  if (depth > 6) return '…';
  if (Array.isArray(v)) {
    const head = v.slice(0, 20).map((x) => redact(x, depth + 1));
    return v.length > 20 ? [...head, `… ${v.length - 20} more`] : head;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(x, depth + 1);
  return out;
}

/** What a value holds, without its contents: keys, and how many items or characters. */
export function shape(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return `[${v.length} item${v.length === 1 ? '' : 's'}]`;
  if (typeof v === 'string') return `(${v.length} characters)`;
  if (v === null || typeof v !== 'object') return v;
  if (depth >= 2) return '{…}';
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
}

type Sent = Pick<NonNullable<AuditEntry['request']>, 'contentType' | 'bytes'>;

/** What a request says it is sending: from its headers, so nothing is read of one that may be refused. */
function sentHeaders(c: Context): Sent {
  const type = c.req.header('content-type')?.split(';')[0]!.trim().slice(0, 100);
  const length = Number(c.req.header('content-length') ?? NaN);
  return { ...(type ? { contentType: type } : {}), ...(Number.isFinite(length) ? { bytes: length } : {}) };
}

/** A request's JSON as the log keeps it: secrets and identifiers out, long parts cut. */
async function captureBody(c: Context): Promise<unknown> {
  // Uploads are not read here: the import's own entries name the file, its size and hash.
  if (!(c.req.header('content-type') ?? '').includes('application/json') || Number(c.req.header('content-length')) > MAX_BODY_READ) return undefined;
  try {
    // Hono keeps the text, so the route reads the same body after this.
    const text = await c.req.text();
    if (text.length > MAX_BODY_READ) return undefined;
    const parsed = JSON.parse(text) as unknown;
    const body = SHAPE_ONLY.some((re) => re.test(c.req.path)) ? shape(parsed) : redact(parsed);
    return JSON.stringify(body).length > MAX_BODY_KEPT ? shape(parsed) : body;
  } catch {
    // Not JSON after all, or over its limit (bodylimit.ts): the route says so.
    return undefined;
  }
}

/** Keeps what a request sent for its entry. It goes after the guards, so only a request let in is read. */
export function auditBodies(): MiddlewareHandler {
  return async (c, next) => {
    const scope = scopes.getStore();
    if (scope?.requestId && !scope.closed) scope.sent = await captureBody(c);
    await next();
  };
}

/** Where a request came from: address, device and browser. */
export async function whoFrom(c: Context, devices?: DeviceNames): Promise<{ ip: string; device?: string; tailnetUser?: string; userAgent?: string }> {
  const ip = clientAddress(c);
  const info = devices ? await devices.lookup(ip) : undefined;
  const ua = c.req.header('user-agent');
  return { ip, ...(info ?? {}), ...(ua ? { userAgent: ua.slice(0, 200) } : {}) };
}

function actorOf(c: Context, who: Awaited<ReturnType<typeof whoFrom>>, auth: Auth, tokens: AgentTokens): AuditActor {
  // A token is judged alone, as the gate judges it: a valid one refused for its scopes is still that token.
  const credential = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (credential !== undefined || c.get('agentToken' as never)) {
    const t = credential ? tokens.verify(credential) : undefined;
    const agentSession = c.req.header(AGENT_SESSION_HEADER);
    if (t) return { type: 'token', tokenId: t.id, name: t.name, scopes: t.scopes, ...who, ...(isAgentSessionId(agentSession) ? { agentSession } : {}) };
    const claimed = /^fin_([0-9a-f]{12})_/.exec(credential ?? '')?.[1];
    return { type: 'anonymous', ...who, ...(claimed ? { claimedToken: `tok_${claimed}` } : {}) };
  }
  const user = c.get('user' as never) as string | undefined;
  if (typeof user === 'string') return { type: 'owner', user, via: 'session', ...who };
  if (!auth.configured && isDirectLocal(c)) return { type: 'owner', user: 'local', via: 'local', ...who };
  return { type: 'anonymous', ...who };
}

/** Plain words for requests that write nothing the log records by itself. */
const ROUTE_WORDS: [string, RegExp, string][] = [
  ['PUT', /^\/api\/imports\/[^/]+\/draft$/, 'Edited an import’s draft'],
  ['POST', /^\/api\/imports\/[^/]+\/hint$/, 'Chose the account for an import'],
  ['POST', /^\/api\/imports\/[^/]+\/mapping$/, 'Mapped an import’s columns'],
  ['POST', /^\/api\/imports\/[^/]+\/refresh$/, 'Drafted an import again'],
  ['POST', /^\/api\/imports\/[^/]+\/reread$/, 'Read a stored document again'],
  ['DELETE', /^\/api\/imports\/[^/]+\/reread$/, 'Put a second reading away'],
  ['POST', /^\/api\/git\/commit$/, 'Committed pending data changes'],
  ['POST', /^\/api\/jobs\/tick$/, 'Checked for agent jobs that are due'],
  ['POST', /^\/api\/receipts\/[^/]+\/read$/, 'Asked the agent to read a receipt'],
];

function requestSummary(method: string, pathname: string, children: AuditChild[], outcome: AuditOutcome, error: string | undefined): string {
  // A refusal did nothing, so it is named by what was asked, not by words for what it would have done.
  if (outcome !== 'ok') return `${outcome === 'refused' ? 'Refused' : 'Failed'}: ${method} ${pathname}${error ? ` (${error})` : ''}`;
  const words = ROUTE_WORDS.find(([m, re]) => m === method && re.test(pathname))?.[2];
  const first = children.find((c) => c.action !== 'git.commit') ?? children[0];
  if (first) return `${first.summary}${children.length > 1 ? ` (+${children.length - 1} more)` : ''}`;
  return words ?? `${method} ${pathname}`;
}

/** Ids in a path (`/api/transactions/tx_…`): what the request was about. */
function idsIn(pathname: string): string[] {
  return pathname.split('/').filter((s) => /^[a-z]+_[0-9a-z_]+$/i.test(s) && s.length > 4);
}

async function errorOf(res: Response): Promise<string | undefined> {
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) return undefined;
  try {
    const body = (await res.clone().json()) as { error?: unknown };
    return typeof body.error === 'string' ? body.error.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records every request that could change something, refused ones included, with who made it and
 * what it did; and lets everything it causes know who is acting.
 */
export function auditRequests(audit: AuditLog, deps: { auth: Auth; tokens: AgentTokens; devices?: DeviceNames | undefined }): MiddlewareHandler {
  return async (c, next) => {
    if (!isAudited(c.req.method, c.req.path)) return next();
    const started = Date.now();
    const who = await whoFrom(c, deps.devices);
    const sent = sentHeaders(c);
    const requestId = `req_${randomHex(6)}`;
    const children: AuditChild[] = [];
    const scope: Scope = { requestId, children, actor: () => actorOf(c, who, deps.auth, deps.tokens) };
    try {
      await scopes.run(scope, () => next());
    } finally {
      scope.closed = true;
      const status = c.res.status;
      const outcome: AuditOutcome = status < 400 ? 'ok' : status === 401 || status === 403 || status === 429 ? 'refused' : 'failed';
      const error = status >= 400 ? await errorOf(c.res) : undefined;
      const body = outcome === 'refused' ? undefined : scope.sent;
      audit.recordFrom({
        category: 'request',
        action: 'request',
        outcome,
        actor: scope.actor(),
        requestId,
        summary: requestSummary(c.req.method, c.req.path, children, outcome, error),
        request: { method: c.req.method, path: c.req.path, status, ms: Date.now() - started, ...sent, ...(body !== undefined ? { body } : {}), ...(error ? { error } : {}) },
        changes: children,
        targets: idsIn(c.req.path),
      });
    }
  };
}
