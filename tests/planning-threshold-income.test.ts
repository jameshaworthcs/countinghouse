// The income the Planning Lab tapers the pension allowance by, for contributions of more than you earn
// (docs/FORMULAS.md §23, "The pension allowance"). Every figure here is invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { emptyTaxInputs, taxOutcome, type TaxInputs } from '../src/shared/planning';

const tax = (x: Partial<TaxInputs>): TaxInputs => ({ ...emptyTaxInputs(2026), pensionMethod: 'relief-at-source', ...x });

describe('threshold income', () => {
  it('keeps contributions above earnings, which have no relief, so the allowance is tapered', () => {
    const o = taxOutcome(tax({ pay: 12_570, ukDividends: 230_000, pension: 60_000, employerPension: 40_000 }));
    // £242,570 less the £12,570 that has relief; £282,570 with the employer's is £22,570 over £260,000.
    expect(o.pension).toMatchObject({ thresholdIncome: 230_000, adjustedIncome: 282_570, tapered: true, allowance: 48_715 });
    // All £100,000 uses the allowance, relief or not, and what is over it is taxed at 45%.
    expect(o.pension).toMatchObject({ paidIn: 100_000, excess: 51_285, charge: 23_078.25 });
    expect(o.reliefAdded).toBe(2_514);
  });

  it('takes off up to £3,600 with no earnings, and all of a contribution within them', () => {
    expect(taxOutcome(tax({ ukDividends: 250_000, pension: 10_000 })).pension.thresholdIncome).toBe(246_400);
    expect(taxOutcome(tax({ ukDividends: 250_000, pension: 3_000 })).pension.thresholdIncome).toBe(247_000);
    expect(taxOutcome(tax({ pay: 230_000, pension: 40_000 })).pension).toMatchObject({ thresholdIncome: 190_000, tapered: false });
    // Profits are earnings; rent and interest are not.
    expect(taxOutcome(tax({ pay: 10_000, selfEmployment: 20_000, property: 150_000, interest: 60_000, pension: 50_000 })).pension.thresholdIncome).toBe(210_000);
  });

  it('is income less what has relief, never under nothing, for any income and contribution', () => {
    const pounds = fc.integer({ min: 0, max: 300_000 });
    fc.assert(
      fc.property(pounds, pounds, pounds, pounds, (pay, selfEmployment, ukDividends, pension) => {
        const relieved = Math.min(pension, Math.max(3_600, pay + selfEmployment));
        expect(taxOutcome(tax({ pay, selfEmployment, ukDividends, pension })).pension.thresholdIncome).toBe(Math.max(0, pay + selfEmployment + ukDividends - relieved));
      }),
      { numRuns: 300 },
    );
  });
});
