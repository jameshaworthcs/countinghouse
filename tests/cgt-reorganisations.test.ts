// What becomes of shares other than by a trade (src/shared/cgt.ts; FORMULAS.md §24, "Corporate actions"): splits,
// capital and equalisation paid back, takeovers, demergers and transfers between spouses. HMRC's own examples first
// (HS285 for 2026), then each rule, then properties of any history. Every other name and figure is invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  cashFromCost,
  fromUnits,
  isSmallCash,
  matchAll,
  matchShares,
  SMALL_CASH,
  toUnits,
  type CgtHistory,
  type CgtMatching,
  type CgtPurchase,
  type CgtReorganisation,
  type CgtReturn,
  type CgtSale,
} from '../src/shared/cgt';
import { addDays } from '../src/shared/dates';

let n = 0;
const p = (pounds: number) => Math.round(pounds * 100);
const buy = (date: string, units: number, cost: number | null, extra: Partial<CgtPurchase> = {}): CgtPurchase => ({ id: `b${n++}`, date, units: toUnits(units), costMinor: cost === null ? null : p(cost), ...extra });
const sell = (date: string, units: number, gross: number, fees = 0): CgtSale => ({ id: `s${n++}`, date, units: toUnits(units), grossMinor: p(gross), feesMinor: p(fees) });
const give = (date: string, units: number): CgtSale => ({ id: `g${n++}`, date, units: toUnits(units), grossMinor: 0, feesMinor: 0, noGain: true });
const back = (date: string, amount: number, valueAfter?: number): CgtReturn => ({ id: `r${n++}`, date, minor: p(amount), ...(valueAfter === undefined ? {} : { valueAfterMinor: p(valueAfter) }) });
const equalisation = (date: string, amount: number): CgtReturn => ({ ...back(date, amount), equalisation: true });
const split = (date: string, to: number, from: number) => ({ date, to: BigInt(to), from: BigInt(from) });
const takeover = (date: string, from: string, to: string, units: number, cash?: number, worth?: number): CgtReorganisation => ({ id: `x${n++}`, date, kind: 'exchange', from, to, units: toUnits(units), ...(cash === undefined ? {} : { cashMinor: p(cash) }), ...(worth === undefined ? {} : { newValueMinor: p(worth) }) });
const demerger = (date: string, from: string, to: string, units: number, worth: number, kept: number): CgtReorganisation => ({ id: `d${n++}`, date, kind: 'demerger', from, to, units: toUnits(units), newValueMinor: p(worth), keptValueMinor: p(kept) });
const one = (h: Partial<CgtHistory>) => matchShares({ purchases: [], sales: [], ...h });
const all = (h: Record<string, Partial<CgtHistory>>, events: CgtReorganisation[]) => matchAll(new Map(Object.entries(h).map(([k, v]) => [k, { purchases: [], sales: [], ...v }])), events);
const pool = (m: CgtMatching) => [fromUnits(m.pool.units), m.pool.costMinor / 100];
const gains = (m: CgtMatching) => m.disposals.map((d) => (d.gainMinor === null ? null : d.gainMinor / 100));
const legs = (m: CgtMatching) => m.disposals.map((d) => d.legs.map((l) => [l.rule, fromUnits(l.units), l.costMinor === null ? null : l.costMinor / 100]));
const problems = (m: CgtMatching) => m.pool.problems.map((x) => [x.code, x.effect]);

