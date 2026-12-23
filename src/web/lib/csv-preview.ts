// How a CSV's first rows would be read with the columns chosen so far, worked out in the page as they
// are changed. It follows the reader (src/server/ingest/csv.ts, `parseWithProfile`) for what the
// form can set: the dates, the signs, money in and out, and several description columns joined.
// Applying the columns reads the whole file on the server, which has the last word.

import { parseFlexibleDate, type ISODate } from '../../shared/dates';
import { parseAmount, roundMoney } from '../../shared/money';
import type { CsvProfile } from '../../shared/schema';

export interface PreviewRow {
  date: ISODate | null;
  description: string;
  amount: number | null;
  balance: number | null;
  currency: string;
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

export function previewRows(headers: readonly string[], rows: readonly (readonly string[])[], profile: Pick<CsvProfile, 'columns' | 'dateOrder' | 'amountSign'>): PreviewRow[] {
  const index = new Map<string, number>();
  headers.forEach((h, i) => {
    if (!index.has(norm(h))) index.set(norm(h), i);
  });
  const { columns } = profile;
  return rows.map((row) => {
    const cell = (name: string | undefined) => (name === undefined ? undefined : row[index.get(norm(name)) ?? -1]);
    const date = parseFlexibleDate(cell(columns.date), profile.dateOrder);
    let amount: number | null = null;
    if (columns.amount) {
      amount = parseAmount(cell(columns.amount));
      if (amount !== null && profile.amountSign === 'inverted') amount = -amount;
    } else {
      const out = parseAmount(cell(columns.debit));
      const back = parseAmount(cell(columns.credit));
      if (out !== null || back !== null) amount = roundMoney(Math.abs(back ?? 0) - Math.abs(out ?? 0));
    }
    const category = cell(columns.category);
    const currency = (cell(columns.currency) || 'GBP').toUpperCase();
    const problem = !date ? 'no date to read' : amount === null ? 'no amount to read' : undefined;
    return { date, description: joined(columns.description.map(cell)), amount, balance: parseAmount(cell(columns.balance)), currency: /^[A-Z]{3}$/.test(currency) ? currency : 'GBP', ...(category ? { category } : {}), ...(problem ? { problem } : {}) };
  });
}

/** What is still to choose before the columns can be used, in words; nothing when they can. */
export function missingColumns(columns: CsvProfile['columns']): string[] {
  return [columns.date ? '' : 'a date', columns.description.length ? '' : 'a description', columns.amount || columns.debit || columns.credit ? '' : 'an amount'].filter(Boolean);
}
