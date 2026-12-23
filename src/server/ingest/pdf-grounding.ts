// What a model read of a PDF, looked for in the PDF's own text (docs/INGESTION.md, "Figures and the
// document's own text"). A PDF made by a bank has its words as text, so a figure read from it is
// printed there: one that is not anywhere in it was probably misread, and is marked for you to look
// at. It is never put right by itself (DECISIONS, 2026-12-01): the text can lack what a picture shows.
// Where each figure is printed is kept too, as the page it is on.
//
// Pure: it works on the text `pdftotext -layout` gives, one form feed after each page.

import { formatDate, makeDate, type ISODate } from '../../shared/dates';
import { formatMoney, toMinor } from '../../shared/money';
import type { Draft, ExtractedAccount, ExtractedFigure, ExtractedTransaction } from '../../shared/schema';

/** A page with fewer characters than this is a picture (a scan), or nearly blank. */
const PAGE_CHARACTERS = 40;
/** And a document with fewer than this a page, on average, is a scan with a footer on it. */
const DOCUMENT_CHARACTERS = 80;

/** An amount printed on a line: how it is signed, and whether it is certainly an amount. */
interface PrintedMoney {
  page: number;
  line: number;
  sign: 'minus' | 'plus' | null;
  /** Written as money (pence, a currency sign, thousands commas), not a bare whole number. */
  certain: boolean;
}

/** A day printed: its month and day, with its year when the text gives one. */
interface PrintedDay {
  line: number;
  monthDay: string;
  year?: number;
}

export interface TextIndex {
  pages: { page: number; lines: string[]; characters: number }[];
  /** Every page has text enough to look in, and there is an amount on some page. */
  searchable: boolean;
  money: ReadonlyMap<number, readonly PrintedMoney[]>;
  days: readonly PrintedDay[];
  /** "September 2026", as "2026-09". */
  months: ReadonlySet<string>;
  /** "Today" or "Yesterday": days worked out from when it was made. */
  relative: boolean;
  /** Every line of every page, in order: the numbers above are places in it. */
  lines: { page: number; text: string }[];
}

const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthOf = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
const pad = (n: number) => String(n).padStart(2, '0');
const fullYear = (y: string | undefined) => (y === undefined ? undefined : y.length === 2 ? 2000 + Number(y) : Number(y));

/** One kind of space, and of dash, as amounts and dates are written with several. */
const plain = (line: string) => line.replace(/[^\S\n]/g, ' ').replace(/[‐‑‒–—―−]/g, '-');

