// Exchange rates by day (docs/FORMULAS.md §2, "Exchange rates"): published ones recorded as research
// (`fx.rates`), what a figure in pounds makes of them, and how a foreign investment's gain splits between
// its own price and the rates (§12). Every name, rate and figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildMonthDigest } from '../src/server/agents/digest';
import { Analytics } from '../src/server/analytics';
import { allowances } from '../src/server/analytics/allowances';
import { attributeGain, type AtRate } from '../src/server/analytics/attribution';
import { BalanceEngine, type BalanceSource } from '../src/server/analytics/balances';
import { cashflow } from '../src/server/analytics/cashflow';
import { estateOn, estateSeries } from '../src/server/analytics/estate';
import { atRate, figureDay, FxBook, fxBookOf, gbpMinor, ratesUsed } from '../src/server/analytics/fx';
import { investments } from '../src/server/analytics/investments';
import { PriceBook } from '../src/server/analytics/prices';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { detectRecurring } from '../src/server/analytics/recurring';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { filterTransactions } from '../src/server/routes/data';
import { applyRecords } from '../src/server/records';
import { runTool } from '../src/server/ask-tools';
import { Store } from '../src/server/store';
import { defaultCategories } from '../src/shared/categories';
import { addDays, addMonths, today } from '../src/shared/dates';
import { fromMinor, toMinor } from '../src/shared/money';
import { ResearchInputSchema, ResearchSchema, type Account, type BalanceSnapshot, type Figure, type Research, type Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, type: Account['type'], currency = 'GBP', extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency, status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const tx = (accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount, currency: 'USD', description: 'PAYMENT', source: {}, ...extra });
const bal = (accountId: string, date: string, balance: number, extra: Partial<BalanceSnapshot> = {}): BalanceSnapshot => ({ id: `bal_${hex()}`, accountId, date, balance, currency: 'USD', kind: 'statement', source: {}, createdAt: stamp, ...extra });
const research = (kind: 'fx.rates' | 'instrument.prices', subject: Research['subject'], data: unknown, createdAt = stamp) =>
  ResearchSchema.parse({ id: `res_${hex()}`, kind, subject, asOf: '2026-01-01', sources: [{ title: 'Example published series' }], confidence: 'high', data, provenance: { setBy: 'agent' }, createdAt });
const rates = (base: string, points: [string, number][], createdAt = stamp) => research('fx.rates', { topic: `fx:${base}` }, { base, quote: 'GBP', points: points.map(([date, rate]) => ({ date, rate })) }, createdAt);
const prices = (currency: string, instrumentId: string, points: [string, number][], createdAt = stamp) => research('instrument.prices', { instrumentId }, { currency, points: points.map(([date, price]) => ({ date, price })) }, createdAt);
const book = (list: Research[], fx: Record<string, number> = {}) => new FxBook({ research: list, settings: { fx } });

const dirs: string[] = [];
async function open(): Promise<Store> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-rates-'));
  dirs.push(dir);
  const store = await Store.open(path.join(dir, 'data'));
  await store.setCategories(defaultCategories());
  return store;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5 });
});

describe('an fx.rates record', () => {
  const input = { kind: 'fx.rates', subject: { topic: 'fx:USD' }, asOf: '2026-01-02', sources: [{ title: 'Example' }], data: { base: 'USD', quote: 'GBP', points: [{ date: '2026-01-02', rate: 0.75 }] } };
  it('is pounds for one unit of another currency, with a rate on at least one day', () => {
    expect(ResearchInputSchema.safeParse(input).success).toBe(true);
    for (const data of [{ ...input.data, quote: 'USD' }, { ...input.data, base: 'GBP' }, { ...input.data, base: 'usd' }, { ...input.data, points: [] }, { ...input.data, points: [{ date: '2026-01-02', rate: 0 }] }, { ...input.data, points: [{ date: '2026-02-30', rate: 1 }] }]) expect(ResearchInputSchema.safeParse({ ...input, data }).success, JSON.stringify(data)).toBe(false);
  });
});

describe('writing one', () => {
  it('goes through the validated path research takes, and its rates count at once', async () => {
    const store = await open();
    const record = { kind: 'fx.rates' as const, subject: { topic: 'fx:USD' }, asOf: '2026-01-02', sources: [{ title: 'Example daily rates', url: 'https://example.com/rates' }], confidence: 'high' as const, data: { base: 'USD', quote: 'GBP' as const, points: [{ date: '2026-01-02', rate: 0.75 }] } };
    const batch = { provenance: { setBy: 'agent' as const, model: 'example-model' }, records: [{ type: 'research' as const, record }] };
    expect((await applyRecords(store, batch)).written).toHaveLength(1);
    expect((await applyRecords(store, batch)).skipped).toHaveLength(1);
    expect(fxBookOf(store).rateOn('USD', '2026-01-03')).toEqual({ rate: 0.75, source: 'dated', rateDate: '2026-01-02' });
    expect((await Store.open(store.dataDir)).issues).toEqual([]);
  });
});

