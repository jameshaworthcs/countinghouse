// The last four digits a model reads of an account's number, checked against the PDF's own text
// (docs/INGESTION.md, "Account numbers"). One wrong digit counts against the right account, and
// nothing else on a document that adds up would say so. A number the text does not print may still
// be right (in a picture, or written in by hand), so it is not corrected: it is left out of
// everything that would use it, and you look at it.

import type { Draft, Extraction, ExtractedAccount, ExtractedFigure } from '../../shared/schema';

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const YEAR = '(?:19|20)\\d{2}';
/** Dates, tax years, sort codes and amounts: their digits are no account's number. */
const OTHER_NUMBERS = new RegExp(
  [
    '(?<!\\d)\\d{4}-\\d{2}-\\d{2}(?!\\d)', // 2026-05-02
    '(?<!\\d)\\d{1,2} ?([/.-]) ?\\d{1,2} ?\\1 ?(?:\\d{4}|\\d{2})(?!\\d)', // 02/05/2026, 12-34-56, 12 - 34 - 56
    `(?<!\\d)${YEAR} ?[/-] ?(?:${YEAR}|\\d{2})(?!\\d)`, // 2026/27, 2026-2027
    `(?<!\\d)\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH},?\\s+${YEAR}(?!\\d)`, // 2 May 2026
    `\\b${MONTH}\\s+(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?${YEAR}(?!\\d)`, // May 2026, May 2, 2026
    '[£$€]\\s?\\d[\\d,]*(?:\\.\\d+)?', // £1,234.56
    '(?<![\\d,])\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?(?!\\d)', // 1,234
    '(?<!\\d)\\d+\\.\\d+(?!\\d)', // 100.00
  ].join('|'),
  'gi',
);

/**
 * Does the text print a number ending in these digits? A space or two, or a dash, can come between
 * them, and anything before them (a longer number, or what hides it: "••••8321"). Not when a letter,
 * or a dash and more digits, follows: the number does not end there.
 */
export function printsEnding(text: string, digits: string): boolean {
  // Every kind of space on a line, and of dash, as one.
  const plain = text
    .replace(/[^\S\r\n]/g, ' ')
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(OTHER_NUMBERS, ' | ');
  return new RegExp(`${[...digits].join('(?: ?- ?| {1,2})?')}(?![\\p{L}\\d]| ?- ?\\d)`, 'u').test(plain);
}

const missing = (text: string, digits: string | null | undefined): digits is string => Boolean(digits && /^\d+$/.test(digits) && !printsEnding(text, digits));

export interface PrintedNumbers {
  extraction: Extraction;
  /** The last four digits that put an account or figure of `extraction` in doubt: the text does not print them. */
  notPrinted: Map<ExtractedAccount | ExtractedFigure, string>;
  /** Every number in doubt, whichever reading gave it. */
  inDoubt: string[];
}

/** What else is known of a document's numbers, beside the reading drafted. */
export interface OtherReadings {
  /** The other reading kept. */
  other?: Extraction | undefined;
  /** Numbers in doubt that only a reading set aside gave: looked for in the text then, so in doubt with or without it now. */
  aside?: readonly string[] | undefined;
}

/**
 * A reading without the account numbers its PDF's text does not print. As it is, with no text to
 * check. A reading that gives no number settles nothing: when another gave one that is not printed
 * and this one did not, it could be of any account here with no number (or any such figure of its
 * kind). Places are not compared: two readings can find different accounts, and one can be split.
 */
