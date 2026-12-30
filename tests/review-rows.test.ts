// The import review's rows and what comes after a commit (src/web/lib/review-rows.ts), the page's
// marks (rotate.ts), and its live CSV preview held to the reader's own answer (csv-preview.ts).

import { describe, expect, it } from 'vitest';
import type { CsvProfile, DraftSection, DraftTransaction } from '../src/shared/schema';
import { CsvProfileSchema } from '../src/shared/schema';
import { parseWithProfile } from '../src/server/ingest/csv';
import { missingColumns, previewDateOrder, previewRows } from '../src/web/lib/csv-preview';
import { applyRule, categoriseTicked, groupRows, lookFor, nextWaiting, recordedLine, rowsOnScreen, suggestedMatch, tickedTotals } from '../src/web/lib/review-rows';
import { nextSelection } from '../src/web/lib/selection';
import { turnedBox, turnedShape, type Box } from '../src/web/lib/rotate';

const row = (key: string, status: DraftTransaction['status'], more: Partial<DraftTransaction> = {}): DraftTransaction => ({ key, date: '2026-10-05', description: `EXAMPLE SHOP ${key}`, amount: -10, include: status === 'new', status, ...more });
const adds = { fields: {}, differs: [], include: true } as unknown as NonNullable<DraftTransaction['adds']>;
const section = (transactions: DraftTransaction[], more: Partial<DraftSection> = {}) => ({ key: 's', currency: 'GBP', target: { mode: 'existing', accountId: 'a' }, transactions, ...more }) as unknown as DraftSection;

describe('rows on the review page', () => {
  // As a statement overlapping an export has them: the one new row last.
  const rows = [row('d1', 'duplicate', { adds }), row('p1', 'possible_duplicate'), row('d2', 'duplicate'), row('n1', 'new')];
  const groups = groupRows(rows);

  it('puts the new ones first, then those to judge, and folds away those recorded already', () => {
    expect(rowsOnScreen(groups, false).map((t) => t.key)).toEqual(['n1', 'p1']);
    expect(rowsOnScreen(groups, true).map((t) => t.key)).toEqual(['n1', 'p1', 'd1', 'd2']);
  });

  it('runs a Shift-click over the rows as they are shown, never one folded away between', () => {
    const order = rowsOnScreen(groups, true).map((t) => t.key);
    const first = nextSelection({ selected: new Set() }, order, 'n1', { shiftKey: false }, 0);
    expect([...nextSelection(first, order, 'd1', { shiftKey: true }, 1).selected].sort()).toEqual(['d1', 'n1', 'p1']);
    // In the document's order the same two clicks would have taken in d2 as well.
    const folded = rowsOnScreen(groups, false).map((t) => t.key);
    const again = nextSelection({ selected: new Set() }, folded, 'n1', { shiftKey: false }, 0);
    expect([...nextSelection(again, folded, 'p1', { shiftKey: true }, 1).selected].sort()).toEqual(['n1', 'p1']);
  });

  it('says what the folded rows are doing', () => {
    expect(recordedLine(groups.recorded)).toBe('2 already imported, 1 adding details');
    expect(recordedLine([row('x', 'duplicate', { include: true, adds })])).toBe('1 already imported, 1 ticked to record again');
  });
});

describe('what the ticked rows come to', () => {
  it('adds in pence, by currency, and leaves out a section not imported', () => {
    const draft = {
      sections: [
        section([row('a', 'new', { amount: -0.1 }), row('b', 'new', { amount: -0.2 }), row('c', 'new', { amount: 5 }), row('d', 'new', { amount: -99, include: false })]),
        section([row('e', 'new', { amount: -3 })], { currency: 'EUR' }),
        section([row('f', 'new', { amount: -7 })], { target: { mode: 'skip' } }),
      ],
    };
    expect(tickedTotals(draft)).toEqual([
      { currency: 'GBP', count: 3, in: 5, out: 0.3 },
      { currency: 'EUR', count: 1, in: 0, out: 3 },
    ]);
  });
});

describe('categories from the review', () => {
  it('sets one on every ticked row, as yours, and no other', () => {
    const s = categoriseTicked(section([row('a', 'new', { ruleId: 'rule_x', categorisedBy: 'rule' }), row('b', 'new', { include: false })]), 'groceries');
    expect(s.transactions[0]).toMatchObject({ category: 'groceries', categorisedBy: 'user', ruleId: undefined });
    expect(s.transactions[1]!.category).toBeUndefined();
  });

  it('gives a new rule’s category to the rows it catches, except those you set', () => {
    const s = applyRule(section([row('a', 'new'), row('b', 'new', { category: 'gifts', categorisedBy: 'user' }), row('c', 'new', { description: 'ANOTHER PLACE' })]), { id: 'rule_1', value: 'example shop', category: 'groceries' });
    expect(s.transactions.map((t) => [t.category, t.categorisedBy])).toEqual([
      ['groceries', 'rule'],
      ['gifts', 'user'],
      [undefined, undefined],
    ]);
  });

  it('suggests words that are in the description, so the rule catches its own row', () => {
    expect(suggestedMatch({ payee: 'Example Cafe', description: 'EXAMPLE CAFE LONDON GB' })).toBe('Example Cafe');
    for (const description of ['CARD 1234 EXAMPLE SHOP 05OCT', 'EXAMPLE*MARKET X1Y2Z3', '12345678', 'A']) {
      const words = suggestedMatch({ payee: undefined, description });
      expect(words.length, description).toBeGreaterThan(0);
      expect(description.toLowerCase(), description).toContain(words.toLowerCase());
    }
  });
});