describe('HMRC’s worked examples (HS285, 2026)', () => {
  it('Example 2: a bonus issue of 1 for 2 is more shares at the same cost', () => {
    expect(pool(one({ purchases: [buy('2015-05-06', 1000, 2000)], splits: [split('2025-06-02', 3, 2)] }))).toEqual([1500, 2000]);
  });

  it('Example 3: a sale is not matched with bonus shares that come in the 30 days after it', () => {
    const m = one({ purchases: [buy('2013-05-06', 1100, 2200)], sales: [sell('2026-02-04', 200, 900)], splits: [split('2026-03-03', 4, 3)] });
    expect(legs(m)).toEqual([[['section-104', 200, 400]]]);
    expect(pool(m)).toEqual([1200, 1800]);
  });

  it('Example 6: a takeover all in shares joins what was held of the new ones', () => {
    const m = all({ KNO: { purchases: [buy('2015-05-06', 5000, 6000)] }, RST: { purchases: [buy('2016-05-06', 2000, 8000)] } }, [takeover('2025-10-01', 'KNO', 'RST', 25_000)]);
    expect(pool(m.get('RST')!)).toEqual([27_000, 14_000]);
    expect(pool(m.get('KNO')!)).toEqual([0, 0]);
    expect([gains(m.get('KNO')!), gains(m.get('RST')!)]).toEqual([[], []]);
  });

  it('Example 7: cash and shares, with the cost shared by what each was worth', () => {
    // 20,000 at a cost of £60,000 for £80,000 and 40,000 shares at £6: a quarter of the cost goes with the money.
    const m = all({ CDE: { purchases: [buy('2015-05-06', 20_000, 60_000)] } }, [takeover('2026-03-17', 'CDE', 'WXY', 40_000, 80_000, 240_000)]);
    expect(m.get('CDE')!.disposals).toMatchObject([{ units: 0n, grossMinor: p(80_000), costMinor: p(15_000), gainMinor: p(65_000), cash: 'exchange' }]);
    expect(pool(m.get('WXY')!)).toEqual([40_000, 45_000]);
  });

  it('Example 5: two classes of one company share the cost by their first day’s prices', () => {
    // 1,000 ordinary at £8 and 250 A at £2.60, for £2,425 between them. HMRC, in whole pounds: £2,243 and £182.
    const m = all({ ORD: { purchases: [buy('2015-05-06', 1000, 2425)] } }, [demerger('2025-03-10', 'ORD', 'A', 250, 650, 8000)]);
    expect([pool(m.get('ORD')!), pool(m.get('A')!)]).toEqual([[1000, 2242.77], [250, 182.23]]);
  });
});

describe('splits and consolidations', () => {
  it('a split, then a sale of part: a quarter of the cost each', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000)], sales: [sell('2025-05-01', 100, 600)], splits: [split('2025-03-03', 4, 1)] });
    expect([gains(m), pool(m)]).toEqual([[350], [300, 750]]);
  });

  it('a consolidation, then a sale of part', () => {
    const m = one({ purchases: [buy('2024-01-10', 1000, 1000)], sales: [sell('2025-05-01', 40, 900)], splits: [split('2025-03-03', 1, 10)] });
    expect([gains(m), pool(m)]).toEqual([[500], [60, 600]]);
  });

  it('inside the 30 days: 50 old sold are the 200 new bought back, and the pool keeps its cost', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-20', 200, 520)], sales: [sell('2025-05-01', 50, 600)], splits: [split('2025-05-10', 4, 1)] });
    expect(legs(m)).toEqual([[['thirty-day', 50, 520]]]);
    expect(m.disposals[0]!.legs[0]!.acquired).toMatchObject({ date: '2025-05-20', units: toUnits(200) });
    expect([gains(m), pool(m)]).toEqual([[80], [400, 1000]]);
  });

  it('on the day itself, trades are in new shares: matched with each other first', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-10', 40, 120)], sales: [sell('2025-05-10', 60, 210)], splits: [split('2025-05-10', 4, 1)] });
    expect(legs(m)).toEqual([[['same-day', 40, 120], ['section-104', 20, 50]]]);
    expect(pool(m)).toEqual([380, 950]);
  });
});

