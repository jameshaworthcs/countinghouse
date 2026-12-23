// interactive investor's "Transactions" page saved as a PDF, with its rows, read from its text on this
// machine (docs/INGESTION.md, "interactive investor's transactions"). The page with no rows is
// ./empty-list.ts, whose checks of the page's heading are used here too.
//
// It is read whole or not at all. Every row must have its cells where the headings say, and every
// running balance must follow from the one beside it to the penny; anything that cannot be placed (an
// unknown line, cells run together, a wrapped line that could be of two rows) gives null, and the
// document is read by the model as before.
//
// Columns: Date (when it was made: the row's date), Settlement Date, Symbol, Sedol, Quantity, Price,
// Description, Reference, Debit, Credit, Running Balance. An empty cell is "n/a", or nothing.

import { addDays, formatDate, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, parseAmount, toMinor } from '../../shared/money';
import { ExtractionSchema, type AccountType, type Extraction } from '../../shared/schema';
import { day, HEADINGS, readEmptyList, readPageHeader, type PageHeader } from './empty-list';
import { price as priceOf } from './holdings-csv';

/** Bump when the reader changes what it reads. */
export const II_PDF_ENGINE_VERSION = 'ii-pdf-1';

/** The accounts it names, and what each is. A Junior ISA has no kind of account in the app. */
const PRODUCTS: Record<string, AccountType | null> = { Trading: 'gia', ISA: 'stocks_isa', SIPP: 'sipp', JISA: null, 'Junior ISA': null };

const COLUMNS = ['Date', 'Settlement Date', 'Symbol', 'Sedol', 'Quantity', 'Price', 'Description', 'Reference', 'Debit', 'Credit', 'Running Balance'] as const;
type Column = (typeof COLUMNS)[number];
/** Where each heading starts and ends on its line. */
type Places = Record<Column, { start: number; end: number }>;

interface Token {
  text: string;
  start: number;
  end: number;
}
const tokensOf = (line: string): Token[] => [...line.matchAll(/\S+/g)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));

const DAY = /^\d{2}\/\d{2}\/\d{4}$/;
const NONE = /^(n\/a|-|–|—)$/i;
const MONEY = /^\(?[-−]?[£$€]?[-−]?\d{1,3}(?:,?\d{3})*\.\d{2}\)?$/;
const SYMBOL = /^[A-Z0-9][A-Z0-9.:/-]{0,11}$/;
const SEDOL = /^[0-9BCDFGHJKLMNPQRSTVWXYZ]{6}\d$/;
const QUANTITY = /^-?\d{1,3}(?:,?\d{3})*(?:\.\d+)?$/;
const PRICE = /^[£$€]?\d{1,3}(?:,?\d{3})*(?:\.\d+)?p?$/;
const SIGNS: Record<string, string> = { '£': 'GBP', $: 'USD', '€': 'EUR' };
/** A line that carries the balance, not a payment. */
const BALANCE_LINE = /^(opening|closing|start|end(ing)?) ?balance$|^balance (brought|carried) forward$|^(balance )?(b\/f|c\/f|brought forward|carried forward)$/i;
const PAGE_NUMBER = /^(?:page )?(\d+) ?(?:of|\/) ?(\d+)$|^page (\d+)$/i;
/** How far a cell can sit from its heading, in characters of the laid-out text. */
const SLACK = 2;

interface Cells {
  date: string;
  settlement?: string;
  symbol?: string;
  sedol?: string;
  quantity?: string;
  price?: string;
  description: string[];
  reference: string[];
  debit?: string;
  credit?: string;
  balance: string;
  /** Where the description starts on its line, when the line has any. */
  descriptionAt?: number;
}
type Line = { row: Cells } | { more: Token[] };

/**
 * The headings on up to three lines (a narrow page wraps "Settlement Date" and "Running Balance"),
 * starting at `i`: where each is, when they are laid out in columns, and the line after them. Null when
 * the lines are not the headings.
 */
