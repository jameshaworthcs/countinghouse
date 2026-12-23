// What a model read of a PDF, looked for in the PDF's own text (docs/INGESTION.md, "Figures and the
// document's own text"). A PDF made by a bank has its words as text, so a figure read from it is
// printed there: one that is not anywhere in it was probably misread, and is marked for you to look
// at. It is never put right by itself (DECISIONS, 2026-12-01): the text can lack what a picture shows.
// Where each figure is printed is kept too, as the page it is on.
//
// Pure: it works on the text `pdftotext -layout` gives, one form feed after each page.

import { formatDate, makeDate, type ISODate } from '../../shared/dates';
import { formatMoney, toMinor } from '../../shared/money';
import type { Draft, DraftSection, ExtractedAccount, ExtractedFigure, ExtractedTransaction } from '../../shared/schema';

/** A page with fewer characters than this is a picture (a scan), or nearly blank. */
const PAGE_CHARACTERS = 40;
/** And a document with fewer than this a page, on average, is a scan with a footer on it. */
const DOCUMENT_CHARACTERS = 80;

/** An amount printed on a line: how it is signed, and whether it is certainly an amount. */
interface PrintedMoney {
  page: number;
  line: number;
  /** In pence, without its sign. */
  pence: number;
  sign: 'minus' | 'plus' | null;
  /** Its sign is CR or DR, which says whose money it is on any account; "-" on a card's bill can be money back. */
  marked?: true;
  /** Written as money (pence, a currency sign, thousands commas), not a bare whole number. */
  certain: boolean;
}

/** A day printed: its month and day, with its year when the text gives one. */
interface PrintedDay {
  line: number;
  monthDay: string;
  year?: number;
  /** "03/04/2026" as 4 March: the way it is seldom meant here. */
  monthFirst?: true;
}

interface TextLine {
  page: number;
  text: string;
  /** What is printed on it. */
  days: PrintedDay[];
  money: PrintedMoney[];
}

export interface TextIndex {
  pages: { page: number; lines: string[]; characters: number }[];
  /** Every page has text enough to look in, and there is an amount on some page. */
  searchable: boolean;
  /** Where each amount is printed, by its pence. */
  money: ReadonlyMap<number, readonly PrintedMoney[]>;
  /** The days printed, by month and day, with the years each is printed with (`undefined` for none). */
  days: ReadonlyMap<string, ReadonlySet<number | undefined>>;
  /** Numbers of one or two digits printed on their own: a day under its month's heading. */
  numbers: ReadonlySet<number>;
  /** "September 2026", as "2026-09". */
  months: ReadonlySet<string>;
  /** "Today" or "Yesterday": days worked out from when it was made. */
  relative: boolean;
  /** Every line of every page, in order: the numbers above are places in it. */
  lines: TextLine[];
}

const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthOf = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
const pad = (n: number) => String(n).padStart(2, '0');
const fullYear = (y: string | undefined) => (y === undefined ? undefined : y.length === 2 ? 2000 + Number(y) : Number(y));

/** One kind of space, and of dash, as amounts and dates are written with several. */
const plain = (line: string) => line.replace(/[^\S\n]/g, ' ').replace(/[‐‑‒–—―−]/g, '-');

