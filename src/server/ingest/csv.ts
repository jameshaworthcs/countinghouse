// CSV engine: finds the header row, picks a profile (yours first, then built-in), and turns rows
// into an Extraction. Every source row is kept verbatim in `raw` so later features can re-derive
// anything from it without re-importing.

import Papa from 'papaparse';
import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import { amountOf, BALANCE_ROW, NOTHING, opensAccount, sidesPrinted, sidesRows } from '../../shared/csv-sides';
import { leftOutBy } from '../../shared/csv-status';
import { detectDateOrder, parseFlexibleDate, ukDateTimeOfUtc, zonedDateTime, type DateOrder, type ISODate, type ZonedDateTime } from '../../shared/dates';
import { catalogInstitution } from '../../shared/institutions';
import { currenciesStated, currencyCode, currencyNamed, parseAmount, roundMoney } from '../../shared/money';
import { balanceSense, oldestFirst } from '../../shared/order';
import { cardSigns } from '../../shared/review';
import type { AccountType, CsvProfile, ExtractedAccount, ExtractedTransaction, Extraction } from '../../shared/schema';
import { ExtractionSchema } from '../../shared/schema';
import { splitPart } from '../../shared/trades';
import { BUILTIN_CSV_PROFILES } from './csv-profiles';

/**
 * csv-10 (2026-12-31): a timestamp with a zone (Z or an offset), and the older Trading 212 layout's "Time", is dated by the UK day it fell on.
 * csv-9 (2026-12-31): an amount alone in its money out or money in column with a minus is said when no balance shows if it is a reversal; a line of the opening balance helps to show it.
 * csv-8 (2026-12-30): a reversal signed against its money out or money in column goes back the other way; rows whose status says no money moved (pending, declined) are left out.
 * csv-6 (2026-12-30): a saved layout's debit or credit column gives way to signs the file prints; "Acct Type" and "A/C Type" are the kind of account.
 * csv-5 (2026-12-29): unsigned amounts take their sign from a column that says debit or credit.
 * csv-4 (2026-12-29): report a damaged debit or credit even when the other column is filled in.
 * csv-3 (2026-12-23): a stock split's rows are kept, at nothing, for what they did to the units held.
 * csv-2 (2026-12-23): malformed quotes are recovered line by line and said; a single day's rows are
 * put in order by their running balances, held or owed; numeric dates are read one way for the whole file;
 * a file of several currencies gives an account for each; a row left out as it could not be read is said.
 */
export const CSV_ENGINE_VERSION = 'csv-10';

/** A line of the file whose quotes are malformed: `kept` when its cells could still be told apart. */
export interface CsvProblem {
  /** The line in the file, from 1. */
  line: number;
  kept: boolean;
}

const CSV_OPTIONS = { skipEmptyLines: 'greedy' as const, delimitersToGuess: [',', ';', '\t', '|'] };
const quoteErrors = (r: Papa.ParseResult<string[]>) => r.errors.some((e) => e.type === 'Quotes');
/** A quoted cell can run over a few lines (an address, a note), not over the rest of the file. */
const MAX_CELL_LINES = 20;

/** What most of a file's rows have in each column, to tell a row of it from a piece of text with commas in. */
interface RowShape {
  width: number;
  day: number;
  amounts: number[];
  /** How its days are written ("9/9/9"), whatever the number of digits: "9/9/2026" and "10/09/2026" are one way. */
  dayForms: ReadonlySet<string>;
}
const formOf = (cell: string) => {
  const t = cell.trim();
  return /^\d+$/.test(t) ? '9'.repeat(t.length) : t.replace(/\d+/g, '9').replace(/[A-Za-z]+/g, 'a');
};