describe('the next import after a commit', () => {
  const p = (id: string, status: 'review' | 'needs_mapping' | 'processing' | 'failed' = 'review', nothingNew?: object) => ({ id, status, ...(nothingNew ? { nothingNew } : {}) });

  it('is the next in the list as it was, though the one committed is gone from it', () => {
    const before = [p('a'), p('b'), p('c')];
    expect(nextWaiting(before, 'b', [p('a'), p('c')])?.id).toBe('c');
    expect(nextWaiting(before, 'c', [p('a'), p('b')])?.id).toBe('a');
  });

  it('is one waiting for you: not one being read, failed, or committed elsewhere meanwhile', () => {
    expect(nextWaiting([p('a'), p('b', 'processing'), p('c', 'failed'), p('d', 'needs_mapping')], 'a')?.id).toBe('d');
    expect(nextWaiting([p('a'), p('b'), p('c')], 'a', [p('c')])?.id).toBe('c');
  });

  it('leaves those that add nothing for last, takes one uploaded meanwhile, and ends', () => {
    expect(nextWaiting([p('a'), p('b', 'review', {}), p('c')], 'a')?.id).toBe('c');
    expect(nextWaiting([p('a'), p('b', 'review', {})], 'a')?.id).toBe('b');
    expect(nextWaiting([p('a')], 'a', [p('z')])?.id).toBe('z');
    expect(nextWaiting([p('a')], 'a', [])).toBeUndefined();
  });
});

describe('finding a row on its page', () => {
  it('looks for its amount as printed, then its words', () => {
    expect(lookFor({ amount: -1234.5, description: ' EXAMPLE SHOP ' })).toEqual(['1,234.50', 'EXAMPLE SHOP']);
  });

  it('keeps the mark on the same words as the page turns', () => {
    const mark = { x: 0.1, y: 0.2, w: 0.3, h: 0.05 };
    expect(turnedShape({ width: 600, height: 800 }, 90)).toEqual({ width: 800, height: 600 });
    const close = (a: Box, b: Box) => {
      for (const k of ['x', 'y', 'w', 'h'] as const) expect(a[k], k).toBeCloseTo(b[k], 9);
    };
    close(turnedBox(mark, 90), { x: 0.75, y: 0.1, w: 0.05, h: 0.3 });
    close(turnedBox(mark, 180), { x: 0.6, y: 0.75, w: 0.3, h: 0.05 });
    // Four quarter turns bring it back.
    close([1, 2, 3, 4].reduce((b) => turnedBox(b, 90), mark), mark);
    close(turnedBox(turnedBox(mark, 90), 270), mark);
  });
});

