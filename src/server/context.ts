// Everything a request handler might need.

import type { Context } from 'hono';
import { z } from 'zod';
import type { JobRunner } from './agents/jobs';
import type { Analytics } from './analytics';
import type { AuditLog, DeviceNames } from './audit';
import type { Auth } from './auth';
import { BodyTooLargeError } from './bodylimit';
import type { Config } from './config';
import type { GitCommitter } from './git';
import type { InboxWatcher } from './ingest/inbox';
import type { ImportService } from './ingest/service';
import type { OidcClient } from './oidc';
import type { ProposalService } from './proposals';
import type { AskService } from './ask';
import type { CompanyAskService } from './company-ask';
import type { MarketDataService } from './feeds/market-data';
import type { LiveFeedService } from './feeds/service';
import type { ModelRuntime } from './models/runtime';
import type { SessionLog } from './sessions';
import { StoreError, type Store } from './store';
import type { AgentTokens } from './tokens';
import type { DemoLogin } from './codespace';

/** What routes need from the agent job runner (src/server/agents/jobs.ts). */
export interface JobQueue {
  enqueue(input: { kind: string; params?: Record<string, unknown>; trigger: 'owner' | 'agent' | 'post-import' | 'schedule' | 'stale' }): unknown;
}

/** The agent token a request was made with (security.ts authGate), if it was not the owner's session. */
export function agentTokenOf(c: Context): string | undefined {
  return (c.get('agentToken' as never) as string | undefined) ?? undefined;
}

export interface AppContext {
  config: Config;
  store: Store;
  analytics: Analytics;
  imports: ImportService;
  /** Fixes agents propose, waiting for the owner (proposals.ts). */
  proposals: ProposalService;
  git: GitCommitter;
  auth: Auth;
  /** Sign-in through an OIDC provider, when configured (it then replaces the password). */
  oidc?: OidcClient | undefined;
  inbox?: InboxWatcher | undefined;
  jobs?: JobQueue | undefined;
  runner?: JobRunner | undefined;
  /** Agent access tokens (tokens.ts). */
  tokens: AgentTokens;
  /** Who did what (audit.ts; Settings → Audit log). */
  audit: AuditLog;
  /** Every model session the app runs, with its transcript (sessions.ts). */
  sessions: SessionLog;
  /** Unified model provider registry and runtime (models/runtime.ts). */
  models: ModelRuntime;
  /** Ask's conversations (ask.ts). */
  ask?: AskService | undefined;
  /** Questions about a company, kept apart from Ask (company-ask.ts). */
  companyAsk?: CompanyAskService | undefined;
  /** Optional live readings from a provider's API (feeds/); off unless its key is set. */
  feeds: LiveFeedService;
  /** Public daily exchange rates and fund prices (feeds/market-data.ts); off unless turned on in Settings. */
  marketData: MarketDataService;
  /** Names the tailnet device behind an address, when on. */
  devices?: DeviceNames | undefined;
  /** The hosted demo, open to anyone and read-only (publicdemo.ts). */
  publicDemo: boolean;
  /** The demo's throwaway login in a codespace (codespace.ts), shown on the sign-in form. */
  demoLogin?: DemoLogin | undefined;
  version: string;
}

/** `words`: what is wrong in plain English, for a route whose answer the owner reads in a form; else each field's path and the schema's own message. */
export async function readJson<T>(c: Context, schema: z.ZodType<T>, words?: (issues: readonly z.core.$ZodIssue[]) => string): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    throw new StoreError('Request body must be JSON', 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new StoreError(words ? words(parsed.error.issues) : parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), 400);
  }
  return parsed.data;
}

/** One sentence for each field that is wrong, whatever is wrong with it, by the first part of its path; `other` for the rest. */
export const byField =
  (fields: Readonly<Record<string, string>>, other: string) =>
  (issues: readonly z.core.$ZodIssue[]): string =>
    [...new Set(issues.map((i) => fields[String(i.path[0])] ?? other))].join(' ');

/** Whether what is served is demo data: never committed to git, in a folder named for it. */
export const isDemo = (ctx: Pick<AppContext, 'config' | 'git'>): boolean => !ctx.git.enabled && /demo/.test(ctx.config.dataDir);

export function queryDate(value: string | undefined): string | undefined {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

/**
 * One CSV cell: quoted when needed, with spreadsheet formula injection neutralised. Only text that is
 * a plain number from end to end keeps a leading sign ("-12.34"); "-2+3+cmd|…" starts like one and is
 * a formula. A line break or a tab before one is skipped by some spreadsheets, and the full-width signs
 * (＝ ＋ － ＠) are read as the plain ones by others.
 */
export function csvCell(v: string | number | null | undefined): string {
  const s = v === undefined || v === null ? '' : String(v);
  const safe = typeof v !== 'number' && /^[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/.test(s) && !/^-?\d+(?:\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