function headingsAt(lines: readonly string[], i: number): { places?: Places; next: number } | null {
  for (let n = 1; n <= 3 && i + n <= lines.length; n++) {
    const stacks: { words: string[]; start: number; end: number }[] = [];
    for (const line of lines.slice(i, i + n)) {
      // On one line, words a single space apart are one heading or two: told apart by the list.
      for (const t of tokensOf(line)) {
        const above = n > 1 ? stacks.find((s) => Math.abs(s.start - t.start) <= SLACK) : undefined;
        if (above) {
          above.words.push(t.text);
          above.end = Math.max(above.end, t.end);
        } else stacks.push({ words: [t.text], start: t.start, end: t.end });
      }
    }
    stacks.sort((a, b) => a.start - b.start);
    if (stacks.flatMap((s) => s.words).join(' ') !== HEADINGS) continue;
    const words = stacks.flatMap((s) => s.words.map((w) => ({ w, start: s.start, end: s.end })));
    const places = {} as Places;
    let k = 0;
    for (const c of COLUMNS) {
      const size = c.split(' ').length;
      places[c] = { start: words[k]!.start, end: words[k + size - 1]!.end };
      k += size;
    }
    // Words a single space apart are not laid out in columns: where they are says nothing.
    return { ...(n > 1 || /\S {2,}\S/.test(lines[i]!.trim()) ? { places } : {}), next: i + n };
  }
  return null;
}

const cell = (t: Token | undefined) => (t && !NONE.test(t.text) ? t.text : undefined);
const fits = (t: Token | undefined, re: RegExp) => t !== undefined && (NONE.test(t.text) || re.test(t.text));

/** A line that starts with a date, as a row's cells; null when they cannot all be placed. */
function rowOf(line: string, places: Places | undefined): Cells | null {
  const [date, ...rest] = tokensOf(line);
  const balance = rest.pop();
  if (!date || !balance || !MONEY.test(balance.text)) return null;
  const settlement = rest[0] && (DAY.test(rest[0].text) || (NONE.test(rest[0].text) && (!places || rest[0].start < places.Symbol.start - SLACK))) ? rest.shift() : undefined;
  const base = { date: date.text, balance: balance.text, ...(cell(settlement) ? { settlement: settlement!.text } : {}) };

  // Every cell filled, with "n/a" where there is nothing: the first four and the last three are its own.
  if (settlement && rest.length >= 7) {
    const [symbol, sedol, quantity, price] = rest;
    const [reference, debit, credit] = rest.slice(-3) as [Token, Token, Token];
    const words = rest.slice(4, -3);
    const lastWord = words.at(-1);
    // Its empty debit or credit says "n/a", so an empty reference would too: the word before them is the
    // reference, unless a narrow column ran it into the description, which its place shows.
    const inColumns = /\S {2,}\S/.test(line);
    const apart = places ? reference.start >= places.Reference.start - SLACK && words.every((w) => w.start < places.Reference.start - SLACK) : !inColumns || !lastWord || reference.start - lastWord.end >= 2;
    if (apart && (NONE.test(debit.text) || NONE.test(credit.text)) && fits(symbol, SYMBOL) && fits(sedol, SEDOL) && fits(quantity, QUANTITY) && fits(price, PRICE) && fits(debit, MONEY) && fits(credit, MONEY) && !MONEY.test(reference.text)) {
      return build(base, { symbol, sedol, quantity, price, words, references: [reference], debit, credit });
    }
  }

  // Some cells left empty: each word is of the heading it is under.
  if (!places) return null;
  const amounts: Token[] = [];
  while (rest.length && (MONEY.test(rest.at(-1)!.text) || NONE.test(rest.at(-1)!.text)) && rest.at(-1)!.start >= places.Reference.start - SLACK && amounts.length < 2) amounts.unshift(rest.pop()!);
  let debit: Token | undefined;
  let credit: Token | undefined;
  if (amounts.length === 2) [debit, credit] = amounts;
  else if (amounts[0]) {
    // Under one of the two headings, whichever edge the column lines up on; not between them.
    const [t] = amounts;
    const off = (c: 'Debit' | 'Credit') => Math.min(Math.abs(t.start - places[c].start), Math.abs(t.end - places[c].end));
    if (NONE.test(t.text) || Math.abs(off('Debit') - off('Credit')) <= SLACK) return null;
    if (off('Debit') < off('Credit')) debit = t;
    else credit = t;
  }
  const under = (c: Column, next: Column) => rest.filter((t) => t.start >= places[c].start - SLACK && t.start < places[next].start - SLACK);
  const [symbol, sedol, quantity, price] = [under('Symbol', 'Sedol'), under('Sedol', 'Quantity'), under('Quantity', 'Price'), under('Price', 'Description')];
  const words = under('Description', 'Reference');
  const references = under('Reference', 'Debit');
  const one = [symbol, sedol, quantity, price];
  if (one.some((l) => l.length > 1) || one.flat().length + words.length + references.length !== rest.length) return null;
  if (![[symbol, SYMBOL], [sedol, SEDOL], [quantity, QUANTITY], [price, PRICE]].every(([l, re]) => !(l as Token[]).length || fits((l as Token[])[0], re as RegExp))) return null;
  return build(base, { symbol: symbol[0], sedol: sedol[0], quantity: quantity[0], price: price[0], words, references, debit, credit });
}

