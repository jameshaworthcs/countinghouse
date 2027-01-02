// Which shares a sale is of, what they cost, and the tax on a year's gains (src/shared/cgt.ts, FORMULAS.md
// §24): HMRC's own examples first (HS284 for 2026, CG51560), then the rules one by one, then properties that
// hold for any history. Every other name and figure is invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  carryLosses,
  CGT_RATES,
  cgtHeadroom,
  cgtRules,
  cgtYearTax,
  fromUnits,
  lossesUsable,
  matchShares,
  partOf,
  splitRatio,
  toUnits,
  UNIT_DUST,
  UNIT_SCALE,
  unitsText,
  type CgtHistory,
  type CgtMatching,
  type CgtProblem,
  type CgtPurchase,
  type CgtSale,
} from '../src/shared/cgt';
import { addDays, diffDays } from '../src/shared/dates';
import { taxYear, taxYearParams } from '../src/shared/uk';

let n = 0;
const buy = (date: string, units: number, cost: number | null, extra: Partial<CgtPurchase> = {}): CgtPurchase => ({ id: `b${n++}`, date, units: toUnits(units), costMinor: cost === null ? null : Math.round(cost * 100), ...extra });
const sell = (date: string, units: number, gross: number, fees = 0): CgtSale => ({ id: `s${n++}`, date, units: toUnits(units), grossMinor: Math.round(gross * 100), feesMinor: Math.round(fees * 100) });
const match = (purchases: CgtPurchase[], sales: CgtSale[], rest: Partial<CgtHistory> = {}) => matchShares({ purchases, sales, ...rest });
/** Each disposal's legs in short: the rule, the units, what they cost and the day they were bought. */
const legs = (m: CgtMatching) => m.disposals.map((d) => d.legs.map((l) => [l.rule, fromUnits(l.units), l.costMinor === null ? null : l.costMinor / 100, ...(l.acquired ? [l.acquired.date] : [])]));
const gains = (m: CgtMatching) => m.disposals.map((d) => (d.gainMinor === null ? null : d.gainMinor / 100));
const codes = (m: CgtMatching) => m.disposals.map((d) => d.problems.map((p) => [p.code, p.effect]));
const pool = (m: CgtMatching) => [fromUnits(m.pool.units), m.pool.costMinor / 100];

describe('units', () => {
  it('are exact to ten places, however they are written', () => {
    expect(toUnits(1)).toBe(UNIT_SCALE);
    expect(toUnits(0.1) + toUnits(0.2)).toBe(toUnits(0.3));
    expect(toUnits(1e-7)).toBe(1000n);
    expect(toUnits(12.3456789012)).toBe(123456789012n);
    expect(toUnits(0.00000000005)).toBe(1n);
    expect(toUnits(-2.5)).toBe(-25000000000n);
    expect([unitsText(toUnits(1234.5)), unitsText(toUnits(-0.00000001)), unitsText(0n)]).toEqual(['1234.5', '-0.00000001', '0']);
    expect(() => toUnits(NaN)).toThrow();
  });

  it('come back as they went in, to eight places', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 2_000_000_000 }), (k) => {
      expect(fromUnits(toUnits(k / 1e8))).toBe(k / 1e8);
    }));
  });

  it('a split’s ratio is the simplest its two rows allow', () => {
    expect(splitRatio(1, 4)).toEqual({ to: 4, from: 1 });
    expect(splitRatio(0.3333333333, 1.3333333332)).toEqual({ to: 4, from: 1 });
    expect(splitRatio(125, 12.5)).toEqual({ to: 1, from: 10 });
    expect(splitRatio(7.1234567, 10.68518505)).toEqual({ to: 3, from: 2 });
    expect(splitRatio(300, 1)).toEqual({ to: 1, from: 300 });
    // Consolidated 10 into 1 with the half share paid in cash: no split is 2 for 21.
    expect(splitRatio(105, 10)).toBeUndefined();
    expect(splitRatio(0, 4)).toBeUndefined();
  });
});

describe('HMRC’s worked examples', () => {
  it('HS284 (2026), Example 3: a pool of two purchases, sold from twice', () => {
    // 1,000 at 400p with £150 of costs; 500 at 410p with £80; 700 sold for £3,360 less £100; 400 for £2,080 less £105.
    const m = match([buy('2017-04-10', 1000, 4150), buy('2020-09-10', 500, 2130)], [sell('2025-05-12', 700, 3360, 100), sell('2026-02-12', 400, 2080, 105)]);
    expect(legs(m)).toEqual([[['section-104', 700, 2930.67]], [['section-104', 400, 1674.67]]]);
    // HMRC works in whole pounds: £329 and £300.
    expect(gains(m)).toEqual([329.33, 300.33]);
    expect(m.disposals[0]!.legs[0]!.pool).toEqual({ units: toUnits(1500), costMinor: 628_000 });
    expect(pool(m)).toEqual([400, 1674.66]);
  });

  it('HS284 (2026), Example 2: 500 of 4,000 sold are those bought 12 days later', () => {
    // 9,500 held; £6,000 for 4,000 on 30 August; £850 for 500 on 11 September. The pool's cost is invented.
    const m = match([buy('2015-06-01', 9500, 9500), buy('2025-09-11', 500, 850)], [sell('2025-08-30', 4000, 6000)]);
    expect(legs(m)).toEqual([[['thirty-day', 500, 850, '2025-09-11'], ['section-104', 3500, 3500]]]);
    expect(m.disposals[0]!.legs.map((l) => l.proceedsMinor)).toEqual([75_000, 525_000]);
    // The £100 loss HMRC works out on the 500, and the rest.
    expect(m.disposals[0]!.legs[0]!.proceedsMinor! - m.disposals[0]!.legs[0]!.costMinor!).toBe(-10_000);
    expect(gains(m)).toEqual([1650]);
    expect(pool(m)).toEqual([6000, 6000]);
  });

  it('CG51560: 30 days after is within the rule, and 31 is not', () => {
    const [a, b, c] = [
      match([buy('2005-01-10', 1000, 1000), buy('2011-07-31', 1000, 1300)], [sell('2011-07-01', 1000, 1500)]),
      match([buy('2005-01-10', 2500, 2500), buy('2012-03-30', 500, 600)], [sell('2012-03-27', 1700, 3400)]),
      match([buy('2005-01-10', 10_000, 10_000), buy('2009-03-31', 3000, 6000)], [sell('2009-02-28', 2000, 3000)]),
    ];
    expect(legs(a)).toEqual([[['thirty-day', 1000, 1300, '2011-07-31']]]);
    expect(pool(a)).toEqual([1000, 1000]);
    expect(legs(b)).toEqual([[['thirty-day', 500, 600, '2012-03-30'], ['section-104', 1200, 1200]]]);
    expect(fromUnits(b.pool.units)).toBe(1300);
    expect(legs(c)).toEqual([[['section-104', 2000, 2000]]]);
    expect(pool(c)).toEqual([11_000, 14_000]);
  });
});

