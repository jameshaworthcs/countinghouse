// The Planning Lab's engines (src/shared/planning-lab, docs/FORMULAS.md §23), where they start
// (src/server/analytics/planning.ts) and the mortgage a projection pays down. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { BalanceEngine } from '../src/server/analytics/balances';
import { debtPayment, debtRate } from '../src/server/analytics/debts';
import { lognormalBand, momentPath, muSdFromRange, paysDown, simulate, type SimInput } from '../src/server/analytics/model';
import { makeResolver } from '../src/server/analytics/params';
import { pensionTaperIncome } from '../src/server/analytics/allowances';
import { projections } from '../src/server/analytics/projections';
import { loadConfig } from '../src/server/config';
import { balanceId, termsId, transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { ASSUMPTION_DEFS } from '../src/shared/assumptions';
import { addDays, addMonths, addYears, endOfMonth, today } from '../src/shared/dates';
import { medianGrowth } from '../src/shared/growth';
import { toMinor } from '../src/shared/money';
import { employeeNi } from '../src/shared/paye';
import {
  childBenefitFor,
  comparePlans,
  compareTaxYears,
  decodeScenario,
  DRAW_ORDERS,
  drawdownAges,
  drawdownPath,
  drawdownRange,
  emptyTaxInputs,
  encodeScenario,
  escapeThreshold,
  levelPayment,
  MAX_AMOUNT,
  MAX_MONTHS,
  lisaOutcomes,
  overpayOrInvest,
  payoff,
  pensionOpen,
  PLANNING_TABS,
  PLANNING_TAX_YEARS,
  LISA_YEARS_AHEAD,
  rateSweep,
  rateZones,
  runway,
  TAX_FREE_STYLES,
  taxOutcome,
  totalOf,
  yearCaveats,
  zoneAt,
  type Debt,
  type DebtInputs,
  type DrawdownInputs,
  type LisaInputs,
  type PlanningDefaults,
  type PlanningInputs,
  type TaxInputs,
} from '../src/shared/planning';
import type { Account } from '../src/shared/schema';
import { computeTax } from '../src/shared/taxcalc';
import { grossUpReliefAtSource, lisaWithdrawalChargeOn, taxYear, taxYearParams } from '../src/shared/uk';

const ON = '2026-12-23';
const tax = (x: Partial<TaxInputs> = {}): TaxInputs => ({ ...emptyTaxInputs(2026), ...x });
const pounds = (max: number) => fc.integer({ min: 0, max: max * 100 }).map((p) => p / 100);

// ─── C1: tax and taper ───────────────────────────────────────────────────────────────────────────

const anyTax: fc.Arbitrary<TaxInputs> = fc.record({
  taxYear: fc.constantFrom(...PLANNING_TAX_YEARS),
  scottish: fc.boolean(),
  pay: pounds(250_000),
  interest: pounds(20_000),
  ukDividends: pounds(30_000),
  foreignDividends: pounds(5_000),
  foreignTax: pounds(500),
  foreignTaxCredit: fc.option(pounds(500)),
  property: pounds(30_000),
  selfEmployment: pounds(40_000),
  pensionIncome: pounds(20_000),
  other: pounds(20_000),
  pension: pounds(80_000),
  pensionMethod: fc.constantFrom('salary-sacrifice' as const, 'net-pay' as const, 'relief-at-source' as const),
  employerPension: pounds(40_000),
  giftAid: pounds(2_000),
  studentLoan: fc.constantFrom('none' as const, 'plan1' as const, 'plan2' as const, 'plan4' as const, 'plan5' as const),
  postgraduateLoan: fc.boolean(),
  children: fc.integer({ min: 0, max: 4 }),
  carryForward: fc.array(pounds(60_000), { minLength: 3, maxLength: 3 }),
  flexiblyAccessed: fc.boolean(),
});

describe('tax: one year’s outcome', () => {
  it('is the Self Assessment liability of the same income, split by kind to the penny', () => {
    fc.assert(
      fc.property(anyTax, (i) => {
        const o = taxOutcome(i);
        const own = i.pensionMethod === 'relief-at-source' ? i.pension : Math.min(i.pension, i.pay);
        const beforeTax = i.pensionMethod === 'relief-at-source' ? 0 : own;
        const credited = Math.min(i.foreignTaxCredit ?? i.foreignTax, i.foreignTax, i.foreignDividends);
        const direct = computeTax({
          ty: taxYear(i.taxYear),
          scottish: i.scottish,
          nonSavings: { employment: (toMinor(i.pay) - toMinor(beforeTax)) / 100, selfEmployment: i.selfEmployment, property: i.property, pensions: i.pensionIncome, other: i.other },
          savings: i.interest,
          dividends: (toMinor(i.ukDividends) + toMinor(i.foreignDividends)) / 100,
          ...(credited > 0 ? { foreignDividends: [{ label: 'x', amount: i.foreignDividends, taxTaken: credited }] } : {}),
          bandExtension: { reliefAtSource: i.pensionMethod === 'relief-at-source' ? i.pension : 0, giftAid: i.giftAid ? grossUpReliefAtSource(i.giftAid, taxYear(i.taxYear)) : 0 },
          childBenefit: o.childBenefit,
        });
        expect(o.incomeTax).toBe(direct.incomeTaxDue);
        expect(o.hicbc).toBe(direct.hicbc);
        // Beside a job's Class 1 it can be less (tests/planning-class4.test.ts), never more.
        if (o.employeeNi) expect(o.class4).toBeLessThanOrEqual(direct.class4);
        else expect(o.class4).toBe(direct.class4);
        const kinds = [o.tax.pay, o.tax.property, o.tax.savings, o.tax.dividends, o.adjustments];
        expect(kinds.reduce((s, v) => s + toMinor(v), 0)).toBe(toMinor(o.incomeTax));
        for (const v of kinds.slice(0, 4)) expect(v).toBeGreaterThanOrEqual(0);
        // Everything taken adds up, and what is kept is take-home and the pension.
        expect([o.incomeTax, o.employeeNi, o.class4, o.studentLoan, o.hicbc, o.pension.charge].reduce((s, v) => s + toMinor(v), 0)).toBe(toMinor(o.deductions));
        expect(toMinor(o.takeHome) + toMinor(o.pension.paidIn)).toBe(toMinor(o.retained));
      }),
      { numRuns: 300 },
    );
  });

  it('works a plain salary out by hand', () => {
    const o = taxOutcome(tax({ pay: 60_000 }));
    // £37,700 at 20% and £9,730 at 40%; NI at 8% to the monthly limit and 2% over it.
    expect(o.incomeTax).toBe(7_540 + 3_892);
    expect(o.employeeNi).toBe(employeeNi(5_000, '2026-04-06')! * 12);
    expect(o.takeHome).toBeCloseTo(60_000 - 11_432 - o.employeeNi, 2);
  });

  it('saves National Insurance by salary sacrifice, not by net pay, and relief at source costs its net', () => {
    const none = taxOutcome(tax({ pay: 40_000 }));
    const by = (pensionMethod: TaxInputs['pensionMethod']) => taxOutcome(tax({ pay: 40_000, pension: 4_000, pensionMethod }));
    const cost = (o: ReturnType<typeof by>) => none.takeHome - o.takeHome;
    expect(cost(by('salary-sacrifice'))).toBeCloseTo(4_000 * (1 - 0.28), 0);
    expect(cost(by('net-pay'))).toBeCloseTo(4_000 * 0.8, 2);
    expect(cost(by('relief-at-source'))).toBeCloseTo(4_000 * 0.8, 2);
    expect(by('net-pay').employeeNi).toBe(none.employeeNi);
    // More than the pay cannot be sacrificed.
    const over = taxOutcome(tax({ pay: 10_000, pension: 12_000 }));
    expect(over.pensionLimited).toBe(true);
    expect(over.pension.paidIn).toBe(10_000);
    expect(over.takeHome).toBe(0);
  });

  it('takes a student loan on pay after a sacrifice only: no other contribution lowers what payroll takes', () => {
    const p = taxYearParams(2026).studentLoan!;
    const loan = (x: Partial<TaxInputs>) => taxOutcome(tax({ pay: 45_000, pension: 5_000, studentLoan: 'plan2', ...x })).studentLoan;
    const on = (income: number) => Math.floor((income - p.plan2) * p.rate + 1e-9);
    expect(loan({ pensionMethod: 'salary-sacrifice' })).toBe(on(40_000));
    expect(loan({ pensionMethod: 'net-pay' })).toBe(on(45_000));
    expect(loan({ pensionMethod: 'relief-at-source' })).toBe(on(45_000));
    expect(on(45_000)).toBe(1_405);
    // A return takes contributions with relief off the income it counts, but gives back nothing payroll took.
    expect(loan({ pensionMethod: 'relief-at-source', selfEmployment: 10_000 })).toBe(on(50_000));
    expect(loan({ pensionMethod: 'relief-at-source', selfEmployment: 3_000 })).toBe(on(45_000));
    // Other income counts in full once it is over the limit.
    expect(loan({ pension: 0, interest: p.unearnedIncomeLimit })).toBe(on(45_000));
    expect(loan({ pension: 0, interest: p.unearnedIncomeLimit + 1 })).toBe(on(47_001));
  });

  it('counts a pension received as earned to a student loan, and other income as unearned', () => {
    const loan = (x: Partial<TaxInputs>) => taxOutcome(tax({ studentLoan: 'plan1', ...x })).studentLoan;
    // All of it over £26,900, whatever its size: 9% of £5,000.
    expect(loan({ pay: 30_000, pensionIncome: 1_900 })).toBe(450);
    // It does not take £500 of interest over the £2,000 limit: 9% of £3,100, not of £3,600.
    expect(loan({ pensionIncome: 30_000, interest: 500 })).toBe(279);
    expect(loan({ pensionIncome: 30_000, interest: 2_001 })).toBe(459);
    // Other income still counts only over the limit, together with the interest.
    expect(loan({ pay: 30_000, other: 1_900 })).toBe(279);
    expect(loan({ pay: 30_000, other: 1_900, interest: 101 })).toBe(459);
    // To income tax and National Insurance the two are one.
    const [a, b] = [taxOutcome(tax({ pay: 30_000, pensionIncome: 9_000 })), taxOutcome(tax({ pay: 30_000, other: 9_000 }))];
    expect([a.incomeTax, a.employeeNi, a.takeHome]).toEqual([b.incomeTax, b.employeeNi, b.takeHome]);
  });

  it('counts Child Benefit for the weeks whose Monday is in the year, and takes it back between the thresholds', () => {
    // 6 April 2026 and 5 April 2027 are both Mondays: 53 weeks.
    expect(childBenefitFor(taxYear(2026), 2)).toBe(Math.round((27.05 + 17.9) * 53 * 100) / 100);
    expect(childBenefitFor(taxYear(2025), 1)).toBe(Math.round(26.05 * 52 * 100) / 100);
    expect(childBenefitFor(taxYear(2026), 0)).toBe(0);
    const { hicbc } = taxYearParams(2026);
    expect(taxOutcome(tax({ pay: hicbc.threshold, children: 2 })).hicbc).toBe(0);
    const half = taxOutcome(tax({ pay: (hicbc.threshold + hicbc.fullAt) / 2, children: 2 }));
    expect(half.hicbc).toBe(Math.floor(Math.floor(half.childBenefit) / 2));
    const all = taxOutcome(tax({ pay: hicbc.fullAt, children: 2 }));
    expect(all.hicbc).toBe(Math.floor(all.childBenefit));
  });
});

describe('tax: the pension allowance', () => {
  it('carries unused allowance forward, the earliest first, and charges what nothing covers', () => {
    const o = taxOutcome(tax({ pay: 150_000, employerPension: 85_000, carryForward: [10_000, 5_000, 0] }));
    expect(o.pension).toMatchObject({ paidIn: 85_000, allowance: 60_000, carriedIn: 15_000, carriedUsed: 15_000, remaining: 0, excess: 10_000 });
    // All of it above the additional rate threshold already.
    expect(o.pension.charge).toBe(4_500);
    const under = taxOutcome(tax({ pay: 50_000, employerPension: 20_000, carryForward: [10_000, 5_000, 0] }));
    expect(under.pension).toMatchObject({ remaining: 55_000, excess: 0, charge: 0 });
  });

  it('tapers it by the same incomes as the app’s own allowance page', () => {
    const p = taxYearParams(2026);
    for (const pensionMethod of ['salary-sacrifice', 'net-pay'] as const) {
      const o = taxOutcome(tax({ pay: 290_000, pension: 20_000, pensionMethod, employerPension: 10_000 }));
      const store = { account: () => ({ pension: { method: pensionMethod === 'salary-sacrifice' ? 'salary_sacrifice' : 'net_pay' } }) } as unknown as Parameters<typeof pensionTaperIncome>[0];
      const scheme = { key: 'a', accountId: 'a', label: 'a', personal: 2_000_000, personalGross: 2_000_000, employer: 1_000_000, relief: 0, reliefAtSource: false, source: 'transactions' as const, transactionIds: [], figureIds: [] };
      const app = pensionTaperIncome(store, { total: 270_000, earnings: 270_000 }, { schemes: [scheme], employer: 1_000_000 });
      expect([o.pension.thresholdIncome, o.pension.adjustedIncome]).toEqual([app.threshold, app.adjusted]);
      expect(o.pension.allowance).toBe(p.pensionAnnualAllowance - Math.floor((300_000 - p.pensionTaperAdjustedIncome) / 2));
      expect(o.pension.tapered).toBe(true);
    }
  });

  it('is the money purchase allowance, with nothing carried forward, after flexible access', () => {
    const o = taxOutcome(tax({ pay: 50_000, pension: 15_000, carryForward: [60_000, 60_000, 60_000], flexiblyAccessed: true }));
    expect(o.pension).toMatchObject({ allowance: taxYearParams(2026).moneyPurchaseAnnualAllowance, carriedIn: 0, excess: 5_000 });
  });
});

describe('tax: marginal rates', () => {
  const p = taxYearParams(2026);
  const gone = p.personalAllowanceTaperThreshold + 2 * p.personalAllowance;

  it('finds the allowance taper at its thresholds: 60% of income tax, 67.5% in Scotland, and 2% National Insurance', () => {
    const uk = zoneAt(rateZones(tax({ pay: 110_000 }), 'pay', 200_000), 110_000)!;
    expect([uk.from, uk.to, uk.taper]).toEqual([p.personalAllowanceTaperThreshold, gone, true]);
    expect(uk.parts.incomeTax).toBeCloseTo(p.incomeTaxRates.higher * 1.5, 4);
    expect(uk.rate).toBeCloseTo(0.62, 4);
    const scot = zoneAt(rateZones(tax({ pay: 110_000, scottish: true }), 'pay', 200_000), 110_000)!;
    expect([scot.from, scot.to]).toEqual([p.personalAllowanceTaperThreshold, gone]);
    expect(scot.parts.incomeTax).toBeCloseTo(0.675, 4);
  });

  it('gives a plain salary the rates and thresholds of the tables', () => {
    const zones = rateZones(tax(), 'pay', 200_000).filter((z) => z.to - z.from > 100);
    expect(zones.map((z) => Number(z.rate.toFixed(3)))).toEqual([0, 0.28, 0.42, 0.62, 0.47]);
    expect(zones.map((z) => z.from)).toEqual([0, 12 * p.employeeNi!.primaryThresholdMonthly, p.personalAllowance + p.basicRateLimit, p.personalAllowanceTaperThreshold, gone]);
  });

  it('adds the Child Benefit charge and the student loan where they apply', () => {
    const zones = rateZones(tax({ children: 1, studentLoan: 'plan2' }), 'pay', 120_000);
    const z = zoneAt(zones, 70_000)!;
    expect([z.from, z.to]).toEqual([p.hicbc.threshold, p.hicbc.fullAt]);
    expect(z.parts.studentLoan).toBeCloseTo(0.09, 4);
    expect(z.parts.hicbc).toBeCloseTo(childBenefitFor(taxYear(2026), 1) / (p.hicbc.fullAt - p.hicbc.threshold), 4);
  });

  it('covers the axis without a gap, and its rates add back up to what is taken', () => {
    fc.assert(
      fc.property(anyTax, fc.constantFrom('pay' as const, 'pension' as const), (i, axis) => {
        const { zones, steps } = rateSweep(i, axis, 150_000);
        expect(zones[0]!.from).toBe(0);
        expect(zones.at(-1)!.to).toBe(150_000);
        zones.slice(1).forEach((z, n) => expect(z.from).toBe(zones[n]!.to));
        const [a, b] = [0, 150_000].map((x) => taxOutcome(axis === 'pay' ? { ...i, pay: x } : { ...i, pension: x }));
        const lost = zones.reduce((s, z) => s + z.rate * (z.to - z.from), 0) + steps.reduce((s, x) => s + x.amount, 0);
        const saved = axis === 'pay' ? 0 : toMinor(b!.reliefAdded) / 100 - a!.reliefAdded;
        // The Child Benefit charge moves a whole percent of the benefit at a time, and the student loan by the
        // pound: the rates are of the line through those steps, so an end part-way up one is within it.
        expect(Math.abs(lost - (axis === 'pay' ? 1 : -1) * (b!.deductions - a!.deductions) - saved)).toBeLessThan(a!.childBenefit * 0.01 + 5);
      }),
      { numRuns: 25 },
    );
  });

  it('keeps the whole percents of the Child Benefit charge out of a foreign tax credit held to the UK tax', () => {
    // Withheld at over 40%, the credit is the UK tax on the dividends, and the charge they add is part of that tax.
    const held = tax({ taxYear: 2025, ukDividends: 6_318.28, foreignDividends: 250.5, foreignTax: 108.05, children: 1 });
    const added = (i: TaxInputs, upTo: number) => {
      const { zones, steps } = rateSweep(i, 'pay', upTo);
      expect(zones[0]!.from).toBe(0);
      expect(zones.at(-1)!.to).toBe(upTo);
      zones.slice(1).forEach((z, n) => expect(z.from).toBe(zones[n]!.to));
      return { steps, lost: zones.reduce((s, z) => s + z.rate * (z.to - z.from), 0) + steps.reduce((s, x) => s + x.amount, 0) };
    };
    for (const taxYear of PLANNING_TAX_YEARS) {
      for (const scottish of [false, true]) {
        for (const children of [1, 4]) {
          const i = { ...held, taxYear, scottish, children };
          const { hicbc, personalAllowanceTaperThreshold } = taxYearParams(taxYear);
          const other = i.ukDividends + i.foreignDividends;
          const within = taxOutcome(i).childBenefit * 0.01 + 5;
          // To each side of where the charge starts and ends, and of where the allowance starts to go.
          for (const income of [hicbc.threshold, hicbc.fullAt, personalAllowanceTaperThreshold]) {
            for (const by of [-300, 0, 300]) {
              const upTo = Math.round(income - other) + by;
              const { steps, lost } = added(i, upTo);
              expect(steps, `£${upTo} of pay in ${taxYear}`).toEqual([]);
              expect(Math.abs(lost - (taxOutcome({ ...i, pay: upTo }).deductions - taxOutcome({ ...i, pay: 0 }).deductions))).toBeLessThan(within);
            }
          }
        }
      }
    }
    // The same income, over the whole axis: one rate where the charge applies, whichever way the money goes.
    const span = taxYearParams(2025).hicbc;
    const charge = childBenefitFor(taxYear(2025), 1) / (span.fullAt - span.threshold);
    const whole = rateSweep(held, 'pay', 150_000);
    expect(whole.steps).toEqual([]);
    expect(zoneAt(whole.zones, 65_000)!.parts.hicbc).toBeCloseTo(charge, 4);
    const paidIn = rateSweep({ ...held, pay: 90_000 }, 'pension', 40_000);
    expect(paidIn.steps).toEqual([]);
    expect(zoneAt(paidIn.zones, 25_000)!.parts.hicbc).toBeCloseTo(charge, 4);
    // What is due still has the charge in whole pounds.
    const due = taxOutcome({ ...held, pay: 60_123 });
    expect(due.hicbc).toBeGreaterThan(0);
    expect(due.hicbc % 1).toBe(0);
  });

  it('counts the basic-rate relief added at source in what a contribution saves', () => {
    for (const [pay, saved] of [[40_000, 0.2], [70_000, 0.4], [110_000, 0.6], [150_000, 0.45]] as const) {
      const i = tax({ pay, pension: 2_000, pensionMethod: 'relief-at-source' });
      const z = zoneAt(rateZones(i, 'pension', 30_000), 2_000)!;
      expect(z.rate).toBeCloseTo(saved, 4);
      expect(z.parts.relief).toBeCloseTo(0.2, 4);
      // The next £100 to reach the pension takes that much less out of what you keep.
      const cost = taxOutcome(i).takeHome - taxOutcome({ ...i, pension: 2_100 }).takeHome;
      expect(1 - cost / 100).toBeCloseTo(saved, 4);
    }
    // Past your earnings no relief is added, and a net-pay contribution never has any.
    expect(zoneAt(rateZones(tax({ pay: 20_000, pensionMethod: 'relief-at-source' }), 'pension', 60_000), 30_000)!.rate).toBeCloseTo(0, 4);
    expect(zoneAt(rateZones(tax({ pay: 70_000, pensionMethod: 'net-pay' }), 'pension', 30_000), 2_000)!.parts.relief).toBe(0);
  });

  it('keeps what a savings allowance costs at its threshold out of the rates either side', () => {
    // £1,973.90 of interest: £500 more of it is taxed at 20% at the higher rate threshold, and £500 at 40% at the additional.
    const { zones, steps } = rateSweep(tax({ pay: 115_000, interest: 1_973.9, pension: 5_000, pensionMethod: 'relief-at-source', employerPension: 21_600 }), 'pay', 200_000);
    expect(steps.map((s) => [s.part, s.amount])).toEqual([['incomeTax', 100], ['incomeTax', 200]]);
    expect(Math.max(...zones.map((z) => z.rate))).toBeCloseTo(0.62, 4);
    const crowded = rateSweep(tax({ pay: 113_400, property: 6_400, interest: 1_870, children: 2, studentLoan: 'plan2', pension: 5_000 }), 'pay', 200_000);
    expect(crowded.steps.map((s) => s.amount)).toEqual([100, 200]);
    expect(Math.max(...crowded.zones.map((z) => z.rate))).toBeCloseTo(0.71, 4);
    // With no interest nothing comes all at once.
    expect(rateSweep(tax({ children: 2, studentLoan: 'plan2', ukDividends: 4_000 }), 'pay', 200_000).steps).toEqual([]);
  });

  it('keeps a savings allowance’s cost out of the rates wherever the axis ends, to each side of both its thresholds', () => {
    for (const taxYear of PLANNING_TAX_YEARS) {
      const t = taxYearParams(taxYear);
      // Taxable income over each limit: £500 more of the interest is taxed, at the rate it is in below the limit.
      const falls = [
        { income: t.personalAllowance + t.basicRateLimit, cost: 500 * t.savingsTaxRates.basic },
        { income: t.additionalRateThreshold, cost: 500 * t.savingsTaxRates.higher },
      ];
      for (const scottish of [false, true]) {
        for (const ukDividends of [0, 5_000]) {
          const i = tax({ taxYear, scottish, interest: 1_500, ukDividends });
          const none = taxOutcome({ ...i, pay: 0 }).deductions;
          for (const [n, { income }] of falls.entries()) {
            const limit = income - i.interest - ukDividends;
            for (const by of [-12, -1, 0, 1, 2, 7, 12, 13]) {
              const upTo = limit + by;
              const { zones, steps } = rateSweep(i, 'pay', upTo);
              const where = `£${upTo} of pay in ${taxYear}${scottish ? ', Scottish' : ''}`;
              const passed = falls.slice(0, by > 0 ? n + 1 : n);
              expect(steps.map((s) => [s.at, s.amount]), where).toEqual(passed.map((f) => [f.income - i.interest - ukDividends + 1, Math.round(f.cost)]));
              expect(Math.max(...zones.map((z) => z.rate)), where).toBeLessThan(1);
              const lost = zones.reduce((s, z) => s + z.rate * (z.to - z.from), 0) + steps.reduce((s, x) => s + x.amount, 0);
              expect(Math.abs(lost - (taxOutcome({ ...i, pay: upTo }).deductions - none)), where).toBeLessThan(1);
            }
          }
        }
      }
    }
    // £118,640 of pay, £1,500 of interest and £5,000 of dividends are £125,140: the last pound with an allowance.
    const last = rateSweep(tax({ interest: 1_500, ukDividends: 5_000 }), 'pay', 118_640);
    expect(last.steps).toEqual([{ at: 43_771, amount: 100, part: 'incomeTax' }]);
    expect(last.zones.at(-1)).toMatchObject({ to: 118_640, taper: true });
    expect(last.zones.at(-1)!.rate).toBeCloseTo(0.62, 3);
  });

  it('keeps it out of the rates with another threshold beside it', () => {
    // Scotland’s higher rate starts within £12 of the fall, so no line runs between the two.
    const i = tax({ scottish: true, interest: 6_588.2, property: 1_226.92, pension: 7_151.31 });
    const { zones, steps } = rateSweep(i, 'pay', 100_000);
    expect(steps.map((s) => [s.part, s.amount])).toEqual([['incomeTax', 100]]);
    expect(Math.max(...zones.map((z) => z.rate))).toBeLessThan(1);
  });

  it.each([
    // The higher rate starts 28 pounds on, and by then has made up for the £7: the lines to each side meet at the fall.
    { where: 'made up for by the threshold after it', other: { taxYear: 2027 as const, interest: 527.25, ukDividends: 6_109.75 }, fall: 43_634, once: 7 },
    // The £12 with the fall and the £12 with the higher rate’s start take the same.
    { where: 'in line with the threshold after it', other: { taxYear: 2026 as const, interest: 520.22, ukDividends: 6_094.65 }, fall: 43_656, once: 4.47 },
    // Both are in one £12, and the lines to each side cross in it.
    { where: 'in one step with the threshold after it', other: { taxYear: 2027 as const, interest: 512.42, ukDividends: 6_094.38 }, fall: 43_664, once: 3.59 },
  ])('keeps a small one out of the rates when it is $where', ({ other, fall, once }) => {
    const i = tax({ scottish: true, ...other });
    const taken = (pay: number) => taxOutcome({ ...i, pay }).deductions;
    const { zones, steps } = rateSweep(i, 'pay', 63_633);
    expect(taxOutcome({ ...i, pay: fall }).incomeTax - taxOutcome({ ...i, pay: fall - 1 }).incomeTax).toBeCloseTo(once, 2);
    expect(steps.map((s) => [s.at, s.part])).toEqual([[fall, 'incomeTax']]);
    // The rates and the amount add up to what is taken, at every pound around it.
    for (let pay = fall - 45; pay <= fall + 45; pay++) {
      const lost = zones.reduce((s, z) => s + z.rate * Math.max(0, Math.min(pay, z.to) - z.from), 0) + steps.reduce((s, x) => s + (x.at <= pay ? x.amount : 0), 0);
      expect(Math.abs(lost - (taken(pay) - taken(0))), `£${pay} of pay`).toBeLessThan(1.5);
    }
  });

  it('gives each stretch the rate that is really taken in it, whatever other income there is', () => {
    const other = fc.record({ interest: pounds(9_000), ukDividends: pounds(9_000), property: pounds(9_000), scottish: fc.boolean(), taxYear: fc.constantFrom(...PLANNING_TAX_YEARS), pension: pounds(9_000), pensionMethod: fc.constantFrom('salary-sacrifice' as const, 'net-pay' as const, 'relief-at-source' as const) });
    fc.assert(
      fc.property(other, (x) => {
        const i = tax(x);
        const taken = (pay: number) => taxOutcome({ ...i, pay }).deductions;
        for (const z of rateZones(i, 'pay', 160_000)) {
          if (z.to - z.from < 240) continue;
          const middle = Math.round((z.from + z.to) / 2);
          for (const at of [z.from + 110, middle, z.to - 110]) expect(Math.abs((taken(at + 100) - taken(at - 100)) / 200 - z.rate), `£${at} of £${z.from} to £${z.to}`).toBeLessThan(0.012);
        }
      }),
      { numRuns: 40 },
    );
  });

  it('gives a long stretch its own rate, not that of a few pounds at its start', () => {
    // The savings allowance goes at £52,260 of pay and interest starts to be taxed at 45% within the next pound.
    const { zones, steps } = rateSweep(tax({ taxYear: 2025, interest: 3_953.38, foreignDividends: 0.83, property: 13_289.6, selfEmployment: 39_425.3, other: 16_210.95, giftAid: 0.04 }), 'pay', 150_000);
    expect(zones.at(-1)!.parts.incomeTax).toBeCloseTo(0.45, 5);
    expect(steps).toEqual([{ at: 52_260, amount: 200, part: 'incomeTax' }]);
    // Two thresholds close together inside one sweep cell (2027/28 counterexample) cannot cancel out.
    const close = tax({ taxYear: 2027, interest: 7_259.21, ukDividends: 704.35, property: 6_526.14, pension: 4_539.69, pensionMethod: 'salary-sacrifice' });
    const taken = (pay: number) => taxOutcome({ ...close, pay }).deductions;
    for (const z of rateZones(close, 'pay', 60_000)) {
      if (z.to - z.from < 240) continue;
      for (const at of [z.from + 110, Math.round((z.from + z.to) / 2), z.to - 110]) expect(Math.abs((taken(at + 100) - taken(at - 100)) / 200 - z.rate)).toBeLessThan(0.012);
    }
  });

  it('takes no longer over a pay of millions than over a salary', () => {
    const time = (pay: number) => {
      const start = performance.now();
      rateSweep(tax({ pay, interest: 2_000 }), 'pay', pay + 10_000);
      return performance.now() - start;
    };
    const quickest = (pay: number) => Math.min(...Array.from({ length: 5 }, () => time(pay)));
    // An address may hold £100,000,000: a point every £1,000 of it would be a thousand times the work.
    expect(quickest(MAX_AMOUNT)).toBeLessThan(quickest(100_000) * 25);
    expect(rateSweep(tax({ pay: MAX_AMOUNT }), 'pay', MAX_AMOUNT).zones.length).toBeLessThan(12);
  });

  it('says what more into a pension brings income down to a threshold, and what it costs', () => {
    const e = escapeThreshold(tax({ pay: 115_000 }), 100_000)!;
    expect(e.contribution).toBe(15_000);
    expect(e.cost).toBeCloseTo(15_000 * (1 - 0.62), 0);
    expect(escapeThreshold(tax({ pay: 90_000 }), 100_000)).toBeNull();
    // Dividends alone cannot be sacrificed.
    expect(escapeThreshold(tax({ pay: 5_000, ukDividends: 120_000 }), 100_000)).toBeNull();
  });
});

describe('tax: 2026/27 against 2027/28', () => {
  it('changes interest and property by the tables’ rates, and leaves pay alone', () => {
    const i = tax({ pay: 40_000, property: 5_000, interest: 3_000 });
    const { from, to } = compareTaxYears(i, 2026, 2027);
    expect(to.tax.pay).toBe(from.tax.pay);
    const rise = taxYearParams(2027).savingsTaxRates.basic - taxYearParams(2026).savingsTaxRates.basic;
    expect(to.tax.property - from.tax.property).toBeCloseTo(5_000 * rise, 2);
    // £1,000 of the interest is inside the savings allowance in both.
    expect(to.tax.savings - from.tax.savings).toBeCloseTo(2_000 * rise, 2);
  });

  it('puts the allowance against pay first from 2027/28, where 2026/27 could put it where it saves most', () => {
    // Pay inside the allowance, with interest over it: nothing is left over for the interest once pay has it.
    const i = tax({ pay: 12_570, ukDividends: 20_000 });
    const { from, to } = compareTaxYears(i, 2026, 2027);
    expect(from.calc.allowanceUsed.nonSavings).toBeLessThanOrEqual(12_570);
    expect(to.calc.allowanceUsed.nonSavings).toBe(12_570);
    expect(to.incomeTax).toBeGreaterThanOrEqual(from.incomeTax);
  });

  it('keeps a Scottish taxpayer’s property income at the Scottish rates, and says the bands are not set', () => {
    const { from, to } = compareTaxYears(tax({ pay: 40_000, property: 5_000, scottish: true }), 2026, 2027);
    expect(to.tax.property).toBe(from.tax.property);
    expect(yearCaveats(tax({ taxYear: 2027, scottish: true })).join(' ')).toContain('Scottish income tax bands for 2027/28');
    expect(yearCaveats(tax({ scottish: true, children: 1, studentLoan: 'plan2' }))).toEqual([]);
  });
});

// ─── C2: drawdown ────────────────────────────────────────────────────────────────────────────────

const plan = (x: Partial<DrawdownInputs> = {}): DrawdownInputs => ({
  age: 50, retireAge: 55, toAge: 95, spending: 32_000,
  cash: 40_000, isa: 180_000, lisa: 15_000, gia: 60_000, giaCost: 35_000, pension: 420_000,
  payCash: 0, payIsa: 400, payLisa: 0, payGia: 0, payPension: 900,
  giaYield: 0.02, statePension: 12_547.6, schemePensions: [], otherPension: 0, otherPensionAge: 65, lumpSumTaken: 0,
  order: 'basic-band', taxFree: 'each-withdrawal', bands: 'inflation', scottish: false,
  expectedReturn: 0.055, returnUncertainty: 0, volatility: 0.12, fee: 0.004, cashRate: 0.03, inflation: 0.02, contributionGrowth: 0.03, statePensionGrowth: 0.03,
  ...x,
});
const ctx = { on: ON };

describe('drawdown: against the projection model, with nothing drawn', () => {
  const growing = plan({ age: 40, retireAge: 60, toAge: 60, spending: 0, cash: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, pension: 100_000, payIsa: 0, payPension: 500 });
  // The model takes a payment each month: the plan's, held level within each year of it.
  const contributions = Array.from({ length: 240 }, (_, t) => 500 * Math.pow(1.03, Math.floor(t / 12)));

  it('with no volatility, is momentPath’s mean every year to the penny', () => {
    const { m1 } = momentPath({ start: 100_000, contributions, mu: 0.055, sigma: 0, fee: 0.004 });
    const path = drawdownPath({ ...growing, volatility: 0 }, ctx);
    expect(path.years).toHaveLength(20);
    path.years.forEach((y, n) => expect(y.close.pension).toBeCloseTo(m1[(n + 1) * 12]!, 4));
  });

  it('with volatility, is momentPath’s median of a lump sum exactly, and close to it with payments', () => {
    const lump = momentPath({ start: 100_000, contributions: contributions.map(() => 0), mu: 0.055, sigma: 0.12, fee: 0.004 });
    drawdownPath({ ...growing, payPension: 0 }, ctx).years.forEach((y, n) => {
      const band = lognormalBand(lump.m1[(n + 1) * 12]!, lump.m2[(n + 1) * 12]!);
      expect(y.close.pension / band.p50).toBeCloseTo(1, 8);
    });
    const paid = momentPath({ start: 100_000, contributions, mu: 0.055, sigma: 0.12, fee: 0.004 });
    const end = drawdownPath(growing, ctx).years.at(-1)!.close.pension;
    expect(Math.abs(end / lognormalBand(paid.m1[240]!, paid.m2[240]!).p50 - 1)).toBeLessThan(0.02);
  });

  it('simulates the range momentPath works out, the uncertainty in the return included', () => {
    const range = { low: 0.035, high: 0.075 };
    const sd = muSdFromRange(range);
    const m = momentPath({ start: 100_000, contributions, mu: 0.055, sigma: 0.12, fee: 0.004, muSd: sd });
    const deflator = Math.pow(1.02, 20);
    const model = lognormalBand(m.m1[240]!, m.m2[240]!);
    const end = drawdownRange({ ...growing, returnUncertainty: sd }, ctx, { paths: 4_000 }).bands.at(-1)!;
    expect(Math.abs((end.p50 * deflator) / model.p50 - 1)).toBeLessThan(0.04);
    expect(Math.abs((end.p10 * deflator) / model.p10 - 1)).toBeLessThan(0.07);
    expect(Math.abs((end.p90 * deflator) / model.p90 - 1)).toBeLessThan(0.07);
  });

  it('follows the central path within a few pounds a year when nothing is uncertain', () => {
    const still = plan({ volatility: 0, returnUncertainty: 0 });
    const central = drawdownPath(still, ctx).years;
    drawdownRange(still, ctx, { paths: 3 }).bands.slice(1).forEach((b, t) => {
      const y = central[t]!;
      expect(Math.abs(b.p50 - totalOf(y.close) / (y.deflator * 1.02))).toBeLessThan(2 * (t + 1));
    });
  });

  it('gives the same figures every time', () => {
    expect(drawdownRange(plan(), ctx, { paths: 60 })).toEqual(drawdownRange(plan(), ctx, { paths: 60 }));
  });
});

const anyPlan: fc.Arbitrary<DrawdownInputs> = fc
  .record({
    age: fc.integer({ min: 30, max: 75 }), retireIn: fc.integer({ min: 0, max: 25 }), spending: pounds(90_000),
    cash: pounds(100_000), isa: pounds(400_000), lisa: pounds(60_000), gia: pounds(300_000), gain: fc.double({ min: 0, max: 1, noNaN: true }), pension: pounds(1_500_000),
    otherPension: pounds(15_000), giaYield: fc.constantFrom(0, 0.02), cashRate: fc.constantFrom(0, 0.035),
    order: fc.constantFrom(...DRAW_ORDERS), taxFree: fc.constantFrom(...TAX_FREE_STYLES), bands: fc.constantFrom('inflation' as const, 'frozen' as const), scottish: fc.boolean(),
  })
  .map(({ retireIn, gain, ...x }) => plan({ ...x, retireAge: x.age + retireIn, toAge: Math.max(90, x.age + retireIn + 1), giaCost: x.gia * (1 - gain) }));

/** Runs out part-way through a year, by less than the £1 a plan is said to be short by; then by £1.50, which is said; and one whose tax is a penny out 54 years on. */
const lastPence = plan({ age: 30, retireAge: 30, toAge: 90, spending: 0.03, cash: 0.04, cashRate: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, giaYield: 0, pension: 0 });
const lastPounds = plan({ ...lastPence, spending: 3, cash: 4.56 });
const latePenny = plan({ age: 33, retireAge: 57, toAge: 90, spending: 17_177.97, cash: 92_779.33, isa: 0, lisa: 0, gia: 299_999.17, giaCost: 299_999.17, pension: 0, order: 'pension-first', cashRate: 0.035 });
/** Open at 55, shut the next December, and open again at 57. */
const shutAgain = plan({ age: 54, retireAge: 55, spending: 30_000, cash: 10_000, isa: 0, lisa: 0, gia: 0, giaCost: 0 });
/** The same, with some of it in drawdown by then. */
const shutInDrawdown = plan({ ...shutAgain, spending: 40_000, pension: 160_000, taxFree: 'phased' });

const amounts = (o: object) => Object.values(o) as number[];

describe('drawdown: every year', () => {
  it('pays for the spending and its tax from what it draws, never more than there is, and says what is short', () => {
    fc.assert(
      fc.property(anyPlan, (i) => {
        const ages = drawdownAges(i.age, ctx);
        const path = drawdownPath(i, ctx);
        let saved = 0;
        for (const y of path.years) {
          for (const v of [...amounts(y.sources), ...amounts(y.close), y.tax, y.shortfall, y.lumpSumLeft]) expect(v).toBeGreaterThanOrEqual(-0.01);
          if (y.phase === 'working') continue;
          const drawn = amounts(y.sources).reduce((s, v) => s + v, 0);
          const over = drawn - y.tax + y.shortfall - y.target;
          const reachable = y.close.cash + y.close.isa + y.close.gia + (y.date >= ages.lisaFrom ? y.close.lisa : 0) + (pensionOpen(ages.dateOfBirth, y.date) ? y.close.pension : y.inDrawdown);
          // To the penny in the pounds its tax bands are in: today's if they are frozen, else raised with prices.
          const pence = 0.02 * (i.bands === 'inflation' ? y.deflator : 1);
          // The year comes out to that, but for the last of the money: under £1 short is not said.
          if (over <= -pence) {
            expect(over).toBeGreaterThan(-1.01);
            expect(reachable).toBeLessThan(1);
          }
          // Pensions over the spending are saved.
          if (y.sources.cash + y.sources.gia + y.sources.isa + y.sources.pensionTaxed + y.sources.pensionTaxFree > 0.01) expect(over).toBeLessThan(pence);
          saved += Math.max(0, over);
          // While it is shut, only what was already in drawdown, all of it taxed.
          if (!pensionOpen(ages.dateOfBirth, y.date)) {
            expect(y.sources.pensionTaxFree).toBe(0);
            expect(y.sources.pensionTaxed).toBeLessThanOrEqual((path.years.find((x) => x.age === y.age - 1)?.inDrawdown ?? 0) + 0.01);
          }
          // Short only when nothing it can reach is left.
          if (y.shortfall > 0) expect(reachable).toBeLessThan(1);
        }
        expect(saved).toBeGreaterThanOrEqual(0);
        // Tax-free cash over the plan is never more than the allowance, in pounds of the day.
        const free = path.years.reduce((s, y) => s + y.sources.pensionTaxFree, 0);
        expect(free).toBeLessThanOrEqual(taxYearParams(2026).lumpSumAllowance! + 0.05);
      }),
      { numRuns: 120, examples: [[lastPence], [lastPounds], [latePenny], [shutAgain], [shutInDrawdown]] },
    );
  });

  it('taxes it as computeTax does', () => {
    const y = drawdownPath(plan({ age: 70, retireAge: 70, inflation: 0, cash: 0, gia: 0, giaCost: 0, isa: 0, lisa: 0, pension: 900_000, spending: 45_000 }), ctx).years[0]!;
    const direct = computeTax({ ty: taxYear(2026), nonSavings: { employment: 0, pensions: y.sources.statePension + y.sources.pensionTaxed }, savings: 0, dividends: 0 });
    expect(y.tax).toBeCloseTo(direct.incomeTaxDue, 2);
    expect(y.sources.pensionTaxFree / (y.sources.pensionTaxFree + y.sources.pensionTaxed)).toBeCloseTo(taxYearParams(2026).pensionTaxFreeShare, 6);
  });

  it('bridges to the pension age from savings and ISAs, and says when a pension is locked behind the gap', () => {
    // 50 in 2026: 55 comes after 6 April 2028, so the pension opens at 57.
    expect(drawdownAges(50, ctx).pensionAge).toBe(57);
    expect(drawdownAges(54, ctx).pensionAge).toBe(55);
    const y = drawdownPath(plan(), ctx).years;
    expect(y.filter((x) => x.phase === 'bridge').map((x) => x.age)).toEqual([55, 56]);
    const locked = drawdownPath(plan({ cash: 5_000, isa: 0, gia: 0, giaCost: 0, payIsa: 0 }), ctx);
    expect(locked.shortAge).toBe(55);
    expect(locked.years.filter((x) => x.locked).map((x) => x.age)).toEqual([55, 56]);
    expect(locked.years.find((x) => x.age === 57)!.shortfall).toBe(0);
  });

  it('starts the State Pension at its age, for the part of the year it is paid', () => {
    const born = '1960-06-23';
    const own = { on: ON, dateOfBirth: born };
    const ages = drawdownAges(66, own);
    expect(ages.statePensionFrom).toBe('2026-09-23');
    // Born 23 June 1961: 67 on 23 June 2028, half way through the plan's second year.
    const later = drawdownPath(plan({ age: 65, retireAge: 65, inflation: 0, statePensionGrowth: 0 }), { on: ON, dateOfBirth: '1961-06-23' }).years;
    expect(later[0]!.sources.statePension).toBe(0);
    expect(later[1]!.sources.statePension / 12_547.6).toBeCloseTo(0.5, 1);
    expect(later[2]!.sources.statePension).toBeCloseTo(12_547.6, 2);
  });

  it('never pays higher-rate tax on a pension while an ISA could fill the year', () => {
    const i = plan({ age: 60, retireAge: 60, inflation: 0, cash: 0, cashRate: 0, gia: 0, giaCost: 0, isa: 600_000, pension: 900_000, spending: 65_000 });
    const [basic, first] = [drawdownPath(i, ctx).years[0]!, drawdownPath({ ...i, order: 'pension-first' }, ctx).years[0]!];
    const p = taxYearParams(2026);
    expect(basic.sources.pensionTaxed).toBeCloseTo(p.personalAllowance + p.basicRateLimit, 2);
    expect(basic.tax).toBeCloseTo(p.basicRateLimit * p.incomeTaxRates.basic, 1);
    expect(basic.sources.isa).toBeGreaterThan(0);
    expect(first.tax).toBeGreaterThan(basic.tax);
    // To the personal allowance only: no tax at all.
    expect(drawdownPath({ ...i, order: 'allowance' }, ctx).years[0]!.tax).toBe(0);
  });

  it('takes tax-free cash in stages first with flexi-access, and all of the allowance is then gone sooner', () => {
    const i = plan({ age: 60, retireAge: 60, inflation: 0, cash: 0, gia: 0, giaCost: 0, isa: 0, lisa: 0, pension: 900_000, statePension: 0, spending: 40_000 });
    const staged = drawdownPath({ ...i, taxFree: 'phased' }, ctx).years;
    const allowance = taxYearParams(2026).personalAllowance;
    expect(staged[0]!.sources.pensionTaxed).toBeCloseTo(allowance, 1);
    expect(staged[0]!.sources.pensionTaxFree).toBeCloseTo(40_000 - allowance, 1);
    expect(staged[0]!.tax).toBe(0);
    expect(staged[5]!.lumpSumLeft).toBeLessThan(drawdownPath(i, ctx).years[5]!.lumpSumLeft);
  });

  it('works with nothing at all', () => {
    const none = plan({ cash: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, pension: 0, payIsa: 0, payPension: 0, statePension: 0, spending: 0, volatility: 0 });
    expect(drawdownPath(none, ctx)).toMatchObject({ shortAge: null, taxToday: 0, leftToday: 0 });
    const short = drawdownPath({ ...none, spending: 10_000 }, ctx);
    expect(short.shortAge).toBe(55);
    expect(totalOf(short.years.at(-1)!.close)).toBe(0);
    expect(drawdownRange({ ...none, spending: 10_000 }, ctx, { paths: 20 }).survival).toBe(0);
  });
});

// ─── C3: Lifetime ISA ────────────────────────────────────────────────────────────────────────────

const lisa = (x: Partial<LisaInputs> = {}): LisaInputs => ({ balance: 6_000, paidIn: 4_000, bonus: 1_000, paying: 0, price: 500_000, buyOn: ON, age: 35, expectedReturn: 0.05, volatility: 0, fee: 0, inflation: 0.02, priceGrowth: 0.03, ...x });

describe('Lifetime ISA', () => {
  const of = (i: LisaInputs, id: string) => lisaOutcomes(i, ctx).outcomes.find((o) => o.id === id)!;

  it('takes the bonus and its growth at 20%, and 6.25% of your own money too at 25%', () => {
    // £4,000 paid in, £1,000 bonus, grown by a fifth to £6,000: £4,800 of it is your own money and its growth.
    expect(of(lisa(), 'home-in-cap')).toMatchObject({ charge: 0, net: 6_000, isa: 4_800, againstIsa: 1_200 });
    expect(of(lisa(), 'home-over-cap-after')).toMatchObject({ chargeRate: 0.2, charge: 1_200, net: 4_800, bonusTaken: 1_200, ownTaken: 0, againstIsa: 0 });
    for (const id of ['home-over-cap-before', 'other']) {
      const o = of(lisa(), id);
      expect(o).toMatchObject({ chargeRate: 0.25, charge: 1_500, net: 4_500, bonusTaken: 1_200, ownTaken: 300, againstIsa: -300 });
      expect(o.ownTakenShare).toBeCloseTo(0.0625, 10);
    }
  });

  it('takes its rates from the tables, by the day and the price', () => {
    const before = lisaOutcomes(lisa({ buyOn: '2026-10-28' }), { on: '2026-06-01' });
    expect(before.applies).toBe('home-over-cap-before');
    expect(lisaOutcomes(lisa({ buyOn: '2026-10-29' }), { on: '2026-06-01' }).applies).toBe('home-over-cap-after');
    expect(lisaOutcomes(lisa({ price: before.cap }), ctx).applies).toBe('home-in-cap');
    expect(lisaOutcomes(lisa({ price: before.cap + 0.01 }), ctx).applies).toBe('home-over-cap-after');
    expect([before.overCapBefore, before.overCapAfter]).toEqual([lisaWithdrawalChargeOn('2026-10-28', true), lisaWithdrawalChargeOn('2026-10-29', true)]);
    expect(before.lowerChargeFrom).toBe('2026-10-29');
  });

  it('grows to 60 at the return after charges, adding payments and their bonus until 50, with no charge then', () => {
    const r = lisaOutcomes(lisa({ expectedReturn: 0.06, volatility: 0.15, fee: 0.004, balance: 10_000, paidIn: 8_000, bonus: 2_000 }), ctx);
    const g = (1 + medianGrowth(0.06, 0.15)) * 0.996;
    const sixty = r.outcomes.at(-1)!;
    expect(sixty).toMatchObject({ id: 'sixty', on: '2051-12-23', charge: 0 });
    expect(sixty.net / (10_000 * Math.pow(g, 25))).toBeCloseTo(1, 4);
    expect(r.sixtyToday).toBeCloseTo(sixty.net / Math.pow(1.02, r.yearsToSixty), 1);
    // Taken out now and kept in an ISA, it is short by exactly the charge.
    expect(r.outNowToday / r.sixtyToday).toBeCloseTo(0.75, 4);
    // Payments a year of £4,000, with a £1,000 bonus, for the 15 years to 50.
    const paying = lisaOutcomes(lisa({ balance: 0, paidIn: 0, bonus: 0, paying: 4_000, expectedReturn: 0 }), ctx).outcomes.at(-1)!;
    expect(paying.net).toBeCloseTo(75_000, 0);
    expect(paying.isa).toBeCloseTo(60_000, 0);
  });

  it('has no charge from 60, and works with none', () => {
    const r = lisaOutcomes(lisa({ age: 61 }), ctx);
    expect(r.outcomes.every((o) => o.charge === 0)).toBe(true);
    expect(r.yearsToSixty).toBe(0);
    const none = lisaOutcomes(lisa({ balance: 0, paidIn: 0, bonus: 0 }), ctx);
    for (const o of none.outcomes) for (const v of Object.values(o)) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
    expect(none.breakEvenPrice).toBe(none.cap);
  });

  it('plans for a home no further ahead than anyone waits, whatever day an address gives', () => {
    const r = lisaOutcomes(lisa({ buyOn: '9999-12-31' }), ctx);
    expect(r.outcomes[0]!.on).toBe(addYears(ON, LISA_YEARS_AHEAD));
    expect(r.points.length).toBeLessThan(LISA_YEARS_AHEAD + 3);
  });

  it('charges to the penny, and never takes more than there is', () => {
    fc.assert(
      fc.property(pounds(200_000), pounds(100_000), pounds(25_000), (balance, paidIn, bonus) => {
        for (const o of lisaOutcomes(lisa({ balance, paidIn, bonus }), ctx).outcomes) {
          expect(toMinor(o.net) + toMinor(o.charge)).toBe(toMinor(o.value));
          expect(toMinor(o.bonusTaken) + toMinor(o.ownTaken)).toBe(toMinor(o.charge));
          expect(o.net).toBeGreaterThanOrEqual(0);
        }
      }),
    );
  });
});

// ─── C4: debts and runway ────────────────────────────────────────────────────────────────────────

const debt = (x: Partial<Debt> = {}): Debt => ({ name: 'Example', kind: 'loan', balance: 5_000, rate: 0.1, payment: 200, ercRate: 0, ercFree: 0, ...x });
const mortgage = (x: Partial<Debt> = {}): Debt => debt({ kind: 'mortgage', balance: 200_000, rate: 0.045, payment: levelPayment(200_000, 0.045, 'mortgage', 300), ...x });
const debts = (x: Partial<DebtInputs> = {}): DebtInputs => ({ debts: [], extra: 250, isaReturn: 0.06, isaLow: 0.03, isaHigh: 0.09, isaVolatility: 0, isaFee: 0, cash: 12_000, income: 3_500, spending: 2_400, essential: 1_600, incomeDrop: 1, rateRise: 0, ...x });

describe('debts', () => {
  it('clears a level payment in its term', () => {
    expect(mortgage().payment).toBe(1_111.67);
    const p = payoff([mortgage()], 0, 'as-now', ON);
    expect(p.months).toBe(300);
    expect(p.clearOn).toBe(addMonths(ON, 300));
    expect(p.interest + 200_000).toBeCloseTo(p.paid, 2);
    // A card's APR is what a year of it costs: with nothing paid, £1,000 at 24.9% owes £1,249 after 12 months.
    expect(payoff([debt({ kind: 'credit-card', balance: 1_000, rate: 0.249, payment: 0 })], 0, 'as-now', ON).owed[12]).toBeCloseTo(1_249, 1);
  });

  it('puts more on the dearest first, or on the smallest first', () => {
    const list = [debt({ name: 'Small', balance: 1_000, rate: 0.05, payment: 30 }), debt({ name: 'Dear', balance: 6_000, rate: 0.29, payment: 180 })];
    const [now, avalanche, snowball] = comparePlans(debts({ debts: list }), ON);
    expect(avalanche!.debts[1]!.months!).toBeLessThan(snowball!.debts[1]!.months!);
    expect(snowball!.debts[0]!.months!).toBeLessThan(avalanche!.debts[0]!.months!);
    expect(avalanche!.interest).toBeLessThan(snowball!.interest);
    expect(avalanche!.saved).toBeCloseTo(now!.interest - avalanche!.interest, 2);
    expect(avalanche!.monthsSooner).toBe(now!.months! - avalanche!.months!);
  });

  it('never costs more interest by the dearest first, and always accounts for every pound', () => {
    const any = fc.record({ balance: pounds(30_000), rate: fc.integer({ min: 0, max: 40 }).map((n) => n / 100), payment: pounds(900) }).map((x) => debt(x));
    fc.assert(
      fc.property(fc.array(any, { minLength: 1, maxLength: 4 }), pounds(500), (list, extra) => {
        const [now, avalanche, snowball] = comparePlans(debts({ debts: list, extra }), ON);
        for (const p of [now!, avalanche!, snowball!]) {
          if (p.months === null) continue;
          const owed = list.reduce((s, d) => s + toMinor(d.balance), 0);
          expect(owed + toMinor(p.interest) + toMinor(p.charges)).toBe(toMinor(p.paid));
        }
        // Pennies of rounding aside.
        if (avalanche!.months !== null && snowball!.months !== null) expect(avalanche!.interest).toBeLessThanOrEqual(snowball!.interest + 1);
      }),
      { numRuns: 60 },
    );
  });

  it('charges for overpaying past the free part of a year, only while the charge lasts', () => {
    const m = mortgage({ balance: 10_000, payment: 200, ercRate: 0.05, ercFree: 0.1 });
    // £1,000 free in the first year; £250 a month is over it in the fifth.
    const p = payoff([m], 250, 'avalanche', ON);
    expect(p.charges).toBeGreaterThan(0);
    const inFree = payoff([m], 80, 'avalanche', ON);
    expect(inFree.owed[12]).toBeLessThan(payoff([m], 0, 'as-now', ON).owed[12]!);
    expect(payoff([{ ...m, ercUntil: addDays(ON, -1) }], 250, 'avalanche', ON).charges).toBe(0);
    // In the first year: £3,000 of overpayment, £1,000 free, and the rest shared between the debt and its 5% charge.
    const first = payoff([{ ...m, ercUntil: addMonths(ON, 11) }], 250, 'avalanche', ON);
    expect(first.charges).toBeCloseTo((2_000 * 0.05) / 1.05, 0);
  });

  it('says so when a payment does not cover the interest, or is nothing', () => {
    for (const d of [mortgage({ payment: 500 }), debt({ payment: 0 }), debt({ payment: 0, rate: 0 })]) {
      expect(payoff([d], 0, 'as-now', ON).months).toBeNull();
      expect(overpayOrInvest(debts({ debts: [d] }), ON)).toBeNull();
      expect(comparePlans(debts({ debts: [d] }), ON)[1]!.saved).toBeNull();
    }
    expect(comparePlans(debts(), ON).every((p) => p.months === 0 && p.interest === 0)).toBe(true);
    expect(overpayOrInvest(debts(), ON)).toBeNull();
  });

  it('follows a plan to its end when what is owed goes up at first and comes down later', () => {
    // £150 a month short of the mortgage's interest until the card is cleared and its payment moves over.
    const list = [mortgage({ balance: 180_000, rate: 0.06, payment: 750 }), debt({ kind: 'credit-card', balance: 8_000, rate: 0.3, payment: 250 })];
    const [now, avalanche, snowball] = comparePlans(debts({ debts: list, extra: 40 }), ON);
    expect(avalanche!.owed[13]).toBeGreaterThan(avalanche!.owed[1]!);
    for (const p of [avalanche!, snowball!]) {
      const card = p.debts[1]!.months!;
      // From then on, the mortgage alone at £1,040 a month.
      const rest = payoff([mortgage({ balance: p.owed[card]!, rate: 0.06, payment: 1_040 })], 0, 'as-now', ON);
      expect(p.months).toBe(card + rest.months!);
      expect(p.owed.at(-1)).toBe(0);
      expect(180_000 + 8_000 + p.interest).toBeCloseTo(p.paid, 2);
    }
    expect(now!.months).toBeNull();
    // With nothing to move over, it never clears, and is not followed for 50 years to say so.
    const never = payoff([mortgage({ balance: 180_000, rate: 0.06, payment: 750 })], 40, 'avalanche', ON);
    expect(never.months).toBeNull();
    expect(never.owed).toHaveLength(14);
  });

  it('follows a plan past the end of an early repayment charge', () => {
    // £1,000 a month of interest. £500 and £524 more is enough to clear it, but not while 5% of the £524 is a charge.
    const m = mortgage({ balance: 100_000, rate: 0.12, payment: 500, ercRate: 0.05, ercUntil: addDays(addYears(ON, 2), -1) });
    for (const strategy of ['avalanche', 'snowball'] as const) {
      const p = payoff([m], 524, strategy, ON);
      expect(p.owed[24], strategy).toBeGreaterThan(100_000);
      expect([p.months, p.clearOn], strategy).toEqual([403, addMonths(ON, 403)]);
      expect(p.debts[0]!.months, strategy).toBe(403);
      // The last charge to end counts, not the first: here the extra goes on the debt charged for seven years.
      const two = payoff([{ ...m, balance: 120_000, rate: 0.11, payment: 1_100 }, { ...m, ercUntil: addYears(ON, 7) }], 524, strategy, ON);
      expect(two.owed[84], strategy).toBeGreaterThan(two.owed[72]!);
      expect(two.months, strategy).not.toBeNull();
    }
  });

  it('stops for a debt that never clears, a year after the last charge ends, and at 50 years at most', () => {
    const m = mortgage({ balance: 100_000, rate: 0.12, payment: 500, ercRate: 0.05 });
    const followed = (d: Debt, extra = 100) => {
      const p = payoff([d], extra, 'avalanche', ON);
      expect([p.months, p.clearOn, p.debts[0]!.months]).toEqual([null, null, null]);
      expect(p.owed.every(Number.isFinite)).toBe(true);
      return p.owed.length - 1;
    };
    // A charge with no end, one already over, or a rate of nothing: there is no change to wait for.
    for (const d of [m, { ...m, ercUntil: addDays(ON, -1) }, { ...m, ercRate: 0, ercUntil: addYears(ON, 2) }]) expect(followed(d)).toBe(13);
    // Charged for the first 25 payments, so the first year without a charge is the 26th to the 37th.
    expect(followed({ ...m, ercUntil: addYears(ON, 2) })).toBe(37);
    expect(followed({ ...m, rate: 1, ercUntil: addYears(ON, 60) })).toBe(MAX_MONTHS);
    // As now pays nothing extra, so no charge matters to it.
    expect(payoff([{ ...m, ercUntil: addYears(ON, 2) }], 0, 'as-now', ON).owed).toHaveLength(14);
  });

  it('sets overpaying beside an ISA for the same money: they match at the mortgage’s own yearly rate', () => {
    const at = (isaReturn: number) => overpayOrInvest(debts({ debts: [mortgage()], isaReturn }), ON)!;
    const effective = Math.pow(1 + 0.045 / 12, 12) - 1;
    expect(at(0.06).breakEven).toBeCloseTo(effective, 4);
    expect(at(0.06).difference).toBeGreaterThan(0);
    expect(at(0.03).difference).toBeLessThan(0);
    expect(at(0.06).overpay.interestSaved).toBeCloseTo(payoff([mortgage()], 0, 'as-now', ON).interest - payoff([mortgage()], 250, 'avalanche', ON).interest, 2);
    expect(at(0.06).invest.low).toBeLessThan(at(0.06).invest.pot);
    // An early repayment charge makes overpaying worth less.
    expect(overpayOrInvest(debts({ debts: [mortgage({ ercRate: 0.05, ercFree: 0 })] }), ON)!.breakEven!).toBeLessThan(effective);
    expect(overpayOrInvest(debts({ debts: [mortgage()], extra: 2_000 }), ON)!.overIsaAllowance).toBe(true);
  });

  it('counts the freed payment against the ISA allowance too, not the extra alone', () => {
    // £700 a month is £8,400 a year; with the £1,111.67 freed once the mortgage is gone, £21,740.
    const over = overpayOrInvest(debts({ debts: [mortgage()], extra: 700 }), ON)!;
    expect(over.isaYear.invest).toBe(8_400);
    expect(over.isaYear.overpay).toBeCloseTo(12 * (1_111.67 + 700), 2);
    expect(over.overIsaAllowance).toBe(true);
    expect(overpayOrInvest(debts({ debts: [mortgage()], extra: 250 }), ON)!.overIsaAllowance).toBe(false);
  });

  it('says nothing of a debt whose payment is not known', () => {
    const unknown = mortgage({ payment: null });
    expect(overpayOrInvest(debts({ debts: [unknown] }), ON)).toBeNull();
    // A rise in rates still costs the interest on what is owed.
    expect(runway(debts({ debts: [unknown], rateRise: 0.03 }), ON).mortgageRise).toBeCloseTo((200_000 * 0.03) / 12, 2);
    const there = new URLSearchParams(encodeScenario('debt', debts({ debts: [unknown] })).toString());
    expect(there.get('debts')).toBe('m_200000_4.5__0_0');
    expect(decodeScenario('debt', there, debts()).debts[0]!.payment).toBeNull();
  });
});

describe('runway', () => {
  it('is cash over what goes out less what still comes in', () => {
    expect(runway(debts(), ON)).toMatchObject({ months: 5, essentialMonths: 7.5, income: 0 });
    expect(runway(debts({ incomeDrop: 0.5 }), ON).months).toBeCloseTo(12_000 / (2_400 - 1_750), 6);
    expect(runway(debts({ incomeDrop: 0 }), ON).months).toBeNull();
    expect(runway(debts({ spending: 0, essential: 0 }), ON).months).toBeNull();
  });

  it('adds what a rise in rates puts on a mortgage payment', () => {
    const r = runway(debts({ debts: [mortgage()], rateRise: 0.02 }), ON);
    expect(r.mortgageRise).toBeCloseTo(levelPayment(200_000, 0.065, 'mortgage', 300) - levelPayment(200_000, 0.045, 'mortgage', 300), 2);
    expect(r.months!).toBeLessThan(5);
    expect(runway(debts({ debts: [debt()], rateRise: 0.02 }), ON).mortgageRise).toBe(0);
  });
});

// ─── The address ─────────────────────────────────────────────────────────────────────────────────

const INPUTS: PlanningInputs = { tax: tax({ pay: 52_000, carryForward: [1_000, 0, 20_000.5] }), drawdown: plan(), lisa: lisa(), debt: debts({ debts: [mortgage({ name: 'Home', ercRate: 0.03, ercFree: 0.1, ercUntil: '2028-06-30' }), debt({ name: 'Car', rate: 0.0725 })] }) };

describe('a scenario as an address', () => {
  it('comes back as it was, for any tab', () => {
    for (const tab of PLANNING_TABS) expect(decodeScenario(tab, new URLSearchParams(encodeScenario(tab, INPUTS[tab]).toString()), INPUTS[tab])).toEqual(INPUTS[tab]);
    fc.assert(
      fc.property(anyTax, (i) => {
        expect(decodeScenario('tax', new URLSearchParams(encodeScenario('tax', i).toString()), emptyTaxInputs(2025))).toEqual(i);
      }),
    );
  });

  it('holds only what changed when given where it started, and never a name', () => {
    expect(encodeScenario('tax', INPUTS.tax, INPUTS.tax).toString()).toBe('tab=tax');
    expect(encodeScenario('tax', { ...INPUTS.tax, pay: 60_000 }, INPUTS.tax).toString()).toBe('tab=tax&pay=60000');
    const all = PLANNING_TABS.map((t) => decodeURIComponent(encodeScenario(t, INPUTS[t]).toString())).join(' ');
    expect(all).not.toMatch(/Home|Car|Example/);
    // Another person's names come from the kinds; your own, from your data.
    const shared = new URLSearchParams(encodeScenario('debt', INPUTS.debt).toString());
    expect(decodeScenario('debt', shared, debts()).debts.map((d) => d.name)).toEqual(['Mortgage', 'Loan']);
    expect(decodeScenario('debt', shared, INPUTS.debt).debts.map((d) => d.name)).toEqual(['Home', 'Car']);
    expect(decodeScenario('debt', new URLSearchParams('tab=debt&debts=none'), INPUTS.debt).debts).toEqual([]);
  });

  it('reads an address from before pensions had a field of their own as it was', () => {
    const yours = tax({ pay: 20_000, pensionIncome: 12_000, other: 500 });
    // Its other income is both together, so your own pension is not added to it.
    expect(decodeScenario('tax', new URLSearchParams('tab=tax&other=9000'), yours)).toMatchObject({ pay: 20_000, pensionIncome: 0, other: 9_000 });
    // One that says nothing of either keeps yours, and one made now always says both.
    expect(decodeScenario('tax', new URLSearchParams('tab=tax&pay=1'), yours)).toMatchObject({ pensionIncome: 12_000, other: 500 });
    const now = encodeScenario('tax', { ...yours, other: 700 }, yours);
    expect(now.toString()).toBe('tab=tax&other=700&pinc=12000');
    expect(decodeScenario('tax', now, yours)).toEqual({ ...yours, other: 700 });
  });

  it('ignores what is not a value its field takes', () => {
    const bad = new URLSearchParams('tab=tax&year=1999&pay=-5&int=abc&how=magic&kids=2.5&cf=1_2&scot=yes&div=1e9&constructor=1');
    expect(decodeScenario('tax', bad, INPUTS.tax)).toEqual(INPUTS.tax);
    expect(decodeScenario('lisa', new URLSearchParams('tab=lisa&buy=2027-02-30&ret=9999'), INPUTS.lisa)).toEqual(INPUTS.lisa);
    expect(decodeScenario('debt', new URLSearchParams('tab=debt&debts=m_1_2~x_1_2_3_4_5'), INPUTS.debt)).toEqual(INPUTS.debt);
    // Another tab's address says nothing of this one's.
    expect(decodeScenario('lisa', new URLSearchParams('tab=drawdown&age=70'), INPUTS.lisa)).toEqual(INPUTS.lisa);
  });
});

// ─── Where it starts, and the mortgage in a projection ───────────────────────────────────────────

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const NOW = today();
const LAST = endOfMonth(addMonths(NOW, -1));
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true, maxRetries: 5 });
});