describe('capital paid back', () => {
  it('is small at 5% of what the shares were worth before it, or £3,000 whatever they were worth (CG57835)', () => {
    expect(SMALL_CASH).toEqual({ minor: 300_000, percent: 5 });
    expect([isSmallCash(p(3_000), undefined), isSmallCash(p(3_000.01), undefined), isSmallCash(p(3_000), 0)]).toEqual([true, false, true]);
    // £5,000 of £100,000 is 5%; a penny less left behind it is over.
    expect([isSmallCash(p(5_000), p(95_000)), isSmallCash(p(5_000), p(94_999.99))]).toEqual([true, false]);
  });

  it('small: all of it comes off the cost, with no disposal (s122(2))', () => {
    const m = one({ purchases: [buy('2024-01-10', 1000, 9000)], returns: [back('2025-05-01', 1200)], sales: [sell('2025-06-02', 500, 5000)] });
    expect(m.cash).toMatchObject([{ treatment: 'off-cost', costMinor: p(1200) }]);
    expect([gains(m), pool(m)]).toEqual([[1100], [500, 3900]]);
  });

  it('small and more than the shares cost: the cost goes to nothing, and the rest is a gain (s122(4))', () => {
    const m = one({ purchases: [buy('2024-01-10', 1000, 900)], returns: [back('2025-05-01', 1200)] });
    expect(m.disposals).toMatchObject([{ date: '2025-05-01', units: 0n, grossMinor: p(1200), costMinor: p(900), gainMinor: p(300), cash: 'return' }]);
    expect(pool(m)).toEqual([1000, 0]);
  });

  it('on shares that cost nothing, it is all a gain, and the pool stays at nothing', () => {
    const m = one({ purchases: [buy('2024-01-10', 1000, 0)], returns: [back('2025-05-01', 250)], sales: [sell('2025-06-02', 1000, 400)] });
    expect([gains(m), pool(m), problems(m)]).toEqual([[250, 400], [0, 0], []]);
  });

  it('not small: a part disposal, by what the rest was worth just after (s42)', () => {
    // £20,000 paid back with £60,000 left: a quarter of the £12,000 goes with it, though the £20,000 is more than all of it.
    const m = one({ purchases: [buy('2024-01-10', 1000, 12_000)], returns: [back('2025-05-01', 20_000, 60_000)] });
    expect([gains(m), pool(m)]).toEqual([[17_000], [1000, 9000]]);
    expect(cashFromCost(p(12_000), p(20_000), p(60_000))).toEqual({ treatment: 'part-disposal', costMinor: p(3_000) });
  });

  it('can make a loss', () => {
    expect(gains(one({ purchases: [buy('2024-01-10', 1000, 40_000)], returns: [back('2025-05-01', 5_000, 5_000)] }))).toEqual([-15_000]);
  });

  it('not small, with no value given: not known, and nor is what is sold after it', () => {
    const m = one({ purchases: [buy('2024-01-10', 1000, 12_000)], returns: [back('2025-05-01', 20_000)], sales: [sell('2025-06-02', 100, 5_000)] });
    expect(gains(m)).toEqual([null, null]);
    expect(m.disposals.map((d) => d.problems.map((x) => x.code))).toEqual([['value-needed'], ['value-needed']]);
    expect(m.pool.changes.find((c) => c.kind === 'return')).toMatchObject({ costMinor: null, after: { costMinor: null } });
  });

  it('is on what was held at the start of the day, not on shares bought that day without it', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-01', 100, 900)], returns: [back('2025-05-01', 300)] });
    expect(m.pool.changes.map((c) => [c.kind, c.after.costMinor])).toEqual([['purchase', p(1000)], ['return', p(700)], ['purchase', p(1600)]]);
    const none = one({ purchases: [buy('2025-05-01', 100, 900)], returns: [back('2025-05-01', 300)] });
    expect([none.unapplied.length, pool(none)]).toEqual([1, [100, 900]]);
  });

  it('with a cost not known, is never a gain made up from it', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, null, { problems: [{ code: 'unknown-cost', effect: 'unknown', text: 'Free.' }] })], returns: [back('2025-05-01', 300), back('2025-06-01', 4_000, 1_000)] });
    expect(m.cash.map((c) => [c.treatment, c.costMinor])).toEqual([['off-cost', null], ['part-disposal', null]]);
    expect(gains(m)).toEqual([null]);
  });

  it('while shares sold before it are bought back after it, the pool has more than was held: to check', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-20', 40, 500)], sales: [sell('2025-05-01', 40, 480)], returns: [back('2025-05-10', 60)] });
    expect([problems(m), pool(m)]).toEqual([[['corporate-action', 'check']], [100, 940]]);
  });
});