/** `spare`: the file's lines as plain text, for one with no row but the damaged ones. */
function shapeOf(rows: readonly string[][], spare: () => string[][]): RowShape {
  const widths = new Map<number, number>();
  for (const r of rows) widths.set(r.length, (widths.get(r.length) ?? 0) + 1);
  const width = [...widths.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0;
  // Its headings are no example of a row: they have neither a day nor an amount.
  const examples = (list: readonly string[][]) => list.filter((r) => r.length === width && !r.some((c) => c.includes('\n')) && r.some((c) => parseFlexibleDate(c) || parseAmount(c) !== null)).slice(0, 200);
  const sound = examples(rows);
  const own = sound.length ? sound : examples(spare());
  const mostly = (i: number, is: (c: string) => boolean) => {
    const filled = own.filter((r) => r[i]!.trim());
    return filled.length > 0 && filled.filter((r) => is(r[i]!)).length >= filled.length * 0.7;
  };
  const columns = Array.from({ length: width }, (_, i) => i);
  const day = columns.find((i) => mostly(i, (c) => parseFlexibleDate(c, 'auto') !== null)) ?? -1;
  return { width, day, amounts: columns.filter((i) => i !== day && mostly(i, (c) => parseAmount(c) !== null)), dayForms: new Set(day < 0 ? [] : own.map((r) => formOf(r[day]!))) };
}

/** A line's cells with its quotes taken for ordinary characters. */
const withoutQuotes = (line: string, delimiter: string) => line.split(delimiter).map((c) => c.trim().replace(/^"|"$/g, '').replace(/""/g, '"'));

/**
 * Is a row that was read without an error really several, or one with two of its cells in one? Two stray quotes
 * pair up, and what is between them is a quoted cell to any reader: two payments become one with the
 * second's amount, or a payment takes its balance for its amount. The lines between them still look like rows.
 */
function misread(row: readonly string[], delimiter: string, shape: RowShape): boolean {
  const lines = row.join(delimiter).split(/\r\n|\n|\r/);
  if (lines.length === 1 && row.length >= shape.width) return false;
  const beginsRow = (cells: string[]) => shape.day >= 0 && shape.dayForms.has(formOf(cells[shape.day] ?? ''));
  const isRow = (cells: string[]) => cells.length === shape.width && (shape.day < 0 || beginsRow(cells)) && shape.amounts.length > 0 && shape.amounts.every((i) => !cells[i]!.trim() || parseAmount(cells[i]) !== null) && shape.amounts.some((i) => cells[i]!.trim());
  const cells = lines.map((l) => withoutQuotes(l, delimiter));
  return lines.length === 1 ? isRow(cells[0]!) : cells.filter((c) => (shape.day >= 0 ? beginsRow(c) : isRow(c))).length > 1;
}

/**
 * The rows of a file with a malformed quote in it. Read whole, an opening quote that is never closed
 * swallows every row after it, or joins two rows into one with the wrong amount, so the lines are
 * read one by one: a cell may still run over several, and a line that cannot be read with its quotes
 * is read without them when that gives the columns the rest of the file has.
 */
function recoverRows(text: string, delimiter: string): { rows: string[][]; problems: CsvProblem[] } {
  const lines = text.split(/\r\n|\n|\r/);
  const parse = (t: string) => Papa.parse<string[]>(t, { delimiter });
  const alone = lines.map((l) => (l.trim() ? parse(l) : null));
  const shape = shapeOf(alone.flatMap((r) => (r && !quoteErrors(r) && r.data.length === 1 ? r.data : [])), () => lines.map((l) => withoutQuotes(l, delimiter)));
  const { width } = shape;
  const rows: string[][] = [];
  const problems: CsvProblem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const r = alone[i];
    if (!r) continue;
    const bare = withoutQuotes(lines[i]!, delimiter);
    if (!quoteErrors(r)) {
      // The other end of a pair of strays (`SHOP C",-3.00`), or both ends round two cells of this row.
      const odd = (lines[i]!.match(/"/g)?.length ?? 0) % 2 === 1;
      if (!odd && !r.data.some((row) => misread(row, delimiter, shape))) {
        rows.push(...r.data);
        continue;
      }
      rows.push(...(bare.length === width ? [bare] : r.data));
      problems.push({ line: i + 1, kept: true });
      continue;
    }
    let span = 0;
    for (let n = 2; n <= MAX_CELL_LINES && i + n <= lines.length; n++) {
      const joined = parse(lines.slice(i, i + n).join('\n'));
      if (quoteErrors(joined) || joined.data.length !== 1 || joined.data[0]!.length !== width || misread(joined.data[0]!, delimiter, shape)) continue;
      rows.push(joined.data[0]!);
      span = n;
      break;
    }
    if (span) {
      i += span - 1;
      continue;
    }
    // Its own quotes misplaced (`"THE "OLD" SHOP"`), or one that never closes.
    const own = r.data.length === 1 && r.data[0]!.length === width ? r.data[0]! : undefined;
    const cells = own ?? (bare.length === width ? bare : undefined);
    if (cells) rows.push(cells);
    problems.push({ line: i + 1, kept: cells !== undefined });
  }
  return { rows, problems };
}

export interface CsvRows {
  rows: string[][];
  delimiter: string;
  /** Lines with malformed quotes, read as best they could be or not at all: for you to check. */
  problems: CsvProblem[];
}

export function readCsvRows(text: string): CsvRows {
  const body = text.replace(/^\uFEFF+/, '');
  const result = Papa.parse<string[]>(body, CSV_OPTIONS);
  const { delimiter } = result.meta;
  // Short rows and cells over several lines are looked at: most are sound, and some are two stray quotes.
  const shape = shapeOf(result.data, () => body.split(/\r\n|\n|\r/).map((l) => withoutQuotes(l, delimiter)));
  const damaged = quoteErrors(result) || result.data.some((r) => misread(r, delimiter, shape));
  const { rows, problems } = damaged ? recoverRows(body, delimiter) : { rows: result.data, problems: [] };
  const clean = rows.map((r) => r.map((c) => (c ?? '').replace(/\u00a0/g, ' ').trim())).filter((r) => r.some(Boolean));
  return { rows: clean, delimiter, problems };
}

const numbered = (lines: readonly number[]) => `${lines.length === 1 ? 'line' : 'lines'} ${lines.slice(0, 10).join(', ')}${lines.length > 10 ? ` and ${lines.length - 10} more` : ''}`;

/** What was wrong with the file's own lines, in words, for the review page: such an import waits for a look. */
export function csvProblemNotes(problems: readonly CsvProblem[]): string[] {
  const [kept, lost] = [problems.filter((p) => p.kept), problems.filter((p) => !p.kept)].map((list) => list.map((p) => p.line)) as [number[], number[]];
  return [
    ...(lost.length ? [`${lost.length === 1 ? 'A row' : `${lost.length} rows`} could not be read, as the quotes in the file are malformed (${numbered(lost)}), and ${lost.length === 1 ? 'is' : 'are'} not here: add ${lost.length === 1 ? 'it' : 'them'} by hand, or export the file again.`] : []),
    ...(kept.length ? [`${kept.length === 1 ? 'A row has' : `${kept.length} rows have`} malformed quotes in the file (${numbered(kept)}). ${kept.length === 1 ? 'It was' : 'They were'} read without them: check ${kept.length === 1 ? 'it' : 'each'} against the original.`] : []),
  ];
}

export function normHeader(h: string): string {
  return h
    .replace(/^\uFEFF+/, '')
    .replace(/^["']|["']$/g, '')
    .replace(/:$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface ProfileMatch {
  profile: CsvProfile;
  headerIndex: number;
  /** For header-less profiles the header is synthesised. */
  headerless: boolean;
}

/** Most specific profile whose header signature appears in the first rows. */
export function findProfile(rows: string[][], userProfiles: CsvProfile[] = []): ProfileMatch | null {
  const profiles = [...userProfiles, ...BUILTIN_CSV_PROFILES];
  let best: ProfileMatch | null = null;
  const limit = Math.min(rows.length, 40);
  for (let i = 0; i < limit; i++) {
    const cells = new Set(rows[i]!.map(normHeader));
    for (const profile of profiles) {
      if (profile.headerless) continue;
      if (!profile.headerSignature.every((h) => cells.has(normHeader(h)))) continue;
      const isUser = !profile.builtin;
      const better =
        !best ||
        (isUser && best.profile.builtin) ||
        (isUser === !best.profile.builtin && profile.headerSignature.length > best.profile.headerSignature.length);
      if (better) best = { profile, headerIndex: i, headerless: false };
    }
    if (best) return namesNoBank(best) ? { ...best, profile: withDirection(rows, best.headerIndex, best.profile) } : best;
  }
  // Header-less layouts: match on the shape of the first data row.
  const first = rows[0];
  if (first) {
    for (const profile of profiles) {
      if (!profile.headerless || first.length !== profile.headerless.length) continue;
      const cols = profile.headerless.map(normHeader);
      const d = cols.indexOf(normHeader(profile.columns.date));
      const a = profile.columns.amount ? cols.indexOf(normHeader(profile.columns.amount)) : -1;
      if (d >= 0 && parseFlexibleDate(first[d], profile.dateOrder) && (a < 0 || parseAmount(first[a]) !== null)) {
        return { profile, headerIndex: -1, headerless: true };
      }
    }
  }
  return null;
}

/** A built-in layout of one amount that names no bank: it says nothing about which way round its signs are. */
const namesNoBank = ({ profile: p, headerless }: ProfileMatch) => Boolean(p.builtin && !p.institutionId && !p.accountType && !headerless && p.columns.amount && p.amountSign === 'normal');

/** Headings of a column that can say which way each payment went ("Dr/Cr", "Debit or Credit", "Transaction Type"). */
const DIRECTION = /\b(debit|credit|dr|cr|type|direction|indicator|sign|flag)\b|^d ?\/ ?c$/;
/**
 * Headings of the kind of card or account a payment was on, which can be "Debit" or "Credit" too. "Account
 * Dr/Cr" says the way instead, and so does "Acct" or "A/C" but for its type.
 */
const KIND_HELD = /card|account(?! \(?(dr|debit|cr|credit) ?(\/|or) ?(dr|debit|cr|credit)\b)|\b(acct?\.?|a ?\/ ?c) type\b/;
/** A heading that says both ways: in a layout you saved, never taken for the kind held. */
const BOTH_WAYS = /\b(dr|debit) ?(\/|or) ?(cr|credit)\b|\b(cr|credit) ?(\/|or) ?(dr|debit)\b/;
const WENT_OUT = /^(d|dr|db|dbit|debit)$/i;
const CAME_IN = /^(c|cr|crdt|credit)$/i;

/**
 * The layout with the way the money went taken from a column that says it. Only when every payment says
 * debit or credit there and no debit is negative: a file that signs its debits is kept as it is, since a
 * positive one in it is money back. A negative credit is money in only in a file with debits, as a card's own
 * export prints it: "Credit" beside nothing but credits can be the kind of card, and the minus is money out.
 * Balances cannot settle it: a card's, as money owed, follow the printed signs as well.
 */
function withDirection(rows: string[][], headerIndex: number, profile: CsvProfile): CsvProfile {
  return fromColumn(rows, headerIndex, profile, (payments) => {
    const hasDebits = payments.some((p) => p.debit);
    return payments.every((p) => (p.debit ? p.value >= 0 : p.credit && (p.value >= 0 || hasDebits)));
  });
}

/**
 * Columns to save, from a file that prints its signs, with the column that says debit or credit in them too:
 * a later file may print none, and would be read as all money in. Only when every payment says one there and
 * it is the way its sign goes. "Type" can be the kind of card or account, so under a heading that does not
 * say both ways there must be a debit and a credit. A card-style sign is one you chose, and stands. Each later
 * file's own signs are still checked, and it is said when the column decides them (`withoutDirection`). Columns
 * that had the rule already are as you confirmed them on this file, so on later ones nothing is said.
 */
export function learnDirection(rows: string[][], headerIndex: number, profile: CsvProfile): CsvProfile {
  const { directionLearned: _was, ...asChosen } = profile;
  if (profile.negativeWhen || profile.positiveWhen || profile.amountSign !== 'normal') return asChosen;
  const learned = fromColumn(rows, headerIndex, asChosen, (payments, heading) => {
    const agrees = payments.every((p) => (p.debit ? p.value <= 0 : p.credit && p.value >= 0));
    return agrees && payments.some((p) => p.debit && p.value < 0) && (BOTH_WAYS.test(heading) || payments.some((p) => p.credit && p.value > 0));
  });
  return learned === asChosen ? asChosen : { ...learned, directionLearned: true };
}

/** A payment's printed amount, and what a column says of it. */
interface Said {
  value: number;
  debit: boolean;
  credit: boolean;
}

/** The layout with the way the money went taken from the first column headed as one that says it, and that `follows` accepts. */
function fromColumn(rows: string[][], headerIndex: number, profile: CsvProfile, follows: (payments: Said[], heading: string) => boolean): CsvProfile {
  const header = rows[headerIndex]!;
  const { date, amount, balance, description } = profile.columns;
  if (!amount) return profile;
  const at = (name: string) => header.findIndex((h) => normHeader(h) === normHeader(name));
  const [dateAt, amountAt] = [at(date), at(amount)];
  const payments = rows.slice(headerIndex + 1).flatMap((row) => {
    const value = parseAmount(row[amountAt]);
    return value !== null && parseFlexibleDate(row[dateAt]) ? [{ row, value }] : [];
  });
  const taken = new Set([dateAt, amountAt, ...(balance ? [at(balance)] : []), ...description.map(at)]);
  const says = header.findIndex((h, i) => {
    const heading = normHeader(h);
    if (taken.has(i) || !DIRECTION.test(heading) || KIND_HELD.test(heading) || !payments.length) return false;
    const wayOf = (row: string[]) => row[i]?.trim() ?? '';
    return follows(payments.map(({ row, value }) => ({ value, debit: WENT_OUT.test(wayOf(row)), credit: CAME_IN.test(wayOf(row)) })), heading);
  });
  if (says < 0) return profile;
  // Matched by how a value starts, so a lone letter only when that is what the file uses.
  const letter = (l: string) => (payments.some(({ row }) => row[says]!.trim().toUpperCase() === l) ? [l] : []);
  return {
    ...profile,
    negativeWhen: { column: header[says]!, values: ['Debit', 'DBIT', 'DR', 'DB', ...letter('D')] },
    positiveWhen: { column: header[says]!, values: ['Credit', 'CRDT', 'CR', ...letter('C')] },
  };
}

/** `asPrinted`: a saved column that says debit or credit was not followed, and why. `byColumn`: one learned from a file with signs decides those of a file without. */
export type SignedMatch = ProfileMatch & { asPrinted?: string; byColumn?: string };

/**
 * A layout saved from an unsigned file, for one that may print its signs: its debit or credit column is left
 * out where `withDirection` would not have taken it for these amounts, or for that heading. A row whose word
 * says neither changes nothing for the rest. A card's own export of payments to it alone has only negative
 * credits, so for a card those are still money in. Where the column and the printed signs agree there is
 * nothing to leave out; where they do not, `asPrinted` says so, for you to check. A column learned from a file
 * that did print its signs may have a refund marked debit, so `byColumn` says when it changes a sign.
 */
function withoutDirection(rows: string[][], match: ProfileMatch, accountType: AccountType | undefined): SignedMatch {
  const { profile, headerIndex, headerless } = match;
  const { negativeWhen: out, positiveWhen: into, ...rest } = profile;
  if (profile.builtin || headerless || !profile.columns.amount || !out || !into || out.column !== into.column) return match;
  const header = rows[headerIndex]!.map(normHeader);
  const [amountAt, wayAt] = [header.indexOf(normHeader(profile.columns.amount)), header.indexOf(normHeader(out.column))];
  const said = rows.slice(headerIndex + 1).flatMap((row) => {
    const value = parseAmount(row[amountAt]);
    const way = row[wayAt]?.trim() ?? '';
    return value === null ? [] : [{ value, debit: WENT_OUT.test(way), credit: CAME_IN.test(way) }];
  });
  if (!said.some((p) => (p.debit && p.value > 0) || (p.credit && p.value < 0))) return match;
  const signedDebit = said.some((p) => p.debit && p.value < 0);
  const signedCredit = said.some((p) => p.credit && p.value < 0) && !said.some((p) => p.debit) && (accountType ?? profile.accountType) !== 'credit_card';
  const heading = normHeader(out.column);
  const kindHeld = KIND_HELD.test(heading) && !BOTH_WAYS.test(heading);
  if (!signedDebit && !signedCredit && !kindHeld) {
    if (!profile.directionLearned) return match;
    return { ...match, byColumn: `The file you saved these columns from printed a minus on money out. This one does not, so “${out.column}” decides: debits are money out and credits money in. Check them, as a refund can be marked debit. Save the columns again and later files like this are read without asking.` };
  }
  const why = kindHeld ? 'that is the kind of card or account' : 'this file prints signs of its own';
  const card = signedCredit ? ' If the file is for a credit card, a negative credit is a payment to it, which is money in.' : '';
  const asPrinted = `The columns you saved take money in and out from “${out.column}”, but ${why}, so the amounts have their signs as printed. Check them.${card} To go by “${out.column}” instead, apply the columns as you saved them.`;
  return { ...match, profile: { ...rest, amountSign: 'normal' }, asPrinted };
}

function last4Of(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const digits = value.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : undefined;
}

function timeOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(value);
  if (!m) return undefined;
  return `${m[1]!.padStart(2, '0')}:${m[2]}${m[3] ? `:${m[3]}` : ''}`;
}

/** The UK time of a stamp with a zone. A midnight is how a date alone is often written, so on its own day it stays one, never 01:00 on every row of the summer. */
const ukTimeOf = ({ printed, uk }: ZonedDateTime): string => (/^00:00(:00)?$/.test(printed.time) && printed.date === uk.date ? printed.time : uk.time);

/** A row's time in the UK. `day`: its date's own stamp, whose clock a time column of its own repeats. */
function ukTimeIn(cell: string | undefined, day: ZonedDateTime | null, order: DateOrder): string | undefined {
  const own = zonedDateTime(cell, order);
  if (own) return ukTimeOf(own);
  const time = timeOf(cell);
  return day && time && time.slice(0, 5) === day.printed.time.slice(0, 5) ? ukTimeOf(day) : time;
}

function joinDescription(values: (string | undefined)[]): string {
  const parts: string[] = [];
  for (const v of values) {
    const t = v?.trim();
    if (!t) continue;
    const lower = t.toLowerCase();
    const containedIdx = parts.findIndex((p) => p.toLowerCase().includes(lower));
    if (containedIdx >= 0) continue;
    const containsIdx = parts.findIndex((p) => lower.includes(p.toLowerCase()));
    if (containsIdx >= 0) parts[containsIdx] = t;
    else parts.push(t);
  }
  return parts.join(' · ');
}

/** Key/value lines above the header (Nationwide-style preambles). */
function readPreamble(rows: string[][]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const cells = r.filter(Boolean);
    if (cells.length >= 2) out[normHeader(cells[0]!)] = cells[1]!;
  }
  return out;
}

export interface CsvParseResult {
  extraction: Extraction;
  rowCount: number;
  skipped: number;
  /** What needs a look before any of it is recorded: also among the extraction's notes. */
  problems: string[];
}

/** `accountType`: the account the file is going to, when known; a card's or a loan's balances can be what is owed. */
export function parseWithProfile(rows: string[][], match: ProfileMatch, accountType?: AccountType): CsvParseResult {
  const { profile } = match;
  const kind = accountType ?? profile.accountType;
  const owes = kind ? ACCOUNT_TYPE_META[kind].liability : false;
  const header = match.headerless ? profile.headerless! : rows[match.headerIndex]!;
  const dataRows = match.headerless ? rows : rows.slice(match.headerIndex + 1);
  const preamble = match.headerless ? {} : readPreamble(rows.slice(0, match.headerIndex));
  const index = new Map<string, number>();
  header.forEach((h, i) => {
    const k = normHeader(h);
    if (!index.has(k)) index.set(k, i);
  });
  const col = (name: string | undefined, row: string[]): string | undefined => {
    if (!name) return undefined;
    const i = index.get(normHeader(name));
    return i === undefined ? undefined : row[i];
  };
  const warnings: string[] = [];
  const problems: string[] = [];
  let skipped = 0;
  // Day first or month first is one answer for the whole file (shared/dates.ts), never row by row.
  const dates = profile.dateOrder === 'auto' ? detectDateOrder(dataRows.flatMap((r) => [col(profile.columns.date, r), col(profile.columns.transactionDate, r)])) : undefined;
  const dateOrder = dates?.order ?? profile.dateOrder;
  if (dates?.conflicts) problems.push(`The file’s dates are ${dates.order === 'DMY' ? 'day' : 'month'} first, but ${dates.conflicts === 1 ? 'one' : dates.conflicts} can only be ${dates.order === 'DMY' ? 'month' : 'day'} first: check the dates against the original.`);
  // Cells past the last heading mean a comma inside an unquoted value: the row's cells are out of place.
  const wide: number[] = [];
  // Rows with a payment on them that are not here, as their day or amount could not be read.
  const unread: { row: number; cell: string }[] = [];
  // Rows left out by their status, by what it says: said in the notes, never dropped unseen.
  const filtered = new Map<string, number>();

  type Row = { tx: ExtractedTransaction; groupValues: Record<string, string>; currency: string | undefined; accountNumber?: string | undefined };
  const parsed: Row[] = [];
  // "Opening balance" / "balance brought forward" lines carry a balance, not a transaction.
  const balanceRows: { date: ISODate; balance: number; opening: boolean; groupValues: Record<string, string>; currency: string | undefined }[] = [];
  /** A total or a balance under the rows, with no day: not a payment. The whole of a cell, as a shop can be "TOTAL FITNESS" and a fee "BALANCE TRANSFER FEE". */
  const TOTAL_ROW = /^(?:(?:grand |sub-? ?)?totals?(?: (?:(?:paid|money) (?:in|out)|debits?|credits?))?|(?:(?:opening|closing|current|available|account|final|start|end|ending) )?balance(?: (?:brought|carried) forward)?|b\/f|c\/f)\s*:?$/i;
  const skipDescriptions = (profile.skipDescriptions ?? []).map((d) => d.toLowerCase());

  // What the file says its money is in: a row's own currency column, else the mark on its amounts, else
  // the headings of those ("Amount (GBP)") or a line above them. A file that says none is in its account's.
  const moneyColumns = [profile.columns.amount, profile.columns.debit, profile.columns.credit, profile.columns.balance].filter((c) => c !== undefined);
  const currencyCell = (row: string[]) => col(profile.columns.currency, row);
  const statedIn = currenciesStated(dataRows.map((row) => ({ column: currencyCell(row), amounts: moneyColumns.map((c) => col(c, row)) })), moneyColumns, preamble['account currency'] ?? preamble.currency);
  // What its currency column says that is no currency known here.
  const unknownCurrency = new Map<string, number>();

  const statusOf = leftOutBy(profile.filter, header, normHeader);
  const leftOut = (row: string[]) => statusOf((name) => col(name, row));
  const sides = profile.columns.amount
    ? undefined
    : sidesPrinted(
        sidesRows(
          dataRows.flatMap((row, i) =>
            leftOut(row) === undefined
              ? [{ account: [statedIn[i], col(profile.columns.accountNumber, row), ...(profile.splitBy ?? []).map((c) => col(c, row))], date: parseFlexibleDate(col(profile.columns.date, row), dateOrder), description: joinDescription(profile.columns.description.map((d) => col(d, row))), debit: col(profile.columns.debit, row), credit: col(profile.columns.credit, row), balance: col(profile.columns.balance, row) }]
              : [],
          ),
        ),
        kind,
      );
  const hasBalances = dataRows.some((row) => parseAmount(col(profile.columns.balance, row)) !== null);
  for (const { side, lone } of sides?.unsure ?? []) {
    const column = `“${profile.columns[side]}”`;
    const untold = hasBalances ? 'its balances fit either way round' : `the file has no balances to say which way ${lone ? 'it' : 'each'} went`;
    const [taken, other] = (side === 'credit') === (sides![side] === -1) ? ['in', 'out'] : ['out', 'in'];
    problems.push(
      lone
        ? `The only amount in ${column} has a minus, and ${untold}. It was taken as money ${taken}, but could be money ${other}: a minus there can be a payment reversed, or how the file prints every one. Check it against the original.`
        : `${column} has amounts with a minus and without, and ${untold}. Those ${sides![side] === 1 ? 'with' : 'without'} one were taken as payments reversed, so money going back the other way: check them against the original.`,
    );
  }

  dataRows.forEach((row, i) => {
    if (row.every((c) => !c)) return;
    const lineNo = (match.headerless ? 0 : match.headerIndex + 1) + i;
    const status = leftOut(row);
    if (status !== undefined) {
      skipped++;
      filtered.set(status, (filtered.get(status) ?? 0) + 1);
      return;
    }
    if (row.slice(header.length).some(Boolean)) wide.push(lineNo + 1);
    const groupValues: Record<string, string> = {};
    for (const c of profile.splitBy ?? []) groupValues[c] = col(c, row) ?? '';
    const currencyShown = statedIn[i];
    // A UTC export is dated by the UK day: 23:30 UTC on 1 July is 00:30 on 2 July in BST. So is any
    // stamp that says its zone, whatever the profile.
    const uk = profile.timeZone === 'UTC' ? ukDateTimeOfUtc(col(profile.columns.date, row)) : null;
    const zoned = uk ? null : zonedDateTime(col(profile.columns.date, row), dateOrder);
    const date = uk?.date ?? zoned?.uk.date ?? parseFlexibleDate(col(profile.columns.date, row), dateOrder);
    if (!date) {
      skipped++;
      const cell = col(profile.columns.date, row) ?? '';
      if (row.filter(Boolean).length > 1) {
        warnings.push(`Row ${lineNo + 1}: no readable date ("${cell}"), skipped`);
        // One not cleared yet has the day it was made, and no other: it is in the next export.
        const waiting = !cell && parseFlexibleDate(col(profile.columns.transactionDate, row), dateOrder) !== null;
        if (!waiting && (/\d/.test(cell) || !row.some((c) => TOTAL_ROW.test(c.trim())))) unread.push({ row: lineNo + 1, cell });
      }
      return;
    }
    let amount: number | null = null;
    let unreadAmount: string | undefined;
    if (profile.columns.amount) {
      amount = parseAmount(col(profile.columns.amount, row));
      if (amount !== null && profile.amountSign === 'inverted') amount = -amount;
    } else {
      ({ amount, unread: unreadAmount } = amountOf(col(profile.columns.debit, row), col(profile.columns.credit, row), sides!));
    }
    const descText = joinDescription(profile.columns.description.map((d) => col(d, row)));
    // "Opening balance" carries a balance: its amount is nothing, or left out.
    if (BALANCE_ROW.test(descText.trim()) && !amount && !unreadAmount) {
      const bal = parseAmount(col(profile.columns.balance, row));
      if (bal !== null) balanceRows.push({ date, balance: bal, opening: opensAccount(descText), groupValues, currency: currencyShown });
      skipped++;
      return;
    }
    const raw: Record<string, string> = {};
    header.forEach((h, j) => {
      const v = row[j];
      if (v) raw[h] = v;
    });
    // A split changes the units held and moves no money: kept for what it did to them, at nothing, whatever
    // its "Total" says the holding was worth (shared/trades.ts).
    const split = splitPart(raw) !== undefined;
    if (split) amount = 0;
    if (amount === null) {
      skipped++;
      warnings.push(`Row ${lineNo + 1}: no readable amount, skipped`);
      unread.push({ row: lineNo + 1, cell: unreadAmount || col(profile.columns.amount ?? profile.columns.debit, row) || col(profile.columns.credit, row) || '' });
      return;
    }
    for (const [when, sign] of [[profile.negativeWhen, -1], [profile.positiveWhen, 1]] as const) {
      if (!when) continue;
      const v = (col(when.column, row) ?? '').toLowerCase();
      if (when.values.some((x) => v.startsWith(x.toLowerCase()))) amount = sign * Math.abs(amount);
    }
    let fee: number | null = null;
    const feeRaw = parseAmount(col(profile.columns.fee, row));
    if (feeRaw) {
      fee = -Math.abs(feeRaw);
      amount = roundMoney(amount + fee);
    }
    if (skipDescriptions.some((d) => descText.toLowerCase().includes(d))) {
      skipped++;
      return;
    }
    const localCurrency = currencyCode(col(profile.columns.localCurrency, row));
    const localAmount = parseAmount(col(profile.columns.localAmount, row));
    // With the account's own currency not said, the same amount again is no exchange.
    const exchanged = localCurrency && localAmount !== null && (currencyShown ? localCurrency !== currencyShown : Math.abs(localAmount) !== Math.abs(amount));
    const merchant = {
      ...(col(profile.columns.payee, row) ? { name: col(profile.columns.payee, row)! } : {}),
      ...(col(profile.columns.merchantAddress, row) ? { address: col(profile.columns.merchantAddress, row)! } : {}),
      ...(col(profile.columns.merchantCity, row) ? { city: col(profile.columns.merchantCity, row)! } : {}),
      ...(col(profile.columns.merchantPostcode, row) ? { postcode: col(profile.columns.merchantPostcode, row)! } : {}),
      ...(col(profile.columns.merchantCountry, row) ? { country: col(profile.columns.merchantCountry, row)! } : {}),
    };
    const tx: ExtractedTransaction = {
      date,
      description: joinDescription(profile.columns.description.map((d) => col(d, row))) || col(profile.columns.payee, row) || '(no description)',
      amount,
      balanceAfter: parseAmount(col(profile.columns.balance, row)),
      category: split ? 'trade' : null,
      payee: col(profile.columns.payee, row) || null,
      pending: false,
      currency: currencyShown ?? null,
      originalAmount: exchanged ? localAmount : null,
      originalCurrency: exchanged ? localCurrency : null,
      transactionDate: parseFlexibleDate(col(profile.columns.transactionDate, row), dateOrder),
      time: (uk && profile.columns.time === profile.columns.date ? uk.time : ukTimeIn(col(profile.columns.time, row), zoned, dateOrder)) ?? null,
      // Both halves of a split carry the id of the purchase they are of, which is no id of theirs.
      sourceId: (!split && col(profile.columns.id, row)?.replace(/^'+|'+$/g, '')) || null,
      type: col(profile.columns.type, row) || null,
      reference: col(profile.columns.reference, row) || null,
      counterpartyName: col(profile.columns.counterparty, row) || null,
      merchantLocation: null,
      cardLast4: null,
      bankCategory: col(profile.columns.category, row) || null,
      fee,
      exchangeRate: null,
      raw,
      attributes: null,
      merchant: Object.keys(merchant).length ? merchant : null,
      row: lineNo,
      uncertain: null,
    };
    const inColumn = currencyCell(row)?.trim();
    if (inColumn && !NOTHING.test(inColumn) && !currencyNamed(inColumn)) unknownCurrency.set(inColumn, (unknownCurrency.get(inColumn) ?? 0) + 1);
    parsed.push({ tx, groupValues, currency: currencyShown, accountNumber: col(profile.columns.accountNumber, row) });
  });

  // The currencies the file names. One is the file's, for its rows that name none too; several are an
  // account each (a multi-currency account's export): money in one is never added to another.
  const currencies = [...new Set(parsed.flatMap((r) => r.currency ?? []))];
  const unnamed = parsed.filter((r) => r.currency === undefined);
  if (currencies.length) for (const r of unnamed) r.tx.currency = currencies.length === 1 ? currencies[0]! : 'GBP';
  const byCurrency = currencies.length > 1 && !(profile.splitBy ?? []).some((c) => normHeader(c) === normHeader(profile.columns.currency ?? ''));
  if (currencies.length > 1 && unnamed.length) problems.push(`The file has several currencies (${currencies.join(', ')}), and ${unnamed.length === 1 ? 'a row names' : `${unnamed.length} rows name`} none: ${unnamed.length === 1 ? 'it was' : 'they were'} taken as GBP.`);
  if (unknownCurrency.size) {
    const n = [...unknownCurrency.values()].reduce((a, b) => a + b, 0);
    problems.push(`The currency column says ${[...unknownCurrency.keys()].slice(0, 5).map((c) => `“${c.slice(0, 40)}”`).join(', ')} on ${n === 1 ? 'a row' : `${n} rows`}, which is not a currency known here, so ${n === 1 ? 'it was' : 'they were'} read as if it said nothing: check the currency against the original.`);
  }
  const groupOf = (groupValues: Record<string, string>, currency: string) => [...Object.values(groupValues), ...(byCurrency ? [currency] : [])].join(' · ');

  const groups = new Map<string, Row[]>();
  for (const r of parsed) {
    const group = groupOf(r.groupValues, r.tx.currency ?? 'GBP');
    (groups.get(group) ?? groups.set(group, []).get(group)!).push(r);
  }

  const institutionName = profile.institutionId ? (catalogInstitution(profile.institutionId)?.name ?? profile.name) : null;
  const accounts: ExtractedAccount[] = [];
  for (const [group, list] of groups) {
    // Store chronologically: many banks export newest first (../../shared/order.ts).
    const txs = oldestFirst(list, (r) => r.tx, owes).map((r) => r.tx);
    const withBalance = txs.filter((t) => t.balanceAfter !== null);
    const lastTx = txs[txs.length - 1];
    const firstTx = txs[0];
    let closingBalance: number | null = null;
    let openingBalance: number | null = null;
    let balanceDate: ISODate | null = null;
    if (withBalance.length && lastTx?.balanceAfter !== null && lastTx) {
      closingBalance = lastTx.balanceAfter;
      balanceDate = lastTx.date;
    }
    if (firstTx && firstTx.balanceAfter !== null) openingBalance = roundMoney(firstTx.balanceAfter - balanceSense(txs, owes) * firstTx.amount);
    const currency = list[0]!.tx.currency ?? balanceRows.find((b) => b.currency)?.currency ?? null;
    const ownBalances = balanceRows.filter((b) => (!b.currency || b.currency === currency) && (groups.size === 1 || groupOf(b.groupValues, b.currency ?? 'GBP') === group));
    const openingRow = ownBalances.find((b) => b.opening);
    if (openingBalance === null && openingRow) openingBalance = openingRow.balance;
    const closingRow = [...ownBalances].reverse().find((b) => !b.opening);
    if (closingBalance === null && closingRow) {
      closingBalance = closingRow.balance;
      balanceDate = closingRow.date;
    }
    if (closingBalance === null && preamble['account balance']) {
      closingBalance = parseAmount(preamble['account balance']);
      balanceDate = lastTx?.date ?? null;
    }
    const gv = list[0]!.groupValues;
    const accountNumber = list.find((r) => r.accountNumber)?.accountNumber ?? preamble['account number'] ?? preamble['account name'];
    const productName = gv.Product ?? gv.product;
    const isSavingsProduct = productName ? /saving|vault|pocket/i.test(productName) : false;
    accounts.push({
      institutionName,
      // Columns worked out for a file no layout knows have no name of their own to give it.
      accountName: preamble['account name'] ?? (!group ? null : profile.id === 'custom' ? `${group} account` : `${profile.name} ${group}`),
      accountType: isSavingsProduct ? 'savings' : (profile.accountType ?? null),
      last4: last4Of(accountNumber) ?? null,
      currency,
      periodStart: txs.reduce<ISODate | null>((m, t) => (!m || t.date < m ? t.date : m), null),
      periodEnd: txs.reduce<ISODate | null>((m, t) => (!m || t.date > m ? t.date : m), null),
      openingBalance,
      closingBalance,
      balanceDate,
      availableBalance: parseAmount(preamble['available balance']),
      creditLimit: null,
      contributionsToDate: null,
      gainLoss: null,
      governmentBonusToDate: null,
      taxYearContributions: null,
      taxYearInterest: null,
      cashBalance: null,
      annualIncome: null,
      interestRate: null,
      statedMoneyIn: null,
      statedMoneyOut: null,
      runningBalanceOf: null,
      transactions: txs,
      holdings: [],
    });
  }

  if (wide.length) problems.push(`${wide.length === 1 ? 'A row has' : `${wide.length} rows have`} more values than the file has columns (${wide.length === 1 ? 'row' : 'rows'} ${wide.slice(0, 10).join(', ')}${wide.length > 10 ? ` and ${wide.length - 10} more` : ''}), so ${wide.length === 1 ? 'its' : 'their'} values may be in the wrong places: check ${wide.length === 1 ? 'it' : 'each'} against the original.`);
  if (unread.length) problems.push(`${unread.length === 1 ? 'A row is' : `${unread.length} rows are`} not here, as ${unread.length === 1 ? 'its' : 'their'} date or amount could not be read (${unread.length === 1 ? 'row' : 'rows'} ${unread.slice(0, 10).map((u) => `${u.row}${u.cell ? `: “${u.cell.slice(0, 40)}”` : ''}`).join(', ')}${unread.length > 10 ? ` and ${unread.length - 10} more` : ''}): add ${unread.length === 1 ? 'it' : 'them'} by hand, or export the file again.`);
  for (const [says, n] of filtered) warnings.push(`${n} row${n === 1 ? '' : 's'} left out: ${says}, ${profile.filter ? `and only ${profile.filter.values.map((x) => `"${x}"`).join(' or ')} rows are money that moved` : 'so no money has moved'}.`);
  if (skipped) warnings.push(`${skipped} row(s) were skipped (filtered or unreadable).`);
  const extraction = ExtractionSchema.parse({
    documentType: 'csv_export',
    institutionName,
    accounts,
    notes: warnings.slice(0, 50),
    confidence: 'high',
  });
  return { extraction, rowCount: parsed.length, skipped, problems };
}

// ─── Unknown layouts: suggest a mapping ──────────────────────────────────────────────────────────

export interface MappingSuggestion {
  profile: CsvProfile;
  headerIndex: number;
  headers: string[];
  sample: string[][];
  confident: boolean;
}

const HINTS: Record<string, RegExp> = {
  date: /^(date|transaction date|posting date|posted|booking date|value date|txn date|completed date|date posted)$|date/,
  // "Debit/Credit" is one signed column, not two (the banks' midata export).
  amount: /^(amount|value|amt|transaction amount|net amount|amount \(gbp\)|gbp|debit ?\/ ?credit|credit ?\/ ?debit)$|amount/,
  debit: /debit|paid out|money out|withdrawal|payments?\b|spent|out$/,
  credit: /credit|paid in|money in|deposit|receipts?|received|in$/,
  balance: /balance/,
  description: /description|details|narrative|memo|particulars|payee|merchant|name|transaction|reference|counter ?party/,
  currency: /^currency$|ccy/,
  category: /category/,
  time: /^time$/,
  type: /^type$|transaction type/,
};

/** A column of money out, or of money in, by its header: "Debit Amount", "Payments In", "Amount Out (GBP)". One that says both is neither. */
const MONEY_OUT = /\b(debits?|withdrawals?|withdrawn|spent)\b|\bout\)?( \([a-z£$€]+\)| - [a-z£$€]{1,3})?$/;
const MONEY_IN = /\b(credits?|deposits?|receipts?|received)\b|\bin\)?( \([a-z£$€]+\)| - [a-z£$€]{1,3})?$/;
/** Words that make such a column something else: "Credit Reference", "Debit Indicator". */
const NOT_MONEY = /balance|limit|account|card|number|reference|indicator|currency|status|\b(no|ref|date|type|flag|codes?|ids?|scores?|ratings?|rates?|memos?|notes?)\b/;
/** An account or card that is where the money went, not a number of one: "Paid into account", "Card payments". */
const WHERE_MONEY_WENT = /\b(paid|money) (in ?to|out of|from) ((my|your|the|this) )?(account|card)\b|\b(account|card) (payments|receipts)\b/;
const notMoney = (header: string) => NOT_MONEY.test(header.replace(WHERE_MONEY_WENT, ''));
/** An amount as it was before it reached the account ("Original Amount"), or a part of one ("Fee Amount"): not what the account paid. */
const NOT_THE_PAYMENT = /\b(original|foreign|local|fees?|vat|tax|commission|cashback)\b/;
/** The amount in the account's own currency, beside the one the shop asked for. */
const BILLED = /\b(billing|billed|settlement|settled)\b/;
/** Which of several columns is the account's own amount: the lowest. */
const amountRank = (header: string) => (BILLED.test(header) ? 0 : NOT_THE_PAYMENT.test(header) ? 2 : 1);
/** Header words for the description, strongest first. */
const DESCRIPTION_HINTS = [/description|details|narrative|particulars|memo/, /payee|merchant|name|counter ?party/, /reference|transaction/];

/**
 * Columns for a layout no profile knows, worked out from its header and rows. `accountType` is the
 * account the file is going to, when known.
 */
export function suggestMapping(rows: string[][], opts: { accountType?: AccountType | undefined } = {}): MappingSuggestion | null {
  if (rows.length < 2) return null;
  // Header: the first row whose following row contains a date and which itself has no dates.
  let headerIndex = 0;
  for (let i = 0; i < Math.min(rows.length - 1, 30); i++) {
    const row = rows[i]!;
    const next = rows[i + 1]!;
    const hasDateBelow = next.some((c) => parseFlexibleDate(c));
    const isTexty = row.filter(Boolean).length >= 2 && !row.some((c) => parseFlexibleDate(c)) && row.filter((c) => parseAmount(c) !== null).length <= 1;
    if (hasDateBelow && isTexty) {
      headerIndex = i;
      break;
    }
  }
  const headers = rows[headerIndex]!;
  const data = rows.slice(headerIndex + 1).filter((r) => r.length >= 2);
  const sample = data.slice(0, 8);
  const n = Math.max(1, Math.min(data.length, 200));
  const stats = headers.map((h, i) => {
    let dates = 0;
    let amounts = 0;
    let textLen = 0;
    for (const r of data.slice(0, 200)) {
      const v = r[i] ?? '';
      if (parseFlexibleDate(v)) dates++;
      else if (parseAmount(v) !== null) amounts++;
      else if (!NOTHING.test(v.trim())) textLen += v.length;
    }
    return { header: h, norm: normHeader(h), dateRatio: dates / n, amountRatio: amounts / n, avgText: textLen / n };
  });
  const pick = (hint: RegExp, pred: (s: (typeof stats)[number]) => boolean) => stats.find((s) => hint.test(s.norm) && pred(s));
  const date = pick(HINTS.date!, (s) => s.dateRatio > 0.7) ?? stats.find((s) => s.dateRatio > 0.9);
  // Money out and money in each in a column of its own: neither is the file's one amount, though one is
  // often full enough to pass for it. A column with nothing in it still counts beside one that has amounts.
  const holds = (s: (typeof stats)[number]) => s.amountRatio > 0.05;
  type Stat = (typeof stats)[number];
  const side = (hint: RegExp, other: RegExp) =>
    stats
      .filter((s) => hint.test(s.norm) && !other.test(s.norm) && !notMoney(s.norm) && s.dateRatio === 0 && (holds(s) || s.avgText === 0))
      .sort((a, b) => Number(holds(b)) - Number(holds(a)) || amountRank(a.norm) - amountRank(b.norm))[0];
  const [out, into] = [side(MONEY_OUT, MONEY_IN), side(MONEY_IN, MONEY_OUT)];
  // A payment goes one way: two columns with amounts on the same rows are not the two sides of it.
  const onSameRows = (a: Stat, b: Stat) => data.slice(0, 200).filter((r) => [a, b].every((s) => parseAmount(r[stats.indexOf(s)]))).length / n > 0.05;
  const pair = out && into && (holds(out) || holds(into)) && !onSameRows(out, into) ? { out, into } : undefined;
  const named = stats.filter((s) => HINTS.amount!.test(s.norm) && s.amountRatio > 0.5 && !/balance/.test(s.norm)).sort((a, b) => amountRank(a.norm) - amountRank(b.norm))[0];
  // Money out and in say more than an amount that is not the account's own.
  const amount = pair && named && (named === pair.out || named === pair.into || amountRank(named.norm) === 2) ? undefined : named;
  const debit = amount ? undefined : (pair?.out ?? pick(HINTS.debit!, (s) => holds(s) && !notMoney(s.norm)));
  const credit = amount ? undefined : (pair?.into ?? pick(HINTS.credit!, (s) => holds(s) && s !== debit && !notMoney(s.norm)));
  const balance = pick(HINTS.balance!, (s) => s.amountRatio > 0.5);
  // The description: a column named for it first, then one naming the other party, then any other
  // text column the hints allow. A column that is the transaction's type ("Transaction Type": Transfer,
  // Payment…) is never it while another will do: Chase's export has both.
  const typeLike = (s: (typeof stats)[number]) => HINTS.type!.test(s.norm);
  const description =
    DESCRIPTION_HINTS.map((hint) => pick(hint, (s) => s.avgText > 3 && !typeLike(s))).find(Boolean) ??
    pick(HINTS.description!, (s) => s.avgText > 3) ??
    [...stats].sort((a, b) => b.avgText - a.avgText).find((s) => s.avgText > 3);
  // The currency of the amount that is read, never the one a payment was in before it was exchanged.
  const plainCurrency = pick(HINTS.currency!, (s) => amountRank(s.norm) < 2);
  const billed = amount && BILLED.test(amount.norm);
  const billedCurrency = billed ? stats.find((s) => BILLED.test(s.norm) && /currency|ccy/.test(s.norm)) : undefined;
  // "Amount, Currency, Billing Amount": the currency may be the other amount's, so you are asked.
  const unsureCurrency = billed && !billedCurrency && plainCurrency && stats.some((s) => s !== amount && HINTS.amount!.test(s.norm) && s.amountRatio > 0.5);
  const currency = unsureCurrency ? undefined : (billedCurrency ?? plainCurrency);
  const category = pick(HINTS.category!, () => true);
  const time = pick(HINTS.time!, () => true);
  const type = pick(HINTS.type!, (s) => s !== description);
  if (!date || !description) return null;
  const profile = withDirection(rows, headerIndex, {
    id: 'custom',
    name: 'Custom mapping',
    headerSignature: headers.filter(Boolean).map(normHeader),
    dateOrder: 'auto',
    amountSign: 'normal',
    columns: {
      date: date.header,
      description: [description.header],
      ...(amount ? { amount: amount.header } : {}),
      ...(debit ? { debit: debit.header } : {}),
      ...(credit ? { credit: credit.header } : {}),
      ...(balance ? { balance: balance.header } : {}),
      ...(currency ? { currency: currency.header } : {}),
      ...(category ? { category: category.header } : {}),
      ...(time ? { time: time.header } : {}),
      ...(type ? { type: type.header } : {}),
    },
  });
  // A card's own export shows purchases as positive and payments to the card as negative. For a
  // file going to a credit card, one amount column is read that way round when its rows fail the
  // card-signs check as they stand and pass it flipped (docs/INGESTION.md).
  if (opts.accountType === 'credit_card' && amount && readsCardStyle(rows, headerIndex, profile)) profile.amountSign = 'inverted';
  const sure = amount ? amountRank(amount.norm) < 2 && !unsureCurrency : debit && credit && !onSameRows(debit, credit);
  const confident = Boolean(sure) && /date/.test(date.norm);
  return { profile, headerIndex, headers, sample, confident };
}

/**
 * A built-in layout that names no bank (Date / Description / Amount) says nothing about which way
 * round its signs are. For a file going to a credit card, it is read card style on the same rule as
 * columns worked out automatically. A bank's layout is kept as it is, and so is one you saved, but for a
 * column that says debit or credit when the file prints its own signs (`withoutDirection`).
 */
export function withCardSigns(rows: string[][], match: ProfileMatch, accountType: AccountType | undefined): SignedMatch {
  const p = match.profile;
  if (!p.builtin) return withoutDirection(rows, match, accountType);
  if (accountType !== 'credit_card' || !namesNoBank(match)) return match;
  return readsCardStyle(rows, match.headerIndex, p) ? { ...match, profile: { ...p, amountSign: 'inverted' } } : match;
}

function readsCardStyle(rows: string[][], headerIndex: number, profile: CsvProfile): boolean {
  const txs = parseWithProfile(rows, { profile, headerIndex, headerless: false }).extraction.accounts.flatMap((a) => a.transactions);
  const asRead = cardSigns(txs);
  return asRead !== null && asRead.verdict !== 'ok' && cardSigns(txs.map((t) => ({ ...t, amount: -t.amount })))?.verdict === 'ok';
}
