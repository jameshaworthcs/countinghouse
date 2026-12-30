// A tax figure added by hand (Settings → Tax documents): its amount as a document prints it, and a tax year
// there is, so it is on the return it is for. Every figure is invented.

import { expect, it } from 'vitest';
import { NOT_A_TAX_YEAR, NOT_AN_AMOUNT, taxFigureErrorsOf, taxFigureOf } from '../src/web/lib/amount-forms';

const taxYear = '2025/26';

it('reads an amount as a P60 prints it, and a refund as a minus', () => {
  for (const [amount, n] of [['28,450.00', 28_450], ['£28,450.75', 28_450.75], ['1234.5', 1234.5], ['-120.50', -120.5], ['0', 0]] as const) {
    expect(taxFigureOf({ amount, taxYear }), amount).toEqual({ amount: n, taxYear });
    expect(taxFigureErrorsOf({ amount, taxYear }), amount).toEqual({});
  }
});

it('says what is wrong with an amount, and does not guess at it', () => {
  for (const amount of ['28,45', '12.345', 'about 500']) {
    expect(taxFigureOf({ amount, taxYear }), amount).toBeNull();
    expect(taxFigureErrorsOf({ amount, taxYear }), amount).toEqual({ amount: NOT_AN_AMOUNT });
  }
});

it('takes only a tax year there is: a figure under another is on no return', () => {
  expect(taxFigureOf({ amount: '500', taxYear: ' 2025/26 ' })).toEqual({ amount: 500, taxYear });
  expect(taxFigureOf({ amount: '500', taxYear: '1999/00' })).toEqual({ amount: 500, taxYear: '1999/00' });
  for (const year of ['2025/27', '2025/25', '2025-26', '2025']) {
    expect(taxFigureOf({ amount: '500', taxYear: year }), year).toBeNull();
    expect(taxFigureErrorsOf({ amount: '500', taxYear: year }), year).toEqual({ taxYear: NOT_A_TAX_YEAR });
  }
});

it('is not ready while either is empty, and finds nothing wrong yet', () => {
  for (const r of [{ amount: '', taxYear }, { amount: '500', taxYear: '' }]) {
    expect(taxFigureOf(r)).toBeNull();
    expect(taxFigureErrorsOf(r)).toEqual({});
  }
});
