// Duplicate detection looks rows up instead of reading the whole list for each (src/server/ingest/dedup.ts): the
// answers are exactly those of the plain way (./naive-dedup.ts), and thousands of rows take no time to speak of.
// Every row is invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { classifyDuplicates, tradePartOf, type DedupCandidate } from '../src/server/ingest/dedup';
import { cheapestPairs } from '../src/server/ingest/pairing';
import { addDays } from '../src/shared/dates';
import { API_ORDER_ATTRIBUTE } from '../src/shared/feeds';
import type { Transaction } from '../src/shared/schema';
import { naiveDuplicates, naivePairs } from './naive-dedup';

/** `DEDUP_RUNS=10` draws ten times as many. */
const runs = (n: number) => n * Number(process.env.DEDUP_RUNS ?? 1);
const stamp = '2026-01-01T00:00:00+00:00';
const recorded = (id: string, over: Partial<Transaction> & Pick<Transaction, 'date' | 'amount' | 'description'>): Transaction => ({ id, accountId: 'main', currency: 'GBP', source: { importId: 'imp_a' }, createdAt: stamp, updatedAt: stamp, ...over });

// Few of everything, so that rows collide in every way the steps tell apart.
const maybe = <T>(of: fc.Arbitrary<T>, freq = 2) => fc.option(of, { nil: undefined, freq });
const day = fc.integer({ min: 0, max: 14 }).map((n) => addDays('2026-06-20', n));
const amount = fc.constantFrom(-3.5, 3.5, -5, 5, -24.99, 24.99, -30, 30, -120, 60, -60, 90.01, 150.01, 0);
const description = fc.constantFrom(
  'EXAMPLE CAFE', 'CARD PAYMENT TO EXAMPLE CAFE', 'EXAMPLE CAFE TOWN', 'EXAMPLE GROCER 0123', 'Example Grocer', 'Outgoing transaction', 'Incoming payment', '', '1234',
  'To Example Lettings', 'Example Lettings - REF', '27 EXAMPLE ETF Del S Date 23/06/26', '27 EXAMPLE ETF Del S Date 24/06/26', 'Sale 2 Example Equity Index (UK) D Acc', 'Example Equity Index Fund (UK) D Acc', 'ANOTHER SHOP',
);
const time = fc.constantFrom('00:00', '09:15', '09:15:30', '09:16', '13:40', '23:50');
const row = fc.record({ date: day, amount, description, sourceId: maybe(fc.constantFrom('S1', 'S2', 'S3', 'S4'), 1), balanceAfter: maybe(fc.constantFrom(100, -100, 95, 124.99)), time: maybe(time), transactionDate: maybe(day), reference: maybe(fc.constantFrom('REF', 'ref ', 'OTHER')) });
/** Money in of one amount and name on a few days: what `matchMoneyIn` tells apart. */
const credit = fc.record({ date: day, amount: fc.constant(5), description: fc.constantFrom('EXAMPLE REFUND', 'Example refund'), sourceId: maybe(fc.constantFrom('S1', 'S2'), 1), balanceAfter: maybe(fc.constantFrom(100, 105)), time: maybe(time), transactionDate: maybe(day, 3), reference: maybe(fc.constantFrom('A', 'B')) });
/** A trade, as an order from a provider's API or a row of its export. */
const trade = fc.record({ date: day, amount: fc.constantFrom(-50, -25, 25), units: fc.constantFrom('1', '2', '0.5'), api: fc.boolean(), time: maybe(time, 4), n: fc.integer({ min: 1, max: 4 }) }).map(({ units, api, n, ...t }) => ({
  ...t,
  description: `${t.amount < 0 ? 'Buy' : 'Sell'} EXMP`,
  sourceId: api ? `9${n}-1` : `EOF${n}`,
  trade: { side: t.amount < 0 ? ('buy' as const) : ('sell' as const), units: Number(units), symbol: 'EXMP' },
  ...(api ? { attributes: { [API_ORDER_ATTRIBUTE]: `9${n}-1` } } : {}),
}));

/** Rows late in the day, some recorded on the day their UTC stamp printed: they are compared on the UK's, a day on. */
const late = fc.record({ row, stamped: fc.boolean() }).map(({ row: r, stamped }) => (stamped ? { ...r, transactionDate: undefined, time: '23:50', raw: { Created: `${r.date}T23:50:00Z` } } : r));

type Row = Partial<Transaction> & Pick<Transaction, 'date' | 'amount' | 'description'>;
const trim = <T extends object>(x: T): T => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) as T;
const coming = (r: Row): DedupCandidate => trim({ date: r.date, amount: r.amount, description: r.description, sourceId: r.sourceId, balanceAfter: r.balanceAfter, time: r.time, transactionDate: r.transactionDate, reference: r.reference, apiOrder: Boolean(r.attributes), trade: tradePartOf(r) });

/** An account's rows and a document's: some of its rows are the account's own, a little changed. */
const lists = (of: fc.Arbitrary<Row>, maxLength = 14) =>
  fc.record({
    stored: fc.array(fc.tuple(of, fc.constantFrom('imp_a', 'imp_b'), maybe(time)), { maxLength }),
    own: fc.array(of, { maxLength }),
    copies: fc.array(fc.tuple(fc.nat(), of, fc.subarray(['date', 'description', 'sourceId', 'balanceAfter', 'time', 'transactionDate', 'reference'] as const)), { maxLength }),
  }).map(({ stored, own, copies }) => {
    const existing = stored.map(([r, importId, transactionTime], i) => recorded(`tx_${i}`, trim({ ...r, source: { importId }, ...(r.transactionDate ? { transactionTime } : {}) })));
    const copied = existing.length ? copies.map(([n, other, change]) => trim({ ...existing[n % existing.length]!, ...Object.fromEntries(change.map((k) => [k, other[k]])) })) : [];
    return { existing, incoming: [...own, ...copied].map((r) => coming(r)) };
  });