async function storeWith(accounts: Account[], fill?: (store: Store) => Promise<unknown>): Promise<{ store: Store; dir: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-planning-'));
  dirs.push(dir);
  const store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts(accounts);
  await fill?.(store);
  store.stopWatching();
  return { store, dir };
}
const owes = (store: Store, accountId: string, amount: number) => store.addBalances([{ id: balanceId(accountId, LAST, -amount, 'statement'), accountId, date: LAST, balance: -amount, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp }], 'test');
const pays = (store: Store, accountId: string, amount: number, extra: { category?: string; counterpartyAccountId?: string } = {}) =>
  store.addTransactions([1, 2, 3].map((m) => ({ id: transactionId(accountId, addMonths(`${LAST.slice(0, 7)}-05`, -m + 1), -amount, 'EXAMPLE LENDER', 0), accountId, date: addMonths(`${LAST.slice(0, 7)}-05`, -m + 1), amount: -amount, currency: 'GBP', description: 'EXAMPLE LENDER', source: {}, createdAt: stamp, ...(extra.category ? { categorisedBy: 'user' as const } : {}), ...extra })), 'test');

async function defaultsOf(dir: string): Promise<PlanningDefaults> {
  const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
  config.webDist = path.join(dir, 'no-web');
  const app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
  try {
    const res = await app.app.request('http://localhost/api/planning/defaults', { headers: { host: 'localhost' } });
    expect(res.status).toBe(200);
    return (await res.json()) as PlanningDefaults;
  } finally {
    await app.close();
  }
}