const DAY_PATTERNS: { re: RegExp; read: (m: RegExpMatchArray) => [day: number, month: number, year?: number | undefined][] }[] = [
  { re: /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g, read: (m) => [[+m[3]!, +m[2]!, +m[1]!]] },
  // Day first, and month first too: what the reader made of the order is for the other checks.
  { re: /(?<![\d/.-])(\d{1,2}) ?([/.-]) ?(\d{1,2}) ?\2 ?(\d{4}|\d{2})(?!\d)/g, read: (m) => [[+m[1]!, +m[3]!, fullYear(m[4])], [+m[3]!, +m[1]!, fullYear(m[4])]] },
  { re: /(?<![\d/-])(\d{1,2})([/-])(\d{1,2})(?![\d/-])/g, read: (m) => [[+m[1]!, +m[3]!], [+m[3]!, +m[1]!]] },
  { re: new RegExp(`(?<![\\d.,])(\\d{1,2})(?:st|nd|rd|th)?[ -]*${MONTH}\\.?,?(?:[ '-]*(\\d{4}|\\d{2})(?![\\d.,]\\d|\\d|[/:-]\\d))?`, 'gi'), read: (m) => [[+m[1]!, monthOf(m[2]!), fullYear(m[3])]] },
  { re: new RegExp(`\\b${MONTH}\\.? (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?(?![\\d.,]\\d|\\d)`, 'gi'), read: (m) => [[+m[2]!, monthOf(m[1]!), fullYear(m[3])]] },
  { re: /(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/g, read: (m) => [[+m[3]!, +m[2]!, +m[1]!]] },
];

function daysOn(text: string, line: number): PrintedDay[] {
  const out: PrintedDay[] = [];
  for (const { re, read } of DAY_PATTERNS) {
    for (const m of text.matchAll(re)) {
      for (const [d, mo, y] of read(m)) if (makeDate(y ?? 2024, mo, d)) out.push({ line, monthDay: `${pad(mo)}-${pad(d)}`, ...(y !== undefined ? { year: y } : {}) });
    }
  }
  return out;
}

/** The text without its dates and times, so their digits are no amounts. */
const withoutDays = (text: string) =>
  [/(?<!\d)\d{4}-\d{1,2}-\d{1,2}(?!\d)/g, /(?<![\d.,])\d{1,2} ?([/.-]) ?\d{1,2} ?\1 ?(?:\d{4}|\d{2})(?![\d,]|\.\d)/g, /(?<![\d.,])\d{1,2}\/\d{1,2}(?![\d/])/g, /(?<![\d:])\d{1,2}:\d{2}(?::\d{2})?(?!\d)/g].reduce((t, re) => t.replace(re, (s) => ' '.repeat(s.length)), text);

const AMOUNT = /([-(]?) ?([£$€]?) ?(-?)(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?![\d])(\)| ?-(?![\d\w]))?(?: ?(CR|DR|OD|D|C)\b)?/g;
/** Other ways the same digits are laid out: spaces for thousands, 1.234,56, pence in a box of their own. */
const LOOSE: [RegExp, (m: RegExpMatchArray) => number][] = [
  [/(?<![\d.,])\d{1,3}(?: \d{3})+(?:\.\d{2})?(?!\d)/g, (m) => Number(m[0].replace(/ /g, ''))],
  [/(?<![\d.,])(\d{1,3}(?:\.\d{3})*),(\d{2})(?!\d)/g, (m) => Number(`${m[1]!.replace(/\./g, '')}.${m[2]}`)],
  [/(?<![\d.])(\d[\d,]*) {1,4}(\d{2})(?![\d.,])/g, (m) => Number(`${m[1]!.replace(/,/g, '')}.${m[2]}`)],
];

/** The text a PDF gives, page by page, with every amount and day on it, to look figures up in. */
export function indexText(layout: string): TextIndex {
  // pdftotext ends every page with a form feed, the last one too.
  const pages = layout.replace(/\f$/, '').split('\f').map((text, i) => ({ page: i + 1, lines: text.split('\n').map(plain), characters: text.replace(/\s/g, '').length }));
  const money = new Map<number, PrintedMoney[]>();
  const days: PrintedDay[] = [];
  const months = new Set<string>();
  const lines: TextIndex['lines'] = [];
  const add = (value: number, at: PrintedMoney) => {
    if (!Number.isFinite(value)) return;
    const k = Math.abs(toMinor(value));
    (money.get(k) ?? money.set(k, []).get(k)!).push(at);
  };
  let written = 0;
  for (const p of pages) {
    for (const text of p.lines) {
      const line = lines.length;
      lines.push({ page: p.page, text });
      if (!text.trim()) continue;
      days.push(...daysOn(text, line));
      for (const m of text.matchAll(new RegExp(`\\b${MONTH}\\.?,? '?(\\d{4}|\\d{2})(?!\\d)`, 'gi'))) months.add(`${fullYear(m[2])}-${pad(monthOf(m[1]!))}`);
      const rest = withoutDays(text);
      for (const m of rest.matchAll(AMOUNT)) {
        const [, before, symbol, inside, digits, after, marker] = m;
        const start = m.index + m[0].indexOf(digits!);
        // Digits inside a longer number or word (a reference, a decimal cut short) are no amount.
        if (/[\w.,/]/.test(rest[start - 1] ?? '') || /^[./]\d/.test(rest.slice(start + digits!.length))) {
          if (!symbol) continue;
        }
        const minus = before === '-' || before === '(' || inside === '-' || after?.trim() === '-' || /^(DR|OD|D)$/.test(marker ?? '');
        const plus = /\+ ?[£$€]?$/.test(rest.slice(0, start)) || /^(CR|C)$/.test(marker ?? '');
        const certain = Boolean(symbol) || /\.\d{2}$|,\d{3}/.test(digits!);
        if (certain) written++;
        add(Number(digits!.replace(/,/g, '')), { page: p.page, line, sign: minus ? 'minus' : plus ? 'plus' : null, certain });
      }
      for (const [re, read] of LOOSE) for (const m of rest.matchAll(re)) add(read(m), { page: p.page, line, sign: null, certain: false });
    }
  }
  const characters = pages.reduce((n, p) => n + p.characters, 0);
  return {
    pages,
    searchable: written > 0 && pages.every((p) => p.characters >= PAGE_CHARACTERS) && characters / pages.length >= DOCUMENT_CHARACTERS,
    money,
    days,
    months,
    relative: /\b(today|yesterday)\b/i.test(layout),
    lines,
  };
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));