describe('the CSV preview', () => {
  const headers = ['Date', 'Name', 'Details', 'Paid out', 'Paid in', 'Amount', 'Balance', 'Currency'];
  const rows = [
    ['05/10/2026', 'Example Shop', 'EXAMPLE SHOP LONDON', '12.50', '', '-12.50', '1,000.00', 'GBP'],
    ['06/10/2026', 'Jo Bloggs', 'Lunch', '', '£8.00', '8.00', '1,008.00', 'GBP'],
    ['13/10/2026', 'Example Cafe', 'Example Cafe', '3.20', '', '(3.20)', '1,004.80', 'EUR'],
  ];
  const profile = (columns: Partial<CsvProfile['columns']>, more: Partial<CsvProfile> = {}) => CsvProfileSchema.parse({ id: 'x', name: 'X', headerSignature: ['date'], amountSign: 'normal', columns: { date: 'Date', description: ['Name'], ...columns }, ...more });

  it.each([
    ['a sign in the currency column', 'Amount', [['10.00', '£'], ['2.00', '']], ['GBP', 'GBP']],
    ['a name in it', 'Amount', [['10.00', 'US Dollar'], ['2.00', 'EUR']], ['USD', 'EUR']],
    ['a heading over a “$”', 'Amount (CAD)', [['$10.00', ''], ['2.00', '']], ['CAD', 'CAD']],
    ['nothing', 'Amount', [['10.00', ''], ['2.00', '']], [null, null]],
  ])('gives the currency the reader will, from %s', (_, amount, cells, currencies) => {
    const [head, list] = [['Date', 'Name', amount, 'Currency'], cells.map(([a, c]) => ['05/10/2026', 'Example Shop', a!, c!])];
    const p = profile({ amount, currency: 'Currency' });
    expect(previewRows(head, list, p).map((r) => r.currency)).toEqual(currencies);
    expect(parseWithProfile([head, ...list], { profile: p, headerIndex: 0, headerless: false }).extraction.accounts.flatMap((a) => a.transactions.map((t) => t.currency))).toEqual(currencies);
  });

  it('says what the reader will, for the choices the form has', () => {
    const cases = [
      profile({ amount: 'Amount' }),
      profile({ amount: 'Amount', description: ['Name', 'Details'], balance: 'Balance', currency: 'Currency' }),
      profile({ amount: 'Amount', description: ['Details', 'Name'] }, { amountSign: 'inverted' }),
      profile({ debit: 'Paid out', credit: 'Paid in' }, { dateOrder: 'auto' }),
      // A column that says which way the money went sets the sign.
      profile({ amount: 'Amount' }, { negativeWhen: { column: 'Currency', values: ['EUR'] }, positiveWhen: { column: 'Name', values: ['Example Shop'] } }),
    ];
    for (const c of cases) {
      const read = parseWithProfile([headers, ...rows], { profile: c, headerIndex: 0, headerless: false }).extraction.accounts.flatMap((a) => a.transactions);
      const shown = previewRows(headers, rows, c);
      expect(shown.map((r) => [r.date, r.description, r.amount, r.currency])).toEqual(read.map((t) => [t.date, t.description, t.amount, t.currency]));
      if (c.columns.balance) expect(shown.map((r) => r.balance)).toEqual(read.map((t) => t.balanceAfter));
    }
  });

  it('works out day or month first once for the whole file, never row by row', () => {
    const days = (dates: string[], more: Partial<CsvProfile> = { dateOrder: 'auto' }) => previewRows(['Date', 'Name', 'Amount'], dates.map((d) => [d, 'Example Shop', '1.00']), profile({ amount: 'Amount' }, more)).map((r) => r.date);
    // 01/15 can only be month first, so 01/05 is 5 January too, whichever comes first.
    expect(days(['01/05/2026', '01/15/2026'])).toEqual(['2026-01-05', '2026-01-15']);
    expect(days(['01/15/2026', '01/05/2026'])).toEqual(['2026-01-15', '2026-01-05']);
    expect(days(['01/05/2026', '15/05/2026'])).toEqual(['2026-05-01', '2026-05-15']);
    // Nothing to tell by: day first, as in the UK.
    expect(days(['01/05/2026', '02/05/2026'])).toEqual(['2026-05-01', '2026-05-02']);
    // An order chosen is kept to, whatever the rows look like.
    expect(days(['01/05/2026', '01/15/2026'], { dateOrder: 'DMY' })).toEqual(['2026-05-01', null]);
    expect(days(['01/05/2026', '02/05/2026'], { dateOrder: 'MDY' })).toEqual(['2026-01-05', '2026-02-05']);
  });

  it('says when its rows could be read either way, and tells by the day of the payment too', () => {
    const order = (row: string[], more: Partial<CsvProfile> = { dateOrder: 'auto' }) => previewDateOrder(['Date', 'Made on', 'Amount'], [row], profile({ amount: 'Amount', transactionDate: 'Made on' }, more));
    expect(order(['01/05/2026', '01/05/2026', '1'])).toEqual({ order: 'DMY', unsure: true });
    expect(order(['01/05/2026', '12/31/2025', '1'])).toEqual({ order: 'MDY', unsure: false });
    expect(order(['01/05/2026', '01/05/2026', '1'], { dateOrder: 'DMY' })).toEqual({ order: 'DMY', unsure: false });
    expect(order(['2026-01-05', '', '1'])).toEqual({ order: 'DMY', unsure: false });
  });

  it('joins several description columns, saying a repeated part once', () => {
    expect(previewRows(headers, rows, profile({ amount: 'Amount', description: ['Name', 'Details'] })).map((r) => r.description)).toEqual(['EXAMPLE SHOP LONDON', 'Jo Bloggs · Lunch', 'Example Cafe']);
  });

  it('says which rows it could not read, and what is still to choose', () => {
    expect(previewRows(headers, rows, profile({ amount: 'Name' })).every((r) => r.problem === 'no amount to read')).toBe(true);
    expect(previewRows(headers, rows, profile({ amount: 'Amount' }, { dateOrder: 'MDY' }))[2]!.problem).toBe('no date to read');
    expect(missingColumns({ date: 'Date', description: [] })).toEqual(['a description', 'an amount']);
    expect(missingColumns({ date: 'Date', description: ['Name'], credit: 'Paid in' })).toEqual([]);
  });
});