describe('a fund’s equalisation (CG57705)', () => {
  it('comes off the cost before the sale, and is no disposal however large', () => {
    const m = one({ purchases: [buy('2025-01-10', 1000, 5000)], returns: [equalisation('2025-05-31', 40)], sales: [sell('2025-06-02', 500, 3000)] });
    expect([gains(m), pool(m)]).toEqual([[520], [500, 2480]]);
    const large = one({ purchases: [buy('2025-01-10', 1000, 50_000)], returns: [equalisation('2025-05-31', 4000)] });
    expect([gains(large), pool(large)]).toEqual([[], [1000, 46_000]]);
  });

  it('is on units bought that day too, and counts before a sale that day', () => {
    const m = one({ purchases: [buy('2025-05-31', 1000, 5000)], returns: [equalisation('2025-05-31', 40)] });
    expect(pool(m)).toEqual([1000, 4960]);
    const sold = one({ purchases: [buy('2025-01-10', 1000, 5000)], returns: [equalisation('2025-05-31', 40)], sales: [sell('2025-05-31', 1000, 6000)] });
    expect(gains(sold)).toEqual([1040]);
  });

  it('of more than the units cost is a mistake to check, and never a cost under nothing', () => {
    const m = one({ purchases: [buy('2025-01-10', 10, 30)], returns: [equalisation('2025-05-31', 40)] });
    expect([pool(m), gains(m), problems(m)]).toEqual([[10, 0], [], [['over-cost', 'check']]]);
  });
});

describe('takeovers', () => {
  it('all in shares, then a sale of the new ones: the old cost, and none of the 30 days', () => {
    // New shares sold just before the takeover are not matched with those it brought, which were no purchase.
    const m = all(
      { OLD: { purchases: [buy('2024-01-10', 100, 1000)] }, NEW: { purchases: [buy('2024-02-10', 50, 100)], sales: [sell('2025-05-01', 20, 60), sell('2025-06-20', 115, 2300)] } },
      [takeover('2025-05-10', 'OLD', 'NEW', 200)],
    );
    expect(legs(m.get('NEW')!)).toEqual([[['section-104', 20, 40]], [['section-104', 115, 530]]]);
    expect(pool(m.get('NEW')!)).toEqual([115, 530]);
  });

  it('small cash comes off the cost, and past the cost it is a gain (HS285)', () => {
    const small = all({ OLD: { purchases: [buy('2024-01-10', 100, 5000)] } }, [takeover('2025-05-10', 'OLD', 'NEW', 80, 250, 9000)]);
    expect([gains(small.get('OLD')!), pool(small.get('NEW')!)]).toEqual([[], [80, 4750]]);
    const past = all({ OLD: { purchases: [buy('2024-01-10', 100, 100)] } }, [takeover('2025-05-10', 'OLD', 'NEW', 80, 250, 9000)]);
    expect([gains(past.get('OLD')!), pool(past.get('NEW')!)]).toEqual([[150], [80, 0]]);
  });

  it('cash that is not small, with no value for the new shares, is not known in either', () => {
    const m = all({ OLD: { purchases: [buy('2024-01-10', 100, 5000)] }, NEW: { sales: [sell('2025-06-02', 10, 900)] } }, [takeover('2025-05-10', 'OLD', 'NEW', 80, 4000)]);
    expect([gains(m.get('OLD')!), gains(m.get('NEW')!)]).toEqual([[null], [null]]);
    expect(m.get('NEW')!.disposals[0]!.problems.map((x) => x.code)).toEqual(['value-needed']);
  });

  it('takes what is left after the day’s sales of the old shares, and is there for the day’s sales of the new', () => {
    const m = all({ OLD: { purchases: [buy('2024-01-10', 100, 1000)], sales: [sell('2025-05-10', 40, 600)] }, NEW: { sales: [sell('2025-05-10', 30, 500)] } }, [takeover('2025-05-10', 'OLD', 'NEW', 60)]);
    expect([gains(m.get('OLD')!), gains(m.get('NEW')!), pool(m.get('NEW')!)]).toEqual([[200], [200], [30, 300]]);
  });

  it('a cost not known is not known in the new shares, and a rate to check is to check', () => {
    const unknown = { code: 'unknown-cost' as const, effect: 'unknown' as const, text: 'Free.' };
    const check = { code: 'rate-fallback' as const, effect: 'check' as const, text: 'Old rate.' };
    const after = (cost: number | null, problem: typeof unknown | typeof check) => all({ OLD: { purchases: [buy('2024-01-10', 100, cost, { problems: [problem] })] }, NEW: { sales: [sell('2025-06-02', 10, 900)] } }, [takeover('2025-05-10', 'OLD', 'NEW', 100)]).get('NEW')!;
    expect([gains(after(null, unknown)), after(null, unknown).disposals[0]!.problems]).toEqual([[null], [unknown]]);
    expect([gains(after(1000, check)), after(1000, check).disposals[0]!.problems]).toEqual([[800], [check]]);
  });

  it('of shares there are none of is a cost missing, never nothing, and says which share to add', () => {
    const m = all({ NEW: { sales: [sell('2025-06-02', 10, 900)] } }, [takeover('2025-05-10', 'OLD', 'NEW', 100)]);
    expect(gains(m.get('NEW')!)).toEqual([null]);
    expect(m.get('NEW')!.disposals[0]!.problems).toMatchObject([{ code: 'missing-cost', effect: 'unknown', about: { share: 'OLD' } }]);
  });

  it('go on from one to another, and there and back again', () => {
    const chain = all({ A: { purchases: [buy('2024-01-10', 100, 1000)] } }, [takeover('2025-05-10', 'B', 'C', 10), takeover('2025-05-10', 'A', 'B', 50)]);
    expect([pool(chain.get('A')!), pool(chain.get('B')!), pool(chain.get('C')!)]).toEqual([[0, 0], [0, 0], [10, 1000]]);
    const back = all({ A: { purchases: [buy('2024-01-10', 100, 1000)] } }, [takeover('2025-05-10', 'B', 'A', 40), demerger('2024-06-01', 'A', 'B', 20, 250, 750)]);
    expect([pool(back.get('A')!), pool(back.get('B')!)]).toEqual([[140, 1000], [0, 0]]);
  });
});

