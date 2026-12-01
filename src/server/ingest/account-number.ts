// The last four digits a model reads of an account's number, checked against the PDF's own text
// (docs/INGESTION.md, "Account numbers"). One wrong digit counts against the right account, and
// nothing else on a document that adds up would say so. A number the text does not print may still
// be right (in a picture, or written in by hand), so it is not corrected: it is left out of
// everything that would use it, and you look at it.

import type { Draft, Extraction, ExtractedAccount, ExtractedFigure } from '../../shared/schema';

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const YEAR = '(?:19|20)\\d{2}';
/** Dates, sort codes and amounts: their digits are no account's number. */
const OTHER_NUMBERS = new RegExp(
  [
    '(?<!\\d)\\d{4}-\\d{2}-\\d{2}(?!\\d)', // 2026-05-02
    '(?<!\\d)\\d{1,2}([/.-])\\d{1,2}\\1(?:\\d{4}|\\d{2})(?!\\d)', // 02/05/2026, 12-34-56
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
  return new RegExp(`${[...digits].join('(?:[ \\u00a0]{1,2}|[-‐‑–—])?')}(?![\\p{L}\\d]|[-‐‑–—]\\d)`, 'u').test(text.replace(OTHER_NUMBERS, ' | '));
}

const missing = (text: string, digits: string | null | undefined): digits is string => Boolean(digits && /^\d+$/.test(digits) && !printsEnding(text, digits));

export interface PrintedNumbers {
  extraction: Extraction;
  /** The last four digits left out of an account or figure of `extraction`: the text does not print them. */
  notPrinted: Map<ExtractedAccount | ExtractedFigure, string>;
}

/**
 * A reading without the account numbers its PDF's text does not print. As it is, with no text to
 * check. A reading that gives no number settles nothing: where the other reading of the document
 * (`other`) gives one that is not printed, the doubt is this one's too.
 */
export function withPrintedNumbers(read: Extraction, text: string | undefined, other?: Extraction): PrintedNumbers {
  const notPrinted: PrintedNumbers['notPrinted'] = new Map();
  if (!text) return { extraction: read, notPrinted };
  const doubt = (digits: string | null | undefined) => (missing(text, digits) ? digits : undefined);
  // Accounts pair by place, as the two readings are compared; with one more or less, any could be it.
  const paired = other?.accounts.length === read.accounts.length;
  const othersAccount = (i: number) => (paired ? doubt(other?.accounts[i]?.last4) : other?.accounts.map((a) => doubt(a.last4)).find(Boolean));
  const othersFigure = (kind: string) => other?.figures.flatMap((f) => (f.kind === kind ? [doubt(f.accountLast4)] : [])).find(Boolean);
  const accounts = read.accounts.map((a, i) => {
    const digits = a.last4 ? doubt(a.last4) : othersAccount(i);
    if (!digits) return a;
    const without = { ...a, last4: null };
    notPrinted.set(without, digits);
    return without;
  });
  const figures = read.figures.map((f) => {
    const digits = f.accountLast4 ? doubt(f.accountLast4) : othersFigure(f.kind);
    if (!digits) return f;
    const without = { ...f, accountLast4: null };
    notPrinted.set(without, digits);
    return without;
  });
  return { extraction: notPrinted.size ? { ...read, accounts, figures } : read, notPrinted };
}

/** Says which tax figure's account number is in doubt, beside the draft. */
export const figureDoubtNote = (label: string, digits: string) =>
  `${label}: its account number was read as ending ${digits}, which isn’t in the document’s own text, so it was not used to match the figure to an account. Check it against the document.`;

/**
 * A draft made before numbers were checked, or sent by a page opened then, with those in doubt
 * marked as drafting it now would mark them (`reading` and `other`: the readings kept), so it is
 * held and no account learns one. The account and everything else on it stay as you left them.
 */
export function markNotPrinted(draft: Draft, text: string | undefined, reading?: Extraction, other?: Extraction): Draft {
  if (!text) return draft;
  const { extraction, notPrinted } = reading ? withPrintedNumbers(reading, text, other) : { extraction: undefined, notPrinted: new Map<ExtractedAccount | ExtractedFigure, string>() };
  // A section is of the account in its place ("s1"); with one account, so is each part of it.
  const accounts = extraction?.accounts ?? [];
  const accountOf = (key: string) => (accounts.length === 1 ? accounts[0] : accounts[Number(/^s(\d+)$/.exec(key)?.[1] ?? -1)]);
  let changed = false;
  const sections = draft.sections.map((s) => {
    const { last4, ...detected } = s.detected;
    if (s.numberNotPrinted || s.fromSchedule) return s;
    if (!last4) {
      const account = accountOf(s.key);
      const digits = account && notPrinted.get(account);
      if (!digits) return s;
      changed = true;
      return { ...s, numberNotPrinted: digits };
    }
    if (!missing(text, last4)) return s;
    changed = true;
    if (s.target.mode !== 'new' || s.target.account.last4 !== last4) return { ...s, detected, numberNotPrinted: last4 };
    const { last4: _last4, ...account } = s.target.account;
    return { ...s, detected, target: { ...s.target, account }, numberNotPrinted: last4 };
  });
  const notes: string[] = [];
  const figures = draft.figures.map((f) => {
    const read = extraction?.figures[Number(/^f(\d+)$/.exec(f.key)?.[1] ?? -1)];
    const digits = read && notPrinted.get(read);
    if (!digits || f.numberNotPrinted) return f;
    changed = true;
    notes.push(figureDoubtNote(f.label, digits));
    return { ...f, numberNotPrinted: digits };
  });
  return changed ? { ...draft, sections, figures, notes: [...draft.notes, ...notes] } : draft;
}

/** Does anything a draft would record rest on an account number in doubt? */
export function hasNotPrinted(draft: Draft): boolean {
  return draft.sections.some((s) => s.target.mode !== 'skip' && s.numberNotPrinted) || draft.figures.some((f) => f.include && f.numberNotPrinted);
}

/**
 * Could an account number in doubt change what a draft adds? An account left for you to choose
 * counts, and a figure taken for one recorded already: it may be another account's.
 */
export function mayAddMore(draft: Draft): boolean {
  return draft.sections.some((s) => s.numberNotPrinted) || draft.figures.some((f) => (f.include || f.duplicateOf) && f.numberNotPrinted);
}
