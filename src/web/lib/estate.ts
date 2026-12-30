// What the Overview says of the days its estate value leaves something out: an account with no data
// yet, or a balance in a currency with no exchange rate (docs/FORMULAS.md §9).

import type { EstateSeriesResponse, SummaryResponse } from '../../shared/api';

/** The sampled dates each incomplete stretch takes in, as index ranges, with what it leaves out and why. */
export function partialStretches(d: Pick<EstateSeriesResponse, 'dates' | 'incomplete'>): { from: number; to: number; label: string }[] {
  return d.incomplete.flatMap((s) => {
    const from = d.dates.findIndex((x) => x >= s.from);
    const after = d.dates.findIndex((x) => x > s.to);
    const to = (after < 0 ? d.dates.length : after) - 1;
    if (from < 0 || to < from) return [];
    const names = s.accounts.filter((a) => !a.noRate).map((a) => a.name);
    const who = names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and ');
    const currencies = [...new Set(s.accounts.flatMap((a) => a.noRate ?? []))].sort().join(' and ');
    return [{ from, to, label: [who && `No data yet for ${who}`, currencies && `No exchange rate for ${currencies}`].filter(Boolean).join('. ') }];
  });
}

/** Why the Overview has no change to show: what would bring one. */
export function changesHint(deltas: SummaryResponse['deltas']): string {
  const currencies = [...new Set(deltas.flatMap((d) => d.missingRates ?? []))].sort();
  return currencies.length ? `Changes need an exchange rate for ${currencies.join(' and ')}.` : 'Changes show once every account has data from before then.';
}
