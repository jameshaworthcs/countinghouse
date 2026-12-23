// The review page's copy of an import's draft: your changes to it, the server's copy they were made
// on, and what to do when the server's moves on meanwhile (docs/INGESTION.md, "Changes at the same
// time"). Pure: every change is made from the state as it is then, so an answer that comes back
// late never puts back what the page had when it was asked for.

import type { Draft, DraftSection, DraftTransaction, ImportRecord } from '../../shared/schema';

export type ServerCopy = Pick<ImportRecord, 'status' | 'revision' | 'runId' | 'draftRunId' | 'draft'>;

export interface ReviewState {
  draft: Draft | null;
  /** The reading `draft`'s rows are from: the latest, unless you kept your changes over it (empty: from before readings had ids). */
  readingId: string;
  /** The server's copy `draft` was made from, or was last checked against. */
  base: { revision: number; runId: string | undefined; draft: Draft } | null;
  /** How many changes you have made, and how many of them are saved. */
  edits: number;
  saved: number;
  /** The server has another draft, and you have changes to this one: which to keep is yours to say. */
  newer: 'reading' | 'draft' | null;
  /** Sections being checked against the account chosen for them, each by its latest request. */
  checking: Record<string, number>;
  /** Sections whose check against the account chosen could not be made, and why. */
  unchecked: Record<string, string>;
}

export const EMPTY_REVIEW: ReviewState = { draft: null, readingId: '', base: null, edits: 0, saved: 0, newer: null, checking: {}, unchecked: {} };

/** The reading the server's draft has its rows from. */
const readingOf = (rec: ServerCopy) => rec.draftRunId ?? rec.runId ?? '';

export const isDirty = (s: ReviewState) => s.edits !== s.saved;

/** Its account's checks are not in yet for some section, so it is not ready to be saved. */
export const isChecking = (s: ReviewState) => Object.keys(s.checking).length > 0 || Object.keys(s.unchecked).length > 0;

/** As JSON, whatever order the fields are in. */
const text = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const same = (a: unknown, b: unknown) => a === b || text(a) === text(b);

const LINK_FIELDS = ['pendingLink', 'transferMatch', 'transferMatchBy'] as const;
/** What linking or unlinking a row changes on it (src/server/ingest/links.ts). */
const CHANGED_BY_LINKING = [...LINK_FIELDS, 'category', 'categorisedBy', 'ruleId', 'counterpartyAccountId'] as const;
const linkOf = (t: DraftTransaction) => JSON.stringify(LINK_FIELDS.map((f) => t[f] ?? null));

/**
 * A draft with the links (and the categories linking set) of the server's copy, on the rows linked or
 * unlinked since `base`, the copy it was made from: changes not yet saved stay. The server's notes
 * come too, as they say what became of a link.
 */
export function withServerLinks(local: Draft, server: Draft, base: Draft): Draft {
  const was = new Map(base.sections.flatMap((s) => s.transactions.map((t) => [t.key, linkOf(t)] as const)));
  const rows = new Map(server.sections.flatMap((s) => s.transactions.flatMap((t) => (was.has(t.key) && was.get(t.key) !== linkOf(t) ? [[t.key, t] as const] : []))));
  return {
    ...local,
    notes: server.notes,
    sections: local.sections.map((s) => ({
      ...s,
      transactions: s.transactions.map((t) => {
        const there = rows.get(t.key);
        if (!there) return t;
        const next: DraftTransaction = { ...t };
        for (const f of CHANGED_BY_LINKING) delete next[f];
        return Object.assign(next, Object.fromEntries(CHANGED_BY_LINKING.flatMap((f) => (there[f] === undefined ? [] : [[f, there[f]]]))));
      }),
    })),
  };
}

/** The server's copy, in place of this one and any changes to it. Answers still on their way are for the old one. */
export function load(s: ReviewState, rec: ServerCopy): ReviewState {
  if (!rec.draft) return s;
  return { draft: rec.draft, readingId: readingOf(rec), base: { revision: rec.revision ?? 0, runId: rec.runId, draft: rec.draft }, edits: s.edits, saved: s.edits, newer: null, checking: {}, unchecked: {} };
}

/**
 * The server's copy, asked for again every few seconds. With nothing of yours unsaved it is the one
 * shown. With changes, links made meanwhile come in (perhaps from another import's page); a new
 * reading, or a draft changed elsewhere, waits for you to choose.
 */