describe('demergers', () => {
  it('share the cost by value, and what each is sold for has its own part', () => {
    const m = all({ OLD: { purchases: [buy('2024-01-10', 1000, 8000)], sales: [sell('2025-06-02', 500, 4500)] }, NEW: { sales: [sell('2025-06-02', 100, 1900)] } }, [demerger('2025-05-10', 'OLD', 'NEW', 100, 2000, 6000)]);
    expect([gains(m.get('OLD')!), gains(m.get('NEW')!)]).toEqual([[1500], [-100]]);
    expect([pool(m.get('OLD')!), pool(m.get('NEW')!)]).toEqual([[500, 3000], [0, 0]]);
  });

  it('on the day, the old shares are sold without the new: at what is left of their cost', () => {
    const m = all({ OLD: { purchases: [buy('2024-01-10', 100, 1000)], sales: [sell('2025-05-10', 100, 800)] } }, [demerger('2025-05-10', 'OLD', 'NEW', 10, 250, 750)]);
    expect([gains(m.get('OLD')!), pool(m.get('NEW')!)]).toEqual([[50], [10, 250]]);
  });

  it('the old shares are still the same ones for the 30 days, and that is to check', () => {
    const m = all({ OLD: { purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-20', 40, 280)], sales: [sell('2025-05-01', 40, 480)] } }, [demerger('2025-05-10', 'OLD', 'NEW', 10, 250, 750)]);
    expect(legs(m.get('OLD')!)).toEqual([[['thirty-day', 40, 280]]]);
    expect([problems(m.get('OLD')!), problems(m.get('NEW')!)]).toEqual([[['corporate-action', 'check']], [['corporate-action', 'check']]]);
  });

  it('then a split of the new shares, a return of capital and a takeover of the old', () => {
    const m = all(
      { OLD: { purchases: [buy('2024-01-10', 100, 1000)], returns: [back('2025-06-01', 50)] }, NEW: { splits: [split('2025-06-01', 2, 1)], sales: [sell('2025-07-01', 10, 200)] } },
      [demerger('2025-05-10', 'OLD', 'NEW', 10, 250, 750), takeover('2025-08-01', 'OLD', 'THIRD', 300)],
    );
    expect([gains(m.get('NEW')!), pool(m.get('NEW')!), pool(m.get('THIRD')!)]).toEqual([[75], [10, 125], [300, 700]]);
  });
});

describe('transfers between spouses and civil partners (s58)', () => {
  it('go out at the pool’s average cost, with no gain, no loss and no disposal', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2024-02-10', 100, 1400)], sales: [give('2025-05-01', 50)] });
    expect(m.disposals).toEqual([]);
    expect(m.transfers).toMatchObject([{ units: toUnits(50), costMinor: p(600), missingUnits: 0n }]);
    expect([pool(m), m.pool.changes.at(-1)]).toMatchObject([[150, 1800], { kind: 'transfer', costMinor: -p(600) }]);
  });

  it('are matched as any disposal is: the same day and the 30 days after come first (ss105 and 106A)', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-20', 30, 450)], sales: [give('2025-05-01', 50)] });
    expect(m.transfers[0]).toMatchObject({ costMinor: p(650), legs: [{ rule: 'thirty-day', costMinor: p(450) }, { rule: 'section-104', costMinor: p(200) }] });
    expect(pool(m)).toEqual([80, 800]);
  });

  it('on the day of a sale are one disposal with it, each with its part of every match', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-01', 20, 300)], sales: [sell('2025-05-01', 30, 600, 6), give('2025-05-01', 10)] });
    // 20 bought that day and 20 of the pool: three quarters of each to the sale.
    expect(legs(m)).toEqual([[['same-day', 15, 225], ['section-104', 15, 150]]]);
    expect(m.disposals[0]).toMatchObject({ units: toUnits(30), grossMinor: p(600), gainMinor: p(219) });
    expect(m.transfers[0]).toMatchObject({ units: toUnits(10), costMinor: p(125) });
    expect(pool(m)).toEqual([80, 800]);
  });

  it('come in as a purchase at your partner’s cost, which a sale just before is matched with', () => {
    const m = one({ purchases: [buy('2024-01-10', 100, 1000), buy('2025-05-10', 40, 320)], sales: [sell('2025-05-01', 40, 600)] });
    expect([legs(m), gains(m), pool(m)]).toEqual([[[['thirty-day', 40, 320]]], [280], [100, 1000]]);
  });

  it('of more than there are do not say what they cost', () => {
    const m = one({ purchases: [buy('2024-01-10', 10, 100)], sales: [give('2025-05-01', 15)] });
    expect(m.transfers[0]).toMatchObject({ costMinor: null, missingUnits: toUnits(5) });
  });

  it('what one partner’s pool gives is what the other’s takes: between them, not a penny is lost', () => {
    const theirs = one({ purchases: [buy('2024-01-10', 3, 100)], sales: [give('2025-05-01', 1)] });
    const mine = one({ purchases: [{ id: 'in', date: '2025-05-01', units: theirs.transfers[0]!.units, costMinor: theirs.transfers[0]!.costMinor }] });
    expect(theirs.pool.costMinor + mine.pool.costMinor).toBe(p(100));
  });
});

