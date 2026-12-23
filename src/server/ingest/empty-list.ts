// A platform's transactions page that lists none (docs/INGESTION.md, "An empty list of
// transactions"). Its days are covered only when the page's own text shows everything that takes:
// which account, which days, when it was viewed, and column headings with nothing under them. The
// text is read on this machine: a model's "no rows" alone can be a list it missed, or a page that
// never had one (a balance with a summary since April).
//
// One layout is known: interactive investor's "Transactions" page saved as a PDF. Every line has its
// place, so a filter, a "Loading…", a row or another page makes it not one.

import { makeDate, type ISODate } from '../../shared/dates';
import { findInstitution } from '../../shared/institutions';
import type { AccountType, Extraction } from '../../shared/schema';

/** What an empty list's page says of itself. */
export interface EmptyList {
  /** The last four digits of the account's number, and the name beside it. */
  last4: string;
  name: string;
  /** The kind of account that name is. */
  type: AccountType;
  /** The page lists one currency's transactions, so it says nothing of another's. */
  currency: string;
  /** The range it lists. */
  from: ISODate;
  to: ISODate;
  viewedOn: ISODate;
  /** All its words, for checking what a reading says it prints (`wordsOf`). */
  text: string;
}

/** Text with one space around each word, signs and all, so one piece is only found whole in another ("$10" is not in "10/03/2026"). */
const wordsOf = (text: string) => ` ${text.toLowerCase().replace(/\s+/g, ' ').trim()} `;

/** Whose page it is: the one layout known. */
export const EMPTY_LIST_PROVIDER = 'interactive-investor';

/** The accounts it names, and what each is. */
const PRODUCTS: Record<string, AccountType> = { Trading: 'gia', ISA: 'stocks_isa', SIPP: 'sipp' };

/** A line of a printed name and address (in capitals), and the postcode it ends on. */
const ADDRESS = /^[A-Z0-9][A-Z0-9 ,'’&/-]*$/;
const POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/;

/** Words of a page's controls or its list, in no line of the address: a list filtered or still loading. */
const NOT_ADDRESS = /\b(LOADING|WAIT|FILTER(S|ED)?|ONLY|SHOW(ING)?|SEARCH|RESULTS?|TRANSACTIONS?|DIVIDENDS?|INTEREST|TRADES?|DEALS?|BUYS?|SELLS?|ORDERS?|TYPE|PENDING|ERROR|PAGE)\b/;

/** The list's column headings, in order. */
export const HEADINGS = 'Date Settlement Date Symbol Sedol Quantity Price Description Reference Debit Credit Running Balance';
export const day = (text: string): ISODate | null => {
  const [d, m, y] = text.split('/').map(Number);
  return makeDate(y!, m!, d!);
};

/** What the lines above a list's headings say, for the page with rows too (./ii-pdf.ts). */
export type PageHeader = Pick<EmptyList, 'last4' | 'name' | 'currency' | 'from' | 'to' | 'viewedOn'>;

/**
 * The page's lines from its title to its currency, or null when they are not exactly that: the title,
 * who it is addressed to, ending on the postcode, then the account, when it was viewed, the range and
 * the currency. `products`: the account names known.
 */
export function readPageHeader(lines: readonly string[], products: readonly string[]): PageHeader | null {
  if (lines.length < 7 || lines[0] !== 'Transactions') return null;
  const [accountLine, viewedLine, rangeLine, currencyLine] = lines.slice(-4) as [string, string, string, string];
  const address = lines.slice(1, -4);
  if (address.length < 3 || address.length > 7 || !address.every((l) => ADDRESS.test(l) && !NOT_ADDRESS.test(l)) || !POSTCODE.test(address.at(-1)!)) return null;
  const account = new RegExp(`^\\d*(\\d{4}) ?- ?(${products.join('|')})$`).exec(accountLine);
  const viewed = /^This page was viewed on (\d{2}\/\d{2}\/\d{4}) \d{1,2}:\d{2} ?[ap]m$/i.exec(viewedLine);
  const range = /^Date Range: (\d{2}\/\d{2}\/\d{4}) to (\d{2}\/\d{2}\/\d{4})$/.exec(rangeLine);
  const currency = /^Currency: ([A-Z]{3})$/.exec(currencyLine);
  if (!account || !viewed || !range || !currency) return null;
  const [viewedOn, from, to] = [day(viewed[1]!), day(range[1]!), day(range[2]!)];
  if (!viewedOn || !from || !to || from > to) return null;
  return { last4: account[1]!, name: account[2]!, currency: currency[1]!, from, to, viewedOn };
}

/** The page's text as laid out (`pdfText`) → what its empty list says, or null when it is not one. */
export function readEmptyList(layout: string): EmptyList | null {
  // pdftotext ends each page with a form feed: a second page could hold rows drawn as a picture.
  if (layout.split('\f').length > 2) return null;
  const lines = layout
    .split(/[\n\f]/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  // The headings end the page: a row, or anything else under them, makes it not one.
  if (lines.at(-1) !== HEADINGS) return null;
  const header = readPageHeader(lines.slice(0, -1), Object.keys(PRODUCTS));
  return header && { ...header, type: PRODUCTS[header.name]!, text: wordsOf(lines.join(' ')) };
}

/**
 * Does a reading agree that the page is an empty list: at most one account, with no rows, holdings
 * or amounts, no provider named but the page's, and nothing said to be printed that the page (when
 * its text is given) does not print?
 */
export function readsNothing(e: Extraction, page?: Pick<EmptyList, 'text'>): boolean {
  return (
    e.accounts.length <= 1 &&
    !e.figures.length &&
    !e.hmrc.length &&
    !e.payslips.length &&
    !e.schedules.length &&
    !e.printed.some((p) => /£|\d\.\d{2}\b/.test(p.value) || (page && !page.text.includes(wordsOf(p.value)))) &&
    [e.institutionName, ...e.accounts.map((a) => a.institutionName)].every((n) => !n || findInstitution(n)?.id === EMPTY_LIST_PROVIDER) &&
    e.accounts.every((a) => !a.transactions.length && !a.holdings.length && !a.terms && !Object.values(a).some((v) => typeof v === 'number'))
  );
}