/** Is this day printed: with this year or none, or as a day under its month's heading? */
export function printsDay(index: TextIndex, date: ISODate): boolean {
  const [year, monthDay, month] = [Number(date.slice(0, 4)), date.slice(5), date.slice(0, 7)];
  if (index.days.some((d) => d.monthDay === monthDay && (d.year === undefined || d.year === year))) return true;
  if (index.relative) return true;
  if (!index.months.has(month)) return false;
  const day = Number(date.slice(8));
  const last = new Date(Date.UTC(year, Number(date.slice(5, 7)), 0)).getUTCDate();
  // "September 2026" gives its first and last days; any other has to be there as a number.
  return day === 1 || day === last || index.lines.some((l) => new RegExp(`(?<![\\d.,/£$€])0?${day}(?![\\d.,/])`).test(l.text));
}

export interface Placed {
  sourcePage?: number;
  /** What of it the text does not print, in words; none when all is there. */
  missing: string[];
}

/** Looks one reading's figures up in its document's text, each printed amount standing for one row. */
export class Grounder {
  checked = 0;
  found = 0;
  private readonly used = new Set<string>();

  /** `doubt`: what is not in the text is said to be missing; else only pages are given (a scan, a form, a page read by rule). */
  constructor(
    private readonly index: TextIndex,
    private readonly doubt: boolean,
  ) {}

  /** Whether an amount is anywhere in the text, counted. Nothing at all is often printed as a dash, or left out. */
  private has(value: number | null | undefined): boolean {
    if (value === null || value === undefined || toMinor(value) === 0) return true;
    this.checked++;
    const there = this.index.money.has(Math.abs(toMinor(value)));
    if (there) this.found++;
    return there;
  }

  private hasDay(date: ISODate | null | undefined): boolean {
    if (!date) return true;
    this.checked++;
    const there = printsDay(this.index, date);
    if (there) this.found++;
    return there;
  }

  /** Where an amount is printed: the place whose line says most of the rest. */
  private placeOf(value: number, about: { date?: ISODate; text?: string; beside?: number | null; once?: boolean }): number | undefined {
    const k = Math.abs(toMinor(value));
    const said = words(about.text ?? '');
    let best: { at: PrintedMoney; score: number } | undefined;
    for (const at of this.index.money.get(k) ?? []) {
      if (about.once && this.used.has(`${k}:${at.line}`)) continue;
      const line = this.index.lines[at.line]!;
      const near = words(`${line.text} ${this.index.lines[at.line + 1]?.page === line.page ? this.index.lines[at.line + 1]!.text : ''}`);
      const monthDay = about.date?.slice(5);
      const score =
        (monthDay && this.index.days.some((d) => d.line === at.line && d.monthDay === monthDay) ? 4 : 0) +
        (about.beside != null && this.index.money.get(Math.abs(toMinor(about.beside)))?.some((b) => b.line === at.line) ? 4 : 0) +
        (said.size ? (3 * [...said].filter((w) => near.has(w)).length) / said.size : 0) +
        (at.certain ? 1 : 0);
      if (!best || score > best.score) best = { at, score };
    }
    if (best && about.once) this.used.add(`${k}:${best.at.line}`);
    return best?.at.page;
  }

  private placed(sourcePage: number | undefined, missing: string[]): Placed {
    return { ...(sourcePage !== undefined ? { sourcePage } : {}), missing: this.doubt ? missing : [] };
  }

  row(t: Pick<ExtractedTransaction, 'date' | 'amount' | 'description' | 'balanceAfter'>, currency: string): Placed {
    const missing = [
      ...(this.has(t.amount) ? [] : [`its amount (${formatMoney(Math.abs(t.amount), { currency })})`]),
      ...(this.has(t.balanceAfter) ? [] : [`the balance after it (${formatMoney(t.balanceAfter!, { currency })})`]),
      ...(this.hasDay(t.date) ? [] : [`its date (${formatDate(t.date)})`]),
    ];
    return this.placed(this.placeOf(t.amount, { date: t.date, text: t.description, beside: t.balanceAfter, once: true }), missing);
  }

  account(acc: ExtractedAccount, currency: string): Placed {
    const money: [string, number | null][] = [
      ['the opening balance', acc.openingBalance],
      ['the balance', acc.closingBalance],
      ['the cash', acc.cashBalance],
      ['the total paid in', acc.contributionsToDate],
      ['the LISA bonus', acc.governmentBonusToDate],
      ['what was paid in this tax year', acc.taxYearContributions],
      ['the interest added this tax year', acc.taxYearInterest],
      ['the income per year', acc.annualIncome],
    ];
    const missing = money.flatMap(([what, v]) => (this.has(v) ? [] : [`${what} (${formatMoney(v!, { currency })})`]));
    if (acc.closingBalance !== null && !this.hasDay(acc.balanceDate)) missing.push(`the balance’s date (${formatDate(acc.balanceDate!)})`);
    const main = acc.closingBalance ?? acc.cashBalance ?? acc.openingBalance;
    const text = `balance value total closing ${acc.accountName ?? ''}`;
    return this.placed(main !== null ? this.placeOf(main, { ...(acc.balanceDate ? { date: acc.balanceDate } : {}), text }) : undefined, missing);
  }