describe('the order shares are matched in', () => {
  it('the same day first, whichever row came first, then 30 days, then the pool', () => {
    const m = match([buy('2025-01-10', 100, 500), buy('2025-06-02', 30, 240), buy('2025-06-20', 20, 180)], [sell('2025-06-02', 60, 600)]);
    expect(legs(m)).toEqual([[['same-day', 30, 240, '2025-06-02'], ['thirty-day', 20, 180, '2025-06-20'], ['section-104', 10, 50]]]);
    expect(gains(m)).toEqual([130]);
    expect(pool(m)).toEqual([90, 450]);
  });

  it('a day’s purchases are one purchase and its sales one sale', () => {
    const m = match([buy('2025-01-10', 50, 100), buy('2025-06-02', 10, 100), buy('2025-06-02', 10, 140)], [sell('2025-06-02', 6, 90), sell('2025-06-02', 4, 60, 5)]);
    expect(m.disposals).toHaveLength(1);
    expect(m.disposals[0]).toMatchObject({ units: toUnits(10), grossMinor: 15_000, feesMinor: 500, costMinor: 12_000, gainMinor: 2_500 });
    // The other half of the day's purchases, at their average, in the pool.
    expect(pool(m)).toEqual([60, 220]);
  });

  it('a purchase goes to a sale on its own day before one in the 30 days before it', () => {
    const m = match([buy('2025-01-10', 100, 100), buy('2025-06-20', 40, 200)], [sell('2025-06-01', 50, 300), sell('2025-06-20', 30, 210)]);
    expect(legs(m)).toEqual([[['thirty-day', 10, 50, '2025-06-20'], ['section-104', 40, 40]], [['same-day', 30, 150, '2025-06-20']]]);
    expect(pool(m)).toEqual([60, 60]);
  });

  it('several sales and purchases within 30 days: the earliest of each first, and no share twice', () => {
    const m = match([buy('2025-01-10', 100, 1000), buy('2025-06-10', 15, 180), buy('2025-06-25', 20, 260), buy('2025-07-08', 50, 700)], [sell('2025-06-02', 20, 240), sell('2025-06-09', 25, 325)]);
    expect(legs(m)).toEqual([
      [['thirty-day', 15, 180, '2025-06-10'], ['thirty-day', 5, 65, '2025-06-25']],
      // 8 July is 29 days after 9 June, and too late for 2 June.
      [['thirty-day', 15, 195, '2025-06-25'], ['thirty-day', 10, 140, '2025-07-08']],
    ]);
    expect(pool(m)).toEqual([140, 1560]);
  });

  it('shares bought back within 30 days never enter the pool', () => {
    const m = match([buy('2025-01-10', 100, 1000), buy('2025-06-10', 40, 900)], [sell('2025-06-02', 40, 800)]);
    expect(m.pool.changes.map((c) => [c.date, c.kind])).toEqual([['2025-01-10', 'purchase']]);
    expect(gains(m)).toEqual([-100]);
    expect(pool(m)).toEqual([100, 1000]);
  });

  it('a purchase before a sale is in the pool, however recent', () => {
    expect(legs(match([buy('2025-01-10', 100, 1000), buy('2025-06-01', 100, 3000)], [sell('2025-06-02', 50, 800)]))).toEqual([[['section-104', 50, 1000]]]);
  });
});

describe('a whole holding between a sale and shares bought back', () => {
  // 200 for £200; 100 sold; the 100 left, which cost £100, given as all there was; and 100 bought back for £250.
  const [before, back] = [buy('2025-05-10', 200, 200), buy('2025-07-20', 100, 250)];
  const [first, whole] = [sell('2025-07-01', 100, 300), { date: '2025-07-10', units: toUnits(100), costMinor: 10_000, whole: true }];

  it('keeps those bought back, so all 200 can be sold', () => {
    const m = match([before, back], [first, sell('2025-10-01', 200, 600)], { openings: [whole] });
    expect(legs(m)).toEqual([[['thirty-day', 100, 250, '2025-07-20']], [['section-104', 200, 200]]]);
    expect(gains(m)).toEqual([50, 400]);
    expect(codes(m)).toEqual([[], []]);
    // The record's own line, then what the sale left in the pool.
    expect(m.pool.changes.slice(1, 3).map((c) => [c.kind, fromUnits(c.units), c.costMinor, fromUnits(c.after.units), c.after.costMinor])).toEqual([['opening', 100, 10_000, 100, 10_000], ['opening', 100, 10_000, 200, 20_000]]);
  });

  it('has them in the average of what is bought and sold after', () => {
    // 200 at £200 and 100 at £900: £800 less a third of £1,100. Without them it was £800 less half of £1,000.
    const m = match([before, back, buy('2025-09-01', 100, 900)], [first, sell('2025-10-01', 100, 800)], { openings: [whole] });
    expect(gains(m)).toEqual([50, 433.33]);
    expect(pool(m)).toEqual([200, 733.33]);
    expect(gains(match([before, back, buy('2025-09-01', 100, 900)], [first, sell('2025-10-01', 100, 800)]))).toEqual([50, 433.33]);
  });

  it('counts those bought on the day of the record or after, and not those before it', () => {
    const on = (date: string) => fromUnits(match([before, buy(date, 100, 250)], [first], { openings: [{ ...whole, units: toUnits(date < whole.date ? 200 : 100) }] }).pool.units);
    expect(['2025-07-09', '2025-07-10', '2025-07-11', '2025-07-31', '2025-08-01'].map(on)).toEqual([200, 200, 200, 200, 200]);
  });

  it('counts only what was matched, and counts it for each record', () => {
    // 60 of the 100 were bought back; and a second record, once 20 of those had come.
    const m = match([before, buy('2025-07-12', 20, 30), buy('2025-07-20', 40, 80)], [first], { openings: [whole, { date: '2025-07-15', units: toUnits(120), costMinor: 12_000, whole: true }] });
    expect(pool(m)).toEqual([160, 160]);
  });

  it('is in the units of the record’s day, across a split on either side', () => {
    const split = (date: string) => [{ date, to: 4n, from: 1n }];
    const after = match([before, buy('2025-07-20', 400, 250)], [first], { openings: [whole], splits: split('2025-07-15') });
    const ahead = match([before, buy('2025-07-20', 400, 250)], [first], { openings: [{ ...whole, units: toUnits(400) }], splits: split('2025-07-05') });
    const same = match([before, buy('2025-07-20', 400, 250)], [first], { openings: [{ ...whole, units: toUnits(400) }], splits: split('2025-07-10') });
    for (const m of [after, ahead, same]) expect([pool(m), gains(m)]).toEqual([[800, 200], [50]]);
  });

  it('adds nothing for an opening holding that is not the whole of it', () => {
    expect(pool(match([before, back], [first], { openings: [{ ...whole, whole: false }] }))).toEqual([300, 300]);
  });
});

