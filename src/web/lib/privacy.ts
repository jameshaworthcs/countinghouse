// Privacy mode in words: finding the figures inside a sentence, so a note, a signal or a hover title
// can hide its amounts and still say what it is about. Pure; components/Private.tsx uses it.

/** Currency codes a figure can be written with. Not one that is a word too (ALL, TOP, TRY). */
const CODE = 'GBP|USD|EUR|CHF|JPY|AED|AUD|BGN|BRL|CAD|CNY|CZK|DKK|HKD|HUF|IDR|ILS|INR|ISK|KRW|MXN|MYR|NOK|NZD|PHP|PLN|RON|SAR|SEK|SGD|THB|TWD|ZAR';

/** The digits of an amount, with its thousands set apart by a comma or, as many countries print them, a space (1 240). */
const DIGITS = '(?:\\d{1,3}(?:[ \\u00a0\\u2009\\u202f]\\d{3})+(?!\\d)|\\d+(?:,\\d{3})*)';

/**
 * A figure in prose: an amount with its currency (£1,200, -£64.00, SEK −40, US$5, £12.3k, 12.50 GBP), or one
 * with pence and no sign (1,234.56). A date, a count, a percentage, a plain whole number and a
 * paragraph of a standard (FRS 105 para 12.18) are not. The £ and the minus go with the number: blurred apart they would say which way it went.
 */
const FIGURE = new RegExp(
  [
    `(?:[-−+]\\s?)?(?:[A-Z]{0,3}[£$€¥]|(?<![A-Za-z])(?:${CODE})\\s?)\\s?(?:−\\s?|[-+])?(?:${DIGITS}(?:\\.\\d+)?|\\.\\d+)(?:\\s?(?:k|m|bn)\\b)?`,
    `(?<![\\d.,/])[-−+]?${DIGITS}(?:\\.\\d+)?\\s?(?:[£$€¥]|(?:${CODE})\\b)`,
    `(?<![\\d.,/]|\\bparas?\\s|§\\s?)[-−+]?${DIGITS}\\.\\d{2}(?![\\d%]|\\.\\d)(?!\\s?%)`,
  ].join('|'),
  'g',
);

export interface TextPart {
  text: string;
  /** An amount: blurred in privacy mode. */
  figure: boolean;
}

/** A sentence in its parts: the amounts, and the words between them. */
export function figureParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let at = 0;
  for (const m of text.matchAll(FIGURE)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index), figure: false });
    parts.push({ text: m[0], figure: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), figure: false });
  return parts;
}

/** The sentence with its amounts taken out, for where nothing can be blurred: a hover title. */
export const withoutFigures = (text: string): string =>
  figureParts(text)
    .map((p) => (p.figure ? '•••' : p.text))
    .join('');

/** A date written as digits together: 20260924, or 24092026. */
const DIGIT_DATE = /^(?:(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])(?:19|20)\d{2})$/;
/** Six digits or more together, a sort code, or fours as on a card or in an IBAN (with spaces, underscores, dots or dashes). A year beside a year is neither. */
const LONG_NUMBER =
  /\d{6,}|(?<!\d)\d{2}[ _./\u00A0–—-]{1,2}\d{2}[ _./\u00A0–—-]{1,2}\d{2}(?!\d)|(?<!\d)(?!(?:19|20)\d{2}[ -](?:19|20)\d{2}(?!\d))\d{4}(?:[ _./\u00A0–—-]{1,2}\d{4})+(?:[ _./\u00A0–—-]{1,2}\d{1,3})?(?!\d)/g;
/** A comma-grouped whole number in a name or title (e.g. "Owed 1,234"). */
const GROUPED_WHOLE = /(?<![\d.,])[-−+]?\d{1,3}(?:,\d{3})+(?![\d.,])/g;

/**
 * A name of something of yours (a file's, a proposal's title) for where it is always readable: any
 * amount in it, and any number long enough to be an account's or a card's, taken out.
 */
export const safeName = (name: string): string => withoutFigures(name).replace(LONG_NUMBER, (n) => (DIGIT_DATE.test(n) ? n : '•••')).replace(GROUPED_WHOLE, '•••');