describe('the rate on a day', () => {
  const usd = rates('USD', [['2026-01-02', 0.75], ['2026-01-05', 0.8], ['2026-03-02', 0.7]]);
  it('is the day’s own, or the last before it', () => {
    const b = book([usd], { USD: 9 });
    expect(b.rateOn('USD', '2026-01-05')).toEqual({ rate: 0.8, source: 'dated', rateDate: '2026-01-05' });
    // A weekend, and up to 31 days after the last one published.
    expect(b.rateOn('USD', '2026-01-04')).toEqual({ rate: 0.75, source: 'dated', rateDate: '2026-01-02' });
    expect(b.rateOn('USD', '2026-04-02')).toEqual({ rate: 0.7, source: 'dated', rateDate: '2026-03-02' });
    expect(b.span('USD')).toEqual({ from: '2026-01-02', to: '2026-03-02' });
  });

  it('longer after than that is the one in Settings, never an old one called the day’s; with none there, the old one, said to be a fallback', () => {
    expect(book([usd], { USD: 9 }).rateOn('USD', '2026-04-03')).toEqual({ rate: 9, source: 'fallback' });
    // Between two published ones too far apart as well.
    expect(book([usd], { USD: 9 }).rateOn('USD', '2026-02-06')).toEqual({ rate: 9, source: 'fallback' });
    expect(book([usd]).rateOn('USD', '2026-12-25')).toEqual({ rate: 0.7, source: 'fallback', rateDate: '2026-03-02' });
  });

  it('before the first one is that one, said to be a fallback with its day, never the rate in Settings', () => {
    expect(book([usd], { USD: 9 }).rateOn('USD', '2025-06-01')).toEqual({ rate: 0.75, source: 'fallback', rateDate: '2026-01-02' });
  });

  it('with none published is the one in Settings; with neither, none', () => {
    const b = book([usd], { EUR: 0.9 });
    expect(b.rateOn('EUR', '2026-01-05')).toEqual({ rate: 0.9, source: 'fallback' });
    expect(b.rateOn('JPY', '2026-01-05')).toBeNull();
    expect(b.rateOn('GBP', '2026-01-05')).toEqual({ rate: 1, source: 'gbp' });
    expect(['GBP', 'USD', 'EUR', 'JPY'].map((c) => b.has(c))).toEqual([true, true, true, false]);
  });

  it('two records on one day: the one as of a later day wins, then the newer, whatever order they are in', () => {
    const newer = rates('USD', [['2026-01-05', 0.81]], '2026-02-01T00:00:00+00:00');
    for (const list of [[usd, newer], [newer, usd]]) expect(book(list).rateOn('USD', '2026-01-05')!.rate).toBe(0.81);
    // Old rates written late do not replace what was published since.
    const backfill = { ...rates('USD', [['2026-01-05', 0.5]], '2026-06-01T00:00:00+00:00'), asOf: '2025-01-01' };
    for (const list of [[newer, backfill], [backfill, newer]]) expect(book(list).rateOn('USD', '2026-01-05')!.rate).toBe(0.81);
  });

  it('never moves with the rate in Settings on a day a published one covers, nor before the first', () => {
    const day = fc.integer({ min: 0, max: 900 }).map((d) => addDays('2024-06-01', d));
    const rate = fc.integer({ min: 1, max: 30_000 }).map((r) => r / 10_000);
    fc.assert(
      fc.property(fc.uniqueArray(fc.tuple(day, rate), { minLength: 1, maxLength: 20, selector: ([d]) => d }), day, rate, rate, (points, on, one, other) => {
        const at = (setting: number) => book([rates('USD', points)], { USD: setting }).rateOn('USD', on)!;
        const before = points.filter(([d]) => d <= on).sort(([a], [b]) => a.localeCompare(b)).at(-1);
        const expected = before ?? [...points].sort(([a], [b]) => a.localeCompare(b))[0]!;
        // More than 31 days after the last one, today's rate is as good as any.
        if (before && before[0] < addDays(on, -31)) expect(at(one)).toEqual({ rate: one, source: 'fallback' });
        else {
          expect(at(one)).toEqual(at(other));
          expect(at(one)).toEqual({ rate: expected[1], rateDate: expected[0], source: before ? 'dated' : 'fallback' });
        }
      }),
    );
  });

  it('is worked out once for a store, and again when its research or its settings change', async () => {
    const store = await open();
    const first = fxBookOf(store);
    expect(fxBookOf(store)).toBe(first);
    await store.setSettings({ ...store.settings, fx: { USD: 0.75 } });
    expect(fxBookOf(store).rateOn('USD', '2026-01-02')!.rate).toBe(0.75);
    await store.appendRecords('research', [rates('USD', [['2026-01-02', 0.6]])], 'test: rates');
    expect(fxBookOf(store).rateOn('USD', '2026-01-02')!.rate).toBe(0.6);
  });
});

