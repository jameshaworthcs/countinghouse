// Privacy mode in words: finding the figures inside a sentence, so a note, a signal or a hover title
// can hide its amounts and still say what it is about. Pure; components/Private.tsx uses it.

/**
 * A figure in prose: an amount with its currency (£1,200, -£64.00, US$5, £12.3k, 12.50 GBP), or one
 * with pence and no sign (1,234.56). A date, a count, a percentage, a plain whole number and a
 * paragraph of a standard (FRS 105 para 12.18) are not. The £ and the minus go with the number: blurred apart they would say which way it went.
 */
const FIGURE = /(?:[-−+]\s?)?(?:[A-Z]{0,3}[£$€]|(?<![A-Za-z])(?:GBP|USD|EUR|CHF|JPY)\s?)\s?-?\d+(?:,\d{3})*(?:\.\d+)?(?:\s?(?:k|m|bn)\b)?|(?<![\d.,/]|\bparas?\s|§\s?)[-−+]?\d+(?:,\d{3})*\.\d{2}(?![\d%]|\.\d)(?!\s?%)/g;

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
