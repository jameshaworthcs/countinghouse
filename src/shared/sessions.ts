// Claude sessions (src/server/sessions.ts; the Claude sessions page): every time the app runs
// Claude, what started it, what it was told, everything it did and what came of it. Agents with
// your tokens run outside the app: only their requests to it are seen.

import type { AuditActor, AuditEntry } from './audit';

/** What a session was for: an agent job, reading an upload, reading a stored document again, a receipt, a question asked (of your money, or, with `companyId`, of a company's books). */
export type SessionKind = 'job' | 'reading' | 'reread' | 'receipt' | 'ask';
export type SessionStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
/** Open provider slug id (e.g. "inference", "claude-cli", "claude-api", "antigravity"). */
export type SessionEngine = string;

/** The reading a session made of a document: the first, or the check by a second model. */
export type ReadingRole = 'first' | 'second';

export interface SessionUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/** A session the app recorded as it ran (since transcripts were kept). */
export interface SessionRecord {
  /** ses_<time><random> */
  id: string;
  kind: SessionKind;
  title: string;
  /** The agent job's kind (research-instrument, label-imports…). */
  jobKind?: string;
  role?: ReadingRole;
  /** What it belongs to: the job, the import (a reading or a reading again), or the receipt. */
  jobId?: string;
  importId?: string;
  receiptId?: string;
  transactionId?: string;
  /** A question asked (Ask, or about a company): its conversation and turn. */
  conversationId?: string;
  turnId?: string;
  /** A question about a company (company-ask.ts), not about your money: its conversations and transcripts are kept apart, under the company. */
  companyId?: string;
  engine: SessionEngine;
  /** Who started it (as the audit log names them) and why. */
  startedBy: { actor: AuditActor; reason: string };
  /** The model asked for ("sonnet"), and the one that answered (claude-sonnet-5-5). */
  model: string;
  modelUsed?: string;
  /** The CLI/ACP agent version reported at handshake (e.g. agy ACP agentInfo.version). */
  agentVersion?: string;
  effort?: string;
  /** The local model service: whether it thought before answering. */
  thinking?: boolean;
  /** The local model service's provenance of the answer, whole (its README §4). */
  inference?: Record<string, unknown>;
  promptVersion?: string;
  tools: string[];
  /** A job's privacy class: web tools with public inputs, or your data with no web. */
  privacy?: 'public' | 'personal';
  status: SessionStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  costUsd?: number;
  turns?: number;
  usage?: SessionUsage;
  error?: string;
  /** The audit row of the request that started it (req_…), when a request did. */
  requestId?: string;
  /** Claude stood in for this session: the local model's session it took over from, and why. */
  fallbackOf?: string;
  fallbackReason?: string;
  /** The state of data/ it ran against: the git commit, changes not yet committed, the format. */
  data?: { commit?: string; uncommitted?: number; format?: number };
  /** Who stopped it, when it was stopped (Stop on its page, or its job cancelled). */
  stoppedBy?: { actor: AuditActor; at: string };
  /** The files it was given to read (a job's scratch directory), kept gzipped beside the transcript. */
  inputs?: SessionInputs;
  transcript: TranscriptInfo;
}

export interface SessionInputs {
  /** The directory, relative to the work area. */
  dir: string;
  files: { name: string; bytes: number; storedBytes: number }[];
  /** Files left out: over the cap for one session's inputs. */
  skipped?: { name: string; bytes: number }[];
  removed?: { at: string; why: 'expired' | 'over-total' };
}

export interface TranscriptInfo {
  /** Where it is kept, relative to the work area (beside its job, import or receipt). */
  path: string;
  /** Events written so far. */
  events: number;
  bytes: number;
  /** It reached the size cap: later events were left out (the final result is always kept). */
  truncated?: boolean;
  /** It was deleted: past the retention period, or to keep transcripts under their total cap. */
  removed?: { at: string; why: 'expired' | 'over-total' };
  /** The SHA-256 of the whole file when the session ended, also in its audit row (the log is hash-chained, the file is not). */
  sha256?: string;
}