describe('figures in pounds', () => {
  let store: Store;
  beforeEach(async () => {
    store = await open();
    await store.setSettings({ ...store.settings, fx: { USD: 0.5 } });
    await store.setAccounts([acct('current', 'current'), acct('dollars', 'savings', 'USD')]);
    await store.addTransactions([tx('dollars', '2025-07-01', 100, { category: 'interest' }), tx('dollars', '2025-08-01', 100, { category: 'interest' }), tx('dollars', '2025-08-02', -50, { category: 'groceries' })], 'test');
    await store.addBalances([bal('dollars', '2025-06-30', 1000), bal('dollars', '2025-08-31', 1150)], 'test');
  });
  const publish = () => store.appendRecords('research', [rates('USD', [['2025-06-30', 0.8], ['2025-08-01', 0.7], ['2025-08-31', 0.6]])], 'test: rates');

  it('take each payment at its own day’s rate, and each balance at its', async () => {
    expect(cashflow(store, '2025-07-01', '2025-08-31').totals).toMatchObject({ income: 100, spending: 25 });
    await publish();
    expect(cashflow(store, '2025-07-01', '2025-08-31').totals).toMatchObject({ income: 150, spending: 35 });
    expect(allowances(store, '2025/26', '2026-11-25').savings.interest).toBe(150);
    const engine = new BalanceEngine(store);
    expect(['2025-06-30', '2025-07-31', '2025-08-01', '2025-08-31'].map((d) => engine.balanceOn('dollars', d)!.gbp)).toEqual([800, 880, 840, 690]);
    // What a day opens with is the day before's close, at the day before's rate.
    expect(engine.openingOn('dollars', '2025-08-01')).toMatchObject({ value: 1100, gbp: 880 });
  });

  it('a past estate stays what it was when today’s rate in Settings changes', async () => {
    await publish();
    const past = () => estateSeries(store, new BalanceEngine(store), '2025-06-30', '2025-09-30', 'wrapper').total;
    const before = past();
    await store.setSettings({ ...store.settings, fx: { USD: 5 } });
    expect(past()).toEqual(before);
    expect(estateOn(store, new BalanceEngine(store), '2025-08-31').total).toBe(690);
  });

  it('a document’s figure goes by the last day it is for', async () => {
    await publish();
    const fig = (extra: Partial<Figure>): Figure => ({ id: `fig_${hex()}`, kind: 'interest_paid', label: 'Interest', amount: 100, currency: 'USD', source: {}, createdAt: stamp, ...extra });
    const of = (extra: Partial<Figure>) => ratesUsed(store, [], [fig(extra)]);
    expect(of({ periodStart: '2025-04-06', periodEnd: '2025-08-01', date: '2025-08-31' })).toEqual([{ currency: 'USD', from: 'dated', low: 0.7, high: 0.7, apart: 0, used: ['2025-08-01:0.7'] }]);
    expect(of({ date: '2025-08-31' })).toMatchObject([{ low: 0.6 }]);
    // Of a tax year and no day: its last, 217 days after the last rate, so at Settings'.
    expect(of({ taxYear: '2025/26' })).toEqual([{ currency: 'USD', from: 'settings', low: 0.5, high: 0.5, apart: 0, used: ['2026-04-05:0.5'] }]);
    // Never after the tax year it is of, whenever it was issued.
    expect(figureDay({ taxYear: '2025/26', date: '2026-06-10' })).toBe('2026-04-05');
    expect(figureDay({ taxYear: '2025/26', periodEnd: '2026-04-30' })).toBe('2026-04-05');
    expect(figureDay({ taxYear: '2025/26', periodEnd: '2025-12-31', date: '2026-01-10' })).toBe('2025-12-31');
    expect(figureDay({ date: '2026-06-10' })).toBe('2026-06-10');
  });

  it('conversions still take Settings’ rates alone', () => {
    expect(gbpMinor({ amount: 10, date: '2025-08-01' }, { currency: 'USD' }, { fx: { USD: 0.5 } })).toBe(500);
  });

  it('a return says which rates are published ones, and asks again when they change', async () => {
    const r = () => taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    const asked = () => r().questions.filter((q) => q.key.startsWith('q:exchange-rate'));
    expect(asked().map((q) => q.key)).toEqual(['q:exchange-rate:USD:0.5']);
    expect(asked()[0]!.help).toContain('at the one rate in Settings (0.5), whatever their day');

    await publish();
    const [dated] = asked();
    expect(asked()).toHaveLength(1);
    expect(dated!.key).toMatch(/^q:exchange-rate:USD:dated-[0-9a-f]{8}$/);
    // The payment of 1 July went at 30 June's.
    expect(dated!.help).toBe('Check the exchange rates: amounts in USD are turned into pounds at the published rate for each one’s own day (0.7 to 0.8). A return needs the rate for the day each was paid, or HMRC’s average for the year where its notes allow that.');
    expect(selfAssessment(store, '2025/26').checklist.find((c) => c.id === 'exchange-rate-usd-dated')).toMatchObject({ done: false, label: 'Exchange rates for USD checked', detail: dated!.help });

    // Your answer settles it, until a rate in the year is another one; one outside it changes nothing.
    await store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: { [dated!.key]: { value: true, updatedAt: stamp } }, updatedAt: stamp }]);
    expect(asked()[0]).toMatchObject({ state: 'answered' });
    expect(selfAssessment(store, '2025/26').checklist.find((c) => c.id === 'exchange-rate-usd-dated')!.done).toBe(true);
    await store.appendRecords('research', [rates('USD', [['2026-06-01', 0.9]], '2026-06-01T00:00:00+00:00')], 'test: rates');
    expect(asked()[0]).toMatchObject({ key: dated!.key, state: 'answered' });
    await store.appendRecords('research', [rates('USD', [['2025-08-01', 0.71]], '2026-06-02T00:00:00+00:00')], 'test: rates');
    expect(asked()[0]).toMatchObject({ state: 'unanswered' });
  });

  it('a return says when a rate is from after the day it stands for, or from long before', async () => {
    await store.appendRecords('research', [rates('USD', [['2025-07-10', 0.7]])], 'test: rates');
    const help = taxReturn(store, '2025/26', undefined, '2026-11-25')!.questions.filter((q) => q.key.startsWith('q:exchange-rate')).map((q) => q.help);
    expect(help).toEqual([
      expect.stringContaining('Some days had no rate of their own: the one used was up to 22 days older.'),
      expect.stringContaining('at the first published rate recorded (0.7, for 10 Jul 2025), which is after the day they were paid'),
    ]);
    // Long after the last one, with none in Settings: at that old one, and said to be.
    await store.setSettings({ ...store.settings, fx: {} });
    await store.addTransactions([tx('dollars', '2025-12-01', 100, { category: 'interest' })], 'test');
    expect(taxReturn(store, '2025/26', undefined, '2026-11-25')!.questions.find((q) => /:older-/.test(q.key))!.help).toContain('at an old published rate (0.7), up to 144 days before the day they were paid: none within 31 days of it is recorded, and there is none in Settings');
  });

  it('a certificate issued after the year goes at the year’s rates, and “checked” lasts only while the rates it used do', async () => {
    const asked = () => taxReturn(store, '2025/26', undefined, '2026-11-25')!;
    const state = () => asked().questions.filter((q) => q.key.startsWith('q:exchange-rate')).map((q) => q.state);
    const box = () => asked().pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:2')!.value;
    await store.addFigures([{ id: `fig_${hex()}`, kind: 'interest_paid', label: 'Interest', amount: 1000, currency: 'USD', payer: 'Example Bank', accountId: 'dollars', taxYear: '2025/26', date: '2026-06-10', source: {}, createdAt: stamp }], 'test');
    await store.appendRecords('research', [rates('USD', [['2026-04-02', 0.75], ['2026-06-09', 0.6]])], 'test: rates');
    expect(box()).toBe(750);
    const { key } = asked().questions.find((q) => q.key.startsWith('q:exchange-rate'))!;
    await store.setReturns([{ id: '2025-26', taxYear: '2025/26', entries: { [key]: { value: true, updatedAt: stamp } }, updatedAt: stamp }]);
    expect(state()).toEqual(['answered']);
    // June's rate is of no payment of the year's: nothing changes with it.
    await store.appendRecords('research', [rates('USD', [['2026-06-09', 0.9]], '2026-07-01T00:00:00+00:00')], 'test: rates');
    expect([box(), ...state()]).toEqual([750, 'answered']);
    // The one it was turned into pounds at does.
    await store.appendRecords('research', [rates('USD', [['2026-04-02', 0.76]], '2026-07-02T00:00:00+00:00')], 'test: rates');
    expect([box(), ...state()]).toEqual([760, 'unanswered']);
    expect(selfAssessment(store, '2025/26').checklist.find((c) => c.id === 'exchange-rate-usd-dated')!.done).toBe(false);
  });

  it('a day that moves onto the rate in Settings, or off it, asks again though that rate is the one you checked', async () => {
    const s = await open();
    await s.setSettings({ ...s.settings, fx: { USD: 0.75 } });
    await s.setAccounts([acct('dollars', 'savings', 'USD')]);
    await s.addTransactions([tx('dollars', '2025-09-30', 1000, { category: 'interest' }), tx('dollars', '2026-03-31', 1000, { category: 'interest' })], 'test');
    const seen = () => {
      const r = taxReturn(s, '2025/26', undefined, '2026-11-25')!;
      return { box: r.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:2')!.value, asked: r.questions.filter((q) => q.key.startsWith('q:exchange-rate')) };
    };
    const done = () => selfAssessment(s, '2025/26').checklist.find((c) => c.id === 'exchange-rate-usd')!.done;
    const checked = async () => {
      const entries = Object.fromEntries(seen().asked.map((q) => [q.key, { value: true, updatedAt: stamp }]));
      await s.setReturns([{ id: '2025-26', taxYear: '2025/26', entries, updatedAt: stamp }]);
      expect(seen().asked.every((q) => q.state === 'answered')).toBe(true);
      expect(done()).toBe(true);
    };
    const publish = (day: string, rate: number, at: string) => s.appendRecords('research', [rates('USD', [[day, rate]], at)], 'test: rates');
    // None published: Settings' one rate for every day, and its question is of that alone.
    expect(seen()).toMatchObject({ box: 1500, asked: [{ key: 'q:exchange-rate:USD:0.75' }] });
    await checked();
    // September goes at the first published, March (long after it) at Settings'.
    await publish('2025-11-01', 0.82, '2026-06-01T00:00:00+00:00');
    expect(seen().box).toBe(1570);
    await checked();
    // An older one is long before September, which now goes at Settings' too.
    await publish('2025-07-01', 0.73, '2026-06-02T00:00:00+00:00');
    expect(seen()).toMatchObject({ box: 1500, asked: [{ state: 'unanswered' }] });
    expect(done()).toBe(false);
    await checked();
    // One that covers neither day changes nothing.
    await publish('2025-06-01', 0.7, '2026-06-03T00:00:00+00:00');
    expect(seen()).toMatchObject({ box: 1500, asked: [{ state: 'answered' }] });
    // March has a rate of its own: only September is left at Settings'.
    await publish('2026-03-30', 0.8, '2026-06-04T00:00:00+00:00');
    expect(seen()).toMatchObject({ box: 1550, asked: [{ state: 'unanswered' }, { state: 'unanswered' }] });
    expect(seen().asked.map((q) => q.key.replace(/[0-9a-f]{8}$/, '#'))).toEqual(['q:exchange-rate:USD:0.75-#', 'q:exchange-rate:USD:dated-#']);
  });

  it('any figure that changes with a rate asks again: whatever the days of what is paid and published', async () => {
    const day = fc.integer({ min: 0, max: 420 }).map((d) => addDays('2025-03-20', d));
    await fc.assert(
      fc.asyncProperty(fc.array(day, { minLength: 1, maxLength: 4 }), fc.option(day, { nil: undefined }), fc.uniqueArray(day, { minLength: 1, maxLength: 6 }), fc.oneof(fc.nat(5), day), async (paid, issued, published, change) => {
        const s = await open();
        await s.setSettings({ ...s.settings, fx: { USD: 0.5 } });
        await s.setAccounts([acct('dollars', 'savings', 'USD')]);
        await s.addTransactions(paid.map((d) => tx('dollars', d, 1000, { category: 'interest' })), 'test');
        if (issued) await s.addFigures([{ id: `fig_${hex()}`, kind: 'interest_paid', label: 'Interest', amount: 4000, currency: 'USD', payer: 'Example Bank', accountId: 'dollars', taxYear: '2025/26', date: issued, source: {}, createdAt: stamp }], 'test');
        await s.appendRecords('research', [rates('USD', published.map((d) => [d, 0.8]))], 'test');
        const at = () => {
          const r = taxReturn(s, '2025/26', undefined, '2026-11-25')!;
          return { value: r.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:2')!.value, keys: r.questions.filter((q) => q.key.startsWith('q:exchange-rate')).map((q) => q.key) };
        };
        const before = at();
        // A rate recorded again, or one more on any day.
        const changed = typeof change === 'number' ? published[change % published.length]! : change;
        await s.appendRecords('research', [rates('USD', [[changed, 0.9]], '2026-07-01T00:00:00+00:00')], 'test');
        const after = at();
        if (after.value !== before.value) expect(after.keys).not.toEqual(before.keys);
        else if (published.includes(changed)) expect(after.keys).toEqual(before.keys);
      }),
      { numRuns: 40 },
    );
  }, 60_000);

  it('does not report a loss when savings move to an account with no exchange rate', async () => {
    const s = await open();
    const now = today();
    const before = addDays(now, -30);
    await s.setSettings({ ...s.settings, fx: {} });
    await s.setAccounts([acct('bank', 'current'), acct('dollars', 'savings', 'USD', { openedOn: now })]);
    await s.addBalances([bal('bank', before, 12000, { currency: 'GBP' }), bal('dollars', now, 10000)], 'balances');
    await s.addTransactions([tx('bank', now, -7500, { currency: 'GBP', category: 'transfer' })], 'transfer');
    const analytics = new Analytics(s);
    const summary = () => analytics.summary({});
    const change = () => summary().deltas.find((d) => d.id === '30d')!.change;
    const warning = () => summary().alerts.find((a) => a.id === 'exchange-rate-USD');
    const history = () => estateSeries(s, analytics.engine, before, now, 'wrapper');
    expect(summary().estate).toMatchObject({ value: 4500, missingRates: ['USD'] });
    expect(change()).toBeNull();
    expect(warning()).toMatchObject({ level: 'warning', title: 'No exchange rate for USD' });
    expect(history().incomplete).toEqual([{ from: now, to: now, accounts: [{ id: 'dollars', name: 'dollars', noRate: 'USD' }] }]);

    await s.setSettings({ ...s.settings, fx: { USD: 0.75 } });
    expect([summary().estate.value, change(), warning(), history().incomplete]).toEqual([12000, 0, undefined, []]);
  });

  it('gives no change in worth for a month when either end has a balance with no exchange rate', async () => {
    const s = await open();
    await s.setSettings({ ...s.settings, fx: {} });
    await s.setAccounts([acct('bank', 'current'), acct('dollars', 'savings', 'USD', { openedOn: '2026-05-15' })]);
    await s.addBalances([bal('bank', '2026-04-30', 12000, { currency: 'GBP' }), bal('dollars', '2026-05-15', 10000), bal('dollars', '2026-06-20', 0)], 'balances');
    await s.addTransactions([tx('bank', '2026-05-15', -7500, { currency: 'GBP', category: 'transfer' }), tx('bank', '2026-06-20', 7500, { currency: 'GBP', category: 'transfer' })], 'transfers');
    const analytics = new Analytics(s);
    const worth = (month: string) => analytics.month(month).worth;
    const asked = (month: string) => (runTool(s, analytics, 'month', { month }).result as { netWorth: Record<string, unknown> }).netWorth;

    // The dollars are held at the end of May, so at the start of June.
    expect(worth('2026-05')).toMatchObject({ start: 12000, end: 4500, change: null, missingRates: ['USD'], split: { saved: 0, other: null } });
    expect(worth('2026-06')).toMatchObject({ start: 4500, end: 12000, change: null, missingRates: ['USD'], split: { other: null } });
    expect(asked('2026-05')).toMatchObject({ change: null, missingRates: ['USD'] });
    expect(asked('2026-05').note).toContain('leave out balances in USD');
    const digest = buildMonthDigest(s, analytics, { month: '2026-05', catchUp: true });
    expect(digest.verdictInputs).toMatchObject({ worthChange: null, worthMissingRates: ['USD'] });
    expect(digest.derived.worthChangeWithoutMarket).toBeNull();
    expect(digest.history.at(-1)).toMatchObject({ month: '2026-05', worthMissingRates: ['USD'] });
    expect(digest.history.at(-2)).not.toHaveProperty('worthMissingRates');
    // Before the dollars, and once they have gone, nothing is left out.
    for (const month of ['2026-04', '2026-07']) expect(worth(month), month).not.toHaveProperty('missingRates');
    expect(worth('2026-07').change).toBe(0);

    await s.setSettings({ ...s.settings, fx: { USD: 0.75 } });
    expect(worth('2026-05')).toMatchObject({ start: 12000, end: 12000, change: 0, split: { other: 0 } });
    for (const seen of [worth('2026-05'), asked('2026-05')]) expect(seen).not.toHaveProperty('missingRates');
  });

  it('marks only the days with an unpriced debt, including the start of a comparison', async () => {
    const s = await open();
    const now = today();
    const before = addDays(now, -30);
    const cleared = addDays(before, 2);
    await s.setSettings({ ...s.settings, fx: {} });
    await s.setAccounts([acct('card', 'credit_card', 'USD', { openedOn: before }), acct('other', 'savings', 'EUR', { includeInNetWorth: false })]);
    await s.addBalances([bal('card', before, -3000), bal('card', cleared, 0), bal('other', before, 600, { currency: 'EUR' })], 'balances');
    const analytics = new Analytics(s);
    const summary = analytics.summary({});
    expect(summary.estate.missingRates).toBeUndefined();
    expect(summary.deltas.find((d) => d.id === '30d')).toMatchObject({ change: null, missingRates: ['USD'] });
    expect(estateSeries(s, analytics.engine, before, now, 'access').incomplete).toEqual([{ from: before, to: addDays(before, 1), accounts: [{ id: 'card', name: 'card', noRate: 'USD' }] }]);
  });

  it('an old record of rates leaves today’s to Settings, and with none there the Overview says how old it is', async () => {
    const today_ = today();
    await store.addBalances([bal('dollars', today_, 10_000)], 'test');
    await store.appendRecords('research', [rates('USD', [['2023-04-06', 0.8], ['2024-04-05', 0.79]])], 'test: rates');
    const estate = () => estateOn(store, new BalanceEngine(store), today_).total;
    const said = () => new Analytics(store).summary({}).alerts.find((a) => a.id === 'exchange-rate-USD')?.title;
    expect([estate(), said()]).toEqual([5000, undefined]);
    await store.setSettings({ ...store.settings, fx: { USD: 0.6 } });
    expect(estate()).toBe(6000);
    await store.setSettings({ ...store.settings, fx: {} });
    expect([estate(), said()]).toEqual([7900, 'The exchange rate for USD is from 5 Apr 2024']);
  });

  it('the Transactions page’s bounds are at the rate for each row’s day', async () => {
    await publish();
    // $100 at 0.8 and 0.7, and $50 at 0.7.
    const found = (min: string) => filterTransactions({ store }, { min }).length;
    expect([found('75'), found('65'), found('30')]).toEqual([1, 2, 3]);
  });

  it('a flat $10 a month is never a price rise as the dollar moves; a rise to $12 is, in pounds at one rate', async () => {
    const start = addMonths(`${today().slice(0, 7)}-05`, -9);
    const days = Array.from({ length: 9 }, (_, i) => addMonths(start, i));
    const make = async (charge: (i: number) => number, card = false) => {
      const s = await open();
      const rate = (i: number) => [0.82, 0.78, 0.72][Math.floor(i / 3)]!;
      await s.setAccounts([acct('a', 'current', card ? 'GBP' : 'USD')]);
      await s.addTransactions(days.map((d, i) => tx('a', d, card ? -fromMinor(Math.round(charge(i) * rate(i) * 100)) : -charge(i), { category: 'subscriptions', description: 'EXAMPLE STREAM', currency: card ? 'GBP' : 'USD', ...(card ? { original: { amount: -charge(i), currency: 'USD' } } : {}) })), 'test');
      await s.appendRecords('research', [rates('USD', days.map((d, i) => [d, rate(i)]))], 'test: rates');
      return detectRecurring(s)[0]!;
    };
    for (const card of [false, true]) {
      const flat = await make(() => 10, card);
      expect(flat).toMatchObject({ cadence: 'monthly', typicalAmount: 7.2 });
      expect(flat).not.toHaveProperty('priceChange');
      expect((await make((i) => (i < 5 ? 10 : 12), card)).priceChange).toMatchObject({ from: 7.2, to: 8.64 });
    }
  });

  it('a dollar platform’s statement is split by country though each payment is at its own day’s rate, and Allowances agrees', async () => {
    const s = await open();
    await s.setAccounts([acct('us', 'gia', 'USD')]);
    const paid = (date: string, amount: number, isin: string, tax = 0) => tx('us', date, amount, { category: 'investment-income', description: `Dividend · ${isin}`, raw: { Action: 'Dividend (Dividend)', ISIN: isin, 'Withholding tax': String(tax), 'Currency (Withholding tax)': 'USD' } });
    await s.addTransactions([paid('2025-07-01', 510, 'US0000000002', 90), paid('2025-12-01', 400, 'US0000000002'), paid('2026-01-10', 500, 'GB0000000009')], 'test');
    await s.addFigures([{ id: `fig_${hex()}`, kind: 'dividends_paid', label: 'Dividends', amount: 1500, currency: 'USD', accountId: 'us', payer: 'Example Broker', periodStart: '2025-04-06', periodEnd: '2026-04-05', taxYear: '2025/26', source: {}, createdAt: stamp }], 'test');
    await s.appendRecords('research', [rates('USD', [['2025-07-01', 0.73], ['2025-12-01', 0.76], ['2026-01-10', 0.74], ['2026-04-02', 0.75]])], 'test: rates');
    const r = taxReturn(s, '2025/26', undefined, '2026-11-25')!;
    const box = (key: string) => r.pages.flatMap((p) => p.boxes).find((b) => b.key === key)?.value;
    expect([box('TR3:4'), box('SA106:USA:B'), box('SA106:USA:C')]).toEqual([370, 742, 65.7]);
    expect(allowances(s, '2025/26', '2026-11-25').dividends.amount).toBe(1112);
    expect(r.checks.find((c) => c.label === 'Dividends match Tax → Allowances')!.ok).toBe(true);
    // The rates asked about are the payments', not the statement's.
    expect(r.questions.find((q) => q.key.startsWith('q:exchange-rate'))!.help).toContain('(0.73 to 0.76)');
  });
});