  figure(f: Pick<ExtractedFigure, 'kind' | 'label' | 'amount'>, currency: string): Placed {
    // A timesheet's pay may be its days added up, as the reader is told to when it prints no total.
    const missing = f.kind === 'earned_pay' || this.has(f.amount) ? [] : [formatMoney(f.amount, { currency })];
    return this.placed(this.placeOf(f.amount, { text: f.label }), missing);
  }
}

/** "Not in the document’s own text: its amount (£12.34). Check it against the document." */
export const missingNote = (missing: readonly string[]) => `Not in the document’s own text: ${missing.join(', ')}. Check it against the document.`;

// ─── What the text alone says of the whole document ───────────────────────────────────────────────

/** Lines that read as a statement's row: they begin with a day and have an amount. */
function datedRows(index: TextIndex): { starting: number[]; other: number[] } {
  const withMoney = new Set([...index.money.values()].flatMap((list) => list.filter((m) => m.certain).map((m) => m.line)));
  const starting: number[] = [];
  const other: number[] = [];
  for (const line of new Set(index.days.map((d) => d.line))) {
    if (!withMoney.has(line)) continue;
    const begins = new RegExp(`^\\s*(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,? )?(?:\\d{1,4}[/.-]\\d{1,2}|\\d{1,2}(?:st|nd|rd|th)?[ -]?${MONTH}\\b|${MONTH}\\.? \\d{1,2}\\b(?!\\d))`, 'i');
    (begins.test(index.lines[line]!.text) ? starting : other).push(line);
  }
  return { starting, other };
}

/** A label that says what an account holds or owes. */
const BALANCE_WORDS = /\b(balance|valuation|account value|total value|current value|value of (?:your|the)|amount (?:owed|outstanding|due)|you owe|outstanding)\b/i;

/**
 * Does a document's own text show that it is totals only (a year's spending by category): every page
 * has text, there are amounts, and none of them is a statement's row or a balance? Then a reading that
 * found nothing to record has nothing for a second one to find.
 */
export function totalsOnly(index: TextIndex): boolean {
  if (!index.searchable) return false;
  const { starting, other } = datedRows(index);
  // "Your largest purchase, 14 March 2025: £250.00" is one line; two or more could be a list.
  if (starting.length || other.length > 1) return false;
  const withMoney = new Set([...index.money.values()].flatMap((list) => list.filter((m) => m.certain).map((m) => m.line)));
  return ![...withMoney].some((line) => BALANCE_WORDS.test(index.lines[line]!.text));
}

/**
 * The sections whose rows the text prints in full, for rows no balance or total can check: every row's
 * day, words and amount are on one line of it, signed as they were read, and it has no other row. The
 * sign has to be printed: "12.34" alone does not say which way money went.
 */
export function rowsInFull(index: TextIndex, draft: Draft): Set<string> {
  const out = new Set<string>();
  if (!index.searchable) return out;
  const rows = draft.sections.reduce((n, s) => n + s.transactions.length, 0);
  const { starting, other } = datedRows(index);
  if (!rows || starting.length + other.length !== rows) return out;
  const used = new Set<number>();
  for (const s of draft.sections) {
    const signed = s.transactions.some((t) => t.amount < 0);
    const all = s.transactions.every((t) => {
      const said = [...words(t.description)];
      const at = (index.money.get(Math.abs(toMinor(t.amount))) ?? []).find(
        (m) =>
          !used.has(m.line) &&
          m.certain &&
          (t.amount < 0 ? m.sign === 'minus' : m.sign === 'plus' || (signed && m.sign === null)) &&
          index.days.some((d) => d.line === m.line && d.monthDay === t.date.slice(5) && (d.year === undefined || d.year === Number(t.date.slice(0, 4)))) &&
          said.filter((w) => words(index.lines[m.line]!.text).has(w)).length * 2 >= said.length,
      );
      if (at) used.add(at.line);
      return at !== undefined;
    });
    if (s.transactions.length && all) out.add(s.key);
  }
  return out;
}
