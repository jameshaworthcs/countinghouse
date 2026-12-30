// A quarter's rent may be in the year's rent, or from a second property. Keep both (FORMULAS.md §11).
import type { FigureOverlapWarning } from '../../shared/api';
import { formatSpan } from '../../shared/dates';
import type { Figure, FigureKind } from '../../shared/schema';
import type { TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { figureMinor } from './fx';

export const OVERLAP_LABELS: Partial<Record<FigureKind, string>> = {
  rental_income: 'Rental income',
  self_employment_income: 'Self-employment income',
  benefit_in_kind: 'Benefits in kind',
  gift_aid_donation: 'Gift Aid donations',
};

/** The caller already chose the year. On imports, date is the document's issue date, even
 * when it falls after the year. Gift Aid also has individual receipts with only that date. */
function periodOf(f: Figure, ty: TaxYear) {
  if (f.periodStart) {
    return { from: f.periodStart, to: f.periodEnd ?? (f.taxYear ? ty.end : (f.date ?? f.periodStart)) };
  }
  if (f.periodEnd) {
    // Include late accounting dates from 31 March, but stop at the statement's own end.
    const yearEnd = f.taxYear && f.periodEnd >= `${ty.startYear + 1}-03-31` && f.periodEnd <= ty.end;
    return { from: yearEnd ? ty.start : f.periodEnd, to: f.periodEnd };
  }
  if (f.date) {
    const receipt = f.kind === 'gift_aid_donation' && f.date >= ty.start && f.date < ty.end;
    if (!f.taxYear || !f.source.importId || receipt) return { from: f.date, to: f.date };
  }
  return { from: ty.start, to: ty.end };
}

/** One list per kind, after copies have been set aside. A payment can be in a statement, but two
 * payments on the same day are not evidence of an overlap. List each figure once per group. */
export function overlapWarning(
  store: Store,
  ty: TaxYear,
  lists: readonly Figure[][],
): FigureOverlapWarning | undefined {
  const groups: FigureOverlapWarning['groups'] = [];
  for (const list of lists) {
    const label = list[0] && OVERLAP_LABELS[list[0].kind];
    if (!label || list.length < 2) continue;
    const periods = list.flatMap((f) => {
      const { from, to } = periodOf(f, ty);
      if (f.amount === 0 || to < from || to < ty.start || from > ty.end || figureMinor(store, f) === null)
        return [];
      return [{ f, from, to }];
    });
    // Longest first on a tie so a statement starting on a payment's day includes that payment.
    periods.sort(
      (a, b) => a.from.localeCompare(b.from) || b.to.localeCompare(a.to) || a.f.id.localeCompare(b.f.id),
    );
    for (let i = 0; i < periods.length;) {
      const first = periods[i]!;
      let end = first.to;
      let next = i + 1;
      while (first.from < end && next < periods.length && periods[next]!.from <= end) {
        if (periods[next]!.to > end) end = periods[next]!.to;
        next++;
      }
      const group = periods.slice(i, next);
      i = next;
      // Separate lines on one form (e.g. a car and medical cover on a P11D) add up. A
      // different period on that same form, or another document, still needs checking.
      const id = first.f.source.importId;
      if (group.length === 1) continue;
      const sameForm =
        id && group.every((p) => p.f.source.importId === id && p.from === first.from && p.to === first.to);
      if (sameForm) continue;
      const documents = group.map(({ f, from, to }) => {
        const file = f.source.importId && store.imports.find((doc) => doc.id === f.source.importId)?.fileName;
        const name = [file, f.label].filter(Boolean).join(' · ');
        return `${name} (${formatSpan(from, to)})`;
      });
      groups.push({ label, documents });
    }
  }
  if (!groups.length) return undefined;
  return {
    message:
      'Your records add these figures together, but they cover some of the same days. Check whether one includes another or they are separate amounts, so nothing is counted twice.',
    groups: groups.sort((a, b) => a.label.localeCompare(b.label)),
  };
}