describe('published prices in another currency', () => {
  const usd = rates('USD', [['2026-01-01', 0.8], ['2026-02-01', 0.75], ['2026-03-01', 0.5]]);
  it('are turned into pounds price by price, each at its own day’s published rate', () => {
    const b = new PriceBook([prices('USD', 'fund', [['2026-01-01', 100], ['2026-02-03', 200]])], book([usd]));
    expect([b.on('fund', '2026-01-01'), b.on('fund', '2026-01-20'), b.on('fund', '2026-02-03')]).toEqual([80, 80, 150]);
  });

  it('are left out where there is no published rate for the day: with none, before the first, or long after the last', () => {
    const series = prices('USD', 'fund', [['2025-12-01', 90], ['2026-03-15', 100], ['2026-06-01', 110]]);
    expect(new PriceBook([series], book([], { USD: 0.8 })).has('fund')).toBe(false);
    expect(new PriceBook([series], book([usd], { USD: 0.8 })).span('fund')).toEqual({ from: '2026-03-15', to: '2026-03-15' });
  });

  it('never mix with a fund’s own prices in pounds', () => {
    const b = new PriceBook([prices('GBP', 'fund', [['2026-01-01', 70]]), prices('USD', 'fund', [['2026-02-01', 100]], '2026-04-01T00:00:00+00:00')], book([usd]));
    expect(b.span('fund')).toEqual({ from: '2026-01-01', to: '2026-01-01' });
  });

  const engineOf = (currency: string, list: Research[], fx: Record<string, number> = {}) =>
    new BalanceEngine({
      accounts: [acct('gia', 'gia', currency)],
      transactions: () => [],
      balances: () => [bal('gia', '2026-01-01', 1000, { currency }), bal('gia', '2026-03-01', 1000, { currency })],
      settings: { fx },
      holdings: () => [{ id: `hld_${hex()}`, accountId: 'gia', date: '2026-01-01', holdings: [{ name: 'Example World Fund', value: 1000, currency }], totalValue: 1000, source: {}, createdAt: stamp }],
      instruments: [{ id: 'fund', name: 'Example World Fund', aliases: [], createdAt: stamp, updatedAt: stamp }],
      research: list,
    } as unknown as BalanceSource);

  it('value an account in pounds between its valuations', () => {
    // $100, $120, $160 at 0.8, 0.75, 0.5: £80, £90, £80, so an eighth up in the middle and back.
    const series = prices('USD', 'fund', [['2026-01-01', 100], ['2026-02-01', 120], ['2026-03-01', 160]]);
    expect(engineOf('GBP', [series, usd]).balanceOn('gia', '2026-02-01')).toMatchObject({ value: 1125, basis: { prices: true } });
    // With no published rates it is shared out by days, as before.
    expect(engineOf('GBP', [series], { USD: 0.8 }).balanceOn('gia', '2026-02-01')).toMatchObject({ value: 1000 });
  });

  it('move a dollar account by their own dollars, so the exchange rate is counted once', () => {
    const series = prices('USD', 'fund', [['2026-01-01', 100], ['2026-02-01', 120], ['2026-03-01', 100]]);
    expect(engineOf('USD', [series, usd]).balanceOn('gia', '2026-02-01')).toMatchObject({ value: 1200, gbp: 900 });
    // A fund quoted in pounds, for a dollar account: £80, £90, £50 is $100, $120, $100.
    const inPounds = prices('GBP', 'fund', [['2026-01-01', 80], ['2026-02-01', 90], ['2026-03-01', 50]]);
    expect(engineOf('USD', [inPounds, usd]).balanceOn('gia', '2026-02-01')).toMatchObject({ value: 1200, gbp: 900 });
  });
});

