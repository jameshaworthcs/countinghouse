// The last four digits a model reads of an account's number, checked against the PDF's own text
// (docs/INGESTION.md, "Account numbers"). One wrong digit rules out the right account, whatever its
// rows show, and nothing else on a document that adds up would say so. A number the text does not
// print may still be right (in a picture, or written in by hand), so it is not corrected: it is left
// out of everything that would use it, and you look at it.

import type { Extraction, ExtractedAccount, ExtractedFigure } from '../../shared/schema';

/**
 * Does the text print a number ending in these digits? Spaces or hyphens can come between them, and
 * anything before them (a longer number, or what hides it: "••••8321"). Not the end of a date with
 * slashes or of an amount, nor the pounds of one.
 */
export function printsEnding(text: string, digits: string): boolean {
  return new RegExp(`(?<!\\d[/.,]|£)${[...digits].join('[ -]?')}(?!\\d|[.,]\\d)`).test(text);
}

export interface PrintedNumbers {
  extraction: Extraction;
  /** The last four digits left out of an account or figure of `extraction`: the text does not print them. */
  notPrinted: Map<ExtractedAccount | ExtractedFigure, string>;
}

/** A reading without the account numbers its PDF's text does not print. As it is, with no text to check. */
export function withPrintedNumbers(read: Extraction, text: string | undefined): PrintedNumbers {
  const notPrinted: PrintedNumbers['notPrinted'] = new Map();
  if (!text) return { extraction: read, notPrinted };
  const missing = (digits: string | null): digits is string => digits !== null && /^\d+$/.test(digits) && !printsEnding(text, digits);
  const accounts = read.accounts.map((a) => {
    if (!missing(a.last4)) return a;
    const without = { ...a, last4: null };
    notPrinted.set(without, a.last4);
    return without;
  });
  const figures = read.figures.map((f) => {
    if (!missing(f.accountLast4)) return f;
    const without = { ...f, accountLast4: null };
    notPrinted.set(without, f.accountLast4);
    return without;
  });
  return { extraction: notPrinted.size ? { ...read, accounts, figures } : read, notPrinted };
}
