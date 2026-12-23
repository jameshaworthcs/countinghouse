// interactive investor's Transactions page with its rows, read from its text (docs/INGESTION.md,
// "interactive investor's transactions"). All data here is invented.

import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { readIiTransactions } from '../src/server/ingest/ii-pdf';
import { ExtractionSchema } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';
import { linedPdf } from './pdf';

const hasPdftotext = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const COLUMNS = ['Date', 'Settlement Date', 'Symbol', 'Sedol', 'Quantity', 'Price', 'Description', 'Reference', 'Debit', 'Credit', 'Running Balance'];
const WIDTHS = [12, 17, 8, 9, 10, 10, 26, 11, 11, 11, 16];
const lay = (cells: string[]) => cells.map((c, i) => c.padEnd(WIDTHS[i]!)).join('').trimEnd();
const HEAD = lay(COLUMNS);
const header = (over: { account?: string; range?: string; currency?: string; viewed?: string } = {}) => ['Transactions', 'JO BLOGGS', '1 EXAMPLE STREET', 'ZZ1 1ZZ', over.account ?? '1234567 - ISA', over.viewed ?? 'This page was viewed on 10/03/2026 9:05 am', over.range ?? 'Date Range: 10/03/2025 to 10/03/2026', over.currency ?? 'Currency: GBP'];

type Row = [date: string, settled: string, symbol: string, sedol: string, quantity: string, price: string, description: string | string[], reference: string, debit: string, credit: string, balance: string];
/** A row's lines, its wrapped description from the top or level with the middle of its other cells. */
const lines = (r: Row, how: 'top' | 'middle' = 'top') => {
  const words = Array.isArray(r[6]) ? r[6] : [r[6]];
  const own = how === 'top' ? 0 : words.length % 2 ? (words.length - 1) / 2 : words.length / 2;
  const at = (description: string, i: number) => lay(i === own && !(how === 'middle' && words.length % 2 === 0) ? ([...r.slice(0, 6), description, ...r.slice(7)] as string[]) : ['', '', '', '', '', '', description]);
  const out = words.map((w, i) => at(w, i));
  if (how === 'middle' && words.length % 2 === 0) out.splice(own, 0, lay([...r.slice(0, 6), '', ...r.slice(7)] as string[]));
  return out;
};
const na = 'n/a';
const interest = (date: string, credit: string, balance: string): Row => [date, date, na, na, na, na, 'GROSS INTEREST', na, na, credit, balance];
const buy = (date: string, settled: string, description: string | string[], debit: string, balance: string): Row => [date, settled, 'XMPL', 'B0ZZZ01', '12', '£25.00', description, 'T7028', debit, na, balance];
const dividend = (date: string, description: string | string[], credit: string, balance: string): Row => [date, date, 'ABC', 'B0ZZZ12', '1,250', '102.55p', description, 'D127', na, credit, balance];
const text = (pages: string[][]) => pages.map((p) => `${p.join('\n')}\n\f`).join('');
const page = (rows: Row[], over: Parameters<typeof header>[0] = {}, how: 'top' | 'middle' = 'top') => text([[...header(over), HEAD, ...rows.flatMap((r) => lines(r, how))]]);

/** Newest first, as the page lists them. */
const ROWS: Row[] = [interest('03/03/2026', '£1.23', '£742.91'), dividend('02/03/2026', 'Div 1250 ABC EXAMPLE PLC', '£45.67', '£741.68'), buy('26/02/2026', '02/03/2026', 'EXAMPLE WORLD ETF', '£303.99', '£696.01'), [...interest('25/02/2026', '£1,000.00', '£1,000.00').slice(0, 6), 'SUBSCRIPTION', na, na, '£1,000.00', '£1,000.00'] as Row];
const account = (layout: string) => readIiTransactions(layout)?.accounts[0];