describe('a gain split between the investment and exchange rates', () => {
  const rate = fc.integer({ min: 50, max: 25_000 }).map((r) => r / 10_000);
  const value = fc.integer({ min: 0, max: 500_000_000 });
  const flow = fc.record({ minor: fc.integer({ min: -50_000_000, max: 50_000_000 }), rate });

  it('adds up to the whole gain to the penny, for any values, flows and rates', () => {
    fc.assert(
      fc.property(fc.record({ minor: value, rate }), fc.record({ minor: value, rate }), fc.array(flow, { maxLength: 12 }), (opening, closing, flows) => {
        const a = attributeGain(opening, closing, flows);
        expect(a.underlying + a.currency).toBe(a.total);
        expect([a.underlying, a.currency, a.total].every(Number.isInteger)).toBe(true);
        // The formulas themselves, unrounded: each part is within the pennies its terms were rounded by.
        const local = closing.minor - opening.minor - flows.reduce((s, f) => s + f.minor, 0);
        const currency = closing.minor * (closing.rate - opening.rate) - flows.reduce((s, f) => s + f.minor * (f.rate - opening.rate), 0);
        const slack = (flows.length + 3) * 0.5 + 0.01;
        expect(Math.abs(a.underlying - local * opening.rate)).toBeLessThanOrEqual([opening, closing, ...flows].every((x) => x.rate === opening.rate) ? slack : 0.51);
        expect(Math.abs(a.currency - currency)).toBeLessThanOrEqual(slack);
      }),
    );
  });

  it('with one rate throughout is all the investment’s own; with no gain of its own, all the rate’s', () => {
    fc.assert(
      fc.property(value, value, fc.array(fc.integer({ min: -1_000_000, max: 1_000_000 }), { maxLength: 6 }), rate, rate, (v0, v1, flows, r, r1) => {
        const at = (minor: number): AtRate => ({ minor, rate: r });
        expect(attributeGain(at(v0), at(v1), flows.map(at)).currency).toBe(0);
        const still = attributeGain(at(v0), { minor: v0, rate: r1 }, []);
        expect(still).toEqual({ underlying: 0, currency: atRate(v0, r1) - atRate(v0, r), total: atRate(v0, r1) - atRate(v0, r) });
      }),
    );
  });

  it('$1,000 at 0.8 grown to $1,200 at 0.75: £160 of its own, £60 lost to the rate', () => {
    expect(attributeGain({ minor: 100_000, rate: 0.8 }, { minor: 120_000, rate: 0.75 }, [])).toEqual({ underlying: 16_000, currency: -6000, total: 10_000 });
  });
});