describe('a cost that is not known is never nothing', () => {
  it('more sold than was ever bought leaves the gain unknown, and says how many', () => {
    const m = match([buy('2025-01-10', 60, 600)], [sell('2025-06-02', 100, 2000)]);
    expect(m.disposals[0]).toMatchObject({ missingUnits: toUnits(40), costMinor: null, gainMinor: null, grossMinor: 200_000 });
    expect(m.disposals[0]!.problems).toEqual([{ code: 'missing-cost', effect: 'unknown', text: expect.stringContaining('40 of the units sold on 2 Jun 2025 have no purchase in your records') as string }]);
    // What there was is still said: 60 from the pool.
    expect(legs(m)).toEqual([[['section-104', 60, 600]]]);
  });

  it('nothing bought at all is no gain of the whole proceeds', () => {
    expect(gains(match([], [sell('2025-06-02', 100, 2000)]))).toEqual([null]);
  });

  it('nor is a sale matched with shares bought long after it, as if sold short', () => {
    expect(gains(match([buy('2025-09-02', 100, 900)], [sell('2025-06-02', 100, 2000)]))).toEqual([null]);
  });

  it('the gap is there for the sales after it, and casts doubt on those before', () => {
    const m = match([buy('2025-01-10', 60, 600), buy('2025-08-01', 100, 2000)], [sell('2025-02-02', 10, 150), sell('2025-06-02', 90, 2000), sell('2025-10-02', 10, 300)]);
    expect(gains(m)).toEqual([50, null, null]);
    expect(codes(m)).toEqual([[['missing-cost', 'check']], [['missing-cost', 'unknown']], [['missing-cost', 'unknown']]]);
    // What the whole holding was settles what comes after it, and only that.
    const said = match([buy('2025-01-10', 60, 600), buy('2025-08-01', 100, 2000)], [sell('2025-02-02', 10, 150), sell('2025-06-02', 90, 2000), sell('2025-10-02', 10, 300)], { openings: [{ date: '2025-07-01', units: toUnits(100), costMinor: 100_000, whole: true }] });
    expect(gains(said)).toEqual([50, null, 150]);
  });

  it('a purchase with no known cost makes what it is matched with unknown, until the pool is empty', () => {
    const problem = { code: 'unknown-cost' as const, effect: 'unknown' as const, text: 'No price.' };
    const m = match([buy('2025-01-10', 10, 100), buy('2025-03-10', 10, null, { problems: [problem] }), buy('2025-07-10', 5, 60)], [sell('2025-01-20', 5, 80), sell('2025-05-20', 15, 300), sell('2025-08-20', 5, 90)]);
    expect(gains(m)).toEqual([30, null, 30]);
  });

  it('a merger, or a split of no known ratio, until you say what the whole holding was', () => {
    const problem = { code: 'corporate-action' as const, effect: 'unknown' as const, text: 'Merged.' };
    const history = [[buy('2025-01-10', 100, 1000), buy('2025-06-12', 10, 150)], [sell('2025-02-01', 10, 120), sell('2025-06-01', 20, 260), sell('2025-09-01', 10, 200)]] as const;
    const doubts = [{ date: '2025-06-10', problem }];
    // The 30-day match across it is unknown too: the units after are not known to be those before.
    expect(gains(match([...history[0]], [...history[1]], { doubts }))).toEqual([20, null, null]);
    expect(gains(match([...history[0]], [...history[1]], { doubts, openings: [{ date: '2025-06-11', units: toUnits(200), costMinor: 90_000, whole: true }] }))).toEqual([20, null, 155]);
  });

  describe('a split of no known ratio, between a sale and what was bought back', () => {
    const problem = { code: 'split-ratio' as const, effect: 'unknown' as const, text: 'Split, at no ratio given.' };
    const doubts = [{ date: '2025-01-17', problem }];
    // 1,000 at £2 each; 200 sold on 3 January and 400 on 6 January; 200 bought back for £540 after the split.
    const [buys, sales] = [[buy('2024-06-03', 1000, 2000), buy('2025-01-22', 200, 540)], [sell('2025-01-03', 200, 380), sell('2025-01-06', 400, 730)]];

    it('leaves the later sales not known, as the ratio settles how many were bought back for each', () => {
      // One for ten, the 200 are 2,000 of the old: enough for both sales, and the second is a gain. One for one, they are all the first's.
      expect(gains(match(buys, sales, { splits: [{ date: '2025-01-17', to: 1n, from: 10n }] }))).toEqual([326, 622]);
      expect(gains(match(buys, sales, { splits: [{ date: '2025-01-17', to: 1n, from: 1n }] }))).toEqual([-160, -70]);
      const m = match(buys, sales, { doubts });
      expect(gains(m)).toEqual([null, null]);
      expect(codes(m)).toEqual([[['split-ratio', 'unknown']], [['split-ratio', 'unknown']]]);
    });

    it('leaves what shares given to a spouse cost not known either', () => {
      const m = match(buys, [sales[0]!, { ...sales[1]!, grossMinor: 0, noGain: true }], { doubts });
      expect(m.transfers.map((t) => [t.costMinor, t.problems.map((p) => p.effect)])).toEqual([[null, ['unknown']]]);
    });

    it('leaves a sale from the pool between the two not known: what is left there is not', () => {
      const m = match([...buys, buy('2025-01-10', 100, 900)], [sell('2025-01-03', 300, 700), sell('2025-01-12', 100, 400)], { doubts });
      expect(gains(m)).toEqual([null, null]);
    });

    it('is to check past a whole holding given before the shares were bought back, and settled by one given after', () => {
      const later = sell('2025-06-02', 100, 900);
      const said = (date: string) => match(buys, [...sales, later], { doubts, openings: [{ date, units: toUnits(400), costMinor: 80_000, whole: true }] });
      const before = said('2025-01-18');
      expect(gains(before).slice(0, 2)).toEqual([null, null]);
      expect(gains(before)[2]).not.toBeNull();
      expect(codes(before)[2]).toEqual([['split-ratio', 'check']]);
      expect(before.disposals[2]!.problems[0]!.text).toMatch(/whole holding since.*as if the units had not changed/);
      const after = said('2025-01-23');
      expect([gains(after)[2], codes(after)[2]]).toEqual([700, []]);
    });

    it('leaves not known, in the pool’s history, what is added back to a whole holding given before it', () => {
      const openings = [{ date: '2025-01-10', units: toUnits(800), costMinor: 160_000, whole: true }];
      const added = (rest: Partial<CgtHistory>) => match([buys[0]!, buy('2025-01-22', 200, 540)], [sales[0]!], { openings, ...rest }).pool.changes.filter((c) => c.kind === 'opening').map((c) => [fromUnits(c.units), c.costMinor, c.after.costMinor]);
      // Ten for one, the 200 bought back are 20 of those sold.
      expect(added({ splits: [{ date: '2025-01-17', to: 10n, from: 1n }] })).toEqual([[800, 160_000, 160_000], [20, 4_000, 164_000]]);
      // The holding is as you gave it, whatever the ratio.
      expect(added({ doubts })).toEqual([[800, 160_000, 160_000], [200, null, null]]);
    });

    it('changes no sale it cannot reach', () => {
      const m = match([...buys, buy('2025-01-08', 50, 100)], [sell('2024-12-01', 100, 250), sell('2025-01-08', 50, 125)], { doubts });
      expect([gains(m), codes(m)]).toEqual([[50, 25], [[], []]]);
    });
  });

  it('a rate to check leaves the gain worked out, and to check', () => {
    const problem = { code: 'rate-fallback' as const, effect: 'check' as const, text: 'Settings’ rate.' };
    const m = match([buy('2025-01-10', 10, 100, { problems: [problem] })], [sell('2025-03-20', 5, 80)]);
    expect(gains(m)).toEqual([30]);
    expect(codes(m)).toEqual([[['rate-fallback', 'check']]]);
  });
});