function build(
  base: Pick<Cells, 'date' | 'settlement' | 'balance'>,
  c: { symbol?: Token | undefined; sedol?: Token | undefined; quantity?: Token | undefined; price?: Token | undefined; words: Token[]; references: Token[]; debit?: Token | undefined; credit?: Token | undefined },
): Cells {
  const some = (k: 'symbol' | 'sedol' | 'quantity' | 'price' | 'debit' | 'credit') => (cell(c[k]) ? { [k]: cell(c[k]) } : {});
  return { ...base, ...some('symbol'), ...some('sedol'), ...some('quantity'), ...some('price'), ...some('debit'), ...some('credit'), description: c.words.length ? [c.words.map((w) => w.text).join(' ')] : [], reference: c.references.flatMap((r) => (cell(r) ? [r.text] : [])), ...(c.words[0] ? { descriptionAt: c.words[0].start } : {}) };
}

interface Page {
  lines: Line[];
  places: Places | undefined;
}

/**
 * Whose row each wrapped line is. A table sets a wrapped cell's lines level with the middle of the row
 * (as many above its other cells as below) or with its top (all below). One way holds for the whole
 * document; when both would fit, the middle is taken only when several rows wrap so, as rows that
 * wrap from the top seldom do by chance. `null` when neither fits, or it cannot be told.
 */