describe('an investment account in dollars with published rates', () => {
  const [d0, d1, now] = [addMonths(today(), -12), addMonths(today(), -6), today()];
  const published = () => rates('USD', [[d0, 0.8], [d1, 0.7], [now, 0.75]]);
  const make = async (list: Research[], extra: Partial<BalanceSnapshot> = {}, flows: [string, number][] = [[d0, 1000], [d1, 500]], account: Partial<Account> = {}) => {
    const s = await open();
    await s.setSettings({ ...s.settings, fx: { USD: 0.5 } });
    await s.setAccounts([acct('us', 'gia', 'USD', { openedOn: d0, ...account })]);
    await s.addTransactions(flows.map(([d, v]) => tx('us', d, v, { category: 'contribution' })), 'test');
    await s.addBalances([bal('us', d0, 1000), bal('us', now, 1800, extra)], 'test');
    if (list.length) await s.appendRecords('research', list, 'test: rates');
    return investments(s, new BalanceEngine(s)).accounts[0]!;
  };

  it('counts each payment in at its own day’s rate, and says what of the growth the rate made', async () => {
    const a = await make([published()]);
    // £1,350 now; £800 and £350 paid in. $300 of its own at 0.8 is £240; the rate took £40.
    expect(a).toMatchObject({ value: 1350, contributions: 1150, growth: 200 });
    expect(a.attribution).toEqual({ underlying: 240, currency: -40, total: 200, openingRate: 0.8, closingRate: 0.75, rateSource: 'dated', from: d0, to: now });
    expect(a.growthPct).toBeCloseTo(200 / 1150, 10);
    expect(a.history).toEqual([{ date: d0, value: 800, contributions: 800 }, { date: now, value: 1350, contributions: 1150 }]);
    // Its return in pounds: less than its return in dollars, as the dollar fell.
    expect(a.xirr!).toBeLessThan((await make([])).xirr!);
  });

  it('at Settings’ one rate finds nothing the rate made, and says the rate is a fallback', async () => {
    expect((await make([])).attribution).toMatchObject({ underlying: 150, currency: 0, total: 150, openingRate: 0.5, closingRate: 0.5, rateSource: 'fallback' });
  });

  it('a total its provider states: what the payments do not show counts from the start', async () => {
    // $1,600 paid in, says the statement; $500 of it is in the data, so $1,100 went in by the first valuation.
    const a = await make([published()], { contributions: 1600 }, [[d1, 500]], { openedOn: undefined });
    expect(a).toMatchObject({ contributions: 1230, growth: 120 });
    expect(a.attribution).toMatchObject({ underlying: 160, currency: -40, total: 120 });
  });

  it('with what went in not known, splits the gain since its first valuation', async () => {
    const a = await make([published()], {}, [], { openedOn: undefined });
    expect(a).toMatchObject({ contributions: null, growth: null });
    expect(a.attribution).toMatchObject({ underlying: 640, currency: -90, total: 550, from: d0 });
  });

  it('an account in pounds has none', async () => {
    const s = await open();
    await s.setAccounts([acct('uk', 'gia')]);
    await s.addBalances([bal('uk', d0, 1000, { currency: 'GBP' }), bal('uk', now, 1200, { currency: 'GBP' })], 'test');
    expect(investments(s, new BalanceEngine(s)).accounts[0]).not.toHaveProperty('attribution');
  });

  it('for any payments and rates, the two parts add up to the growth shown to the penny', async () => {
    const day = fc.integer({ min: 1, max: 360 }).map((d) => addDays(d0, d));
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(day, fc.integer({ min: 100, max: 900_000 }).map(fromMinor)), { maxLength: 6 }), fc.array(fc.tuple(day, fc.integer({ min: 3000, max: 15_000 }).map((r) => r / 10_000)), { minLength: 1, maxLength: 6 }), fc.constantFrom(undefined, 0.5, 1 / 3), async (flows, points, ownershipShare) => {
        const a = await make([rates('USD', [[d0, 0.8123], ...points])], {}, [[d0, 1000], ...flows], ownershipShare ? { ownershipShare } : {});
        const x = a.attribution!;
        expect(toMinor(x.underlying) + toMinor(x.currency)).toBe(toMinor(x.total));
        expect(x.total).toBe(a.growth);
        expect(toMinor(a.value!) - toMinor(a.contributions!)).toBe(toMinor(a.growth!));
      }),
      { numRuns: 15 },
    );
  }, 60_000);
});