// The run ends at the first history that fails, rather than spending minutes on making it smaller.
fc.configureGlobal({ endOnFailure: true });

const START = '2024-01-01';
const event = fc.record({ day: fc.integer({ min: 0, max: 60 }), units: fc.integer({ min: 1, max: 50_000 }), pence: fc.integer({ min: 0, max: 900_000 }), kind: fc.constantFrom('buy', 'buy', 'sell', 'give', 'back', 'equalisation') });
type Event = { day: number; units: number; pence: number; kind: 'buy' | 'sell' | 'give' | 'back' | 'equalisation' };
const historyOf = (events: Event[]): CgtHistory => {
  const of = <T>(kind: Event['kind'], make: (e: Event, i: number) => T) => events.flatMap((e, i) => (e.kind === kind ? [make(e, i)] : []));
  const row = (e: Event, i: number) => ({ id: `${e.kind}${i}`, date: addDays(START, e.day), units: BigInt(e.units) * 100_000_000n });
  return {
    purchases: of('buy', (e, i) => ({ ...row(e, i), costMinor: e.pence })),
    sales: [...of('sell', (e, i) => ({ ...row(e, i), grossMinor: e.pence, feesMinor: 0 })), ...of('give', (e, i): CgtSale => ({ ...row(e, i), grossMinor: 0, feesMinor: 0, noGain: true }))],
    returns: [...of('back', (e, i) => ({ id: `back${i}`, date: addDays(START, e.day), minor: e.pence + 1, valueAfterMinor: e.units * 7 })), ...of('equalisation', (e, i): CgtReturn => ({ id: `eq${i}`, date: addDays(START, e.day), minor: (e.pence % 5000) + 1, equalisation: true }))],
  };
};
const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);
/** What of the costs that went in is in sales, in transfers, and in money that came off them. */
const costOut = (m: CgtMatching) => sum(m.disposals.map((d) => sum(d.legs.map((l) => l.costMinor!)))) + sum(m.transfers.map((t) => sum(t.legs.map((l) => l.costMinor!)))) + sum(m.cash.filter((c) => c.treatment === 'off-cost').map((c) => c.costMinor ?? 0));