describe('what no trade says', () => {
  it('a holding from before the records seeds the pool, beside what they show', () => {
    const m = match([buy('2025-05-01', 50, 750)], [sell('2025-06-02', 75, 1500)], { openings: [{ date: '2025-04-06', units: toUnits(100), costMinor: 75_000 }] });
    expect(legs(m)).toEqual([[['section-104', 75, 750]]]);
    expect(pool(m)).toEqual([75, 750]);
  });

  it('is there for a sale on its own day', () => {
    expect(gains(match([], [sell('2025-04-06', 10, 150)], { openings: [{ date: '2025-04-06', units: toUnits(10), costMinor: 10_000 }] }))).toEqual([50]);
  });

  it('a cost that is not known is null in the pool’s own history, and 0 only when nothing is left', () => {
    const history = (m: CgtMatching) => m.pool.changes.map((c) => [c.kind, c.costMinor, fromUnits(c.after.units), c.after.costMinor]);
    // More sold than was bought: what left the pool was not all of it, so neither is what it cost.
    expect(history(match([buy('2025-01-10', 50, 750)], [sell('2025-06-02', 75, 1500)]))).toEqual([['purchase', 75_000, 50, 75_000], ['disposal', null, 0, null]]);
    // Bought at a cost not known, and sold in two: nothing of it is known until none is left.
    const problems: CgtProblem[] = [{ code: 'missing-rate', effect: 'unknown', text: 'No rate.' }];
    expect(history(match([buy('2025-01-10', 10, 100), buy('2025-02-10', 10, null, { problems })], [sell('2025-06-02', 5, 80), sell('2025-09-02', 15, 300)]))).toEqual([['purchase', 10_000, 10, 10_000], ['purchase', null, 20, null], ['disposal', null, 15, null], ['disposal', null, 0, 0]]);
  });

  it('a split changes the units and not the cost', () => {
    const splits = [{ date: '2025-05-01', to: 4n, from: 1n }];
    const m = match([buy('2025-01-10', 10, 400)], [sell('2025-06-02', 20, 300)], { splits });
    expect(legs(m)).toEqual([[['section-104', 20, 200]]]);
    expect(pool(m)).toEqual([20, 200]);
    // Ten old shares into one new.
    expect(legs(match([buy('2025-01-10', 105, 420)], [sell('2025-06-02', 5, 300)], { splits: [{ date: '2025-05-01', to: 1n, from: 10n }] }))).toEqual([[['section-104', 5, 200]]]);
    // A trade on the day is in the new shares.
    expect(pool(match([buy('2025-01-10', 10, 400), buy('2025-05-01', 4, 44)], [], { splits }))).toEqual([44, 444]);
  });

  it('a split between a sale and shares bought back: 10 old are 40 new', () => {
    const splits = [{ date: '2025-06-10', to: 4n, from: 1n }];
    const m = match([buy('2025-01-10', 100, 4000), buy('2025-06-20', 60, 660)], [sell('2025-06-02', 10, 450)], { splits });
    expect(legs(m)).toEqual([[['thirty-day', 10, 440, '2025-06-20']]]);
    expect(m.disposals[0]!.legs[0]!.acquired!.units).toBe(toUnits(40));
    expect(pool(m)).toEqual([420, 4220]);
    // Fewer bought back than sold: 20 new are 5 of the 10.
    expect(legs(match([buy('2025-01-10', 100, 4000), buy('2025-06-20', 20, 220)], [sell('2025-06-02', 10, 450)], { splits }))).toEqual([[['thirty-day', 5, 220, '2025-06-20'], ['section-104', 5, 200]]]);
    // And consolidated, 1 for 10.
    expect(legs(match([buy('2025-01-10', 100, 400), buy('2025-06-20', 3, 135)], [sell('2025-06-02', 50, 250)], { splits: [{ date: '2025-06-10', to: 1n, from: 10n }] }))).toEqual([[['thirty-day', 30, 135, '2025-06-20'], ['section-104', 20, 80]]]);
  });

  it('a sale with a cost of its own takes its shares from the pool, as many as are there', () => {
    const history = [buy('2024-01-10', 100, 10_000), buy('2025-03-01', 40, 400)];
    const stated = (units: number, from?: number) => ({ stated: [{ id: 'own', date: '2024-08-01', units: toUnits(units), ...(from === undefined ? {} : { from: toUnits(from) }) }] });
    // 60 of the 100 are gone, with £6,000 of what they cost: the other 80 cost £4,400.
    const m = match(history, [sell('2025-07-01', 80, 8_800)], stated(60));
    expect(gains(m)).toEqual([4_400]);
    expect(m.stated).toMatchObject([{ id: 'own', units: toUnits(60), costMinor: 600_000, missingUnits: 0n }]);
    // Of shares that are not these, it takes none; but what these cost before it rests on those, which were in one pool with them.
    const apart = match(history, [sell('2024-05-01', 10, 2_000), sell('2025-07-01', 80, 8_800)], stated(60, 0));
    expect(apart.disposals.map((d) => [d.gainMinor === null, d.problems.map((p) => [p.code, p.effect])])).toEqual([[false, [['units-mismatch', 'check']]], [false, []]]);
    expect(apart.stated).toMatchObject([{ units: 0n, missingUnits: toUnits(60) }]);
  });

  it('shares that came in with no cost known leave what is sold with them unknown, and what was sold before in doubt', () => {
    const problem: CgtProblem = { code: 'missing-cost', effect: 'unknown', text: 'Not known' };
    const m = match([buy('2024-01-10', 100, 5_000)], [sell('2024-05-01', 10, 900), sell('2025-07-01', 90, 6_000)], { arrivals: [{ date: '2025-01-10', units: toUnits(100), problem }] });
    expect(m.disposals.map((d) => [d.gainMinor, d.problems.map((p) => p.effect)])).toEqual([[40_000, ['check']], [null, ['unknown']]]);
    // They were not bought that day: nothing sold in the 30 days before is matched with them.
    expect(match([buy('2024-01-10', 100, 5_000)], [sell('2025-01-02', 10, 900)], { arrivals: [{ date: '2025-01-10', units: toUnits(100), problem }] }).disposals[0]!.legs.map((l) => l.rule)).toEqual(['section-104']);
  });

  it('income a fund kept adds to the cost and not to the units, so it is not taxed twice', () => {
    const add = (date: string) => ({ additions: [{ id: 'a1', date, amountMinor: 5_000 }] });
    const trades = [[buy('2025-01-10', 100, 1000)], [sell('2025-06-02', 50, 700)]] as const;
    const m = match([...trades[0]], [...trades[1]], add('2025-05-31'));
    expect(gains(m)).toEqual([175]);
    expect(pool(m)).toEqual([50, 525]);
    // After the sale it is what is left that cost more.
    expect(gains(match([...trades[0]], [...trades[1]], add('2025-06-30')))).toEqual([200]);
    // On its day, the shares sold that day had it.
    expect(gains(match([...trades[0]], [...trades[1]], add('2025-06-02')))).toEqual([175]);
    // With none held, it adds to nothing, and is said.
    expect(match([...trades[0]], [sell('2025-06-02', 100, 1400)], add('2025-06-30')).unapplied).toEqual(['a1']);
  });
});

