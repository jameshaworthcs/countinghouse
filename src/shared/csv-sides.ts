// A CSV with a column each for money out and money in: which way each amount went. The reader
// (src/server/ingest/csv.ts) and the column form's preview (src/web/lib/csv-preview.ts) both go by this.

import { ACCOUNT_TYPE_META } from './accounts';
import { parseAmount, roundMoney } from './money';
import { balancesFit } from './order';
import type { AccountType } from './schema';

/** "Opening balance" and "balance brought forward" lines carry a balance, not a transaction. */
export const BALANCE_ROW = /^(opening|closing|start|end(ing)?) ?balance$|balance (brought|carried) forward|^(b\/f|c\/f)$/i;

/** Whether such a line is of the balance before the payments, not after them. */
export const opensAccount = (description: string) => !/closing|end|carried|c\/f/i.test(description);

/** What a file puts in an amount column where there is none: a dash, "£-" or "N/A". */
export const NOTHING = /^(?:[£$€]?\s*[-−‒–—]+|n\/?a|nil|none)$/i;

/** An amount that says itself which way it went ("50.00 DR"), whatever its column prints and whether or not it has a minus too. */
const MARKED = /(CR|DR)\.?\)?$/i;

type Side = 'debit' | 'credit';

/** One row's money out and money in as printed. `marked`: what DR or CR says of them, signed. */
interface Moved {
  marked: number;
  debit: number;
  credit: number;
}

/** The same, with the day and the balance after it. */
export interface Sides extends Moved {
  date: string;
  balanceAfter: number | null;
}

/** A row's two amounts, with one that DR or CR settles apart from its column's own. */
function sidesOf(debitCell: string | undefined, creditCell: string | undefined): Moved {
  const out = { marked: 0, debit: 0, credit: 0 };
  for (const [side, cell] of [['debit', debitCell], ['credit', creditCell]] as const) {
    const value = parseAmount(cell) ?? 0;
    const way = MARKED.exec(cell?.trim() ?? '')?.[1]?.toUpperCase();
    if (way) out.marked += way === 'DR' ? -Math.abs(value) : Math.abs(value);
    else out[side] = value;
  }
  return out;
}

/** A row's cells, with its day and its description as they are read. `account`: what tells its account from the file's others, its currency, its number or a pot. */
export interface SidesCells {
  account: readonly (string | undefined)[];
  date: string | null;
  description: string;
  debit: string | undefined;
  credit: string | undefined;
  balance: string | undefined;
}

/** The payments that say how a file prints its two columns, and the balance before the first of them when a line gives it. */
export interface SidesRows {
  payments: Sides[];
  opening: number | undefined;
}

/**
 * A line of a balance is never among the payments: it would come between two whose balances follow, or turn
 * their order round. The one line of an opening balance before the first of them is used, in a file of one
 * account: another account's says nothing of these payments.
 */
export function sidesRows(rows: readonly SidesCells[]): SidesRows {
  const payments: Sides[] = [];
  const openings: { date: string; balance: number; after: number }[] = [];
  for (const { date, description, debit, credit, balance } of rows) {
    if (!date) continue;
    const balanceAfter = parseAmount(balance);
    if (parseAmount(debit) !== null || parseAmount(credit) !== null) payments.push({ date, ...sidesOf(debit, credit), balanceAfter });
    else if (balanceAfter !== null && BALANCE_ROW.test(description.trim()) && opensAccount(description)) openings.push({ date, balance: balanceAfter, after: payments.length });
  }
  const dated = rows.filter((r) => r.date);
  const several = (dated[0]?.account ?? []).some((_, i) => new Set(dated.flatMap((r) => r.account[i]?.trim() || [])).size > 1);
  const newestFirst = payments.length > 0 && payments[0]!.date > payments.at(-1)!.date;
  // On the first payments' own day it is before them only where the file lists it so.
  const outside = (o: { after: number }) => o.after === 0 || (newestFirst && o.after === payments.length);
  const before = several ? [] : openings.filter((o) => payments.every((p) => o.date < p.date || (o.date === p.date && outside(o))));
  return { payments, opening: before.length === 1 ? before[0]!.balance : undefined };
}

export type Printed = Record<Side, 1 | -1>;
const moneyMoved = (row: Moved, as: Printed) => roundMoney(row.marked + as.credit * row.credit - as.debit * row.debit);

/** What a row moved, money in positive, in a file that prints its columns `as` they are. `unread`: a cell with something else in it, which a zero in the other column must not hide. */
export function amountOf(debitCell: string | undefined, creditCell: string | undefined, as: Printed): { amount: number | null; unread: string | undefined } {
  const cells = [debitCell?.trim(), creditCell?.trim()];
  const unread = cells.find((c) => c && parseAmount(c) === null && !NOTHING.test(c));
  const nothing = unread !== undefined || cells.every((c) => parseAmount(c) === null);
  return { amount: nothing ? null : moneyMoved(sidesOf(debitCell, creditCell), as), unread };
}

/**
 * How a file prints its money out and its money in: 1 with no sign, -1 with a minus on each. An amount
 * against its column's own way is a reversal, money going back. It is what most of the column's amounts have,
 * unless the balances fit another reading better. With money in one column only, every sign turned round fits them
 * as well, as money owed for money held, so the balances never choose that over most of the column, whatever
 * the kind of account. `unsure`: the columns that no balance settles, of those with both kinds of amount and
 * those whose only amount has a minus (`lone`), which can be a reversal or how the file prints them all. Balances
 * held, on an account known to be of your money (`kind`), settle what most of the column says; a card's are
 * printed either way.
 */
export function sidesPrinted({ payments: rows, opening }: SidesRows, kind: AccountType | undefined): Printed & { unsure: { side: Side; lone: boolean }[] } {
  const owes = kind ? ACCOUNT_TYPE_META[kind].liability : false;
  const signs = (side: Side) => {
    const [minus, plain] = [rows.filter((r) => r[side] < 0).length, rows.filter((r) => r[side] > 0).length];
    const lone = minus === 1 && !plain;
    // One with no minus in it has no reversal to find.
    return { usual: minus > plain ? (-1 as const) : (1 as const), lone, doubtful: lone || (minus > 0 && plain > 0), options: minus ? ([1, -1] as const) : ([1] as const) };
  };
  const by = { debit: signs('debit'), credit: signs('credit') };
  const ranked = by.debit.options
    .flatMap((debit) => by.credit.options.map((credit) => ({ debit, credit })))
    .map((as) => {
      const fit = balancesFit(rows.map((x) => ({ date: x.date, amount: moneyMoved(x, as), balanceAfter: x.balanceAfter })), owes, opening);
      return { ...as, broken: fit.broken, against: Number(as.debit !== by.debit.usual) + Number(as.credit !== by.credit.usual), unusual: fit.usual ? 0 : 1 };
    })
    .sort((a, b) => a.broken - b.broken || a.against - b.against || a.unusual - b.unusual);
  const best = ranked[0]!;
  const settled = kind !== undefined && !owes && !best.unusual;
  const asGood = ranked.filter((r) => r.broken === best.broken && !(settled && r.unusual));
  const unsure = (['debit', 'credit'] as const).filter((side) => by[side].doubtful && asGood.some((r) => r[side] !== best[side]));
  return { debit: best.debit, credit: best.credit, unsure: unsure.map((side) => ({ side, lone: by[side].lone })) };
}
