// The hosted demo (FINANCE_PUBLIC_DEMO=1): invented data on the public internet, with no sign-in and
// nothing a visitor can change (docs/HOSTED_DEMO.md).
//
// It skips the sign-in gate, so it is refused over anything but untracked demo data, and with any
// login, model provider or feed key set: it can never apply to real data, and holds no secret to leak.

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { Context, MiddlewareHandler } from 'hono';
import type { SystemResponse } from '../shared/api';

export function publicDemoRequested(env: NodeJS.ProcessEnv): boolean {
  return env.FINANCE_PUBLIC_DEMO === '1';
}

/** Settings a public server must not hold: whole families, so a setting added to one is covered too. */
const REFUSED_SETTINGS: { what: string; names: RegExp }[] = [
  { what: 'a login', names: /^FINANCE_(USERNAME|PASSWORD_HASH|SESSION_SECRET|OIDC_\w+|DEMO_CODESPACE)$/ },
  { what: 'a model provider', names: /^(ANTHROPIC_\w+|CLAUDE_CODE_OAUTH_TOKEN|INFERENCE_\w+|OPENAI_\w+|GEMINI_\w+|OPENROUTER_\w+|FINANCE_PROVIDERS_FILE|FINANCE_AGY_\w+|FINANCE_CLAUDE_BIN)$/ },
  { what: 'a live feed', names: /^FINANCE_T212_\w+$/ },
];

/**
 * Whether a folder is in a git repository that does not ignore it. Git not answering (not installed, or a
 * repository owned by someone else) counts as yes: elsewhere that reads as untracked, which is no answer here.
 */
export function mayBeTracked(dataDir: string): boolean {
  let dir = realpathSync(dataDir);
  const real = dir;
  while (!existsSync(path.join(dir, '.git'))) {
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
  try {
    execFileSync('git', ['check-ignore', '-q', real], { cwd: dir, stdio: 'ignore' });
    return false;
  } catch {
    return true;
  }
}

/** Why the public demo may not start here, or null when it may. Names settings, never their values. */
export function publicDemoRefusal(opts: { dataDir: string; env: NodeJS.ProcessEnv }): string | null {
  // A directory not made yet can't be told apart from real data: git would only see it once it exists.
  if (!existsSync(path.join(opts.dataDir, 'meta.json'))) return `FINANCE_PUBLIC_DEMO needs the demo data generated first (npm run demo:reset), and ${opts.dataDir} has none.`;
  if (mayBeTracked(opts.dataDir)) return `FINANCE_PUBLIC_DEMO is for the demo data only, and ${opts.dataDir} is tracked in git, or in a repository git can't check.`;
  // By its real name too: a link called demo to somewhere else is not the demo.
  if (![opts.dataDir, realpathSync(opts.dataDir)].every((d) => /demo/.test(path.basename(d)))) return `FINANCE_PUBLIC_DEMO is for the demo data only, and ${opts.dataDir} is not a demo directory.`;
  for (const { what, names } of REFUSED_SETTINGS) {
    const set = Object.keys(opts.env).filter((k) => opts.env[k] && names.test(k)).sort();
    if (set.length) return `FINANCE_PUBLIC_DEMO is open to anyone, so it runs without ${what}: unset ${set.join(', ')}.`;
  }
  return null;
}

/** Parts of the API about running a server of your own, not about the household: as if they were not there. */
const HIDDEN = ['/api/audit', '/api/sessions', '/api/tokens', '/api/git', '/api/auth/oidc'];

const isHidden = (pathname: string) => HIDDEN.some((p) => pathname === p || pathname.startsWith(`${p}/`));

/**
 * Reads pass; everything else is refused, the routes that only preview or check something too. A rule
 * with no exceptions needs no thought when a route is added. Before the audit log, so nothing is written.
 */
export function publicDemoGuard(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'This demo is read-only, so nothing was changed. Run Counting House yourself to try this.', code: 'demo_read_only' }, 403);
    if (isHidden(c.req.path)) return c.json({ error: 'Not part of the demo.', code: 'demo_hidden' }, 404);
    // Nothing changes here, so there is no stream to hold open: 204 tells a browser's EventSource to stop asking.
    if (c.req.path === '/api/events') return c.body(null, 204);
    return next();
  };
}

/** The owner chose to let search engines list the demo. */
export const PUBLIC_DEMO_ROBOTS = 'User-agent: *\nAllow: /\n';

/** Every visitor gets the same answers, so they may be kept for a minute; a refusal, an error and the health check never are. */
export function publicDemoCaching(c: Context): string {
  return c.res.status === 200 && c.req.path !== '/api/health' ? 'public, max-age=60' : 'no-store';
}

/**
 * GET /api/system for the public: these fields and no others. Written out rather than taken from the
 * full answer, so a field added there (it names folders, git remotes and model servers) stays out of here.
 */
export function publicDemoSystem(s: Pick<SystemResponse, 'version' | 'formatVersion' | 'counts'>): SystemResponse {
  return {
    version: s.version,
    dataDir: '',
    inboxDir: '',
    workDir: '',
    formatVersion: s.formatVersion,
    engines: [],
    providers: [],
    selectedEngine: null,
    git: { enabled: false, dirty: 0 },
    inbox: { dir: '' },
    auth: { configured: false, method: null, provider: null, user: null },
    counts: { accounts: s.counts.accounts, transactions: s.counts.transactions, balances: s.counts.balances, imports: s.counts.imports, figures: s.counts.figures },
  };
}