describe('fractions of a share', () => {
  it('to eight places leave nothing behind and drift by nothing', () => {
    // A thousand purchases of an awkward fraction, all sold in one.
    const each = 0.12345679;
    const m = match(Array.from({ length: 1000 }, (_, i) => buy(addDays('2020-01-01', i), each, 1.37)), [sell('2025-06-02', 123.45679, 2000)]);
    expect(m.pool).toMatchObject({ units: 0n, costMinor: 0 });
    expect(gains(m)).toEqual([630]);
  });

  it('a sale short by the last place printed is of the whole pool, not of shares never bought', () => {
    const m = match([buy('2025-01-10', 3.3333333333, 100)], [sell('2025-06-02', 3.3333333334, 150)]);
    expect(m.disposals[0]).toMatchObject({ missingUnits: 0n, gainMinor: 5_000, problems: [] });
    // A thousandth of a share is a share short.
    expect(gains(match([buy('2025-01-10', 3.333, 100)], [sell('2025-06-02', 3.334, 150)]))).toEqual([null]);
  });
});

// ─── Any history ─────────────────────────────────────────────────────────────────────────────────

// A failure is shown as it was found: shrinking one prints a history's worth of BigInts at every step.
fc.configureGlobal({ endOnFailure: true });

const START = '2024-01-01';
const event = fc.record({ day: fc.integer({ min: 0, max: 120 }), units: fc.integer({ min: 1, max: 50_000_000 }), pence: fc.integer({ min: 1, max: 5_000_000 }), fees: fc.integer({ min: 0, max: 500 }), sale: fc.boolean() });
const historyOf = (events: { day: number; units: number; pence: number; fees: number; sale: boolean }[]) => {
  // To five places, so that no two holdings are within the last places a platform rounds at (`UNIT_DUST`).
  const units = (e: { units: number }) => BigInt(e.units) * 100_000n;
  return {
    purchases: events.filter((e) => !e.sale).map((e, i): CgtPurchase => ({ id: `b${i}`, date: addDays(START, e.day), units: units(e), costMinor: e.pence })),
    sales: events.filter((e) => e.sale).map((e, i): CgtSale => ({ id: `s${i}`, date: addDays(START, e.day), units: units(e), grossMinor: e.pence, feesMinor: Math.min(e.fees, e.pence) })),
  };
};
const sumBig = (list: readonly bigint[]) => list.reduce((a, b) => a + b, 0n);
const sumOf = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