export function withPrintedNumbers(read: Extraction, text: string | undefined, { other, aside = [] }: OtherReadings = {}): PrintedNumbers {
  const notPrinted: PrintedNumbers['notPrinted'] = new Map();
  if (!text && !aside.length) return { extraction: read, notPrinted, inDoubt: [] };
  const doubts = (list: readonly (string | null | undefined)[]) => (text ? list.filter((d) => missing(text, d)) : []);
  const ownAccounts = doubts(read.accounts.map((a) => a.last4));
  const carried = [...doubts((other?.accounts ?? []).map((a) => a.last4)), ...aside].find((d) => !ownAccounts.includes(d));
  const carriedFigure = (kind: string) => {
    const own = doubts(read.figures.map((f) => f.accountLast4));
    return [...doubts((other?.figures ?? []).map((f) => (f.kind === kind ? f.accountLast4 : null))), ...aside].find((d) => !own.includes(d));
  };
  const accounts = read.accounts.map((a) => {
    const digits = a.last4 ? doubts([a.last4])[0] : carried;
    if (!digits) return a;
    const without = { ...a, last4: null };
    notPrinted.set(without, digits);
    return without;
  });
  const figures = read.figures.map((f) => {
    const digits = f.accountLast4 ? doubts([f.accountLast4])[0] : carriedFigure(f.kind);
    if (!digits) return f;
    const without = { ...f, accountLast4: null };
    notPrinted.set(without, digits);
    return without;
  });
  const inDoubt = [...new Set([...numbersInDoubt(read, text), ...(other ? numbersInDoubt(other, text) : []), ...aside])];
  return { extraction: notPrinted.size ? { ...read, accounts, figures } : read, notPrinted, inDoubt };
}

/** The account numbers a reading gives that its PDF's text does not print. */
export function numbersInDoubt(read: Extraction, text: string | undefined): string[] {
  if (!text) return [];
  return [...new Set([...read.accounts.map((a) => a.last4), ...read.figures.map((f) => f.accountLast4)].filter((d) => missing(text, d)))];
}

/** Says so beside a draft: which part each is of may not be known. */
export const doubtNote = (digits: readonly string[]) =>
  `${digits.length === 1 ? 'An account number' : 'Account numbers'} read as ending ${digits.join(', ')} ${digits.length === 1 ? 'isn’t' : 'aren’t'} in the document’s own text, so not used. Check the account of everything here, tax figures included, against the document.`;

/** Is a number of the document in doubt? Then you look at the import before any of it is recorded or put away. */
export function hasNumberInDoubt(draft: Draft): boolean {
  return Boolean(draft.numbersInDoubt?.length);
}

/**
 * A draft made before numbers were checked, or sent by a page opened then, marked as drafting it now
 * would mark it, so it is held and no account learns a number in doubt. Your account and changes
 * stay. A tax figure's account goes: it was matched by the number, and you are not shown it.
 */
export function markNotPrinted(draft: Draft, text: string | undefined, reading?: Extraction, others: OtherReadings = {}): Draft {
  if (!(draft.sections.length || draft.figures.length)) return draft;
  const { extraction, notPrinted, inDoubt } = reading ? withPrintedNumbers(reading, text, others) : { extraction: undefined, notPrinted: undefined, inDoubt: others.aside ?? [] };
  // A section with no number is one of the accounts with none: all of those are in doubt, or none is.
  const carried = extraction?.accounts.flatMap((a, i) => (!reading?.accounts[i]?.last4 && notPrinted?.get(a) ? [notPrinted.get(a)!] : []))[0];
  let changed = false;
  const sections = draft.sections.map((s) => {
    const { last4, ...detected } = s.detected;
    if (s.numberNotPrinted || s.fromSchedule) return s;
    const digits = last4 ? (text && missing(text, last4) ? last4 : undefined) : carried;
    if (!digits) return s;
    changed = true;
    if (s.target.mode !== 'new' || s.target.account.last4 !== digits) return { ...s, detected, numberNotPrinted: digits };
    const { last4: _last4, ...account } = s.target.account;
    return { ...s, detected, target: { ...s.target, account }, numberNotPrinted: digits };
  });
  const figures = draft.figures.map((f) => {
    const read = extraction?.figures[Number(/^f(\d+)$/.exec(f.key)?.[1] ?? -1)];
    const digits = f.numberNotPrinted ?? (read && notPrinted?.get(read));
    if (!digits || (f.numberNotPrinted && !f.accountId)) return f;
    changed = true;
    const { accountId: _accountId, ...rest } = f;
    return { ...rest, numberNotPrinted: digits };
  });
  const known = draft.numbersInDoubt ?? [];
  const marked = [...sections, ...figures].flatMap((part) => (part.numberNotPrinted ? [part.numberNotPrinted] : []));
  const all = [...new Set([...known, ...inDoubt, ...marked])];
  if (!changed && all.length === known.length) return draft;
  return { ...draft, sections, figures, numbersInDoubt: all, notes: [...draft.notes.filter((n) => n !== doubtNote(known)), doubtNote(all)] };
}