describe('the page’s rows', () => {
  it('are read whole: the day each was made, its cash balance, and the trade beside it', () => {
    const e = readIiTransactions(page(ROWS))!;
    expect(e).toMatchObject({ documentType: 'investment_statement', institutionName: 'interactive investor', documentDate: '2026-03-10', confidence: 'high', nothingToRecord: null });
    const [a] = e.accounts;
    expect(a).toMatchObject({ last4: '4567', accountName: 'ISA', accountType: 'stocks_isa', currency: 'GBP', periodStart: '2025-03-10', periodEnd: '2026-03-09', openingBalance: 0, cashBalance: 742.91, closingBalance: null, runningBalanceOf: 'cash' });
    expect(a!.transactions.map((t) => [t.date, t.description, t.amount, t.balanceAfter, t.reference])).toEqual([
      ['2026-02-25', 'SUBSCRIPTION', 1000, 1000, null],
      ['2026-02-26', 'EXAMPLE WORLD ETF', -303.99, 696.01, 'T7028'],
      ['2026-03-02', 'Div 1250 ABC EXAMPLE PLC', 45.67, 741.68, 'D127'],
      ['2026-03-03', 'GROSS INTEREST', 1.23, 742.91, null],
    ]);
    // Dated by the trade, never by the settlement, which is kept with the rest of the trade.
    expect(a!.transactions[1]!.attributes).toEqual({ settlementDate: '2026-03-02', symbol: 'XMPL', sedol: 'B0ZZZ01', quantity: 12, price: 25 });
    expect(a!.transactions[2]!.attributes).toMatchObject({ quantity: 1250, price: 1.0255 });
    expect(a!.transactions[1]!.raw).toEqual({ Date: '26/02/2026', 'Settlement Date': '02/03/2026', Symbol: 'XMPL', Sedol: 'B0ZZZ01', Quantity: '12', Price: '£25.00', Description: 'EXAMPLE WORLD ETF', Reference: 'T7028', Debit: '£303.99', 'Running Balance': '£696.01' });
  });

  it('read the same oldest first, with empty cells left blank, and in plain text with no columns', () => {
    const read = account(page(ROWS))!.transactions;
    expect(account(page([...ROWS].reverse()))!.transactions).toEqual(read);
    const blank = ROWS.map((r) => r.map((c) => (c === na ? '' : c)) as Row);
    expect(account(page(blank))!.transactions).toEqual(read);
    const plain = [...header(), COLUMNS.join(' '), ...ROWS.map((r) => r.join(' '))].join('\n');
    expect(account(`${plain}\n\f`)!.transactions).toEqual(read);
  });

  it('of a trading account, a SIPP, in dollars, and a Junior ISA, whose kind the app does not have', () => {
    const kind = (name: string) => account(page(ROWS, { account: `1234567 - ${name}` }));
    expect([kind('Trading')?.accountType, kind('SIPP')?.accountType, kind('Junior ISA')?.accountType, kind('JISA')?.accountName]).toEqual(['gia', 'sipp', null, 'Junior ISA']);
    expect(readIiTransactions(page(ROWS, { account: '1234567 - JISA' }))!.notes.join(' ')).toMatch(/Junior ISA, which the app has no kind of account for/);
    const dollars = ROWS.map((r) => r.map((c) => (typeof c === 'string' ? c.replace('£', '$') : c)) as Row);
    expect(account(page(dollars, { account: '1234567 - Trading', currency: 'Currency: USD' }))).toMatchObject({ currency: 'USD', cashBalance: 742.91 });
    // A price in another currency than the account's says which.
    const abroad = ROWS.map((r) => r.map((c) => (c === '£25.00' ? '$25.00' : c)) as Row);
    expect(account(page(abroad))!.transactions[1]!.attributes).toMatchObject({ price: 25, priceCurrency: 'USD' });
  });

  it('cover to the day before the page was viewed, unless one is of that day, or to the end of the range', () => {
    expect(account(page(ROWS, { viewed: 'This page was viewed on 03/03/2026 5:05 pm' }))!.periodEnd).toBe('2026-03-03');
    expect(account(page(ROWS, { range: 'Date Range: 01/02/2026 to 04/03/2026' }))).toMatchObject({ periodStart: '2026-02-01', periodEnd: '2026-03-04' });
  });

  it('check a balance line, and leave it out', () => {
    const forward: Row = ['25/02/2026', na, na, na, na, na, 'Balance B/F', na, na, na, '£0.00'];
    const [a] = readIiTransactions(page([...ROWS, forward]))!.accounts;
    expect(a!.transactions).toHaveLength(4);
    expect(a!.openingBalance).toBe(0);
    expect(readIiTransactions(page([...ROWS, forward.map((c) => (c === '£0.00' ? '£5.00' : c)) as Row]))).toBeNull();
    expect(readIiTransactions(text([[...header(), HEAD, 'Closing Balance £742.91', ...ROWS.flatMap((r) => lines(r)), 'Opening Balance £0.00']]))).not.toBeNull();
    expect(readIiTransactions(text([[...header(), HEAD, ...ROWS.flatMap((r) => lines(r)), 'Opening Balance £9.00']]))).toBeNull();
  });
});