describe('any history of trades', () => {
  const histories = fc.array(event, { minLength: 1, maxLength: 40 }).map(historyOf);

  it('every unit and every penny is somewhere, once', () => {
    fc.assert(
      fc.property(histories, (h) => {
        const m = matchShares(h);
        const taken = m.disposals.flatMap((d) => d.legs);
        // Units: each disposal is its legs and what is missing; what was bought was sold or is left.
        for (const d of m.disposals) expect(sumBig(d.legs.map((l) => l.units)) + d.missingUnits).toBe(d.units);
        expect(sumBig(taken.map((l) => l.units)) + m.pool.units).toBe(sumBig(h.purchases.map((p) => p.units)));
        // Pence: every purchase's cost is in one leg or the pool.
        expect(sumOf(taken.map((l) => l.costMinor!)) + m.pool.costMinor).toBe(sumOf(h.purchases.map((p) => p.costMinor!)));
        for (const d of m.disposals) if (!d.missingUnits) expect(sumOf(d.legs.map((l) => l.proceedsMinor!))).toBe(d.grossMinor! - d.feesMinor);
        expect(m.pool.units >= 0n && m.pool.costMinor >= 0).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  it('to eight places, nothing is lost but the last places a sale is short or over by', () => {
    const near = fc.constantFrom(1_000_000_000n, 999_999_999n, 1_000_000_001n, 1_234_567_891n, 333_333_333n);
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 120 }), near, fc.boolean(), fc.integer({ min: 1, max: 100_000 })), { minLength: 2, maxLength: 20 }), (list) => {
        const rows = list.map(([d, u, sale, pence], i) => ({ id: String(i), date: addDays(START, d), units: u * 100n, sale, pence }));
        const h = { purchases: rows.filter((r) => !r.sale).map((r) => ({ ...r, costMinor: r.pence })), sales: rows.filter((r) => r.sale).map((r) => ({ ...r, grossMinor: r.pence, feesMinor: 0 })) };
        const m = matchShares(h);
        for (const d of m.disposals) expect(sumBig(d.legs.map((l) => l.units)) + d.missingUnits).toBe(d.units);
        const lost = sumBig(m.disposals.flatMap((d) => d.legs.map((l) => l.units))) + m.pool.units - sumBig(h.purchases.map((p) => p.units));
        expect((lost < 0n ? -lost : lost) <= UNIT_DUST * BigInt(m.disposals.length)).toBe(true);
        // Of the money, not a penny.
        expect(sumOf(m.disposals.flatMap((d) => d.legs.map((l) => l.costMinor!))) + m.pool.costMinor).toBe(sumOf(h.purchases.map((p) => p.costMinor)));
      }),
      { numRuns: 300 },
    );
  });

  it('a whole holding that says what the records do changes nothing, wherever it falls', () => {
    // Costs in millionths of a penny, so that what rounding the record's own cost to a penny leaves is under one.
    const PENNY = 1_000_000;
    const row = fc.record({ day: fc.integer({ min: 0, max: 90 }), units: fc.integer({ min: 1, max: 1_000 }), pence: fc.integer({ min: 1, max: 5_000_000 }), sale: fc.boolean() });
    fc.assert(
      fc.property(fc.array(row, { minLength: 2, maxLength: 25 }), fc.array(fc.integer({ min: 1, max: 95 }), { minLength: 1, maxLength: 3 }), fc.option(fc.record({ day: fc.integer({ min: 1, max: 90 }), to: fc.integer({ min: 2, max: 5 }) })), (rows, wholeDays, split) => {
        const at = (day: number) => addDays(START, day);
        const splits = split ? [{ date: at(split.day), to: BigInt(split.to), from: 1n }] : [];
        const h: CgtHistory = {
          purchases: rows.flatMap((r, i) => (r.sale ? [] : [{ id: `b${i}`, date: at(r.day), units: BigInt(r.units) * UNIT_SCALE, costMinor: r.pence * PENNY }])),
          sales: rows.flatMap((r, i) => (r.sale ? [{ id: `s${i}`, date: at(r.day), units: BigInt(r.units) * UNIT_SCALE, grossMinor: r.pence * PENNY, feesMinor: 0 }] : [])),
          splits,
        };
        const without = matchShares(h);
        fc.pre(without.disposals.every((d) => !d.missingUnits));
        const openings = wholeDays.flatMap((day) => {
          const date = at(day);
          // What was in your hands at the start of the day, at the average of the pool the rules leave.
          const now = (list: readonly { date: string; units: bigint }[]) => sumBig(list.filter((x) => x.date < date).map((x) => (split && x.date < at(split.day) && date >= at(split.day) ? x.units * BigInt(split.to) : x.units)));
          const units = now(h.purchases) - now(h.sales);
          const last = without.pool.changes.filter((c) => c.date < date).at(-1);
          if (units <= 0n || !last) return [];
          // A split on the very day is before the record.
          const poolUnits = split && date === at(split.day) ? last.after.units * BigInt(split.to) : last.after.units;
          return [{ date, units, costMinor: partOf(last.after.costMinor!, units, poolUnits), whole: true }];
        });
        fc.pre(openings.length > 0);
        const m = matchShares({ ...h, openings });
        const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(PENNY);
        expect(m.disposals.map((d) => [d.date, d.missingUnits, d.problems, d.legs.map((l) => [l.rule, l.acquired])])).toEqual(without.disposals.map((d) => [d.date, d.missingUnits, d.problems, d.legs.map((l) => [l.rule, l.acquired])]));
        m.disposals.forEach((d, i) => near(d.gainMinor!, without.disposals[i]!.gainMinor!));
        const gap = m.pool.units - without.pool.units;
        expect((gap < 0n ? -gap : gap) <= UNIT_DUST).toBe(true);
        near(m.pool.costMinor, without.pool.costMinor);
        // All that was bought was sold or is left, and so is all it cost.
        near(sumOf(m.disposals.flatMap((d) => d.legs.map((l) => l.costMinor!))) + m.pool.costMinor, sumOf(h.purchases.map((p) => p.costMinor!)));
      }),
      { numRuns: 1_000 },
    );
  });

  it('with all of it sold, the gains are what came in less what went out', () => {
    fc.assert(
      fc.property(histories, fc.integer({ min: 1, max: 9_000_000 }), (h, last) => {
        const before = matchShares(h);
        fc.pre(before.pool.units > 0n && before.disposals.every((d) => !d.missingUnits));
        const m = matchShares({ ...h, sales: [...h.sales, { id: 'end', date: addDays(START, 400), units: before.pool.units, grossMinor: last, feesMinor: 0 }] });
        expect(sumOf(m.disposals.map((d) => d.gainMinor!))).toBe(sumOf(h.sales.map((s) => s.grossMinor! - s.feesMinor)) + last - sumOf(h.purchases.map((p) => p.costMinor!)));
        expect(m.pool).toMatchObject({ units: 0n, costMinor: 0 });
      }),
      { numRuns: 300 },
    );
  });

  it('keeps to the order: the pool only once nothing bought that day or in the 30 after is left', () => {
    fc.assert(
      fc.property(histories, (h) => {
        const m = matchShares(h);
        const used = new Map<string, bigint>();
        for (const l of m.disposals.flatMap((d) => d.legs)) if (l.acquired) used.set(l.acquired.date, (used.get(l.acquired.date) ?? 0n) + l.acquired.units);
        const boughtOn = (date: string) => sumBig(h.purchases.filter((p) => p.date === date).map((p) => p.units));
        for (const [date, u] of used) expect(u <= boughtOn(date)).toBe(true);
        for (const d of m.disposals) {
          expect(d.legs.map((l) => ['same-day', 'thirty-day', 'section-104'].indexOf(l.rule))).toEqual(d.legs.map((l) => ['same-day', 'thirty-day', 'section-104'].indexOf(l.rule)).sort());
          for (const l of d.legs) if (l.rule === 'thirty-day') expect(diffDays(d.date, l.acquired!.date) >= 1 && diffDays(d.date, l.acquired!.date) <= 30).toBe(true);
          if (!d.missingUnits && !d.legs.some((l) => l.rule === 'section-104')) continue;
          for (let i = 0; i <= 30; i++) expect(used.get(addDays(d.date, i)) ?? 0n).toBe(boughtOn(addDays(d.date, i)));
        }
      }),
      { numRuns: 300 },
    );
  });

  it('a sale you gave the cost of leaves the pool, and every other gain, as it would with no cost given', () => {
    fc.assert(
      fc.property(histories, fc.nat(), (h, pick) => {
        const own = h.sales[pick % Math.max(1, h.sales.length)];
        // Of its own day: with another that day, the two are one disposal, and which of its shares were whose is by turn.
        fc.pre(own !== undefined && h.sales.filter((x) => x.date === own.date).length === 1);
        const [without, all] = [matchShares({ ...h, sales: h.sales.filter((x) => x !== own), stated: [{ id: own.id, date: own.date, units: own.units }] }), matchShares(h)];
        const theirs = all.disposals.find((d) => d.ids[0] === own.id)!;
        fc.pre(all.disposals.every((d) => !d.missingUnits));
        expect([without.pool.units, without.pool.costMinor]).toEqual([all.pool.units, all.pool.costMinor]);
        expect(without.disposals.map((d) => [d.date, d.gainMinor])).toEqual(all.disposals.filter((d) => d !== theirs).map((d) => [d.date, d.gainMinor]));
        expect(without.stated).toEqual([{ id: own.id, date: own.date, units: own.units, costMinor: theirs.costMinor, missingUnits: 0n }]);
      }),
      { numRuns: 400 },
    );
  });

  it('a gain with nothing said against it is the same whatever ratio an unknown split was at', () => {
    const DAYS = 90;
    const row = fc.record({ day: fc.integer({ min: 0, max: DAYS }), units: fc.integer({ min: 1, max: 1_000 }), pence: fc.integer({ min: 1, max: 5_000_000 }), kind: fc.constantFrom('buy', 'buy', 'sell', 'sell', 'give') });
    const whole = fc.record({ day: fc.integer({ min: 1, max: DAYS }), units: fc.integer({ min: 1, max: 2_000 }), pence: fc.integer({ min: 1, max: 5_000_000 }) });
    const problem: CgtProblem = { code: 'split-ratio', effect: 'unknown', text: 'No ratio.' };
    let certain = 0;
    fc.assert(
      fc.property(fc.array(row, { minLength: 3, maxLength: 14 }), fc.array(fc.integer({ min: 1, max: DAYS }), { minLength: 1, maxLength: 2 }), fc.array(whole, { maxLength: 2 }), (rows, on, wholes) => {
        const at = (day: number) => addDays(START, day);
        const h: CgtHistory = {
          purchases: [{ id: 'first', date: at(0), units: 5_000n * UNIT_SCALE, costMinor: 1_000_000 }, ...rows.flatMap((r, i) => (r.kind === 'buy' ? [{ id: `b${i}`, date: at(r.day), units: BigInt(r.units) * UNIT_SCALE, costMinor: r.pence }] : []))],
          sales: rows.flatMap((r, i) => (r.kind === 'buy' ? [] : [{ id: `s${i}`, date: at(r.day), units: BigInt(r.units) * UNIT_SCALE, grossMinor: r.pence, feesMinor: 0, ...(r.kind === 'give' ? { noGain: true as const } : {}) }])),
          openings: wholes.map((w) => ({ date: at(w.day), units: BigInt(w.units) * UNIT_SCALE, costMinor: w.pence, whole: true })),
        };
        const days = [...new Set(on)];
        const m = matchShares({ ...h, doubts: days.map((d) => ({ date: at(d), problem })) });
        const sure = [...m.disposals.filter((d) => d.gainMinor !== null && !d.problems.length).map((d) => ['gain', d.date, d.gainMinor]), ...m.transfers.filter((t) => t.costMinor !== null && !t.problems.length).map((t) => ['given', t.date, t.costMinor])];
        certain += sure.length;
        for (const [to, from] of [[1n, 10n], [10n, 1n], [1n, 1n], [3n, 2n]] as const) {
          const known = matchShares({ ...h, splits: days.map((d) => ({ date: at(d), to, from })) });
          const all = [...known.disposals.map((d) => ['gain', d.date, d.gainMinor]), ...known.transfers.map((t) => ['given', t.date, t.costMinor])];
          for (const x of sure) expect(all).toContainEqual(x);
        }
      }),
      { numRuns: 3_000 },
    );
    // Not by saying it of everything.
    expect(certain).toBeGreaterThan(3_000);
  });

  it('the order of the rows, and a day’s rows added up or apart, change nothing', () => {
    fc.assert(
      fc.property(histories, (h) => {
        const said = (m: CgtMatching) => [m.disposals.map((d) => [d.date, d.units, d.costMinor, d.gainMinor, d.missingUnits]), m.pool.units, m.pool.costMinor];
        const daily = <T extends { date: string; units: bigint }>(rows: T[], add: (a: T, b: T) => T) => [...rows.reduce((by, r) => by.set(r.date, by.has(r.date) ? add(by.get(r.date)!, r) : r), new Map<string, T>()).values()];
        expect(said(matchShares({ purchases: [...h.purchases].reverse(), sales: [...h.sales].reverse() }))).toEqual(said(matchShares(h)));
        expect(said(matchShares({ purchases: daily(h.purchases, (a, b) => ({ ...a, units: a.units + b.units, costMinor: a.costMinor! + b.costMinor! })), sales: daily(h.sales, (a, b) => ({ ...a, units: a.units + b.units, grossMinor: a.grossMinor! + b.grossMinor!, feesMinor: a.feesMinor + b.feesMinor })) }))).toEqual(said(matchShares(h)));
      }),
      { numRuns: 200 },
    );
  });

  it('a split told of in the units of either side gives the same gains', () => {
    fc.assert(
      fc.property(histories, fc.integer({ min: 1, max: 120 }), fc.integer({ min: 2, max: 20 }), (h, on, k) => {
        const date = addDays(START, on);
        const after = <T extends { date: string; units: bigint }>(r: T) => (r.date >= date ? { ...r, units: r.units * BigInt(k) } : r);
        const [one, two] = [matchShares(h), matchShares({ purchases: h.purchases.map(after), sales: h.sales.map(after), splits: [{ date, to: BigInt(k), from: 1n }] })];
        expect(two.disposals.map((d) => [d.date, d.gainMinor])).toEqual(one.disposals.map((d) => [d.date, d.gainMinor]));
        expect(two.pool.costMinor).toBe(one.pool.costMinor);
      }),
      { numRuns: 200 },
    );
  });
});

