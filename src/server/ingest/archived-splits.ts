// Stock splits that a Trading 212 export kept with its import shows and your records do not
// (docs/FORMULAS.md §24, "Splits"). Imports from before `csv-3` left those rows out, as they move no money,
// so nothing says that the units held had changed. They are read here from the documents themselves, on this
// machine, and written nowhere: adding them is yours, by reading the document again (docs/INGESTION.md).

import { readFileSync } from 'node:fs';
import type { Transaction } from '../../shared/schema';
import { splitPart, tradeOf } from '../../shared/trades';
import { complement, mergeIntervals, type Interval } from '../analytics/coverage';
import type { ImportSummary, Store } from '../store';
import { findProfile, parseWithProfile, readCsvRows } from './csv';
import { decodeText } from './detect';

/** Half of a split, as its document gives it: a row like those recorded, on an account of yours. */
export interface ArchivedSplit {
  row: Transaction;
  importId: string;
  fileName: string;
}

export interface ArchivedSplits {
  /** In a document, and not recorded. */
  missing: ArchivedSplit[];
  /** Trading 212 exports read before splits were kept, whose file is not there to look in, and whose days no other shows. */
  unseen: { accountId: string; fileName: string }[];
}

interface FoundRow {
  date: string;
  /** Absent when the file names none: its account's. */
  currency?: string | undefined;
  description: string;
  type: string;
  raw: Record<string, string>;
}

/** A document's split rows by its id, which is of its contents: read once. */
const read = new Map<string, FoundRow[]>();
const SPLIT_ROW = /stock split\s+(?:open|close)/i;
/** The reader that first kept them. */
const KEPT_SINCE = 3;
const readBefore = (version: string | undefined) => Number(/csv-(\d+)$/.exec(version ?? '')?.[1] ?? 0) < KEPT_SINCE;

/** The split rows of an import's file; null when it cannot be looked in. */
function splitRowsIn(store: Store, i: ImportSummary): FoundRow[] | null {
  const had = read.get(i.documentId);
  if (had) return had;
  if (!i.documentPath || /\.xlsx?$/i.test(i.documentPath)) return null;
  let text: string;
  try {
    text = decodeText(readFileSync(store.abs(i.documentPath)));
  } catch {
    return null;
  }
  let found: FoundRow[] = [];
  if (SPLIT_ROW.test(text)) {
    const { rows } = readCsvRows(text);
    const match = findProfile(rows, store.csvProfiles);
    if (!match) return null;
    found = parseWithProfile(rows, match).extraction.accounts.flatMap((a) => a.transactions.flatMap((t) => (t.raw && splitPart(t.raw) ? [{ date: t.date, currency: t.currency ?? a.currency ?? undefined, description: t.description, type: t.type ?? '', raw: t.raw }] : [])));
  }
  read.set(i.documentId, found);
  return found;
}

/** What tells one half of one split from another, whichever document it is in. */
function signature(row: Transaction): string {
  const t = tradeOf(row);
  return [row.accountId, row.date, splitPart(row.raw), t?.isin ?? t?.symbol ?? '', t?.units ?? ''].join('|');
}

/** The split rows of these accounts' documents that are not among their recorded ones. */
export function archivedSplits(store: Store, accountIds: readonly string[]): ArchivedSplits {
  const ours = new Set(accountIds);
  const unseen: (ArchivedSplits['unseen'][number] & { from: string; to: string })[] = [];
  /** The days of each account that documents read here, or read since splits were kept, show. */
  const looked = new Map<string, Interval[]>();
  /** By signature: as many as the document with the most of them has. Two exports of overlapping days have the same rows. */
  const shown = new Map<string, ArchivedSplit[]>();
  for (const i of store.imports) {
    if (i.engine !== 'csv') continue;
    const went = [...new Set([...i.sections.map((s) => s.accountId), ...(i.result?.accountIds ?? [])])].flatMap((id) => store.account(id) ?? []);
    if (!went.some((a) => ours.has(a.id))) continue;
    const rows = splitRowsIn(store, i);
    if (!rows) {
      if (/^trading-212/.test(i.detail ?? '') && readBefore(i.engineVersion)) for (const s of i.sections) if (ours.has(s.accountId)) unseen.push({ accountId: s.accountId, fileName: i.fileName, from: s.from, to: s.to });
      if (!readBefore(i.engineVersion)) for (const s of i.sections) (looked.get(s.accountId) ?? looked.set(s.accountId, []).get(s.accountId)!).push({ from: s.from, to: s.to });
      continue;
    }
    for (const s of i.sections) (looked.get(s.accountId) ?? looked.set(s.accountId, []).get(s.accountId)!).push({ from: s.from, to: s.to });
    const here = new Map<string, ArchivedSplit[]>();
    for (const [n, r] of rows.entries()) {
      // An export of several currencies went to an account for each.
      const account = went.length === 1 ? went[0]! : went.find((a) => a.currency === r.currency);
      if (!account || !ours.has(account.id)) continue;
      const row: Transaction = { id: `archived:${i.id}:${n}`, accountId: account.id, date: r.date, amount: 0, currency: r.currency ?? account.currency, description: r.description, type: r.type, category: 'trade', raw: r.raw, source: { importId: i.id, documentId: i.documentId } };
      const key = signature(row);
      (here.get(key) ?? here.set(key, []).get(key)!).push({ row, importId: i.id, fileName: i.fileName });
    }
    for (const [key, list] of here) if (list.length > (shown.get(key)?.length ?? 0)) shown.set(key, list);
  }
  const recorded = new Map<string, number>();
  for (const id of ours) for (const t of store.transactions(id)) if (splitPart(t.raw)) recorded.set(signature(t), (recorded.get(signature(t)) ?? 0) + 1);
  return { missing: [...shown].flatMap(([key, list]) => list.slice(recorded.get(key) ?? 0)), unseen: unseen.filter((u) => complement(mergeIntervals(looked.get(u.accountId) ?? []), u.from, u.to).length > 0).map(({ accountId, fileName }) => ({ accountId, fileName })) };
}