/** One row of the list: a recorded session, one from before transcripts were kept, or a token's activity. */
export interface SessionSummary {
  id: string;
  /** "recorded": with a transcript. "earlier": from what jobs, imports and receipts recorded, before transcripts. "token": an agent outside the app, by its requests. */
  source: 'recorded' | 'earlier' | 'token';
  kind: SessionKind | 'token';
  title: string;
  jobKind?: string;
  role?: ReadingRole;
  jobId?: string;
  importId?: string;
  receiptId?: string;
  /** Ask's conversation: absent for a question about a company, whose own is under the company. */
  conversationId?: string;
  companyId?: string;
  tokenId?: string;
  /** A token's activity: the agent's own session id (a Claude Code session), when it sent one. */
  agentSession?: string;
  engine?: SessionEngine;
  /** Who started it, in a few words, and why. */
  startedBy: string;
  reason?: string;
  model?: string;
  promptVersion?: string;
  status: SessionStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  costUsd?: number;
  fallbackOf?: string;
  /** A token's activity: how many requests, and how many changed something or were refused. */
  requests?: { total: number; changes: number; refused: number };
  transcript: 'kept' | 'truncated' | 'removed' | 'none';
}

/** Something a session produced, and where it lives in the app. */
export interface SessionOutput {
  /** e.g. research, assumption, insight, instrument, proposal, note, import name, extraction, draft. */
  type: string;
  id?: string;
  label: string;
  /** A path in the app (/assumptions#research, /import/imp_…), when it has a page. */
  href?: string;
  /** Further words: "kept", "not kept: the other reading", "applied", "dismissed". */
  note?: string;
}

/** One request a token made (the token's use log). */
export interface TokenRequest {
  at: string;
  method: string;
  path: string;
  /** Its query string ("?q=…"), identifiers masked. */
  query?: string;
  status: number;
  /** The answer's size. */
  bytes?: number;
  from: string;
}

/**
 * The header an agent outside the app sends to say which of its sessions made a request (`npm run
 * api` sends a Claude Code session's CLAUDE_CODE_SESSION_ID): its requests are grouped by it.
 */
export const AGENT_SESSION_HEADER = 'x-agent-session';
export const isAgentSessionId = (s: string | undefined): s is string => typeof s === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(s);

export interface SessionDetail {
  session: SessionSummary;
  /** The full record of a session the app recorded. */
  record?: SessionRecord;
  /** What the record of an earlier session says (a job's, import's or receipt's own fields). */
  recorded?: Record<string, unknown>;
  /** Why there is no transcript, in plain words, when there is none. */
  noTranscript?: string;
  /** Other sessions of the same job, import or receipt. */
  related: SessionSummary[];
  produced: SessionOutput[];
  /** Its rows in the audit log, and its job's, import's or token's. */
  audit: AuditEntry[];
  /** A token's requests in this stretch of activity. */
  requests?: TokenRequest[];
}

export interface SessionListResponse {
  sessions: SessionSummary[];
  /** How transcripts are kept. */
  retention: { days: number; maxBytesPerSession: number; maxBytesTotal: number; bytes: number; dir: string };
}

export interface TranscriptResponse {
  /** Events from `from` on, in order: the prompt the app sent, then the stream as the engine gave it. */
  events: unknown[];
  from: number;
  /** Events in the transcript so far. */
  total: number;
}

/** One row of the totals: a task on an engine in a month. */
export interface SessionTotalsRow {
  month: string;
  /** What the work was: "Questions (Ask)", "Reading documents", a job's kind… */
  task: string;
  engine: SessionEngine;
  sessions: number;
  failed: number;
  cancelled: number;
  inputTokens: number;
  outputTokens: number;
  /** What Claude reported, at API prices: what it would cost on the API (the CLI runs on your plan). */
  costUsd: number;
  /** Time the local model spent reading prompts and writing answers. */
  gpuMs: number;
}

export interface SessionTotalsResponse {
  rows: SessionTotalsRow[];
  /** Sessions before the app kept their records have no tokens or GPU time: only cost, where known. */
  since: string;
}

export interface SessionSearchHit {
  id: string;
  /** Where it matched, with some text either side (identifiers already masked in the transcript). */
  snippet: string;
  /** Events that matched. */
  events: number;
}

export interface SessionSearchResponse {
  hits: SessionSearchHit[];
  /** Transcripts read, and whether the search stopped early (its time or size budget). */
  searched: number;
  partial: boolean;
}

/** How long a gap in a token's requests ends one stretch of activity and starts the next. */
export const TOKEN_ACTIVITY_GAP_MS = 30 * 60_000;