// ─── The tax ─────────────────────────────────────────────────────────────────────────────────────

const [Y23, Y24, Y25] = [taxYear(2023), taxYear(2024), taxYear(2025)];
const tax = (ty: typeof Y24, list: [string, number][], rest: { losses?: number; past?: number; band?: number } = {}) => cgtYearTax({ ty, gains: list.map(([date, g]) => ({ date, minor: g * 100 })), lossesMinor: (rest.losses ?? 0) * 100, broughtForwardMinor: (rest.past ?? 0) * 100, basicBandLeftMinor: (rest.band ?? 0) * 100 });

describe('rates', () => {
  it('each year’s, by the day of the sale: two in 2024/25', () => {
    expect(cgtRules(Y23)).toMatchObject({ annualExemptAmount: 6_000, reportingProceeds: 50_000, badrRate: 0.1, periods: [{ from: '2023-04-06', to: '2024-04-05', lower: 0.1, higher: 0.2 }] });
    expect(cgtRules(Y24)).toMatchObject({
      annualExemptAmount: 3_000,
      badrRate: 0.1,
      periods: [
        { from: '2024-04-06', to: '2024-10-29', lower: 0.1, higher: 0.2 },
        { from: '2024-10-30', to: '2025-04-05', lower: 0.18, higher: 0.24 },
      ],
    });
    for (const y of [2025, 2026, 2027]) expect(cgtRules(taxYear(y))).toMatchObject({ annualExemptAmount: 3_000, periods: [{ lower: 0.18, higher: 0.24 }] });
    expect([2025, 2026, 2027].map((y) => cgtRules(taxYear(y)).badrRate)).toEqual([0.14, 0.18, 0.18]);
    // Not modelled before the first.
    expect(cgtRules(taxYear(2015)).periods).toEqual([]);
  });

  it('are those of uk.ts in every year it has one pair for', () => {
    for (let y = 2016; y <= 2030; y++) {
      const { cgtRates } = taxYearParams(y);
      const { periods } = cgtRules(taxYear(y));
      expect(periods.map((p) => ({ lower: p.lower, higher: p.higher })), String(y)).toEqual(cgtRates ? [cgtRates] : [CGT_RATES[0], CGT_RATES[1]].map((r) => ({ lower: r!.lower, higher: r!.higher })));
    }
  });
});