const options = fc.record({ sums: fc.boolean(), sameClock: fc.constantFrom(undefined, true, new Set(['imp_a'])) });

describe('duplicates, looked up', () => {
  it.each([
    ['rows of every kind', row],
    ['equal money in', credit],
    ['rows with a UTC stamp', late],
    ['trades, and rows beside them', fc.oneof(trade, row)],
  ] as [string, fc.Arbitrary<Row>][])('are exactly those found by reading every row: %s', (_, of) => {
    const found = new Set<string>();
    fc.assert(
      fc.property(lists(of), options, ({ existing, incoming }, opts) => {
        const plain = naiveDuplicates(incoming, existing, 3, opts);
        expect(classifyDuplicates(incoming, existing, 3, opts)).toEqual(plain);
        for (const r of plain) found.add(r.reason?.slice(0, 40) ?? r.status);
      }),
      { numRuns: runs(300) },
    );
    // The rows drawn reach more than the first steps.
    expect(found.size).toBeGreaterThan(3);
  });

  it('are the same with no days or many days between them allowed', () => {
    fc.assert(
      fc.property(lists(row), fc.constantFrom(0, 1, 7), ({ existing, incoming }, days) => {
        expect(classifyDuplicates(incoming, existing, days)).toEqual(naiveDuplicates(incoming, existing, days));
      }),
      { numRuns: runs(100) },
    );
  });

  it('pair rows as the plain way does, ties and all', () => {
    // Few kinds of row and column, as in a list of equal refunds, and tables with no pattern.
    const size = fc.integer({ min: 0, max: 12 });
    const kinds = fc.tuple(size, size, fc.array(fc.array(fc.constantFrom(0, 1, 2, 10_000, 1e8), { minLength: 3, maxLength: 3 }), { minLength: 3, maxLength: 3 }), fc.array(fc.nat(2), { minLength: 24, maxLength: 24 })).map(([rows, columns, costs, of]) => ({ rows, columns, cost: (r: number, c: number) => costs[of[r]!]![of[12 + c]!]! }));
    const any = fc.tuple(size, size, fc.array(fc.nat(4), { minLength: 144, maxLength: 144 })).map(([rows, columns, costs]) => ({ rows, columns, cost: (r: number, c: number) => costs[r * 12 + c]! }));
    fc.assert(
      fc.property(fc.oneof(kinds, any), ({ rows, columns, cost }) => {
        expect(cheapestPairs(rows, columns, cost)).toEqual(naivePairs(rows, columns, cost));
      }),
      { numRuns: runs(1000) },
    );
  });
});

describe('thousands of rows', () => {
  /** How long it takes, in ms: the best of two, as another test can hold the machine up. */
  const took = (fn: () => void) => Math.min(...[0, 1].map(() => {
    const from = performance.now();
    fn();
    return performance.now() - from;
  }));
  const list = (n: number, words: string, off = 0): Row[] => Array.from({ length: n }, (_, i) => ({ date: addDays('2020-01-01', Math.floor(i / 4)), amount: -(1 + off + ((i * 37) % 9000) / 100), description: `${words} SHOP ${String.fromCharCode(65 + (i % 26))}` }));
  const kept = (rows: Row[]) => rows.map((r, i) => recorded(`tx_${i}`, r));

  it.each([
    ['none recorded', list(5000, 'EXAMPLE', 500)],
    ['all recorded', list(5000, 'EXAMPLE')],
    ['all under other names', list(5000, 'OTHER')],
    ['all recorded with a UTC stamp', list(5000, 'EXAMPLE'), (r: Row): Row => ({ ...r, time: '10:30', raw: { Created: `${r.date}T10:30:00Z` } })],
  ] as [string, Row[], ((r: Row) => Row)?][])('5,000 against 5,000 take under 2 seconds: %s', (_, rows, stamped = (r) => r) => {
    const existing = kept(list(5000, 'EXAMPLE').map(stamped));
    const incoming = rows.map(coming);
    expect(took(() => classifyDuplicates(incoming, existing))).toBeLessThan(2000);
  });

  it.each([
    ['nothing tells them apart', () => ({})],
    ['a few times and references', (i: number) => ({ time: i % 3 ? '10:00' : '11:00', ...(i % 7 ? {} : { reference: `R${i % 5}` }) })],
  ] as [string, (i: number) => Partial<Row>][])('1,000 equal credits of one day against 1,000 take under 2 seconds: %s', (_, says) => {
    const rows = Array.from({ length: 1000 }, (_x, i): Row => ({ date: '2026-05-01', amount: 5, description: 'EXAMPLE REFUND', ...says(i) }));
    const existing = kept(rows);
    const incoming = rows.toReversed().map(coming);
    expect(took(() => expect(classifyDuplicates(incoming, existing).every((r) => r.status === 'duplicate')).toBe(true))).toBeLessThan(2000);
  });
});