function placeWrapped(pages: readonly Page[]): Cells[] | null {
  const groups = pages.map((p) => {
    const rows: Cells[] = [];
    const between: Token[][][] = [[]];
    for (const l of p.lines) {
      if ('row' in l) {
        rows.push(l.row);
        between.push([]);
      } else between.at(-1)!.push(l.more);
    }
    return { rows, between, places: p.places };
  });
  const wrapped = groups.some((g) => g.between.some((b) => b.length));
  const all = groups.flatMap((g) => g.rows);
  if (!wrapped) return all.every((r) => r.description.length) ? all : null;

  type Placing = Map<Cells, { above: Token[][]; below: Token[][] }>;
  const middle = (): Placing | null => {
    const out: Placing = new Map();
    for (const { rows, between } of groups) {
      if (!rows.length && between[0]!.length) return null;
      let from = 0;
      for (const [i, row] of rows.entries()) {
        const above = between[i]!.slice(from);
        const after = between[i + 1]!;
        if (after.length < above.length) return null;
        // An even number of lines leaves none level with the other cells; an odd number leaves one.
        if (above.length ? false : !row.description.length) return null;
        out.set(row, { above, below: after.slice(0, above.length) });
        from = above.length;
      }
      if (rows.length && between[rows.length]!.length !== from) return null;
    }
    return out;
  };
  const top = (): Placing | null => {
    const out: Placing = new Map();
    let last: Cells | undefined;
    for (const { rows, between, places } of groups) {
      // Lines at the head of a page are the last row's, carried over, only under headings that say so.
      if (between[0]!.length) {
        if (!last || !places) return null;
        out.get(last)!.below.push(...between[0]!);
      }
      for (const [i, row] of rows.entries()) {
        if (!row.description.length) return null;
        out.set(row, { above: [], below: [...between[i + 1]!] });
        last = row;
      }
    }
    return out;
  };
  const [m, t] = [middle(), top()];
  const chosen = m && t ? ([...m.values()].filter((x) => x.above.length).length >= 3 ? m : null) : (m ?? t);
  if (!chosen) return null;

  for (const { rows, places } of groups) {
    const starts = rows.flatMap((r) => r.descriptionAt ?? []);
    const at = places?.Description.start ?? (starts.length ? Math.min(...starts) : undefined);
    const referenceAt = places?.Reference.start;
    for (const row of rows) {
      const { above, below } = chosen.get(row)!;
      for (const [line, before] of [...[...above].reverse().map((l) => [l, true] as const), ...below.map((l) => [l, false] as const)]) {
        // A wrapped line is only of the description, or of the reference beside it.
        if (at === undefined || line.some((w) => w.start < at - SLACK)) return null;
        const words = line.filter((w) => referenceAt === undefined || w.start < referenceAt - SLACK);
        const reference = line.filter((w) => !words.includes(w));
        if (referenceAt === undefined && line.some((w, i) => i > 0 && w.start - line[i - 1]!.end > 1)) return null;
        if (reference.some((w) => w.start >= places!.Debit.start - SLACK)) return null;
        const put = (list: string[], tokens: Token[]) => tokens.length && (before ? list.unshift(tokens.map((w) => w.text).join(' ')) : list.push(tokens.map((w) => w.text).join(' ')));
        put(row.description, words);
        put(row.reference, reference);
      }
    }
  }
  return all.every((r) => r.description.length) ? all : null;
}

/** A row's date, and its amounts in pence, in the page's currency; null when one is not what it should be. */
function figuresOf(r: Cells, currency: string): { date: ISODate; settlement?: ISODate; amount: number; balance: number } | null {
  const minor = (s: string | undefined) => {
    if (s === undefined) return 0;
    const sign = /[£$€]/.exec(s)?.[0];
    const value = parseAmount(s);
    return value === null || (sign && SIGNS[sign] !== currency) ? null : toMinor(value);
  };
  const [date, settlement, debit, credit, balance] = [day(r.date), r.settlement ? day(r.settlement) : undefined, minor(r.debit), minor(r.credit), minor(r.balance)];
  if (!date || settlement === null || debit === null || credit === null || balance === null || debit < 0 || credit < 0 || (debit && credit)) return null;
  return { date, ...(settlement ? { settlement } : {}), amount: credit - debit, balance };
}

/** The page with no rows, by ./empty-list.ts's checks: the draft works out the days it covers. */
function emptyPage(layout: string): Extraction | null {
  const page = readEmptyList(layout);
  if (!page) return null;
  return ExtractionSchema.parse({
    documentType: 'investment_statement',
    institutionName: 'interactive investor',
    documentDate: page.viewedOn,
    accounts: [{ institutionName: 'interactive investor', accountName: page.name, accountType: page.type, last4: page.last4, currency: page.currency, periodStart: page.from, periodEnd: page.to }],
    nothingToRecord: 'interactive investor’s list of transactions, with none on it.',
    confidence: 'high',
  });
}

/**
 * interactive investor's Transactions page, from its laid-out text; null when any of it is in doubt.
 * `pictures`: the pages with a picture on them (./govuk.ts, `pdfText`). A list with no rows in its text
 * can have them as a picture, so it is empty only when it is known to have none.
 */
