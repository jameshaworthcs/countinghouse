// How a CSV's first rows would be read with the columns chosen so far, worked out in the page as they
// are changed. It follows the reader (src/server/ingest/csv.ts, `parseWithProfile`) for what the
// form can set: the dates, the signs, money in and out, and several description columns joined.
// Applying the columns reads the whole file on the server, which has the last word.

import { detectDateOrder, parseFlexibleDate, type ISODate } from '../../shared/dates';
import { currenciesStated, parseAmount, roundMoney } from '../../shared/money';
import type { CsvProfile } from '../../shared/schema';

export interface PreviewRow {
  date: ISODate | null;
  description: string;
  amount: number | null;
  balance: number | null;
  /** Null when neither the row nor the file says one: it is then its account's. */
  currency: string | null;
  category?: string;
  /** Why the reader would leave it out. */
  problem?: string;
}

const norm = (h: string) => h.replace(/\s+/g, ' ').replace(/:$/, '').trim().toLowerCase();

/** Description columns in one line, as the reader joins them: a part another holds is said once, the longer way. */
function joined(values: (string | undefined)[]): string {
  const parts: string[] = [];
  for (const v of values) {
    const text = v?.trim();
    if (!text || parts.some((p) => p.toLowerCase().includes(text.toLowerCase()))) continue;
    const within = parts.findIndex((p) => text.toLowerCase().includes(p.toLowerCase()));
    if (within >= 0) parts[within] = text;
    else parts.push(text);
  }
  return parts.join(' · ');
}

type Row = readonly string[];

/** A row's cell by its column's name, as the reader finds it. */
function cells(headers: readonly string[]): (row: Row, name: string | undefined) => string | undefined {
  const index = new Map<string, number>();
  headers.forEach((h, i) => {
    if (!index.has(norm(h))) index.set(norm(h), i);
  });
  return (row, name) => (name === undefined ? undefined : row[index.get(norm(name)) ?? -1]);
}

/**
 * Day or month first, for "Work it out": one answer for the whole file, as the reader has it, never row
 * by row. `unsure`: these rows could be read either way, so a later one in the file may say otherwise.
 */
export function previewDateOrder(headers: readonly string[], rows: readonly Row[], profile: Pick<CsvProfile, 'columns' | 'dateOrder'>): { order: CsvProfile['dateOrder']; unsure: boolean } {
  if (profile.dateOrder !== 'auto') return { order: profile.dateOrder, unsure: false };
  const at = cells(headers);
  const { order, ambiguous } = detectDateOrder(rows.flatMap((r) => [at(r, profile.columns.date), at(r, profile.columns.transactionDate)]));
  return { order, unsure: ambiguous };
}

export function previewRows(headers: readonly string[], rows: readonly Row[], profile: Pick<CsvProfile, 'columns' | 'dateOrder' | 'amountSign' | 'negativeWhen' | 'positiveWhen'>): PreviewRow[] {
  const at = cells(headers);
  const { columns } = profile;
  const { order } = previewDateOrder(headers, rows, profile);
  const money = [columns.amount, columns.debit, columns.credit, columns.balance].filter((c) => c !== undefined);
  const stated = currenciesStated(rows.map((row) => ({ column: at(row, columns.currency), amounts: money.map((c) => at(row, c)) })), money);
  const named = [...new Set(stated.flatMap((c) => c ?? []))];
  const other = named.length === 1 ? named[0]! : named.length ? 'GBP' : null;
  return rows.map((row, i) => {
    const cell = (name: string | undefined) => at(row, name);
    const date = parseFlexibleDate(cell(columns.date), order);
    let amount: number | null = null;
    if (columns.amount) {
      amount = parseAmount(cell(columns.amount));
      if (amount !== null && profile.amountSign === 'inverted') amount = -amount;
    } else {
      const out = parseAmount(cell(columns.debit));
      const back = parseAmount(cell(columns.credit));
      if (out !== null || back !== null) amount = roundMoney(Math.abs(back ?? 0) - Math.abs(out ?? 0));
    }
    for (const [when, sign] of [[profile.negativeWhen, -1], [profile.positiveWhen, 1]] as const) {
      const way = when ? (cell(when.column) ?? '').toLowerCase() : '';
      if (amount !== null && when?.values.some((v) => way.startsWith(v.toLowerCase()))) amount = sign * Math.abs(amount);
    }
    const category = cell(columns.category);
    const problem = !date ? 'no date to read' : amount === null ? 'no amount to read' : undefined;
    return { date, description: joined(columns.description.map(cell)), amount, balance: parseAmount(cell(columns.balance)), currency: stated[i] ?? other, ...(category ? { category } : {}), ...(problem ? { problem } : {}) };
  });
}

/** What is still to choose before the columns can be used, in words; nothing when they can. */
export function missingColumns(columns: CsvProfile['columns']): string[] {
  return [columns.date ? '' : 'a date', columns.description.length ? '' : 'a description', columns.amount || columns.debit || columns.credit ? '' : 'an amount'].filter(Boolean);
}
