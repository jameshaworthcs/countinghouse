// What a model reads of a PDF, looked up in the PDF's own text (docs/INGESTION.md, "Figures and the
// document's own text"), and what that text settles by itself. All data here is invented.

import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Grounder, indexText, printsDay, rowsInFull, totalsOnly } from '../src/server/ingest/pdf-grounding';
import { ExtractionSchema, type Extraction, type ImportRecord } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';
import { linedPdf } from './pdf';

const hasPoppler = (() => {
  try {
    for (const bin of ['pdfinfo', 'pdftotext']) execFileSync(bin, ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const STATEMENT = [
  'Example Bank                                         Statement',
  'Account ending 4321        1 September 2026 to 30 September 2026',
  '',
  'Date       Description                 Paid out     Paid in     Balance',
  '           Balance brought forward                              £1,000.00',
  '03 Sep     EXAMPLE GROCER                 12.34                   987.66',
  '           CORNER CAFE                     3.50                   984.16',
  '14 Sep     EXAMPLE PAYROLL                         1,250.00     2,234.16',
  '           Balance carried forward                              £2,234.16',
];
const text = (...pages: string[][]) => pages.map((p) => `${p.join('\n')}\n\f`).join('');
const index = indexText(text(STATEMENT));
const row = (date: string, amount: number, description: string, balanceAfter: number | null = null) => ({ date, amount, description, balanceAfter });
const look = (layout: string, r: ReturnType<typeof row>) => new Grounder(indexText(layout), true).row(r, 'GBP').missing;
const missing = (r: ReturnType<typeof row>) => look(text(STATEMENT), r);

describe('looking a figure up', () => {
  it('finds a row’s amount, day and balance, signed or not, and the page it is on', () => {
    expect(missing(row('2026-09-03', -12.34, 'EXAMPLE GROCER', 987.66))).toEqual([]);
    // The day is printed once for its rows.
    expect(missing(row('2026-09-03', -3.5, 'CORNER CAFE', 984.16))).toEqual([]);
    const two = new Grounder(indexText(text(['Example Bank: a letter about your account, and nothing that is an amount but £1.00.', '01 Sep OPENED 1.00'], STATEMENT)), true);
    expect(two.row(row('2026-09-14', 1250, 'EXAMPLE PAYROLL', 2234.16), 'GBP')).toEqual({ sourcePage: 2, missing: [] });
  });

  it('says what is nowhere in the text, and changes nothing', () => {
    expect(missing(row('2026-09-03', -12.84, 'EXAMPLE GROCER', 987.66))).toEqual(['its amount (£12.84)']);
    expect(missing(row('2026-09-08', -12.34, 'EXAMPLE GROCER', 987.16))).toEqual(['the balance after it (£987.16)', 'its date (8 Sep 2026)']);
  });

  it.each<[string, string, number]>([
    ['commas for thousands', 'Total £12,345.60 for the month', 12345.6],
    ['spaces for thousands', 'Total 12 345.60 for the month', 12345.6],
    ['the continent’s way', 'Total 12.345,60 for the month', 12345.6],
    ['no pence', 'Total £12,345 for the month', 12345],
    ['no pence or sign', 'Amount 950 for the month', 950],
    ['pence in a box of their own', 'Total for year   12345  60', 12345.6],
    ['CR', 'Balance 45.10CR', 45.1],
    ['DR', 'Balance 45.10 DR', -45.1],
    ['parentheses', 'Loss (45.10)', -45.1],
    ['a minus of another kind', 'Loss −£45.10', -45.1],
    ['a minus after it', 'Loss 45.10-', -45.1],
    ['dollars', 'Total $45.10', 45.1],
  ])('an amount printed with %s', (_how, line, amount) => {
    expect(look(text([line, 'Dated 3 September 2026']), row('2026-09-03', amount, 'x'))).toEqual([]);
  });

  it('digits of dates, references and longer amounts are no amount', () => {
    const line = 'Ref AB12345678 on 12/09/2026 at 10:15, £1,012.34 of £12.345';
    for (const amount of [12.09, 10.15, 12.34, 12345678]) expect(look(text([line]), row('2026-09-12', amount, 'x'))).toHaveLength(1);
  });

  it.each(['3 Sep 2026', '03/09/2026', '03.09.26', '3rd September 2026', 'September 3, 2026', '2026-09-03', '03-SEP-26', '03 Sep', '3/9', 'Thu 03Sep26'])('a day printed as “%s”', (printed) => {
    expect(printsDay(indexText(text([`${printed}  SHOP  12.34`])), '2026-09-03')).toBe(true);
  });

  it('a day with another year printed is not it; one under its month’s heading is', () => {
    const on = (lines: string[], day: string) => printsDay(indexText(text(lines)), day);
    expect(on(['03/09/2025 SHOP 12.34'], '2026-09-03')).toBe(false);
    expect(on(['September 2026', '3   SHOP 12.34'], '2026-09-03')).toBe(true);
    expect(on(['September 2026', '3   SHOP 12.34'], '2026-09-04')).toBe(false);
    // The month's end, for “Statement for September 2026”.
    expect(on(['Statement for September 2026', 'Balance 12.34'], '2026-09-30')).toBe(true);
    expect(on(['Today', 'SHOP 12.34'], '2026-09-04')).toBe(true);
    // An amount beside the day is not its year.
    expect(on(['12 Sep 25.00'], '2026-09-12')).toBe(true);
  });

  it('a day with no year is not of one the document’s own days rule out', () => {
    const on = (lines: string[], day: string) => printsDay(indexText(text(lines)), day);
    const september = ['1 September 2026 to 30 September 2026', '03 Sep SHOP 12.34'];
    expect([on(september, '2026-09-03'), on(september, '2025-09-03')]).toEqual([true, false]);
    expect(on(['September 2026', '03 Sep SHOP 12.34'], '2025-09-03')).toBe(false);
    // Rows made before the days it prints, over a new year too, and a number that is no year, are no reason to doubt one.
    expect(on(['Statement date 5 January 2027', '28 Dec SHOP 12.34'], '2026-12-28')).toBe(true);
    expect(on(['Statement date 5 January 2027', '28 Nov SHOP 12.34'], '2026-11-28')).toBe(true);
    expect(on(['12 Sep 25', '14 Sep SHOP 12.34'], '2026-09-14')).toBe(true);
    expect(on(['03 Sep SHOP 12.34'], '2025-09-03')).toBe(true);
  });

  it('two rows of one amount are each given a place of their own', () => {
    const g = new Grounder(indexText(text(['A bank with a long enough page to be looked in, one of two', '03 Sep CAFE 3.50'], ['A bank with a long enough page to be looked in, two of two', '03 Sep CAFE 3.50'])), true);
    expect([1, 2].map(() => g.row(row('2026-09-03', -3.5, 'CAFE'), 'GBP').sourcePage)).toEqual([1, 2]);
  });
});

describe('a document that prints one amount thousands of times', () => {
  const N = 2000;
  const day = (i: number) => String((i % 28) + 1).padStart(2, '0');
  const statement = (line: (i: number) => string) => indexText(text(...Array.from({ length: N / 50 }, (_, p) => ['Example Bank March 2026 statement of your account', ...Array.from({ length: 50 }, (_x, i) => line(p * 50 + i))])));
  /** Milliseconds to look every row up; the best of three, as another test can be running. */
  const timed = (index: ReturnType<typeof statement>, rowAt: (i: number) => ReturnType<typeof row>) =>
    Math.min(
      ...[1, 2, 3].map(() => {
        const g = new Grounder(index, true);
        const from = performance.now();
        const placed = Array.from({ length: N }, (_, i) => g.row(rowAt(i), 'GBP'));
        const took = performance.now() - from;
        // Each row still has a place of its own.
        const pages = new Map<number, number>();
        for (const p of placed) pages.set(p.sourcePage!, (pages.get(p.sourcePage!) ?? 0) + 1);
        expect([...pages.values()].every((n) => n === 50)).toBe(true);
        return took;
      }),
    );
  // 15 seconds before; under 50 ms on a desktop with nothing else to do. The limit is for one with a lot.
  it.each<[string, (i: number) => string, (i: number) => ReturnType<typeof row>]>([
    ['with their days and words', (i) => `${day(i)}/03/2026  EXAMPLE TRAVEL CHARGE   -£2.80`, (i) => row(`2026-03-${day(i)}`, -2.8, 'EXAMPLE TRAVEL CHARGE')],
    ['on one day, in other words', () => '02/03/2026  EXAMPLE TRAVEL CHARGE   -£2.80', () => row('2026-03-02', -2.8, 'ANOTHER NAME FOR IT')],
    ['on days it does not print', (i) => `${day(i)}/03/2026  EXAMPLE TRAVEL CHARGE   -£2.80`, () => row('2026-04-30', -2.8, 'ANOTHER NAME FOR IT')],
  ])('is looked through quickly: %s', (_what, line, rowAt) => {
    expect(timed(statement(line), rowAt)).toBeLessThan(1500);
  });
});

describe('what cannot be looked in', () => {
  it('a scan, a scan with a footer, a page that is a picture among others, and a page of labels with no amounts', () => {
    expect(index.searchable).toBe(true);
    expect(indexText('\f\f').searchable).toBe(false);
    expect(indexText(text(['Page 1'], ['Page 2'])).searchable).toBe(false);
    expect(indexText(text(STATEMENT, ['Page 2'])).searchable).toBe(false);
    expect(indexText(text(['Tax year', 'Pay in this employment', 'Tax deducted in this employment', 'National Insurance contributions', 'Employer name and address'])).searchable).toBe(false);
  });
});

describe('totals only', () => {
  const SUMMARY = ['Example Card: your year in review', 'Your spending from 1 January 2025 to 31 December 2025', 'Groceries            £1,234.50', 'Travel                 £820.25', 'Total spent          £2,054.75', 'Total repayments     £2,000.00', 'Your largest purchase was on 14 March 2025: £250.00'];
  it('is a page of totals with no row and no balance', () => {
    expect(totalsOnly(indexText(text(SUMMARY)))).toBe(true);
    // Nor need it stop at the plainest: a share of each, last year's total, and nothing charged.
    for (const more of ['Eating out and takeaways   121   £620.25   30%', 'Council tax   £1,800.00', 'Total spent in 2024   £1,900.00', 'Total spent 1 January 2025 to 31 December 2025: £2,054.75', 'Interest charged   £0.00', 'Cashback earned   £23.53']) expect([more, totalsOnly(indexText(text([...SUMMARY, more])))]).toEqual([more, true]);
    expect(totalsOnly(index)).toBe(false);
    // As a card's own is laid out, with what it says of itself under it.
    expect(totalsOnly(indexText(text(['Example Card', 'Your year in review: 1 January 2025 to 31 December 2025', 'Your year at a glance', 'Total spent   £9,412.66', 'Total repayments   £9,380.00', 'Purchases made   412', 'Category   Purchases   Total   Share', 'Groceries   143   £3,204.18   34%', 'Travel   64   £2,190.75   23%', 'It is not a statement, and shows no balance.'])))).toBe(true);
    for (const more of [['14 March 2025  EXAMPLE AIR  £250.00'], ['EXAMPLE AIR 14/03/2025 £250.00', 'EXAMPLE RAIL 15/03/2025 £25.00'], ['Closing balance £54.75'], ['Amount you owe: £54.75']]) expect([more, totalsOnly(indexText(text([...SUMMARY, ...more])))]).toEqual([more, false]);
    expect(totalsOnly(indexText(text(SUMMARY, ['Page 2'])))).toBe(false);
  });

  it.each<[string, string[]]>([
    ['a balance under its label', ['Example Savings: your year', 'Your current balance', '£12,345.67', 'Interest rate 4.10%', 'Thank you for saving with us, here is your annual summary']],
    ['a balance over its label', [...SUMMARY, '£12,345.67', 'Current balance']],
    ['a balance under its label and the account’s name', [...SUMMARY, 'Current balance', 'Everyday account 4321', '£12,345.67']],
    ['payments under the day they were made', ['Example Bank: transactions on your account', 'Friday 3 January 2025', 'EXAMPLE GROCER          -£12.34', 'CORNER CAFE             -£3.50', 'Monday 6 January 2025', 'EXAMPLE PAYROLL       £1,250.00']],
    ['payments under a day, in what calls itself a summary', [...SUMMARY, '3 January 2025', 'EXAMPLE GROCER', '£12.34']],
    ['one payment', ['Example Bank: transactions on your account ending 4321', 'EXAMPLE PAYROLL  14/03/2025  £1,250.00', 'Date  Description  Amount']],
    ['one payment, in what calls itself a summary', [...SUMMARY.slice(0, 6), 'EXAMPLE PAYROLL  14/03/2025  £1,250.00']],
    ['a value on a day', ['Example Savings: annual summary for your account', 'Savings at 5 April 2025: £12,345.67', 'Interest paid in the year £345.67', 'Thank you for saving with us']],
    ['a value on a day, beside a year’s spending', [...SUMMARY, 'Savings at 5 April 2025: £12,345.67']],
    ['interest', [...SUMMARY, 'Interest paid in the year £345.67']],
    ['a signed amount', [...SUMMARY, 'EXAMPLE GROCER   -£12.34']],
    ['totals, and nothing that says it is a year’s', ['Example Bank: transactions on your account', 'Groceries            £1,234.50', 'Travel                 £820.25', 'Total spent          £2,054.75']],
    ['payments under their month, by the number of the day', ['Example Bank: your year in review', 'March 2025', '3   EXAMPLE GROCER   £12.34', '4   CORNER CAFE   £3.50', '14  EXAMPLE RAIL   £25.00', 'Total paid out   £40.84']],
    ['payments with a weekday and a number', [...SUMMARY, 'Mon 3   EXAMPLE GROCER   £12.34']],
    ['payments under a day and how many there are', [...SUMMARY, '3 March 2025 (2 payments)', 'Groceries   £12.34']],
    ['payments under “Today”', [...SUMMARY, 'Today', 'Groceries   £12.34']],
    ['payments whose days are somewhere else', [...SUMMARY, 'EXAMPLE GROCER   £12.34']],
    ['what accounts are worth', ['Example Invest: your 2025 summary', 'Stocks and Shares ISA     £23,456.78', 'Cash ISA                  £10,000.00', 'Total                     £33,456.78']],
    ['what pots hold', ['Example Savings: annual summary', 'Easy access   £2,345.67', 'Premium Bonds   £10,000.00', 'Total savings   £12,345.67']],
    ['what is left on a loan', ['Example Loans: your annual summary', 'Payments you made   £2,400.00', 'Fees   £12.00', 'Total paid   £2,412.00', 'Left to repay   £4,321.00']],
    ...['Cash ISA   £10,000.00', 'Left to repay   £4,321.00', 'Mortgage left to pay   £112,345.67', 'Available to spend   £345.67', 'Your portfolio   £12,345.67', 'You have £12,345.67 saved with us', '£12,345.67', 'Your highest balance   £12,345.67', 'Your largest savings pot   £12,345.67', 'January 2025   £180.00'].map((line): [string, string[]] => [`“${line}”`, [...SUMMARY, line]]),
    ['a value on a day over its amount', [...SUMMARY, 'Savings on 5 April 2025', '£12,345.67']],
    ['one category', ['Example Card: your year in review', 'Groceries            £1,234.50', 'Total spent          £1,234.50']],
  ])('is not a page with %s', (_what, lines) => {
    expect(totalsOnly(indexText(text(lines)))).toBe(false);
  });
});

describe('rows printed in full', () => {
  const draft = (rows: [string, number, string][]) => ({ documentType: 'bank_statement' as const, notes: [], figures: [], sections: [{ key: 's0', detected: {}, target: { mode: 'skip' as const }, currency: 'GBP', recordBalance: false, recordHoldings: false, holdings: [], transactions: rows.map(([date, amount, description], i) => ({ key: `s0-t${i}`, include: true, status: 'new' as const, date, amount, description })) }] });
  const FEED = ['Example Bank: transactions on your account ending 4321', '03/09/2026  EXAMPLE GROCER   -£12.34', '14/09/2026  EXAMPLE PAYROLL   +£1,250.00'];
  const rows: [string, number, string][] = [['2026-09-03', -12.34, 'EXAMPLE GROCER'], ['2026-09-14', 1250, 'EXAMPLE PAYROLL']];
  const full = (lines: string[], r = rows, yours = true) => [...rowsInFull(indexText(text(lines)), draft(r), () => yours)];
  it('are each on one line, signed, and there are no others', () => {
    expect(full(FEED)).toEqual(['s0']);
    // One the reader missed, a sign it had to work out, a row it dated wrongly, or words of another row.
    expect(full([...FEED, '15/09/2026  CORNER CAFE   -£3.50'])).toEqual([]);
    expect(full(FEED.map((l) => l.replace('-£', '£')))).toEqual([]);
    expect(full(FEED, [['2026-09-04', -12.34, 'EXAMPLE GROCER'], rows[1]!])).toEqual([]);
    expect(full(FEED, [['2026-09-03', -12.34, 'CORNER CAFE'], rows[1]!])).toEqual([]);
    // All money in, unsigned, could be all money out.
    expect(full(['Example Card: transactions on your account ending 4321', '14/09/2026  EXAMPLE PAYROLL   £1,250.00'], [rows[1]!])).toEqual([]);
  });

  it('are not when an amount is no row’s: one with no day by it, or on the line its description runs on to', () => {
    expect(full([FEED[0]!, FEED[1]!, '            CORNER CAFE      -£3.50', FEED[2]!])).toEqual([]);
    expect(full([FEED[0]!, FEED[1]!, '10/09/2026  A PAYEE WITH A LONG NAME THAT WRAPS', '            ONTO ANOTHER LINE     -£703.50', FEED[2]!])).toEqual([]);
    // A row whose amount does not look like money, and a total nothing here accounts for.
    expect(full([...FEED, '15/09/2026  EXAMPLE RAIL   250'])).toEqual([]);
    expect(full([...FEED, 'Total paid out £15.84'])).toEqual([]);
    // Two rows on one line of the page, of which one was read.
    expect(full([FEED[0]!, `${FEED[1]!}    04/09/2026  CORNER CAFE  -£3.50`, FEED[2]!])).toEqual([]);
    expect(full([FEED[0]!, `${FEED[1]!}    03/09/2026  CORNER CAFE  -£12.34`, FEED[2]!])).toEqual([]);
    // A name of two letters is a name.
    expect(full([...FEED, '15/09/2026  BP   250'])).toEqual([]);
    expect(full([...FEED, '01/10/2026, 15:49'])).toEqual(['s0']);
    // The balance after a row is that row's, and a line saying only which days it covers is no row.
    expect(full([...FEED, '1 September 2026 to 30 September 2026'])).toEqual(['s0']);
  });

  it('are not when a sign was worked out, not read, whatever the other rows print', () => {
    expect(full(FEED.map((l) => l.replace('+£', '£')))).toEqual([]);
    // Two columns: a reversal in the first is money in, though it prints a minus.
    expect(full([FEED[0]!, 'Date  Description  Paid out  Paid in', ...FEED.slice(1)])).toEqual([]);
    // On a card a refund is printed “-£20.00”: only CR and DR say which way money went.
    expect(full(FEED, rows, false)).toEqual([]);
    const marked = ['Example Card: transactions on your card ending 9876', '03/09/2026  EXAMPLE GROCER   12.34 DR', '14/09/2026  EXAMPLE PAYROLL   1,250.00 CR'];
    expect(full(marked, rows, false)).toEqual(['s0']);
    expect(full(marked, [['2026-09-03', 12.34, 'EXAMPLE GROCER'], rows[1]!], false)).toEqual([]);
  });

  it.each<[string, string, number, string]>([
    ['a dash between two things', '14/09/2026 PAYROLL - £1,250.00', -1250, 'PAYROLL'],
    ['a longer dash', '14/09/2026 – PAYROLL – £1,250.00', -1250, 'PAYROLL'],
    ['a “+” that is a name’s', '14/09/2026 DISNEY+ £7.99', 7.99, 'DISNEY+'],
    ['a “+” that is a name’s, a column before', '14/09/2026  DISNEY+  £7.99', 7.99, 'DISNEY+'],
    ['a “-” that is a word’s', '14/09/2026 PRE- £7.99', -7.99, 'PRE-'],
    ['an initial after it', '14/09/2026 £650.00 C SMITH RENT', 650, 'C SMITH RENT'],
    ['another initial', '14/09/2026 £650.00 D JONES RENT', -650, 'D JONES RENT'],
    ['CR that begins a name', '14/09/2026 £650.00 CR SMITH RENT', 650, 'CR SMITH RENT'],
    ['a bracket that closes later', '14/09/2026 SHOP (£20.00 refunded)', -20, 'SHOP refunded'],
    ['a dash after it', '14/09/2026 REFUND £12.34 - ref A', -12.34, 'REFUND'],
  ])('are not signed by %s', (_what, line, amount, description) => {
    const lines = [FEED[0]!, 'Nothing here is a balance.', line];
    // Read either way, on an account or a card: the text does not say which.
    for (const way of [amount, -amount]) for (const yours of [true, false]) expect(full(lines, [['2026-09-14', way, description]], yours)).toEqual([]);
  });

  it('are signed by what is set against the amount, on either side of its currency', () => {
    for (const [printed, amount] of [['-£12.34', -12.34], ['£-12.34', -12.34], ['−£12.34', -12.34], ['-12.34', -12.34], ['+£12.34', 12.34], ['12.34 CR', 12.34], ['£12.34DR', -12.34]] as const) expect([printed, full([FEED[0]!, 'Nothing here is a balance.', `03/09/2026  EXAMPLE GROCER   ${printed}`], [['2026-09-03', amount, 'EXAMPLE GROCER']])]).toEqual([printed, ['s0']]);
  });

  it.each([['no pence', 'CORNER CAFE   -3'], ['no sign or pence', 'CORNER CAFE   3'], ['a comma for its point', 'CORNER CAFE   -3,50'], ['a space for thousands', 'EXAMPLE RENT   -1 250'], ['a day’s number', '4  CORNER CAFE   -3'], ['nothing taken', 'EXAMPLE TRIAL   £0.00']])('are not beside a row left out with %s', (_what, line) => {
    expect(full([...FEED, `            ${line}`])).toEqual([]);
  });

  it('are not when which day, or which year, is the reader’s guess', () => {
    // Made on one day, posted on another.
    expect(full([FEED[0]!, '03/09/2026  05/09/2026  EXAMPLE GROCER   -£12.34'], [['2026-09-05', -12.34, 'EXAMPLE GROCER']])).toEqual([]);
    const plain = '03 Sep  EXAMPLE GROCER   -£12.34';
    const [right, wrong]: [string, number, string][][] = [[['2026-09-03', -12.34, 'EXAMPLE GROCER']], [['2025-09-03', -12.34, 'EXAMPLE GROCER']]];
    // No year anywhere; then a period, a month, and a statement's day that say which.
    expect(full([FEED[0]!, 'Nothing here is a balance.', plain], right)).toEqual([]);
    for (const period of ['1 September 2026 to 30 September 2026', 'Statement for September 2026', 'Statement date: 30/09/2026']) {
      expect([period, full([FEED[0]!, period, plain], right)]).toEqual([period, ['s0']]);
      expect([period, full([FEED[0]!, period, plain], wrong)]).toEqual([period, []]);
    }
    // Over two Septembers, either.
    expect(full([FEED[0]!, '1 September 2025 to 30 September 2026', plain], right)).toEqual([]);
  });

  it('are not under headings for money out and in, wherever those are', () => {
    for (const heads of [['Date  Description  In  Out'], ['Date  Description  Paid     Paid', '                   out      in'], ['Date  Description  Withdrawn  Paid in'], ['Date  Description  Debit (£)  Credit (£)']]) expect([heads, full([FEED[0]!, ...heads, '03/09/2026  CHARGEBACK   -£12.34'], [['2026-09-03', -12.34, 'CHARGEBACK']])]).toEqual([heads, []]);
  });

  it('are not when a day is only theirs read month first', () => {
    const april = [FEED[0]!, 'Nothing here is a balance.', '03/04/2026  EXAMPLE GROCER   -£12.34'];
    expect(full(april, [['2026-04-03', -12.34, 'EXAMPLE GROCER']])).toEqual(['s0']);
    expect(full(april, [['2026-03-04', -12.34, 'EXAMPLE GROCER']])).toEqual([]);
  });
});

describe.skipIf(!hasPoppler)('in the app', () => {
  let app: Importing;
  /** What each reading asked for gives, in turn: the first, then the check. */
  let readings: Extraction[];
  let roles: string[];
  beforeEach(async () => {
    app = await importing([acct('everyday', 'current', { last4: '4321', institutionId: 'barclays' }), acct('saver', 'savings')]);
    roles = [];
    // The model's part alone is played: what is asked of it, and what is made of its answer, is the app's.
    const svc = app.svc as unknown as Record<string, unknown> & { models: unknown };
    delete svc.readDocument;
    svc.models = {
      registry: {
        get: () => ({ meta: { id: 'claude-cli', label: 'Claude', capabilities: { fileMode: 'path', reasoning: 'effort' } } }),
        summaries: () => Promise.resolve([]),
        resolveSameDestination: () => Promise.resolve({ meta: { id: 'claude-cli', label: 'Claude' } }),
      },
      run: (r: { task: string }) => {
        roles.push(r.task);
        return Promise.resolve({ output: readings[Math.min(roles.length, readings.length) - 1], model: `claude-${roles.length === 1 ? 'sonnet' : 'opus'}-5-5`, engine: 'claude-cli', durationMs: 1 });
      },
    };
    (app.svc as unknown as { readChoices: unknown }).readChoices = () => Promise.resolve({ read: { engine: 'claude-cli', model: 'claude-sonnet-5-5', fallback: false, claudeFor: [] }, check: { engine: 'claude-cli', model: 'claude-opus-5-5', fallback: false, claudeFor: [] } });
  });
  afterEach(async () => {
    await app.close();
  });
  const statement = (over: { grocer?: number; closing?: number; cafeDate?: string } = {}) =>
    ExtractionSchema.parse({
      documentType: 'bank_statement',
      institutionName: 'Barclays',
      accounts: [
        {
          accountType: 'current', last4: '4321', currency: 'GBP', periodStart: '2026-09-01', periodEnd: '2026-09-30', openingBalance: 1000, closingBalance: over.closing ?? 2234.16, balanceDate: '2026-09-30',
          transactions: [
            { date: '2026-09-03', description: 'EXAMPLE GROCER', amount: -(over.grocer ?? 12.34), balanceAfter: 987.66 },
            { date: over.cafeDate ?? '2026-09-03', description: 'CORNER CAFE', amount: -3.5, balanceAfter: 984.16 },
            { date: '2026-09-14', description: 'EXAMPLE PAYROLL', amount: 1250, balanceAfter: 2234.16 },
          ],
        },
      ],
      confidence: 'high',
    });
  const upload = async (lines: string[][], ...give: Extraction[]): Promise<ImportRecord> => {
    readings = give;
    return app.upload('statement.pdf', linedPdf(lines));
  };

  it('a statement whose every figure is in its text, and adds up, is read once, with the page each is on', async () => {
    const r = await upload([STATEMENT], statement());
    expect(roles).toEqual(['read-document']);
    // Three rows of an amount, a balance and a day; the opening and closing balances, and its day.
    expect(r.extraction.verification).toMatchObject({ method: 'checks', reasons: [], textLayer: { checked: 12 } });
    expect(r.draft!.textLayer).toEqual({ checked: 12, found: 12 });
    expect(r.draft!.sections[0]).toMatchObject({ sourcePage: 1, transactions: [{ sourcePage: 1 }, { sourcePage: 1 }, { sourcePage: 1 }] });
    expect(app.svc.readiness(r)).toEqual({ ready: true, reasons: [] });
  });

  it('a figure that is not in the text has it read again, though everything adds up', async () => {
    // The day misread: no balance shows it.
    const r = await upload([STATEMENT], statement({ cafeDate: '2026-09-08' }), statement());
    expect(roles).toEqual(['read-document', 'check-reading']);
    expect(r.extraction.verification!.reasons).toEqual([expect.stringMatching(/1 row the reader was unsure of/)]);
    // The reading that is in the text is the one kept.
    expect(r.extraction.verification).toMatchObject({ method: 'second-reading', kept: 'second' });
    expect(r.draft!.sections[0]!.transactions.map((t) => t.date)).toEqual(['2026-09-03', '2026-09-03', '2026-09-14']);
  });

  it('one neither reading finds there is marked and waits for you, as it was read', async () => {
    const r = await upload([STATEMENT], statement({ closing: 2284.16 }), statement({ closing: 2284.16 }));
    const [s] = r.draft!.sections;
    expect(s!.balance).toBe(2284.16);
    expect(s!.notInText).toEqual(['the balance (£2,284.16)']);
    expect(app.svc.readiness(r).reasons).toContain('a figure isn’t in the document’s own text');
    const row = await upload([[...STATEMENT, 'Another page of the same']], statement({ grocer: 12.84 }), statement({ grocer: 12.84 }));
    const [first] = row.draft!.sections[0]!.transactions;
    expect(first).toMatchObject({ amount: -12.84, include: true, uncertain: 'Not in the document’s own text: its amount (£12.84). Check it against the document.' });
    // Drafted again, it says the same.
    const before = structuredClone(row.draft);
    expect((await app.svc.refreshDraft(row.id)).draft).toEqual(before);
  });

  it('a page that is a picture raises no doubt, and neither does a form', async () => {
    const r = await upload([['Page 1 of 1']], statement({ grocer: 12.34 }));
    expect(r.draft!.textLayer).toBeUndefined();
    expect(r.draft!.sections[0]!.transactions.every((t) => t.uncertain === undefined && t.sourcePage === undefined)).toBe(true);
    // The same statement with boxes filled in on screen: what is in them may not be in its text.
    const filled = Buffer.from(linedPdf([[...STATEMENT, 'Signed']]).toString('latin1').replace('/Type /Catalog /Pages 2 0 R', '/Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] >>'), 'latin1');
    readings = [statement({ grocer: 12.84 }), statement({ grocer: 12.84 })];
    const form = await app.upload('form.pdf', filled);
    expect(form.draft!.sections[0]!.transactions[0]!.uncertain).toBeUndefined();
  });

  it('a balance on its own, and tax figures, are still read twice when the text prints them', async () => {
    const lone = ExtractionSchema.parse({ documentType: 'savings_statement', accounts: [{ accountType: 'savings', closingBalance: 2234.16, balanceDate: '2026-09-30' }], confidence: 'high' });
    await upload([STATEMENT], lone, lone);
    expect(roles).toEqual(['read-document', 'check-reading']);
    roles.length = 0;
    const p60 = ExtractionSchema.parse({ documentType: 'p60', figures: [{ kind: 'gross_pay', label: 'Pay', amount: 1250, taxYear: '2026/27', payer: 'Example Ltd' }, { kind: 'tax_deducted', label: 'Tax', amount: 99.99, taxYear: '2026/27', payer: 'Example Ltd' }], confidence: 'high' });
    const r = await upload([[...STATEMENT, 'and more']], p60, p60);
    expect(roles).toEqual(['read-document', 'check-reading']);
    expect(r.draft!.figures.map((f) => [f.sourcePage, f.notInText])).toEqual([[1, undefined], [undefined, true]]);
    expect(app.svc.readiness(r).reasons).toContain('a tax figure isn’t in the document’s own text');
  });

  it('rows with no balances are read once when the text prints each in full, signed', async () => {
    const feed = ExtractionSchema.parse({ documentType: 'bank_statement', accounts: [{ accountType: 'current', last4: '4321', transactions: [{ date: '2026-09-03', description: 'EXAMPLE GROCER', amount: -12.34 }, { date: '2026-09-14', description: 'EXAMPLE PAYROLL', amount: 1250 }] }], confidence: 'high' });
    const lines = ['Example Bank: transactions on your account ending 4321', '03/09/2026  EXAMPLE GROCER   -£12.34', '14/09/2026  EXAMPLE PAYROLL   +£1,250.00'];
    const r = await upload([lines], feed);
    expect(roles).toEqual(['read-document']);
    expect(r.extraction.verification).toMatchObject({ method: 'checks', textLayer: { instead: 'rows' } });
    roles.length = 0;
    await upload([[...lines, '15/09/2026  CORNER CAFE  -£3.50']], feed, feed);
    expect(roles).toEqual(['read-document', 'check-reading']);
  });

  const feedOf = (rows: [string, string, number][], account: Record<string, unknown> = { accountType: 'current', last4: '4321' }) => ExtractionSchema.parse({ documentType: 'bank_statement', documentDate: '2026-09-30', accounts: [{ ...account, transactions: rows.map(([date, description, amount]) => ({ date, description, amount })) }], confidence: 'high' });

  it.each<[string, string[], [string, string, number][], Record<string, unknown>?]>([
    ['left out a row with no day by it', ['Example Bank: transactions on your account ending 4321', '03/09/2026  EXAMPLE GROCER   -£12.34', '            CORNER CAFE      -£3.50', '14/09/2026  EXAMPLE PAYROLL   +£1,250.00'], [['2026-09-03', 'EXAMPLE GROCER', -12.34], ['2026-09-14', 'EXAMPLE PAYROLL', 1250]]],
    ['took a card’s purchase for money in, and its refund for money out', ['Example Card: transactions on your card ending 9876', '03/09/2026  EXAMPLE GROCER   £12.34', '14/09/2026  EXAMPLE SHOP REFUND   -£20.00'], [['2026-09-03', 'EXAMPLE GROCER', 12.34], ['2026-09-14', 'EXAMPLE SHOP REFUND', -20]], { accountType: 'credit_card', last4: '9876' }],
    ['took what was paid out for money in', ['Example Bank: account ending 4321', 'Date  Description  Paid out  Paid in', '03/09/2026  EXAMPLE GROCER   12.34', '05/09/2026  EXAMPLE PAYROLL            1,250.00', '14/09/2026  CASH FEE REVERSAL   -20.00'], [['2026-09-03', 'EXAMPLE GROCER', 12.34], ['2026-09-05', 'EXAMPLE PAYROLL', 1250], ['2026-09-14', 'CASH FEE REVERSAL', -20]]],
  ])('a reading that %s is read again', async (_what, lines, rows, account) => {
    await app.store.setAccounts([...app.store.accounts, acct('card', 'credit_card', { last4: '9876', institutionId: 'tesco-bank' })]);
    const r = await upload([lines], feedOf(rows, account), feedOf(rows, account));
    expect(roles).toEqual(['read-document', 'check-reading']);
    expect(r.extraction.verification!.method).toBe('second-reading');
  });

  it.each<[string, string[]]>([
    ['a balance under its label', ['Example Savings: your year', 'Your current balance', '£12,345.67', 'Interest rate 4.10%', 'Thank you for saving with us, here is your annual summary']],
    ['payments under their days', ['Example Bank: transactions on your account', 'Friday 3 January 2025', 'EXAMPLE GROCER          -£12.34', 'CORNER CAFE             -£3.50', 'Monday 6 January 2025', 'EXAMPLE PAYROLL       £1,250.00']],
    ['one payment', ['Example Bank: transactions on your account ending 4321', 'EXAMPLE PAYROLL  14/03/2025  £1,250.00', 'Date  Description  Amount']],
    ['savings at a day', ['Example Savings: annual summary for your account', 'Savings at 5 April 2025: £12,345.67', 'Interest paid in the year £345.67', 'Thank you for saving with us']],
  ])('one called an annual summary that prints %s is read again', async (_what, lines) => {
    const summary = ExtractionSchema.parse({ documentType: 'annual_summary', institutionName: 'Example Bank', accounts: [], nothingToRecord: 'A year in review.', confidence: 'high' });
    await upload([lines], summary, summary);
    expect(roles).toEqual(['read-document', 'check-reading']);
  });

  it('an import already waiting is looked up when the app starts', async () => {
    const r = await upload([STATEMENT], statement({ cafeDate: '2026-09-08' }));
    // As an older app left it: with no page and no doubt.
    const old = structuredClone(r);
    delete old.draft!.textLayer;
    for (const t of old.draft!.sections[0]!.transactions) {
      delete t.sourcePage;
      delete t.uncertain;
    }
    await app.work.saveRecord(old);
    (app.svc as unknown as { pending: Map<string, unknown> }).pending.clear();
    await app.svc.init();
    expect(app.svc.getPending(r.id)!.draft!.sections[0]!.transactions[1]).toMatchObject({ sourcePage: 1, uncertain: expect.stringMatching(/its date \(8 Sep 2026\)/) as unknown });
  });
});