export function readIiTransactions(layout: string, pictures?: ReadonlySet<number>): Extraction | null {
  const empty = emptyPage(layout);
  if (empty) return pictures?.size === 0 ? empty : null;
  // Each page ends with a form feed: one with no words on it is a page still.
  const texts = layout.replace(/\f[^\S\f]*$/, '').split('\f');
  let header: PageHeader | null = null;
  let headerLines: string[] = [];
  const pages: Page[] = [];
  /** Balances printed on a line of their own, with no date: checked against the rows. */
  const stated: { opening: boolean; balance: number }[] = [];
  for (const [p, text] of texts.entries()) {
    const lines = text.split('\n').filter((l) => l.trim());
    const plain = lines.map((l) => l.replace(/\s+/g, ' ').trim());
    let i = 0;
    if (!header) {
      const end = plain.findIndex((l) => /^Currency: [A-Z]{3}$/.test(l));
      headerLines = plain.slice(0, end + 1);
      header = readPageHeader(headerLines, Object.keys(PRODUCTS));
      if (!header) return null;
      i = end + 1;
    } else {
      // A later page can repeat what is above the list, word for word.
      while (i < plain.length && headerLines.includes(plain[i]!)) i++;
    }
    const heads = headingsAt(lines, i);
    if (heads) i = heads.next;
    else if (!pages.length) return null;
    const out: Line[] = [];
    for (; i < lines.length; i++) {
      if (PAGE_NUMBER.test(plain[i]!)) {
        // Only at the foot of a page, and each one's own number of all there are: with a page left out of
        // the file, the days its rows were on would count as covered.
        for (const l of plain.slice(i)) {
          const [, page, of, alone] = PAGE_NUMBER.exec(l) ?? [];
          if (Number(page ?? alone) !== p + 1 || (of !== undefined && Number(of) !== texts.length)) return null;
        }
        break;
      }
      const tokens = tokensOf(lines[i]!);
      if (DAY.test(tokens[0]!.text)) {
        const row = rowOf(lines[i]!, heads?.places);
        if (!row) return null;
        out.push({ row });
        continue;
      }
      const own = /^(opening|closing) balance:? (\S+)$/i.exec(plain[i]!);
      const value = own && MONEY.test(own[2]!) ? parseAmount(own[2]) : null;
      if (own && value !== null) stated.push({ opening: /^opening/i.test(own[1]!), balance: toMinor(value) });
      else out.push({ more: tokens });
    }
    // A page with no row on it, whatever else it says (its number), can have them as a picture.
    if (!out.some((l) => 'row' in l) && (!pictures || pictures.has(p + 1))) return null;
    pages.push({ lines: out, places: heads?.places });
  }
  const cells = placeWrapped(pages);
  if (!header || !cells?.length) return null;
  const { currency } = header;
  const rows: { cells: Cells; date: ISODate; settlement?: ISODate; amount: number; balance: number }[] = [];
  for (const c of cells) {
    const f = figuresOf(c, currency);
    if (!f) return null;
    rows.push({ cells: c, ...f });
  }

  // Each running balance is the one before it with this row's amount: oldest first, or newest first.
  const follows = (list: typeof rows) => list.every((r, i) => i === 0 || list[i - 1]!.balance + r.amount === r.balance);
  const reversed = [...rows].reverse();
  const [asListed, turned] = [follows(rows), follows(reversed)];
  let ordered: typeof rows;
  if (rows.length === 1) ordered = rows;
  else if (asListed && turned) {
    // In and out again fits both ways: the days say which, or nothing does.
    if (rows[0]!.date === rows.at(-1)!.date) return null;
    ordered = rows[0]!.date < rows.at(-1)!.date ? rows : reversed;
  } else if (asListed) ordered = rows;
  else if (turned) ordered = reversed;
  else return null;
  const opening = ordered[0]!.balance - ordered[0]!.amount;
  const closing = ordered.at(-1)!.balance;
  if (stated.some((s) => s.balance !== (s.opening ? opening : closing))) return null;

  const listed = ordered.filter((r) => !(r.amount === 0 && BALANCE_LINE.test(r.cells.description.join(' '))));
  if (!listed.length) return null;
  const days = listed.map((r) => r.date).sort();
  // The day it was viewed was not over: it is covered only as far as a row on it says.
  const dayBefore = addDays(header.viewedOn, -1);
  const end = [header.to < header.viewedOn ? header.to : dayBefore, days.at(-1)!, header.from].sort().at(-1)!;
  const type = PRODUCTS[header.name]!;
  return ExtractionSchema.parse({
    documentType: 'investment_statement',
    institutionName: 'interactive investor',
    documentDate: header.viewedOn,
    accounts: [
      {
        institutionName: 'interactive investor',
        accountName: header.name === 'JISA' ? 'Junior ISA' : header.name,
        accountType: type,
        last4: header.last4,
        currency,
        periodStart: header.from,
        periodEnd: end,
        openingBalance: fromMinor(opening),
        // The balance is the cash not invested. What the account is worth is not on this page.
        cashBalance: fromMinor(closing),
        runningBalanceOf: 'cash',
        transactions: listed.map((r) => transactionOf(r, currency)),
      },
    ],
    notes: [
      `interactive investor’s list of transactions from ${formatDate(header.from)} to ${formatDate(header.to)}, viewed on ${formatDate(header.viewedOn)} and read on this machine: ${listed.length === 1 ? '1 row' : `${listed.length} rows`}, ${rows.length > 1 ? 'each balance following from the last, ' : ''}from ${formatMoney(fromMinor(opening), { currency })} to ${formatMoney(fromMinor(closing), { currency })} of cash. Each is dated by the day it was made; the day it settled is kept beside it.`,
      ...(end !== header.to ? [`The page was viewed on ${formatDate(header.viewedOn)}, a day not over then, so it covers to ${formatDate(end)}.`] : []),
      ...(type === null ? ['It is a Junior ISA, which the app has no kind of account for: a child’s ISA is the child’s, not yours.'] : []),
    ],
    confidence: 'high',
  });
}