const DAY_PATTERNS: { re: RegExp; read: (m: RegExpMatchArray) => [day: number, month: number, year?: number | undefined, monthFirst?: true][] }[] = [
  { re: /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g, read: (m) => [[+m[3]!, +m[2]!, +m[1]!]] },
  // Day first, and month first too: what the reader made of the order is for the other checks.
  { re: /(?<![\d/.-])(\d{1,2}) ?([/.-]) ?(\d{1,2}) ?\2 ?(\d{4}|\d{2})(?!\d)/g, read: (m) => [[+m[1]!, +m[3]!, fullYear(m[4])], [+m[3]!, +m[1]!, fullYear(m[4]), true]] },
  { re: /(?<![\d/-])(\d{1,2})([/-])(\d{1,2})(?![\d/-])/g, read: (m) => [[+m[1]!, +m[3]!], [+m[3]!, +m[1]!, undefined, true]] },
  { re: new RegExp(`(?<![\\d.,])(\\d{1,2})(?:st|nd|rd|th)?[ -]*${MONTH}\\.?,?(?:[ '-]*(\\d{4}|\\d{2})(?![\\d.,]\\d|\\d|[/:-]\\d))?`, 'gi'), read: (m) => [[+m[1]!, monthOf(m[2]!), fullYear(m[3])]] },
  { re: new RegExp(`\\b${MONTH}\\.? (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?(?![\\d.,]\\d|\\d)`, 'gi'), read: (m) => [[+m[2]!, monthOf(m[1]!), fullYear(m[3])]] },
  { re: /(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/g, read: (m) => [[+m[3]!, +m[2]!, +m[1]!]] },
];

function daysOn(text: string, line: number): PrintedDay[] {
  const out: PrintedDay[] = [];
  for (const { re, read } of DAY_PATTERNS) {
    for (const m of text.matchAll(re)) {
      for (const [d, mo, y, monthFirst] of read(m)) if (makeDate(y ?? 2024, mo, d) && !(monthFirst && d === mo)) out.push({ line, monthDay: `${pad(mo)}-${pad(d)}`, ...(y !== undefined ? { year: y } : {}), ...(monthFirst ? { monthFirst } : {}) });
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
  // Looked for at every number, as the one before can be in the next column ("17430  80 10" is £80.10).
  [/(?<![\d.,])(?=(\d[\d,]*) {1,4}(\d{2})(?![\d.,]))/g, (m) => Number(`${m[1]!.replace(/,/g, '')}.${m[2]}`)],
];

/** The text a PDF gives, page by page, with every amount and day on it, to look figures up in. */
export function indexText(layout: string): TextIndex {
  // pdftotext ends every page with a form feed, the last one too.
  const pages = layout.replace(/\f$/, '').split('\f').map((text, i) => ({ page: i + 1, lines: text.split('\n').map(plain), characters: text.replace(/\s/g, '').length }));
  const money = new Map<number, PrintedMoney[]>();
  const days = new Map<string, Set<number | undefined>>();
  const numbers = new Set<number>();
  const months = new Set<string>();
  const lines: TextLine[] = [];
  const add = (value: number, at: Omit<PrintedMoney, 'pence'>) => {
    if (!Number.isFinite(value)) return;
    const found = { ...at, pence: Math.abs(toMinor(value)) };
    (money.get(found.pence) ?? money.set(found.pence, []).get(found.pence)!).push(found);
    lines[at.line]!.money.push(found);
  };
  let written = 0;
  for (const p of pages) {
    for (const text of p.lines) {
      const line = lines.length;
      lines.push({ page: p.page, text, days: [], money: [] });
      if (!text.trim()) continue;
      for (const d of daysOn(text, line)) {
        lines[line]!.days.push(d);
        (days.get(d.monthDay) ?? days.set(d.monthDay, new Set()).get(d.monthDay)!).add(d.year);
      }
      for (const m of text.matchAll(/(?<![\d.,/£$€])\d{1,2}(?![\d.,/])/g)) numbers.add(Number(m[0]));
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
        add(Number(digits!.replace(/,/g, '')), { page: p.page, line, sign: minus ? 'minus' : plus ? 'plus' : null, ...(/^(CR|DR|C|D)$/.test(marker ?? '') ? { marked: true as const } : {}), certain });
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
    numbers,
    months,
    relative: /\b(today|yesterday)\b/i.test(layout),
    lines,
  };
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));

/** Is this day printed: with this year or none, or as a day under its month's heading? */
export function printsDay(index: TextIndex, date: ISODate): boolean {
  const [year, monthDay, month] = [Number(date.slice(0, 4)), date.slice(5), date.slice(0, 7)];
  const years = index.days.get(monthDay);
  if (years?.has(year) || years?.has(undefined)) return true;
  if (index.relative) return true;
  if (!index.months.has(month)) return false;
  const day = Number(date.slice(8));
  const last = new Date(Date.UTC(year, Number(date.slice(5, 7)), 0)).getUTCDate();
  // "September 2026" gives its first and last days; any other has to be there as a number.
  return day === 1 || day === last || index.numbers.has(day);
}

export interface Placed {
  sourcePage?: number;
  /** What of it the text does not print, in words; none when all is there. */
  missing: string[];
}

/** Of the places one amount is printed, how many are weighed for a row: a document can print it thousands of times. */
const PLACES_WEIGHED = 40;

/** Looks one reading's figures up in its document's text, each printed amount standing for one row. */
export class Grounder {
  checked = 0;
  found = 0;
  /** The places of each amount no row has taken: all of them, and those with each day on their line. */
  private readonly left = new Map<number, { all: PrintedMoney[]; byDay: Map<string, PrintedMoney[]>; taken: Set<number> }>();
  private readonly wordsOn: (ReadonlySet<string> | undefined)[] = [];
  private readonly pageHas = new Map<number, { words: Set<string>; days: Set<string> }>();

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

  private leftOf(k: number) {
    const known = this.left.get(k);
    if (known) return known;
    const all = [...(this.index.money.get(k) ?? [])];
    const byDay = new Map<string, PrintedMoney[]>();
    for (const at of all) for (const day of new Set(this.index.lines[at.line]!.days.map((d) => d.monthDay))) (byDay.get(day) ?? byDay.set(day, []).get(day)!).push(at);
    const found = { all, byDay, taken: new Set<number>() };
    this.left.set(k, found);
    return found;
  }

  private wordsAt(line: number): ReadonlySet<string> {
    return (this.wordsOn[line] ??= words(this.index.lines[line]?.text ?? ''));
  }

  private onPage(page: number) {
    const known = this.pageHas.get(page);
    if (known) return known;
    const lines = this.index.lines.filter((l) => l.page === page);
    const found = { words: words(lines.map((l) => l.text).join(' ')), days: new Set(lines.flatMap((l) => l.days.map((d) => d.monthDay))) };
    this.pageHas.set(page, found);
    return found;
  }

  /** Where an amount is printed: the place whose line (`about`), and then whose page (`page`), says most of the rest. */
  private placeOf(value: number, about: { date?: ISODate; text?: string; beside?: number | null; once?: boolean; page?: { text?: string | null; date?: ISODate | null } }): number | undefined {
    const k = Math.abs(toMinor(value));
    const left = this.leftOf(k);
    const said = [...words(about.text ?? '')];
    const monthDay = about.date?.slice(5);
    const beside = about.beside != null ? Math.abs(toMinor(about.beside)) : undefined;
    const pageSaid = [...words(about.page?.text ?? '')];
    const pageDay = about.page?.date?.slice(5);
    const most = (monthDay ? 4 : 0) + (beside !== undefined ? 4 : 0) + (said.length ? 3 : 0) + 1 + (pageSaid.length ? 1 : 0) + (pageDay ? 1 : 0);
    const score = (at: PrintedMoney): number => {
      const line = this.index.lines[at.line]!;
      const next = this.index.lines[at.line + 1]?.page === line.page ? this.wordsAt(at.line + 1) : undefined;
      const page = pageSaid.length || pageDay ? this.onPage(at.page) : undefined;
      return (
        (monthDay && line.days.some((d) => d.monthDay === monthDay) ? 4 : 0) +
        (beside !== undefined && line.money.some((m) => m.pence === beside) ? 4 : 0) +
        (said.length ? (3 * said.filter((w) => this.wordsAt(at.line).has(w) || next?.has(w)).length) / said.length : 0) +
        (at.certain ? 1 : 0) +
        (pageSaid.length && pageSaid.every((w) => page!.words.has(w)) ? 1 : 0) +
        (pageDay && page!.days.has(pageDay) ? 1 : 0)
      );
    };
    let best: { at: PrintedMoney; score: number } | undefined;
    // On a line with its day, or with the balance beside it, then anywhere: the first of each in reading order.
    const besides = beside === undefined ? [] : (this.index.money.get(beside) ?? []).slice(0, PLACES_WEIGHED).flatMap((b) => (left.taken.has(b.line) ? [] : this.index.lines[b.line]!.money.filter((m) => m.pence === k)));
    for (const list of [monthDay ? (left.byDay.get(monthDay) ?? []) : [], besides, left.all]) {
      for (const at of list.slice(0, PLACES_WEIGHED)) {
        const s = score(at);
        if (!best || s > best.score) best = { at, score: s };
        if (best.score >= most) break;
      }
      if (best && best.score >= most) break;
    }
    if (best && about.once) {
      // Its line is this row's now.
      const { line } = best.at;
      left.taken.add(line);
      // A line can have it twice (the row's amount and the balance after it), one beside the other in the list.
      const without = (list: PrintedMoney[]) => {
        const from = list.findIndex((m) => m.line === line);
        let to = from;
        while (from >= 0 && list[to]?.line === line) to++;
        if (to > from) list.splice(from, to - from);
      };
      without(left.all);
      for (const d of this.index.lines[line]!.days) without(left.byDay.get(d.monthDay)!);
    }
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

  figure(f: Pick<ExtractedFigure, 'kind' | 'label' | 'amount'> & Partial<Pick<ExtractedFigure, 'payer' | 'periodEnd'>>, currency: string): Placed {
    // A timesheet's pay may be its days added up, as the reader is told to when it prints no total.
    const missing = f.kind === 'earned_pay' || this.has(f.amount) ? [] : [formatMoney(f.amount, { currency })];
    // Forms in one PDF can print the same amount: its own names who paid it.
    return this.placed(this.placeOf(f.amount, { text: f.label, page: { text: f.payer, date: f.periodEnd } }), missing);
  }
}

/** "Not in the document’s own text: its amount (£12.34). Check it against the document." */
export const missingNote = (missing: readonly string[]) => `Not in the document’s own text: ${missing.join(', ')}. Check it against the document.`;

// ─── What the text alone says of the whole document ───────────────────────────────────────────────

const BEGINS_WITH_DAY = new RegExp(`^\\s*(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,? )?(?:\\d{1,4}[/.-]\\d{1,2}|\\d{1,2}(?:st|nd|rd|th)?[ -]?${MONTH}\\b|${MONTH}\\.? \\d{1,2}\\b(?!\\d))`, 'i');
/** The days on a line, each once and read day first. */
const daysAt = (l: TextLine) => new Set(l.days.filter((d) => !d.monthFirst).map((d) => d.monthDay));
/** What a line says beside its days. */
const besideDays = (text: string) => DAY_PATTERNS.reduce((t, { re }) => t.replace(re, ' '), text).replace(/\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\b/gi, ' ');
const isMoney = (m: PrintedMoney) => m.certain && m.pence !== 0;
const hasMoney = (l: TextLine | undefined) => Boolean(l?.money.some(isMoney));

/** A label of something to record: what an account holds or owes, or a tax figure. */
const RECORD_WORDS = /\b(balance|valuation|account value|total value|current value|value of (?:your|the)|worth|holdings?|amount (?:owed|outstanding|due)|you owe|owing|outstanding|arrears|overdrawn|in credit|brought forward|carried forward|interest|dividends?|bonus|contributions?|pension|tax)\b/i;
/** "Savings at 5 April 2025": what there was on a day. */
const AS_AT = new RegExp(`\\b(?:at|as of|as on)\\s+(?:close (?:of business )?on\\s+)?(?:\\d{1,2}(?:st|nd|rd|th)?[ -]?${MONTH}\\b|\\d{1,2}[/.-]\\d{1,2}[/.-]\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|${MONTH}\\.? \\d{1,2}\\b)`, 'i');
/** What a year in review calls itself, and its headline totals. */
const SUMMARY_TITLE = /\b(?:annual|yearly|year[- ]end) (?:\w+ ){0,3}(?:summary|review)\b|\b(?:year|20\d{2}) in review\b|\byour (?:\w+ )?(?:year|20\d{2})\b|\bspending (?:summary|review|report)\b|\bsummary of (?:your )?(?:\w+ )?(?:year|spending)\b|\b20\d{2} (?:\w+ )?(?:summary|review)\b/i;
const HEADLINE = /\btotals?\b|\bspen[dt]\b|\bspending\b|\b(?:money|paid|payments?) (?:in|out)\b/i;
/** The one payment a year in review can name: "Your largest purchase, 14 March 2025: £250.00". */
const SUPERLATIVE = /\b(?:largest|biggest|highest|smallest|most expensive)\b/i;

/**
 * Does a document's own text show that it is totals only (a year's spending by category)? Then a reading
 * that found nothing to record has nothing for a second one to find. It has to say so itself, and
 * nothing on it may be anything else, as a statement called a summary by mistake would be put aside with
 * its payments or its balance:
 * - every page has text; it calls itself a review or summary of a year or of spending; and it has a
 *   headline total and two categories at least, each with its amount;
 * - no amount is a payment's: none is on a line with a day (but a largest purchase, or the total for a
 *   range of days), under a day's heading, or signed;
 * - no amount is a balance, a value on a day or a tax figure, with its label beside it, above it or below it.
 */
export function totalsOnly(index: TextIndex): boolean {
  if (!index.searchable) return false;
  const lines = index.lines.filter((l) => l.text.trim());
  if (!lines.some((l) => SUMMARY_TITLE.test(l.text)) || lines.some((l) => l.money.some((m) => isMoney(m) && m.sign !== null))) return false;
  let ofADay = 0;
  let headlines = 0;
  const categories = new Set<string>();
  for (const [i, l] of lines.entries()) {
    const days = daysAt(l);
    if (!hasMoney(l)) {
      // The amount of a label can be under it, or over it on a line of its own.
      const under = lines.slice(i + 1, i + 3).filter((x) => x.page === l.page);
      const over = lines[i - 1]?.page === l.page ? lines[i - 1] : undefined;
      const alone = (x: TextLine | undefined) => hasMoney(x) && !/[a-z]{3}/i.test(x!.text);
      if ((RECORD_WORDS.test(l.text) || AS_AT.test(l.text)) && (hasMoney(under[0]) || alone(under[1]) || alone(over))) return false;
      // A day on its own heads the payments of that day.
      if (days.size === 1 && BEGINS_WITH_DAY.test(l.text) && !/[a-z]{3}|\d/i.test(besideDays(l.text)) && lines.slice(i + 1, i + 5).some(hasMoney)) return false;
      continue;
    }
    if (RECORD_WORDS.test(l.text) || AS_AT.test(l.text)) return false;
    if (days.size) {
      if (BEGINS_WITH_DAY.test(l.text) || !(SUPERLATIVE.test(l.text) || (days.size > 1 && HEADLINE.test(l.text)))) return false;
      ofADay++;
    } else if (HEADLINE.test(l.text)) headlines++;
    else if (/[a-z]{3}/i.test(l.text)) categories.add(l.text.replace(/[^a-z]+/gi, ' ').trim().toLowerCase());
  }
  return ofADay <= 1 && headlines > 0 && categories.size > 1;
}

/** Headings of a column for money out and one for money in: which one an amount is under is not known here. */
const OUT_COLUMN = /\b(?:paid|money|payments?) out\b|\bdebits?\b|\bwithdrawn\b|\bwithdrawals?\b/i;
const IN_COLUMN = /\b(?:paid|money|payments?) in\b|\bcredits?\b|\bdeposits?\b|\breceipts?\b/i;

/**
 * The sections whose rows the text prints in full, for rows no balance or total can check:
 * - every row's day, words and amount are on one line of it, signed as they were read. The sign has to be
 *   printed on that amount: "12.34" does not say which way money went, whatever the others say, and nor
 *   does "-" on money you owe (a card's bill has a refund as "-£20.00"), where only CR and DR do;
 * - and every amount printed is one of those rows', or the balance after it. One that is not, on a line
 *   with a day or without (a day printed once for its rows, a description over two lines), could be a
 *   row the reader left out.
 * `yours`: is the section's account one of your own money, not a debt? Not known counts as not.
 */
export function rowsInFull(index: TextIndex, draft: Draft, yours: (s: DraftSection) => boolean): Set<string> {
  const none = new Set<string>();
  if (!index.searchable || index.lines.some((l) => !hasMoney(l) && OUT_COLUMN.test(l.text) && IN_COLUMN.test(l.text))) return none;
  const places = new Map<string, PrintedMoney[]>();
  for (const [pence, list] of index.money) {
    for (const m of list) if (m.certain) for (const day of daysAt(index.lines[m.line]!)) (places.get(`${pence}|${day}`) ?? places.set(`${pence}|${day}`, []).get(`${pence}|${day}`)!).push(m);
  }
  const taken = new Map<number, Draft['sections'][number]['transactions'][number]>();
  const wordsOn = new Map<number, ReadonlySet<string>>();
  const wordsAt = (line: number) => wordsOn.get(line) ?? wordsOn.set(line, words(index.lines[line]!.text)).get(line)!;
  const out = new Set<string>();
  for (const s of draft.sections) {
    const own = yours(s);
    if (s.transactions.length) out.add(s.key);
    for (const t of s.transactions) {
      const said = [...words(t.description)];
      const year = Number(t.date.slice(0, 4));
      const list = places.get(`${Math.abs(toMinor(t.amount))}|${t.date.slice(5)}`) ?? [];
      const at = list.findIndex((m) => {
        const line = index.lines[m.line]!;
        return (
          !taken.has(m.line) &&
          (m.marked || own) &&
          m.sign === (t.amount < 0 ? 'minus' : 'plus') &&
          line.days.some((d) => !d.monthFirst && d.monthDay === t.date.slice(5) && (d.year === undefined || d.year === year)) &&
          (said.length ? said.filter((w) => wordsAt(m.line).has(w)).length * 2 >= said.length : line.text.toLowerCase().includes(t.description.trim().toLowerCase()))
        );
      });
      // One the text does not print so leaves its amount no row's, whichever section it is of.
      if (at < 0) return none;
      taken.set(list[at]!.line, t);
      list.splice(at, 1);
    }
  }
  for (const [i, l] of index.lines.entries()) {
    const t = taken.get(i);
    const its = t ? [t.amount, t.balanceAfter, t.original?.amount].flatMap((v) => (v === undefined ? [] : [Math.abs(toMinor(v))])) : [];
    for (const m of l.money.filter(isMoney)) {
      // Each stands for one: two rows side by side can be of one amount.
      const place = its.indexOf(m.pence);
      if (place < 0) return none;
      its.splice(place, 1);
    }
    // A line that begins with a day and says more than the days or the time is a row too, whatever its amount looks like.
    if (!t && BEGINS_WITH_DAY.test(l.text) && /[a-z]{2}|\d/i.test(besideDays(l.text).replace(/\d{1,2}:\d{2}(?::\d{2})?|\bto\b/gi, ' '))) return none;
  }
  return out;
}
