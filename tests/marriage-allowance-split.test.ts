// Marriage Allowance just over the basic rate limit (HMRC's "Calculate Tax and NIC", c4.75 to c4.76c and c5.52d): the
// personal allowance can cover the dividends, so that only interest within the savings allowance is over the limit.

import { describe, expect, it } from 'vitest';
import { computeTax, type TaxCalcInput } from '../src/shared/taxcalc';
import { taxYear } from '../src/shared/uk';

const tax = (input: Partial<TaxCalcInput> & { pay: number }, year = 2025) => {
  const { pay, ...rest } = input;
  return computeTax({ ty: taxYear(year), nonSavings: { employment: pay }, savings: 0, dividends: 0, ...rest });
};

describe('Marriage Allowance with dividends just over the basic rate limit', () => {
  it('is received when the personal allowance can cover the dividends', () => {
    for (const year of [2025, 2026]) {
      // £200 of the allowance goes on the dividends: (£50,000 - £12,370) x 20% = £7,526, less £252.
      const r = tax({ pay: 50_000, savings: 500, dividends: 200, marriageAllowance: 'received' }, year);
      expect(r).toMatchObject({ marriageAllowanceRefused: false, incomeTaxCharged: 7526, incomeTaxDue: 7274, allowanceUsed: { nonSavings: 12_370, savings: 0, dividends: 200 } });
      expect(r.reducers).toMatchObject([{ id: 'marriage-allowance', tax: -252 }]);
      // Without a claim the allowance stays where it saves most.
      expect(tax({ pay: 50_000, savings: 500, dividends: 200 }, year).incomeTaxDue).toBe(7486);
    }
  });

  it('is transferred on the same terms, so the personal allowance is the lower one', () => {
    // £11,310 of allowance: £48,700 + £500 + £200 - £11,310 = £38,090, over £37,700 by less than the interest.
    expect(tax({ pay: 48_700, savings: 500, dividends: 200, marriageAllowance: 'transferred' })).toMatchObject({ marriageAllowanceRefused: false, personalAllowance: 11_310, incomeTaxDue: 7478 });
  });

  it('is still refused when some income must be taxed above the basic rate', () => {
    // Pay alone is over the limit; interest is over the savings allowance; dividends are over £1,260.
    expect(tax({ pay: 50_271, marriageAllowance: 'received' }).marriageAllowanceRefused).toBe(true);
    expect(tax({ pay: 50_000, savings: 900, dividends: 200, marriageAllowance: 'received' }).marriageAllowanceRefused).toBe(true);
    expect(tax({ pay: 48_800, savings: 500, dividends: 1300, marriageAllowance: 'received' }).marriageAllowanceRefused).toBe(true);
    expect(tax({ scottish: true, pay: 43_700, savings: 500, dividends: 200, marriageAllowance: 'received' }).marriageAllowanceRefused).toBe(true);
  });
});