describe('descriptions over several lines', () => {
  const long = (how: 'top' | 'middle') => {
    const rows = [interest('03/03/2026', '£1.23', '£742.91'), dividend('02/03/2026', ['Div 1250 ABC EXAMPLE', 'PLC ORD 1P'], '£45.67', '£741.68'), buy('26/02/2026', '02/03/2026', ['EXAMPLE WORLD ETF USD', 'ACCUMULATING SHARES', 'CLASS B'], '£303.99', '£696.01'), ROWS[3]!];
    return page(rows, {}, how);
  };

  it.each(['top', 'middle'] as const)('are each their own row’s, set from the %s', (how) => {
    expect(account(long(how))!.transactions.map((t) => t.description)).toEqual(['SUBSCRIPTION', 'EXAMPLE WORLD ETF USD ACCUMULATING SHARES CLASS B', 'Div 1250 ABC EXAMPLE PLC ORD 1P', 'GROSS INTEREST']);
  });

  it('are not guessed when either row could have the line', () => {
    // One line above and one below a row: its own three, or the last line of the row before and of it.
    const rows = [interest('03/03/2026', '£1.23', '£742.91'), dividend('02/03/2026', ['Div 1250', 'ABC EXAMPLE', 'PLC'], '£45.67', '£741.68'), ROWS[2]!, ROWS[3]!];
    expect(readIiTransactions(page(rows, {}, 'middle'))).toBeNull();
  });

  it('go on over a page under repeated headings', () => {
    const [first, ...rest] = [interest('03/03/2026', '£1.23', '£742.91'), buy('26/02/2026', '02/03/2026', ['EXAMPLE WORLD ETF USD', 'ACCUMULATING'], '£258.32', '£741.68'), [...ROWS[3]!.slice(0, 9), '£1,000.00', '£1,000.00'] as Row];
    const buyLines = lines(rest[0]);
    const two = text([[...header(), HEAD, ...lines(first), buyLines[0]!, 'Page 1 of 2'], [HEAD, buyLines[1]!, ...lines(rest[1]), 'Page 2 of 2']]);
    expect(account(two)!.transactions.map((t) => t.description)).toEqual(['SUBSCRIPTION', 'EXAMPLE WORLD ETF USD ACCUMULATING', 'GROSS INTEREST']);
    // With no headings above it, it could be the page's own words.
    expect(readIiTransactions(text([[...header(), HEAD, ...lines(first), buyLines[0]!], [buyLines[1]!, ...lines(rest[1])]]))).toBeNull();
  });
});

describe('several pages', () => {
  const pages = (second: string[]) => text([[...header(), HEAD, ...ROWS.slice(0, 2).flatMap((r) => lines(r)), 'Page 1 of 2'], [...second, ...ROWS.slice(2).flatMap((r) => lines(r)), 'Page 2 of 2']]);

  it('are one list, with the headings and what is above them repeated or not', () => {
    const read = account(page(ROWS))!.transactions;
    for (const second of [[], [HEAD], [...header(), HEAD]]) expect(account(pages(second))!.transactions).toEqual(read);
  });

  it('are nothing with an unknown line on one, or a page missing', () => {
    expect(readIiTransactions(pages(['Your portfolio', HEAD]))).toBeNull();
    expect(readIiTransactions(pages([HEAD, 'Loading more transactions…']))).toBeNull();
    // Without the row between, the balances no longer follow.
    expect(readIiTransactions(text([[...header(), HEAD, ...lines(ROWS[0]!)], [HEAD, ...lines(ROWS[2]!), ...lines(ROWS[3]!)]]))).toBeNull();
  });
});

