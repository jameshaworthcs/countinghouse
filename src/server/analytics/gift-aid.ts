// What was paid under Gift Aid in a tax year, for the return and its preparation (docs/FORMULAS.md §20).

import { fromMinor } from '../../shared/money';
import type { TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { giftAid } from './allowances';
import { sumFiguresGbp } from './fx';
import { figuresOnce } from './sources';

/** `giftAid`, with a document's figure and a dated copy of it counted once. */
export function giftAidOnce(store: Store, ty: TaxYear): ReturnType<typeof giftAid> {
  const gift = giftAid(store, ty);
  const figures = figuresOnce(store, ty, 'gift_aid_donation');
  return { ...gift, figures, paid: fromMinor(gift.aided.reduce((sum, t) => sum + t.giftPence, 0) + sumFiguresGbp(store, figures)) };
}