describe('a year’s tax', () => {
  it('GOV.UK’s example: £12,600 of gains with the band to spare', () => {
    expect(tax(Y25, [['2025-07-01', 12_600]], { band: 17_700 })).toMatchObject({ exemptUsedMinor: 300_000, taxableMinor: 960_000, taxMinor: 172_800, adjustmentMinor: null });
  });

  it('2024/25: the exempt amount and losses go against gains taxed at 24% first', () => {
    const r = tax(Y24, [['2024-10-29', 10_000], ['2024-10-30', 10_000]], { losses: 4_000 });
    // £7,000 off the later £10,000: £10,000 at 20% and £3,000 at 24%.
    expect(r.periods.map((p) => [p.gainsMinor, p.deductedMinor, p.taxableMinor, p.taxMinor])).toEqual([[1_000_000, 0, 1_000_000, 200_000], [1_000_000, 700_000, 300_000, 72_000]]);
    // HMRC's calculation takes all £13,000 at 20%: box 51 has the rest.
    expect([r.taxMinor, r.adjustmentMinor]).toEqual([272_000, 12_000]);
  });

  it('2024/25: the basic rate band goes to the gains before 30 October, where it saves 10 points', () => {
    const r = tax(Y24, [['2024-06-01', 5_000], ['2024-12-01', 11_000]], { band: 7_000 });
    expect(r.periods.map((p) => [p.atLowerMinor, p.atHigherMinor])).toEqual([[500_000, 0], [200_000, 600_000]]);
    expect(r.taxMinor).toBe(50_000 + 36_000 + 144_000);
  });

  it('the split leaves the least tax there is', () => {
    const pound = fc.integer({ min: 0, max: 60 });
    fc.assert(
      fc.property(pound, pound, pound, pound, (g1, g2, l, b) => {
        // In thousands: every way of taking £3,000 and the losses off, and of giving the band out.
        const off = Math.min(g1 + g2, l + 3);
        let least = Infinity;
        for (let a2 = Math.max(0, off - g1); a2 <= Math.min(off, g2); a2++) {
          const [t1, t2] = [g1 - (off - a2), g2 - a2];
          for (let b1 = 0; b1 <= Math.min(b, t1); b1++) {
            const b2 = Math.min(b - b1, t2);
            least = Math.min(least, b1 * 10 + (t1 - b1) * 20 + b2 * 18 + (t2 - b2) * 24);
          }
        }
        expect(tax(Y24, [['2024-05-01', g1 * 1000], ['2025-01-01', g2 * 1000]], { losses: l * 1000, band: b * 1000 }).taxMinor).toBe(least * 1000);
      }),
      { numRuns: 300 },
    );
  });

  it('the year’s own losses come off whatever is left, and earlier ones never waste the exempt amount', () => {
    // £2,500 net is within £3,000: nothing of the £9,000 is used.
    expect(tax(Y25, [['2025-07-01', 5_000]], { losses: 2_500, past: 9_000 })).toMatchObject({ exemptUsedMinor: 250_000, broughtForwardUsedMinor: 0, taxableMinor: 0, taxMinor: 0 });
    expect(tax(Y25, [['2025-07-01', 10_000]], { past: 9_000 })).toMatchObject({ exemptUsedMinor: 300_000, broughtForwardUsedMinor: 700_000, taxableMinor: 0 });
    expect(tax(Y25, [['2025-07-01', 10_000]], { past: 2_000 })).toMatchObject({ broughtForwardUsedMinor: 200_000, taxableMinor: 500_000, taxMinor: 120_000 });
    expect(tax(Y25, [['2025-07-01', 1_000]], { losses: 4_000 })).toMatchObject({ netMinor: -300_000, exemptUsedMinor: 0, taxMinor: 0 });
    fc.assert(fc.property(fc.integer({ min: -1e7, max: 1e7 }), fc.integer({ min: 0, max: 1e7 }), (net, past) => {
      const used = lossesUsable(net, 300_000, past);
      expect(used === 0 || net - used >= 300_000).toBe(true);
      expect(used).toBeLessThanOrEqual(past);
    }));
  });
});

describe('losses from year to year', () => {
  const y = (startYear: number, net: number) => ({ startYear, netMinor: net * 100, exemptAmountMinor: 300_000 });
  it('are used down to the exempt amount, those you gave first, and the rest carried on', () => {
    const out = carryLosses([y(2024, -1_000), y(2025, 5_500), y(2026, 9_000)], [{ startYear: 2022, minor: 200_000 }]);
    expect(out.map((r) => [r.startYear, r.usedMinor, r.usedWorkedOutMinor, r.carriedForward.map((l) => [l.startYear, l.minor, l.basis])])).toEqual([
      [2022, 0, 0, [[2022, 200_000, 'stated']]],
      [2024, 0, 0, [[2022, 200_000, 'stated'], [2024, 100_000, 'worked-out']]],
      [2025, 250_000, 50_000, [[2024, 50_000, 'worked-out']]],
      [2026, 50_000, 50_000, []],
    ]);
  });

  it('a loss you gave stands for what the trades show of that year', () => {
    // What you say was left at a year's end is all of it, as told to HMRC: less than there was, or with a loss of its own.
    const left = (minor: number) => carryLosses([y(2023, -4_000), { ...y(2024, 50_000), leftMinor: minor }], [{ startYear: 2022, minor: 100_000 }]).at(-1)!;
    expect(left(0)).toMatchObject({ usedMinor: 500_000, carriedForward: [] });
    expect(left(150_000).carriedForward).toEqual([{ startYear: 2023, minor: 150_000, basis: 'stated' }]);
    expect(left(600_000).carriedForward).toEqual([{ startYear: 2022, minor: 100_000, basis: 'stated' }, { startYear: 2023, minor: 400_000, basis: 'stated' }, { startYear: 2024, minor: 100_000, basis: 'stated' }]);
    expect(carryLosses([y(2024, -1_000), y(2025, 0)], [{ startYear: 2024, minor: 80_000 }]).at(-1)!.carriedForward).toEqual([{ startYear: 2024, minor: 80_000, basis: 'stated' }]);
  });
});

describe('what is left of the exempt amount', () => {
  it('how much of a holding could be sold with its gain inside it', () => {
    const h = cgtHeadroom({ units: toUnits(100), costMinor: 500_000 }, 1_500_000, 300_000);
    expect(h).toMatchObject({ gainMinor: 1_000_000, units: toUnits(30), valueMinor: 450_000, realisedMinor: 300_000 });
    // All of it, when that covers the lot; none of it, with nothing left.
    expect(cgtHeadroom({ units: toUnits(100), costMinor: 500_000 }, 700_000, 300_000).units).toBe(toUnits(100));
    expect(cgtHeadroom({ units: toUnits(100), costMinor: 500_000 }, 700_000, 0).units).toBe(0n);
    expect(cgtHeadroom({ units: toUnits(100), costMinor: 500_000 }, 400_000, 0)).toMatchObject({ gainMinor: -100_000, units: toUnits(100), realisedMinor: -100_000 });
  });

  it('never a penny over it, and never short by more than a few', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: UNIT_SCALE, max: 10n ** 15n }), fc.integer({ min: 0, max: 10_000_000 }), fc.integer({ min: 1, max: 20_000_000 }), fc.integer({ min: 0, max: 2_000_000 }), (units, costMinor, valueMinor, left) => {
        const h = cgtHeadroom({ units, costMinor }, valueMinor, left);
        expect(h.realisedMinor).toBeLessThanOrEqual(left);
        expect(h.units >= 0n && h.units <= units).toBe(true);
        expect(h.realisedMinor).toBe(partOf(valueMinor, h.units, units) - partOf(costMinor, h.units, units));
        if (h.gainMinor > left) expect(h.realisedMinor).toBeGreaterThanOrEqual(left - 4);
      }),
      { numRuns: 500 },
    );
  });
});