describe('a file with a page left out', () => {
  const numbered = (...pages: [Row[], string][]) => text(pages.map(([rows, foot], i) => [...(i ? [] : header()), HEAD, ...rows.flatMap((r) => lines(r)), foot]));
  it('is not taken for the whole list, whose days would count as covered', () => {
    expect(readIiTransactions(numbered([ROWS.slice(0, 2), 'Page 1 of 3']))).toBeNull();
    expect(readIiTransactions(numbered([ROWS.slice(0, 2), 'Page 1 of 3'], [ROWS.slice(2), 'Page 3 of 3']))).toBeNull();
    expect(readIiTransactions(numbered([ROWS.slice(0, 2), 'Page 1 of 3'], [ROWS.slice(2), 'Page 2 of 3']))).toBeNull();
    expect(readIiTransactions(numbered([ROWS, '1/2']))).toBeNull();
    expect(readIiTransactions(numbered([ROWS, 'Page 2']))).toBeNull();
    // Every page there is.
    expect(account(numbered([ROWS, 'Page 1 of 1']))!.transactions).toHaveLength(4);
    expect(account(numbered([ROWS.slice(0, 2), 'Page 1 of 2'], [ROWS.slice(2), 'Page 2 of 2']))!.transactions).toHaveLength(4);
    expect(account(numbered([ROWS.slice(0, 2), 'Page 1'], [ROWS.slice(2), 'Page 2']))!.transactions).toHaveLength(4);
  });

  it('nor one with a page of no words, unless it is known to be blank', () => {
    const blank = `${numbered([ROWS, ''])}\f`;
    expect(readIiTransactions(blank)).toBeNull();
    expect(readIiTransactions(blank, new Set([2]))).toBeNull();
    expect(readIiTransactions(blank, new Set())!.accounts[0]!.transactions).toHaveLength(4);
    // One with its number, and its rows as a picture.
    const numberOnly = `${numbered([ROWS, 'Page 1 of 2'])}Page 2 of 2\n\f`;
    expect(readIiTransactions(numberOnly, new Set([2]))).toBeNull();
    expect(readIiTransactions(numberOnly)).toBeNull();
    expect(readIiTransactions(numberOnly, new Set())!.accounts[0]!.transactions).toHaveLength(4);
  });
});

describe('any doubt leaves the page to the model', () => {
  const changed = (row: number, column: number, value: string) => page(ROWS.map((r, i) => (i === row ? (r.map((c, j) => (j === column ? value : c)) as Row) : r)));

  it.each<[string, string]>([
    ['a penny out in a running balance', changed(1, 10, '£741.67')],
    ['a debit that is not what left', changed(2, 8, '£303.98')],
    ['a debit in the credit column', page(ROWS.map((r, i) => (i === 2 ? ([...r.slice(0, 8), na, '£303.99', r[10]] as Row) : r)))],
    ['money in and out on one row', changed(2, 9, '£1.00')],
    ['another currency’s sign', changed(1, 9, '$45.67')],
    ['a day that does not exist', changed(1, 0, '31/02/2026')],
    ['a symbol that is not one', changed(1, 2, 'see note')],
    ['cells run together', page(ROWS).replace('n/a     n/a      n/a', 'n/an/an/a')],
    ['no address', text([['Transactions', '1234567 - ISA', ...header().slice(5), HEAD, ...ROWS.flatMap((r) => lines(r))]])],
    ['a filtered list', text([[...header().slice(0, 7), 'Type: Dividends', 'Currency: GBP', HEAD, ...ROWS.flatMap((r) => lines(r))]])],
    ['other headings', page(ROWS).replace('Sedol', 'ISIN ')],
    ['an account of a kind not known', page(ROWS, { account: '1234567 - Loan' })],
    ['another provider’s statement', 'Example Bank\nStatement\n01/03/2026 SHOP £5.00 £95.00\n'],
    // In and out again on one day: the balances fit either way round.
    ['an order nothing tells', page([[...interest('03/03/2026', na, '£0.00').slice(0, 8), '£10.00', na, '£0.00'] as Row, interest('03/03/2026', '£10.00', '£10.00')])],
  ])('%s', (_what, layout) => {
    expect(readIiTransactions(layout)).toBeNull();
  });
});

describe('the page with no rows', () => {
  it('is an empty list by the same checks as before, and nothing short of them', () => {
    const plain = [...header(), COLUMNS.join(' ')];
    const e = readIiTransactions(text([plain]), new Set())!;
    expect(e.accounts[0]).toMatchObject({ last4: '4567', accountType: 'stocks_isa', periodStart: '2025-03-10', periodEnd: '2026-03-10', transactions: [], cashBalance: null });
    expect(e.nothingToRecord).toMatch(/none on it/);
    for (const more of [['Loading…'], ['No results for this filter']]) expect(readIiTransactions(text([[...plain, ...more]]), new Set())).toBeNull();
    expect(readIiTransactions(text([plain, ['']]), new Set())).toBeNull();
    // Its rows can be a picture: with one on the page, or when that cannot be told, the model looks.
    expect(readIiTransactions(text([plain]), new Set([1]))).toBeNull();
    expect(readIiTransactions(text([plain]))).toBeNull();
  });
});

