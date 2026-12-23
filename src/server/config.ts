// Runtime configuration from environment variables (and ./.env when present).

import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { t212ConfigFromEnv, type T212Config } from './feeds/trading212';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Ports. The live service (finance.service) sets PORT=4750 in its own .env; everything run from a
 * development checkout defaults elsewhere so it can never clash with it: the dev API on 4760 (Vite
 * on 4761), the demo on 4770.
 */
export const DEV_PORT = 4760;

export interface Config {
  host: string;
  port: number;
  production: boolean;
  projectRoot: string;
  dataDir: string;
  inboxDir: string;
  /** Pending uploads and drafts; never committed. */
  workDir: string;
  webDist: string;
  allowedHosts: string[];
  anthropicApiKey?: string;
  /**
   * The local model service on this machine (INFERENCE_BASE_URL, INFERENCE_API_KEY): documents
   * sent to it never leave the owner's machines. Unset, tasks set to it wait (src/shared/tasks.ts).
   */
  inference?: { baseUrl: string; apiKey: string; waitUpToMs?: number };
  /**
   * Optional: Trading 212's API (FINANCE_T212_API_KEY, FINANCE_T212_API_SECRET), for live readings of
   * an Invest or Stocks ISA account's value and holdings (src/server/feeds/). Unset, the feed is off.
   */
  trading212?: T212Config;
  /** Optional explicit path to the Antigravity (`agy`) CLI binary (`FINANCE_AGY_BIN`). */
  agyBin?: string;
  /** Isolated profile directory for Counting House's Antigravity ACP sessions (`FINANCE_AGY_PROFILE_DIR`). */
  agyProfileDir: string;
  /** Optional path to declarative external/local model providers JSON (`FINANCE_PROVIDERS_FILE`). */
  providersFile?: string;
  /** Watch the inbox folder and the data directory for changes. */
  watch: boolean;
  /** Branch that data auto-commits must land on; commits are held (and reported) on any other. */
  dataBranch: string;
  /** Allow creating a fresh data directory in production (otherwise a missing one is an error). */
  initData: boolean;
  /** Name the tailnet device behind each address in the audit log (`tailscale whois`, local only). */
  auditDevices: boolean;
}

let envLoaded = false;

export function loadDotEnv(root = PROJECT_ROOT): void {
  if (envLoaded) return;
  envLoaded = true;
  const file = path.join(root, '.env');
  if (existsSync(file)) {
    try {
      process.loadEnvFile(file);
    } catch (err) {
      console.warn(`Could not read ${file}: ${(err as Error).message}`);
    }
  }
}

const LOOPBACK = new Set(['localhost', '::1', '[::1]']);
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const LOOPBACK_IPV4 = new RegExp(`^127(?:\\.${OCTET}){3}$`);

/** An address in 127.0.0.0/8, whole: "127.evil.example" is a name anyone can point here. */
export const isLoopbackIpv4 = (host: string): boolean => LOOPBACK_IPV4.test(host);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host) || isLoopbackIpv4(host);
}

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Where the data, its work area and its inbox are. In production FINANCE_DATA_DIR must be set: a
 * default would put real data in the code checkout. Data in the code checkout (the demo data,
 * gitignored) keeps its work area and inbox there too; data anywhere else is a data repository's
 * `data/` (`npm run init-data`), and its work area (`.work/<name>`) and inbox sit beside it.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, root = PROJECT_ROOT): Config {
  const abs = (p: string) => (path.isAbsolute(p) ? p : path.resolve(root, p));
  const production = env.NODE_ENV === 'production';
  if (production && !env.FINANCE_DATA_DIR) {
    throw new Error('FINANCE_DATA_DIR must be set in production: the data directory of your data repository (make one with `npm run init-data -- <dir>`).');
  }
  const dataDir = abs(env.FINANCE_DATA_DIR || 'data');
  const dataName = path.basename(dataDir);
  const inCode = inside(dataDir, root);
  const dataRepo = inCode ? root : path.dirname(dataDir);
  const host = env.HOST || '127.0.0.1';
  const config: Config = {
    host,
    port: Number(env.PORT || DEV_PORT),
    production,
    projectRoot: root,
    dataDir,
    inboxDir: abs(env.FINANCE_INBOX_DIR || (!inCode ? path.join(dataRepo, 'inbox') : dataName === 'data' ? 'inbox' : path.join('.work', `inbox-${dataName}`))),
    workDir: abs(env.FINANCE_WORK_DIR || path.join(dataRepo, '.work', dataName)),
    webDist: path.join(root, 'dist', 'web'),
    allowedHosts: (env.FINANCE_ALLOWED_HOSTS || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    watch: env.FINANCE_WATCH !== '0',
    dataBranch: env.FINANCE_DATA_BRANCH || 'main',
    initData: env.FINANCE_INIT_DATA === '1',
    auditDevices: env.FINANCE_AUDIT_DEVICES ? env.FINANCE_AUDIT_DEVICES === '1' : env.NODE_ENV === 'production',
    agyProfileDir: env.FINANCE_AGY_PROFILE_DIR
      ? abs(env.FINANCE_AGY_PROFILE_DIR)
      : env.VITEST === 'true'
        ? path.join(abs(env.FINANCE_WORK_DIR || path.join(dataRepo, '.work', dataName)), 'agy-profile')
        : path.join(os.homedir(), '.local/state/finance/agy'),
  };
  if (env.FINANCE_AGY_BIN) config.agyBin = env.FINANCE_AGY_BIN;
  if (env.FINANCE_PROVIDERS_FILE) config.providersFile = abs(env.FINANCE_PROVIDERS_FILE);
  if (env.ANTHROPIC_API_KEY) config.anthropicApiKey = env.ANTHROPIC_API_KEY;
  if (env.INFERENCE_BASE_URL && env.INFERENCE_API_KEY) {
    // INFERENCE_WAIT_MINUTES: how long work waits while the service cannot take it (default 12 hours).
    const wait = Number(env.INFERENCE_WAIT_MINUTES);
    config.inference = { baseUrl: env.INFERENCE_BASE_URL.replace(/\/+$/, ''), apiKey: env.INFERENCE_API_KEY, ...(wait > 0 ? { waitUpToMs: wait * 60_000 } : {}) };
  }
  const t212 = t212ConfigFromEnv(env);
  if (t212) config.trading212 = t212;
  return config;
}
