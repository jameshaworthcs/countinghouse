// Class 4 National Insurance beside a job (docs/UK_RULES.md, "Class 4 beside a job"): the annual maximum of
// the Social Security (Contributions) Regulations 2001 reg 100, worked by its steps.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { emptyTaxInputs, rateSweep, taxOutcome, zoneAt, type TaxInputs } from '../src/shared/planning';

const tax = (x: Partial<TaxInputs>): TaxInputs => ({ ...emptyTaxInputs(2026), ...x });
const pounds = (max: number) => fc.integer({ min: 0, max }).map((n) => n * 12);

/** Reg 100(3), step by step, in pounds: limits £12,570 and £50,270, and Class 1 at 8% on monthly pay from £1,048 to £4,189. */
function byRegulation100(pay: number, profit: number): number {
  const class1 = (Math.max(0, Math.min(pay / 12, 4_189) - 1_048) * 0.08) * 12;
  const one = 50_270 - 12_570;
  const two = one * 0.06;
  const four = Math.max(0, two - class1);
  const five = (four * 100) / 6;
  const six = Math.max(0, Math.min(50_270, profit) - 12_570);
  const eight = Math.max(0, six - five) * 0.02;
  const nine = Math.max(0, profit - 50_270) * 0.02;
  return Math.min(six * 0.06 + nine, four + eight + nine);
}

describe('Class 4 beside a job', () => {
  it('has no main rate left to pay once Class 1 has reached the year’s maximum', () => {
    // Class 1 of £3,015.36 is over (£50,270 − £12,570) × 6% = £2,262, so profits pay 2%: £17,430 × 2%.
    const o = taxOutcome(tax({ pay: 50_268, selfEmployment: 30_000 }));
    expect(o.employeeNi).toBe(3_015.36);
    expect(o.class4).toBe(348.6);
  });

  it('pays the main rate as far as the maximum leaves it, and 2% on the rest', () => {
    // £30,000: Class 1 £1,393.92, leaving £868.08 at 6% (£14,468 of profit) and 2% on the other £2,962: £59.24.
    expect(taxOutcome(tax({ pay: 30_000, selfEmployment: 30_000 })).class4).toBe(927.32);
  });

  it('is unchanged with no Class 1, with little of it, and in what is taken altogether', () => {
    expect(taxOutcome(tax({ selfEmployment: 30_000 })).class4).toBe(1_045.8);
    expect(taxOutcome(tax({ pay: 12_000, selfEmployment: 60_000 })).class4).toBe(2_262 + 194.6);
    expect(taxOutcome(tax({ pay: 15_000, selfEmployment: 20_000 })).class4).toBe(445.8);
    const [job, both] = [taxOutcome(tax({ pay: 50_268 })), taxOutcome(tax({ pay: 50_268, selfEmployment: 30_000 }))];
    expect(both.deductions - job.deductions).toBeCloseTo(both.incomeTax - job.incomeTax + 348.6, 2);
  });

  it('follows the pay National Insurance is on: a sacrifice leaves more at the main rate', () => {
    const at = (pensionMethod: TaxInputs['pensionMethod']) => taxOutcome(tax({ pay: 42_000, pension: 12_000, pensionMethod, selfEmployment: 30_000 })).class4;
    expect(at('salary-sacrifice')).toBe(927.32);
    expect(at('net-pay')).toBe(taxOutcome(tax({ pay: 42_000, selfEmployment: 30_000 })).class4);
  });

  it('is the regulation’s steps, to the penny, for any pay and profit', () => {
    fc.assert(
      fc.property(pounds(10_000), pounds(10_000), fc.constantFrom(2025 as const, 2026 as const, 2027 as const), (pay, selfEmployment, taxYear) => {
        expect(Math.abs(taxOutcome(tax({ taxYear, pay, selfEmployment })).class4 - byRegulation100(pay, selfEmployment))).toBeLessThan(0.021);
      }),
      { numRuns: 500 },
    );
  });

  it('counts what more pay takes off Class 4 in the marginal rate', () => {
    // Past the maximum, 8p more of Class 1 takes 8p off Class 4 at 6% and puts that £1.33 of profit at 2%.
    const { zones } = rateSweep(tax({ selfEmployment: 60_000 }), 'pay', 60_000);
    expect(zoneAt(zones, 20_000)!.parts.ni).toBeCloseTo(0.08 - 0.08 * (1 - 0.02 / 0.06), 4);
    expect(zoneAt(zones, 45_000)!.parts.ni).toBeCloseTo(0.08, 4);
  });
});