const everyNumber = (v: unknown): number[] => (typeof v === 'number' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(everyNumber) : []);

describe('GET /api/planning/defaults', () => {
  it('works with no data at all: every tab starts on finite figures and runs', async () => {
    const { dir } = await storeWith([]);
    const d = await defaultsOf(dir);
    expect(JSON.stringify(d)).not.toContain('null,null');
    for (const n of everyNumber(d.inputs)) expect(Number.isFinite(n)).toBe(true);
    expect(d.has).toEqual({ lisa: false, debts: false });
    expect(d.dateOfBirth).toBeNull();
    const at = { on: d.on };
    expect(taxOutcome(d.inputs.tax).deductions).toBe(0);
    expect(drawdownPath(d.inputs.drawdown, at).years.length).toBeGreaterThan(20);
    expect(lisaOutcomes(d.inputs.lisa, at).outcomes).toHaveLength(5);
    expect(comparePlans(d.inputs.debt, d.on)[0]!.months).toBe(0);
    // With nothing invested the general assumptions are used, and named.
    expect(d.inputs.drawdown.expectedReturn).toBe(ASSUMPTION_DEFS.find((x) => x.key === 'return.expected')!.fallback.value);
    expect(d.assumptions.drawdown.map((a) => a.key)).toContain('return.expected');
    // Every starting figure is one its own address takes.
    for (const tab of PLANNING_TABS) expect(decodeScenario(tab, new URLSearchParams(encodeScenario(tab, d.inputs[tab]).toString()), d.inputs[tab])).toEqual(d.inputs[tab]);
  });

  it('starts from your own accounts, wrapper by wrapper, and never a company’s', async () => {
    const worth = (store: Store, id: string, v: number) => store.addBalances([{ id: balanceId(id, LAST, v, 'statement'), accountId: id, date: LAST, balance: v, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp }], 'test');
    const { dir } = await storeWith([acct('current', 'current'), acct('cash-isa', 'cash_isa'), acct('isa', 'stocks_isa'), acct('lisa', 'lisa'), acct('gia', 'gia'), acct('sipp', 'sipp'), acct('home-loan', 'mortgage'), acct('student', 'student_loan', { includeInNetWorth: false })], async (store) => {
      await store.setProfile({ ...store.profile, dateOfBirth: addDays(addYears(NOW, -45), -10), grossSalary: 64_000, taxRegion: 'scotland', retirementAge: 60 });
      for (const [id, v] of [['current', 4_000], ['cash-isa', 6_000], ['isa', 30_000], ['lisa', 12_000], ['gia', 9_000], ['sipp', 80_000]] as const) await worth(store, id, v);
      await owes(store, 'home-loan', 150_000);
      await owes(store, 'student', 30_000);
      await pays(store, 'current', 900, { category: 'mortgage-payment' });
      // A company's accounts beside them, with far more in them.
      await store.setCompanies([{ id: 'example-studio', name: 'EXAMPLE STUDIO LTD', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
      await store.upsertAccount(acct('studio-bank', 'current', { companyId: 'example-studio', includeInNetWorth: false }));
      await store.upsertAccount(acct('studio-loan', 'loan', { companyId: 'example-studio', includeInNetWorth: false }));
      await worth(store, 'studio-bank', 777_777);
      await owes(store, 'studio-loan', 55_555);
    });
    const d = await defaultsOf(dir);
    // The payments leave the current account after its balance's day only when they are later; here none is.
    expect(d.inputs.drawdown).toMatchObject({ age: 45, retireAge: 60, cash: 4_000, isa: 36_000, lisa: 12_000, gia: 9_000, pension: 80_000, scottish: true });
    expect(d.inputs.tax).toMatchObject({ pay: 64_000, scottish: true });
    expect(d.inputs.lisa).toMatchObject({ balance: 12_000, age: 45 });
    expect(d.inputs.debt.debts).toEqual([expect.objectContaining({ name: 'home-loan', kind: 'mortgage', balance: 150_000, rate: 0.045, payment: 900 })]);
    expect(d.inputs.debt.cash).toBe(10_000);
    expect(d.has).toEqual({ lisa: true, debts: true });
    expect(d.seeds.debt.notes.join(' ')).toContain('fallback for a mortgage');
    expect(JSON.stringify(d)).not.toMatch(/studio|777|55555|55_555/i);
    for (const n of everyNumber(d.inputs)) expect(n).toBeGreaterThanOrEqual(0);
  });
});

describe('a mortgage’s rate and payment', () => {
  const assumption = (setBy: 'owner' | 'agent', value: number) => {
    const scope = { kind: 'global' as const };
    return { id: setBy === 'owner' ? 'asm_0000000000000000' : 'asm_1000000000000000', key: 'mortgage.rate', scope, value, asOf: NOW, source: 'Example source', evidence: [], basedOn: [], rationale: 'Example', provenance: { setBy }, status: 'active' as const, createdAt: stamp };
  };

  it('is yours, then the document’s, then the account’s, then an agent’s, then the fallback', async () => {
    const { store } = await storeWith([acct('home-loan', 'mortgage'), acct('car', 'loan')], (s) => owes(s, 'home-loan', 100_000));
    const rate = () => debtRate(store, makeResolver(store, NOW), store.account('home-loan')!, NOW)!;
    expect(rate()).toMatchObject({ value: 0.045, source: 'fallback' });
    expect(debtRate(store, makeResolver(store, NOW), store.account('car')!, NOW)).toBeUndefined();
    await store.appendRecords('assumptions', [assumption('agent', 0.041)], 'test');
    expect(rate()).toMatchObject({ value: 0.041, source: 'agent' });
    await store.upsertAccount({ ...store.account('home-loan')!, interestRate: 3.9 });
    expect(rate()).toMatchObject({ value: 0.039, source: 'account' });
    await store.upsertRecords('terms', [{ id: termsId('home-loan', LAST, {}), accountId: 'home-loan', asOf: LAST, rates: [{ applies: 'loan', rate: 2.4, until: addMonths(NOW, 9) }], source: {}, createdAt: stamp }], 'test');
    expect(rate()).toMatchObject({ value: 0.024, source: 'statement' });
    // A fixed rate that has ended is not the rate now.
    expect(debtRate(store, makeResolver(store, NOW), store.account('home-loan')!, addMonths(NOW, 10))).toMatchObject({ value: 0.039 });
    await store.appendRecords('assumptions', [assumption('owner', 0.052)], 'test');
    expect(rate()).toMatchObject({ value: 0.052, source: 'owner' });
  });

  it('finds what you pay a month, and whether it is spending or a transfer', async () => {
    const { store } = await storeWith([acct('current', 'current'), acct('home-loan', 'mortgage')], (s) => pays(s, 'current', 850, { category: 'mortgage-payment' }));
    expect(debtPayment(store, store.account('home-loan')!, NOW)).toMatchObject({ monthly: 850, inSpending: true });
    const two = await storeWith([acct('current', 'current'), acct('home-loan', 'mortgage'), acct('flat-loan', 'mortgage')], (s) => pays(s, 'current', 850, { category: 'mortgage-payment' }));
    // With two mortgages, a payment that names neither is neither's.
    expect(debtPayment(two.store, two.store.account('home-loan')!, NOW)).toBeUndefined();
  });

  const paidOn = (store: Store, accountId: string, rows: [month: number, amount: number, extra?: object][]) =>
    store.addTransactions(rows.map(([m, amount, extra], n) => ({ id: transactionId(accountId, addMonths(`${LAST.slice(0, 7)}-05`, -m), amount, `EXAMPLE ROW ${n}`, 0), accountId, date: addMonths(`${LAST.slice(0, 7)}-05`, -m), amount, currency: 'GBP', description: `EXAMPLE ROW ${n}`, categorisedBy: 'user' as const, source: {}, createdAt: stamp, ...extra })), 'test');
  const HOME = { category: 'mortgage-payment' };

  it('is the usual month’s payment: not thinned by months with no data, nor swollen by a lump sum', async () => {
    const usual = async (rows: [number, number][]) => {
      const { store } = await storeWith([acct('current', 'current'), acct('home-loan', 'mortgage')], (s) => paidOn(s, 'current', rows.map(([m, v]) => [m, v, HOME])));
      return debtPayment(store, store.account('home-loan')!, NOW)?.monthly;
    };
    expect(await usual([[0, -900]])).toBe(900);
    expect(await usual([[0, -900], [1, -900], [1, -10_000], [2, -900]])).toBe(900);
    expect(await usual([[0, -900], [1, -10_900]])).toBe(900);
    // A payment that slipped into the next month, and one made in weekly parts.
    expect(await usual([[0, -900], [2, -1_800]])).toBe(900);
    expect(await usual([[0, -450], [0, -450], [1, -450], [1, -450]])).toBe(900);
    expect(await usual([])).toBeUndefined();
  });

  it('starts at not recorded, never at nothing, when no payment is in your data', async () => {
    const { dir } = await storeWith([acct('current', 'current'), acct('home-loan', 'mortgage')], (s) => owes(s, 'home-loan', 150_000));
    const d = await defaultsOf(dir);
    expect(d.inputs.debt.debts[0]!.payment).toBeNull();
    expect(d.seeds.debt.notes.join(' ')).toContain('What you pay a month on home-loan is not recorded');
  });

  const sim = (x: Partial<SimInput>): SimInput => ({ start: ON, months: 24, accounts: [], income: 3_000, spending: 2_000, unassignedInvesting: 0, netUncertainty: 0, inflation: 0, salaryGrowth: 0, spendingGrowth: 0, contributionGrowth: 0, pool: { mu: 0, sigma: 0, fee: 0 }, ...x });
  const loan = (x: object) => [{ id: 'cash', bucket: 'cash' as const, value: 1_000 }, { id: 'm', bucket: 'debt' as const, value: -10_000, ...x }];

  it('is paid down in a projection: only its interest is lost, and its payment stays in cash once it is cleared', () => {
    const flat = simulate(sim({ accounts: loan({}) }));
    expect(flat.at(-1)!.debt).toBe(-10_000);
    for (const repaymentInSpending of [true, false]) {
      const paid = simulate(sim({ accounts: loan({ debtRate: 0.06, repayment: 600, repaymentInSpending }) }));
      expect(paid[1]!.debt).toBeCloseTo(-10_000 * 1.005 + 600, 6);
      expect(paid.at(-1)!.debt).toBe(0);
      const interest = payoff([debt({ kind: 'mortgage', balance: 10_000, rate: 0.06, payment: 600 })], 0, 'as-now', ON);
      // In spending already: cash falls by it anyway until it stops, then rises. A transfer: cash pays all of it.
      const over = repaymentInSpending ? 600 * 24 - interest.paid : -interest.paid;
      expect(paid.at(-1)!.cash - flat.at(-1)!.cash).toBeCloseTo(over, 0);
    }
    // A payment that does not cover the interest, or one not known, is held flat as before.
    expect(simulate(sim({ accounts: loan({ debtRate: 0.06, repayment: 40 }) })).at(-1)!.debt).toBe(-10_000);
    expect(simulate(sim({ accounts: loan({ debtRate: 0.06 }) }))).toEqual(flat);
  });

  it('is a fixed payment: it neither grows nor adjusts with the rest of spending, and every pound of it comes off the debt', () => {
    const [value, rate, repayment] = [150_000, 0.045, 1_000];
    const run = (x: Partial<SimInput>, inSpending = true) =>
      simulate(sim({ months: 360, spending: 3_000, spendingGrowth: 0.02, salaryGrowth: 0.02, accounts: [{ id: 'cash', bucket: 'cash', value: 0 }, { id: 'm', bucket: 'debt', value: -value, debtRate: rate, repayment, repaymentInSpending: inSpending }], ...x }));
    const { months, paid } = payoff([debt({ kind: 'mortgage', balance: value, rate, payment: repayment })], 0, 'as-now', ON);
    const grown = (monthly: number) => Array.from({ length: 360 }, (_, t) => monthly * Math.pow(1.02, t / 12)).reduce((s, v) => s + v, 0);
    const end = run({}).at(-1)!;
    expect(end.debt).toBe(0);
    expect(run({}).findIndex((p) => p.debt === 0)).toBe(months);
    // £3,000 in, £2,000 of other spending, both growing, and what the mortgage really took.
    expect(Math.abs(end.cash - (grown(3_000 - 2_000) - paid))).toBeLessThan(5);
    // Spending 20% less is 20% less of the other £2,000: the lender is paid all the same.
    const less = run({ spendingAdjustment: -0.2 }).at(-1)!;
    expect(less.cash - end.cash).toBeCloseTo(grown(400), 4);
    expect(less.debt).toBe(0);
    // One that only covers its interest goes on for ever, in the same pounds.
    const interestOnly = run({ accounts: [{ id: 'cash', bucket: 'cash', value: 0 }, { id: 'm', bucket: 'debt', value: -value, debtRate: rate, repayment: 562.5, repaymentInSpending: true }] }).at(-1)!;
    expect(interestOnly.debt).toBe(-value);
    expect(interestOnly.cash).toBeCloseTo(grown(3_000 - 2_437.5) - 562.5 * 360, 4);
    expect([1_000, 562.5, undefined].map((r) => paysDown({ value: -value, debtRate: rate, ...(r ? { repayment: r } : {}) }))).toEqual([true, false, false]);
  });

  it('takes from a baseline what it spent on the mortgage, and puts what you usually pay in its place', async () => {
    const pay = (m: number): [number, number, object] => [m, 3_000, { category: 'salary' }];
    const first = async (accounts: Account[], fill: (s: Store) => Promise<unknown>, spendingAdjustment = 0) => {
      const { store } = await storeWith(accounts, fill);
      const { points } = projections(store, new BalanceEngine(store), { months: 6, units: 'nominal', spendingAdjustment }).series[0]!;
      return points[1]!.cash - points[0]!.cash;
    };
    const one = [acct('current', 'current'), acct('home-loan', 'mortgage')];
    const regular = (s: Store) => owes(s, 'home-loan', 150_000).then(() => paidOn(s, 'current', [0, 1, 2].flatMap((m) => [pay(m), [m, -900, HOME]])));
    // £3,000 in and £900 to the lender leaves £2,100, whatever is done to spending: there is no other.
    expect(Math.abs((await first(one, regular)) - 2_100)).toBeLessThan(15);
    expect(Math.abs((await first(one, regular, -0.5)) - 2_100)).toBeLessThan(15);
    // A £10,000 lump sum is not paid every month for ever.
    expect(Math.abs((await first(one, (s) => regular(s).then(() => paidOn(s, 'current', [[1, -10_000, HOME]])))) - 2_100)).toBeLessThan(15);
    // Two mortgages with rows of their own, paid from the current account by payments that name neither: each is paid once.
    const two = [...one, acct('flat-loan', 'mortgage')];
    const both = async (s: Store) => {
      await owes(s, 'home-loan', 150_000);
      await owes(s, 'flat-loan', 90_000);
      await paidOn(s, 'home-loan', [0, 1, 2].map((m) => [m, 900, { category: 'transfer' }]));
      await paidOn(s, 'flat-loan', [0, 1, 2].map((m) => [m, 600, { category: 'transfer' }]));
      await paidOn(s, 'current', [0, 1, 2].flatMap((m) => [pay(m), [m, -900, HOME], [m, -600, HOME]]));
    };
    expect(Math.abs((await first(two, both)) - 1_500)).toBeLessThan(15);
  });

  it('is called paid down only when it is', async () => {
    const said = async (monthly: number) => {
      const { store } = await storeWith([acct('current', 'current'), acct('home-loan', 'mortgage')], async (s) => {
        await owes(s, 'home-loan', 150_000);
        await pays(s, 'current', monthly, HOME);
      });
      return projections(store, new BalanceEngine(store), { months: 24 }).notes.join(' ');
    };
    expect(await said(900)).toContain('Your mortgage is paid down');
    // £562.50 is the interest on it: nothing comes off.
    for (const monthly of [562, 300]) {
      expect(await said(monthly)).not.toContain('paid down');
      expect(await said(monthly)).toContain('does no more than cover its interest');
    }
  });

  it('reaches the projections page with its source, and says what it did', async () => {
    const { store } = await storeWith([acct('current', 'current'), acct('home-loan', 'mortgage')], async (s) => {
      await owes(s, 'home-loan', 90_000);
      await pays(s, 'current', 850, { category: 'mortgage-payment' });
    });
    const p = projections(store, new BalanceEngine(store), { months: 24 });
    expect(p.accounts.find((a) => a.id === 'home-loan')!.interest).toMatchObject({ value: 0.045, source: 'fallback' });
    expect(p.notes.join(' ')).toContain('Your mortgage is paid down');
    const { store: bare } = await storeWith([acct('current', 'current'), acct('home-loan', 'mortgage')], (s) => owes(s, 'home-loan', 90_000));
    const flat = projections(bare, new BalanceEngine(bare), { months: 24 });
    expect(flat.accounts.find((a) => a.id === 'home-loan')!.interest).toBeUndefined();
    expect(flat.notes.join(' ')).toContain('held flat');
  });

  it('reduces a joint mortgage only by your share of a sole-account payment, while deducting the full payment from cash', async () => {
    const setup = async (ownershipShare?: number) => {
      const accounts = [
        acct('current', 'current'),
        { ...acct('home-loan', 'mortgage'), interestRate: 4, ...(ownershipShare !== undefined ? { ownershipShare } : {}) },
      ];
      return storeWith(accounts, async (s) => {
        await owes(s, 'home-loan', 200_000);
        await paidOn(s, 'current', [0, 1, 2].flatMap((m) => [[m, 3_000, { category: 'salary' }], [m, -1_200, HOME], [m, -500, { category: 'groceries' }]]));
      });
    };
    const sole = await setup();
    const half = await setup(0.5);
    expect(debtPayment(half.store, half.store.account('home-loan')!, NOW)).toMatchObject({ monthly: 600, outflow: 1_200, inSpending: true });
    // Planning Lab seeds your half of the debt (£100k) with your half of the payment (£600), not £1,200.
    const plan = await defaultsOf(half.dir);
    expect(plan.inputs.debt.debts[0]).toMatchObject({ balance: 100_000, payment: 600 });
    // Projections reduces your half of the debt to exactly half of the sole mortgage's remaining debt while taking full £1,200/mo from sole cash.
    const soleEnd = projections(sole.store, new BalanceEngine(sole.store), { months: 60, units: 'nominal' }).series[0]!.points.at(-1)!;
    const halfEnd = projections(half.store, new BalanceEngine(half.store), { months: 60, units: 'nominal' }).series[0]!.points.at(-1)!;
    expect(Math.abs(halfEnd.debt - soleEnd.debt / 2)).toBeLessThan(5);
    expect(Math.abs(halfEnd.cash - soleEnd.cash)).toBeLessThan(5);
  });

  it('scales a joint credit card’s minimum payment by your share when no regular payment is recorded', async () => {
    const { dir } = await storeWith([acct('current', 'current'), { ...acct('card', 'credit_card'), ownershipShare: 0.5 }], async (s) => {
      await owes(s, 'card', 2_000);
      await s.upsertRecords('terms', [{ id: termsId('card', LAST, {}), accountId: 'card', asOf: LAST, rates: [{ applies: 'purchases', rate: 24 }], minimumPayment: 120, source: {}, createdAt: stamp }], 'test');
    });
    const plan = await defaultsOf(dir);
    expect(plan.inputs.debt.debts[0]).toMatchObject({ balance: 1_000, payment: 60 });
  });
});