describe.skipIf(!hasPdftotext)('a real PDF, uploaded', () => {
  let app: Importing | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  const isa = () => [acct('ii-isa', 'stocks_isa', { name: 'ii ISA', last4: '4567', institutionId: 'interactive-investor' }), acct('ii-gia', 'gia', { name: 'ii Trading', last4: '9876', institutionId: 'interactive-investor' })];
  const file = (pages: string[][]) => linedPdf(pages);

  it('goes to its account by the number it prints, as cash and never the account’s value, with no model', async () => {
    app = await importing(isa());
    const wrapped = [ROWS[0]!, dividend('02/03/2026', ['Div 1250 ABC', 'EXAMPLE PLC'], '£45.67', '£741.68')];
    const r = await app.upload('Transactions.pdf', file([[...header(), HEAD, ...wrapped.flatMap((x) => lines(x))], [HEAD, ...ROWS.slice(2).flatMap((x) => lines(x))]]));
    expect(app.asked).toEqual([]);
    expect(r.extraction).toMatchObject({ engine: 'ii-pdf', engineVersion: 'ii-pdf-1', warnings: [] });
    const [s] = r.draft!.sections;
    expect(s).toMatchObject({ target: { mode: 'existing', accountId: 'ii-isa' }, cashLedger: true, cash: 742.91, openingBalance: 0, recordBalance: false, periodStart: '2025-03-10', periodEnd: '2026-03-09' });
    expect(s!.balance).toBeUndefined();
    expect(s!.numberNotPrinted).toBeUndefined();
    expect(r.draft!.numbersInDoubt).toBeUndefined();
    expect(s!.transactions.map((t) => [t.date, t.description, t.amount])).toContainEqual(['2026-03-02', 'Div 1250 ABC EXAMPLE PLC', 45.67]);
    expect(app.svc.readiness(r)).toEqual({ ready: true, reasons: [] });
    await app.svc.commit(r.id);
    // The cash is on the rows; no value is recorded for the account from it.
    expect(app.store.balances('ii-isa')).toEqual([]);
    const bought = app.store.transactions('ii-isa').find((t) => t.amount === -303.99);
    expect(bought).toMatchObject({ date: '2026-02-26', reference: 'T7028', balanceAfter: 696.01, attributes: { settlementDate: '2026-03-02', symbol: 'XMPL', sedol: 'B0ZZZ01', quantity: 12, price: 25 } });
    // Uploaded again a day later, with the same rows: all known.
    const again = await app.upload('Transactions (1).pdf', file([[...header({ viewed: 'This page was viewed on 11/03/2026 9:05 am' }), HEAD, ...ROWS.flatMap((x) => lines(x))]]));
    expect(again.draft!.sections[0]!.transactions.map((t) => t.status)).toEqual(['duplicate', 'duplicate', 'duplicate', 'duplicate']);
  });

  it('that does not add up goes to the model, whole', async () => {
    app = await importing(isa());
    const r = await app.upload('Transactions.pdf', file([[...header(), HEAD, ...ROWS.map((x, i) => (i === 1 ? ([...x.slice(0, 10), '£741.67'] as Row) : x)).flatMap((x) => lines(x))]]));
    expect(app.asked).toEqual(['Transactions.pdf']);
    expect(r.status).toBe('failed');
  });

  it('with a page left out of it, or its rows only as a picture, goes to the model', async () => {
    app = await importing(isa(), () => Promise.resolve(ExtractionSchema.parse({ documentType: 'investment_statement', nothingToRecord: 'Read by a model.' })));
    await app.upload('part.pdf', file([[...header(), HEAD, ...ROWS.slice(0, 2).flatMap((x) => lines(x)), 'Page 1 of 3']]));
    await app.upload('picture.pdf', linedPdf([[...header(), COLUMNS.join(' ')]], { pictures: [1] }));
    expect(app.asked).toEqual(['part.pdf', 'picture.pdf']);
  });

  it('with no rows gives the days it covers, for you to look at', async () => {
    app = await importing(isa());
    const r = await app.upload('Transactions.pdf', file([[...header(), COLUMNS.join(' ')]]));
    expect(app.asked).toEqual([]);
    expect(r.draft!.sections).toEqual([expect.objectContaining({ target: { mode: 'existing', accountId: 'ii-isa' }, coversFrom: '2025-03-10', coversTo: '2026-03-09', transactions: [] })]);
    expect(app.svc.readiness(r).reasons).toEqual(['a page with no transactions: look at it beside its days']);
  });
});
