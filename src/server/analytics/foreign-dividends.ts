// Dividends a trading platform paid, split by the country of the company that paid them (docs/FORMULAS.md
// §20, "Foreign dividends on a platform"): what goes in TR 3 box 4, and what goes on the Foreign page or in
// TR 3 boxes 6 and 7. Read by the return for its boxes, and by what it says of other currencies.

import type { ReturnTrace } from '../../shared/api';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import type { Transaction } from '../../shared/schema';
import type { TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { gbpMinor, rowGbp, sumGbp } from './fx';

const inYear = (d: string | undefined, ty: TaxYear) => Boolean(d && d >= ty.start && d <= ty.end);

/** ISIN country prefixes and the three-letter codes the Foreign pages use. */
const COUNTRY: Record<string, string> = { US: 'USA', CA: 'CAN', IE: 'IRL', CH: 'CHE', NL: 'NLD', DE: 'DEU', FR: 'FRA', JP: 'JPN', AU: 'AUS', LU: 'LUX', KY: 'CYM', BM: 'BMU', JE: 'JEY', GG: 'GGY', IM: 'IMN', AN: 'CUW', DK: 'DNK', SE: 'SWE', NO: 'NOR', ES: 'ESP', IT: 'ITA', BE: 'BEL', FI: 'FIN', HK: 'HKG', SG: 'SGP', TW: 'TWN', KR: 'KOR', CN: 'CHN', IN: 'IND', BR: 'BRA', IL: 'ISR', MX: 'MEX', ZA: 'ZAF' };

export interface ForeignRow {
  country: string;
  /** What paid them, and those of it whose tax is in the account's currency, not already in pounds. */
  payments: Transaction[];
  taxed: Transaction[];
  isins: string[];
  grossMinor: number;
  taxMinor: number;
  trace: ReturnTrace[];
}

/**
 * Dividends paid on a trading platform, by the ISIN each payment carries: GB ones are UK dividends,
 * the rest foreign, by country, with the withholding tax taken off them (in pounds at the payment's
 * exchange rate). The platform's credit is after that tax, so the dividend is the credit plus the
 * tax. Used only when the payments add up, within 5p, to the platform's statement for the year.
 */
export function foreignDividends(store: Store, ty: TaxYear, lines: { accountId?: string; amount: number; source: string; label: string }[]) {
  const byAccount = new Map<string, { ukMinor: number; uk: Transaction[] }>();
  const rows = new Map<string, ForeignRow>();
  let grossMinor = 0;
  let taxMinor = 0;
  const trace: ReturnTrace[] = [];
  const taxTrace: ReturnTrace[] = [];
  let note: string | undefined;
  /** Platform dividends that could not be split by country, so stay in TR 3 box 4: each said, never hidden. */
  const unsplit: string[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    const account = l.accountId ? store.account(l.accountId) : undefined;
    if (!account || account.type !== 'gia' || seen.has(account.id)) continue;
    seen.add(account.id);
    // Each line of the account once: a statement stands for its payments, else the payments are the line.
    const ofAccount = lines.filter((x) => x.accountId === account.id);
    const lineTotal = ofAccount.reduce((a, x) => a + toMinor(x.amount), 0);
    const credits = store.transactions(account.id).filter((t) => inYear(t.date, ty) && t.amount > 0 && /^dividend/i.test(String(t.raw?.['Action'] ?? t.description)));
    const paid = credits.filter((t) => typeof t.raw?.['ISIN'] === 'string');
    const statement = ofAccount.some((x) => x.source === 'figure');
    const isinNet = sumGbp(store, paid);
    if (!paid.length || ofAccount.length > 1 || (!statement && (paid.length !== credits.length || isinNet !== lineTotal))) {
      unsplit.push(`${formatMoney(fromMinor(lineTotal))} of dividends in ${account.name} could not be split by the country of the company that paid them`);
      continue;
    }
    let ukMinor = 0;
    const uk: Transaction[] = [];
    const local = new Map<string, ForeignRow>();
    let total = 0;
    for (const t of paid) {
      const isin = String(t.raw!['ISIN']);
      const wht = Number(t.raw!['Withholding tax'] ?? 0) || 0;
      const rate = Number(t.raw!['Exchange rate'] ?? 0) || 0;
      const whtCcy = String(t.raw!['Currency (Withholding tax)'] ?? account.currency);
      // In pounds, or in the account's currency (as printed, else at the payment's own rate) and then in pounds.
      const whtMinor = whtCcy === 'GBP' ? toMinor(wht) : (gbpMinor({ amount: whtCcy === account.currency ? wht : rate > 0 ? wht * rate : 0 }, account, store.settings) ?? 0);
      const paidIn = rowGbp(store, t);
      const gross = paidIn + whtMinor;
      total += gross;
      const cc = isin.slice(0, 2).toUpperCase();
      if (cc === 'GB') {
        ukMinor += gross;
        uk.push(t);
        continue;
      }
      const code = COUNTRY[cc] ?? cc;
      const row = local.get(code) ?? local.set(code, { country: code, payments: [], taxed: [], isins: [], grossMinor: 0, taxMinor: 0, trace: [] }).get(code)!;
      if (!row.isins.includes(isin)) row.isins.push(isin);
      row.grossMinor += gross;
      row.taxMinor += whtMinor;
      row.payments.push(t);
      if (whtMinor && whtCcy !== 'GBP') row.taxed.push(t);
      row.trace.push({ label: `${t.description.replace(/^Dividend[^·]*·\s*/, '')}: ${formatMoney(fromMinor(paidIn))} paid in${whtMinor ? ` + ${formatMoney(fromMinor(whtMinor))} tax` : ''}`, amount: fromMinor(gross), date: t.date, ref: { type: 'transaction', id: t.id, accountId: t.accountId } });
    }
    // Only when the payments are the statement's dividends (or there is no statement): else leave the line as it is.
    if (l.source === 'figure' && Math.abs(total - toMinor(l.amount)) > 5) {
      unsplit.push(`${account.name}: its payments add up to ${formatMoney(fromMinor(total))} with the tax taken off them, not the statement’s ${formatMoney(l.amount)}, so its dividends are not split by country`);
      continue;
    }
    if (l.source === 'figure' && total !== toMinor(l.amount)) note = `${account.name}: its payments add up to ${formatMoney(fromMinor(total))} with the tax taken off them, the statement says ${formatMoney(l.amount)}; the difference is rounding`;
    byAccount.set(account.id, { ukMinor, uk });
    for (const r of local.values()) {
      const into = rows.get(r.country) ?? rows.set(r.country, { country: r.country, payments: [], taxed: [], isins: [], grossMinor: 0, taxMinor: 0, trace: [] }).get(r.country)!;
      into.isins.push(...r.isins.filter((i) => !into.isins.includes(i)));
      into.grossMinor += r.grossMinor;
      into.taxMinor += r.taxMinor;
      into.trace.push(...r.trace);
      into.payments.push(...r.payments);
      into.taxed.push(...r.taxed);
      grossMinor += r.grossMinor;
      taxMinor += r.taxMinor;
      trace.push(...r.trace);
      taxTrace.push({ label: `${r.country}: tax taken off`, amount: fromMinor(r.taxMinor) });
    }
  }
  const sorted = [...rows.values()].sort((a, b) => b.grossMinor - a.grossMinor);
  // What is left for TR 3 box 4: the UK part of a platform's dividends, and every line that is not split.
  const ukMinor = lines.reduce((x, l) => x + (byAccount.get(l.accountId ?? '')?.ukMinor ?? toMinor(l.amount)), 0);
  return { byAccount, rows: sorted, grossMinor, taxMinor, ukMinor, trace, taxTrace, note, unsplit };
}

/** TR 3 box 6 takes foreign dividends only up to £500, with total dividends within £500 (SA150). */
const SMALL_LIMIT = 500;

/** Whether the foreign dividends go in TR 3 boxes 6 and 7, not on the Foreign page. `others`: what TR 3 boxes 4 and 5 come to, in pounds. */
export const foreignOnIncomePage = (foreign: { grossMinor: number }, others: readonly number[]): boolean =>
  foreign.grossMinor > 0 && others.reduce((x, v) => x + toMinor(v), foreign.grossMinor) <= toMinor(SMALL_LIMIT);