export function receive(s: ReviewState, rec: ServerCopy): ReviewState {
  if (!rec.draft) return s;
  // Committed (from another tab): what was recorded is what there is to show.
  if (rec.status === 'committed') return load(s, rec);
  const revision = rec.revision ?? 0;
  // An answer asked for before the copy here was saved.
  if (s.base && revision < s.base.revision) return s;
  if (!s.base || !s.draft || !isDirty(s)) return load(s, rec);
  if (revision === s.base.revision) return s;
  if (rec.runId !== s.base.runId) return { ...s, newer: 'reading' };
  // With the links it has now, is the copy these changes were made on the server's?
  if (same(withServerLinks(s.base.draft, rec.draft, s.base.draft), rec.draft)) return { ...keepMine(s, rec), draft: s.readingId === readingOf(rec) ? withServerLinks(s.draft, rec.draft, s.base.draft) : s.draft };
  return { ...s, newer: 'draft' };
}

/** Keep your changes over the server's copy: they are saved over it, not refused as older. */
export function keepMine(s: ReviewState, rec: ServerCopy): ReviewState {
  if (!rec.draft) return s;
  return { ...s, base: { revision: rec.revision ?? 0, runId: rec.runId, draft: rec.draft }, newer: null };
}

/** A change of yours. */
export function edit(s: ReviewState, change: (d: Draft) => Draft): ReviewState {
  if (!s.draft) return s;
  return { ...s, draft: change(s.draft), edits: s.edits + 1 };
}

export function editSection(s: ReviewState, key: string, change: (x: DraftSection) => DraftSection): ReviewState {
  return edit(s, (d) => ({ ...d, sections: d.sections.map((x) => (x.key === key ? change(x) : x)) }));
}

/** What you had when you pressed Save is saved: what you changed while it was is still to save. */
export function savedAs(s: ReviewState, rec: ServerCopy, edits: number): ReviewState {
  if (!rec.draft) return s;
  if (s.edits === edits) return load(s, rec);
  return { ...keepMine(s, rec), readingId: readingOf(rec), saved: edits };
}

/** Refused, but your draft was kept with something marked on it: the server's copy is yours, and comes in as it is. */
export function keptByServer(s: ReviewState, edits: number): ReviewState {
  return { ...s, saved: edits };
}

const without = <T,>(m: Record<string, T>, key: string): Record<string, T> => Object.fromEntries(Object.entries(m).filter(([k]) => k !== key));

/**
 * Another account chosen for a section: shown at once, while the server checks it against that
 * account (`request`). None is asked for when it is left out, and any still on its way is void.
 */
export function choose(s: ReviewState, key: string, target: DraftSection['target'], request?: number): ReviewState {
  const next = editSection(s, key, (x) => ({ ...x, target }));
  return { ...next, checking: request === undefined ? without(s.checking, key) : { ...s.checking, [key]: request }, unchecked: without(s.unchecked, key) };
}

/** The section as it would be in the account chosen, unless another was chosen since. `sent` is what was asked about. */
export function chosen(s: ReviewState, key: string, request: number, sent: DraftSection, answer: DraftSection): ReviewState {
  if (s.checking[key] !== request) return s;
  return { ...editSection(s, key, (now) => mergeSection(now, sent, answer)), checking: without(s.checking, key) };
}

/** The check could not be made: said on the section, which is not saved until it can be. */
export function notChecked(s: ReviewState, key: string, request: number, why: string): ReviewState {
  if (s.checking[key] !== request) return s;
  return { ...s, checking: without(s.checking, key), unchecked: { ...s.unchecked, [key]: why } };
}

/** `now`, with what `answer` changed of `sent`, except the `keys` you have changed since. */
function merge<T extends object>(now: T, sent: T, answer: T, skip: readonly (keyof T)[] = []): T {
  const out = { ...now };
  for (const k of new Set([...Object.keys(sent), ...Object.keys(answer)] as (keyof T)[])) {
    if (skip.includes(k) || same(answer[k], sent[k]) || !same(now[k], sent[k])) continue;
    if (answer[k] === undefined) delete out[k];
    else out[k] = answer[k];
  }
  return out;
}

/** A category is one thing in several fields: changed by you, none of them is the server's. */
const CATEGORY = ['category', 'categorisedBy', 'ruleId', 'counterpartyAccountId'] as const;

/**
 * What the server worked out for a section's account, laid over the section as it is now: only what
 * it changed, and nothing you have changed since you chose the account.
 */
export function mergeSection(now: DraftSection, sent: DraftSection, answer: DraftSection): DraftSection {
  const [was, is] = [new Map(sent.transactions.map((t) => [t.key, t])), new Map(answer.transactions.map((t) => [t.key, t]))];
  return {
    ...merge(now, sent, answer, ['target', 'transactions']),
    transactions: now.transactions.map((t) => {
      const [before, after] = [was.get(t.key), is.get(t.key)];
      if (!before || !after) return t;
      const yours = CATEGORY.some((k) => !same(t[k], before[k]));
      const row: DraftTransaction = merge(t, before, after, yours ? CATEGORY : []);
      // Recorded as a payment of its own, a row adds nothing to the payment it matched.
      return row.include && row.adds?.include ? { ...row, adds: { ...row.adds, include: false } } : row;
    }),
  };
}