describe('any history', () => {
  const events = fc.array(event, { minLength: 1, maxLength: 25 });
  const boughtOf = (h: CgtHistory) => sum(h.purchases.map((x) => x.costMinor!));

  it('every penny of cost is in one sale, one transfer, one sum paid back or the pool', () => {
    fc.assert(
      fc.property(events, (list) => {
        const h = historyOf(list);
        const m = matchShares(h);
        fc.pre([...m.disposals, ...m.transfers].every((d) => !d.missingUnits));
        expect(costOut(m) + m.pool.costMinor).toBe(boughtOf(h));
        expect(m.pool.costMinor).toBeGreaterThanOrEqual(0);
        for (const t of m.transfers) expect(t.legs.reduce((s, l) => s + l.units, 0n)).toBe(t.units);
        for (const d of m.disposals) expect(d.legs.reduce((s, l) => s + l.units, 0n)).toBe(d.units);
      }),
      { numRuns: 400 },
    );
  });

  it('a takeover all in shares, one for one, gives the gains there would be with no takeover', () => {
    fc.assert(
      fc.property(events, events, (before, after) => {
        const [first, later] = [historyOf(before), historyOf(after)];
        const shift = <T extends { id: string; date: string }>(list: readonly T[] = []) => list.map((x) => ({ ...x, id: `l${x.id}`, date: addDays(x.date, 100) }));
        const second = { purchases: shift(later.purchases), sales: shift(later.sales), returns: shift(later.returns) };
        const whole = matchShares({ purchases: [...first.purchases, ...second.purchases], sales: [...first.sales, ...second.sales], returns: [...first.returns!, ...second.returns] });
        const units = matchShares(first).pool.units;
        fc.pre(units > 0n && [...whole.disposals, ...whole.transfers].every((d) => !d.missingUnits));
        const m = matchAll(new Map([['OLD', first], ['NEW', second]]), [{ id: 'x', date: addDays(START, 80), kind: 'exchange', from: 'OLD', to: 'NEW', units }]);
        expect([...m.get('OLD')!.disposals, ...m.get('NEW')!.disposals].map((d) => [d.date, d.gainMinor])).toEqual(whole.disposals.map((d) => [d.date, d.gainMinor]));
        expect([m.get('OLD')!.pool.costMinor, m.get('NEW')!.pool.costMinor, m.get('NEW')!.pool.units]).toEqual([0, whole.pool.costMinor, whole.pool.units]);
      }),
      { numRuns: 200 },
    );
  });

  it('a demerger, or money in a takeover, moves cost and makes none', () => {
    fc.assert(
      fc.property(events, fc.integer({ min: 1, max: 9_000_000 }), fc.integer({ min: 1, max: 9_000_000 }), fc.integer({ min: 1, max: 9_000_000 }), (list, came, kept, cash) => {
        const h = historyOf(list);
        const m = matchAll(new Map([['OLD', h]]), [
          { id: 'd', date: addDays(START, 70), kind: 'demerger', from: 'OLD', to: 'NEW', units: 5n, newValueMinor: came, keptValueMinor: kept },
          { id: 'x', date: addDays(START, 80), kind: 'exchange', from: 'OLD', to: 'THIRD', units: 7n, newValueMinor: kept, cashMinor: cash },
        ]);
        fc.pre(m.get('OLD')!.carried.every((c) => c.costMinor !== null));
        expect(costOut(m.get('OLD')!) + m.get('NEW')!.pool.costMinor + m.get('THIRD')!.pool.costMinor).toBe(boughtOf(h));
      }),
      { numRuns: 300 },
    );
  });
});