function transactionOf(r: { cells: Cells; date: ISODate; settlement?: ISODate; amount: number; balance: number }, currency: string) {
  const c = r.cells;
  const quantity = c.quantity ? Number(c.quantity.replace(/,/g, '')) : undefined;
  const price = priceOf(c.price?.replace(/[$€]/g, ''));
  const priceSign = /[$€£]/.exec(c.price ?? '')?.[0];
  const priceCurrency = priceSign ? SIGNS[priceSign] : /p$/.test(c.price ?? '') ? 'GBP' : undefined;
  const description = c.description.join(' ');
  const reference = c.reference.join('');
  const raw: Record<string, string> = {
    Date: c.date,
    ...(c.settlement ? { 'Settlement Date': c.settlement } : {}),
    ...(c.symbol ? { Symbol: c.symbol } : {}),
    ...(c.sedol ? { Sedol: c.sedol } : {}),
    ...(c.quantity ? { Quantity: c.quantity } : {}),
    ...(c.price ? { Price: c.price } : {}),
    Description: description,
    ...(reference ? { Reference: reference } : {}),
    ...(c.debit ? { Debit: c.debit } : {}),
    ...(c.credit ? { Credit: c.credit } : {}),
    'Running Balance': c.balance,
  };
  const attributes = {
    ...(r.settlement ? { settlementDate: r.settlement } : {}),
    ...(c.symbol ? { symbol: c.symbol } : {}),
    ...(c.sedol ? { sedol: c.sedol } : {}),
    ...(quantity !== undefined ? { quantity } : {}),
    // Pounds, whether printed in pounds or pence; another currency's when it says so.
    ...(price !== null ? { price } : {}),
    ...(price !== null && priceCurrency && priceCurrency !== currency ? { priceCurrency } : {}),
  };
  return {
    date: r.date,
    description,
    amount: fromMinor(r.amount),
    balanceAfter: fromMinor(r.balance),
    currency,
    ...(reference ? { reference } : {}),
    raw,
    ...(Object.keys(attributes).length ? { attributes } : {}),
  };
}
