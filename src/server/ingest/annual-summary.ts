// A year in review from a bank or card: what was spent by category, and totals of money in and out,
// with no payment listed and no balance (docs/INGESTION.md, "Annual summaries"). There is nothing in it
// to record, as its payments are on the account's own statements, so it is filed. Its totals are
// compared with what the account has recorded for the same days, for you to know, and nothing more.

import { formatDate, isISODate, parseFlexibleDate, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, parseAmount, toMinor } from '../../shared/money';
import type { Account, Extraction, Transaction } from '../../shared/schema';

/** Did the reader find totals and nothing else on a document it calls an annual summary? */
export function isTotalsOnly(e: Extraction): boolean {
  return (
    e.documentType === 'annual_summary' &&
    !e.figures.length &&
    !e.hmrc.length &&
    !e.payslips.length &&
    !e.schedules.length &&
    e.accounts.every((a) => !a.transactions.length && !a.holdings.length && [a.closingBalance, a.openingBalance, a.cashBalance, a.contributionsToDate, a.governmentBonusToDate, a.taxYearContributions, a.taxYearInterest, a.annualIncome].every((v) => v === null))
  );
}

interface Period {
  from: ISODate;
  to: ISODate;
}

const RANGE = /(\d{1,2}(?:st|nd|rd|th)? [A-Za-z]{3,9} \d{4}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})\s*(?:to|until|[-–—])\s*(\d{1,2}(?:st|nd|rd|th)? [A-Za-z]{3,9} \d{4}|\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})/i;

/** The days it sums up: the account's period as read, else a range it prints, else the one year it names. */
export function summaryPeriod(e: Extraction): Period | undefined {
  const [a] = e.accounts;
  if (a?.periodStart && a.periodEnd) return { from: a.periodStart, to: a.periodEnd };
  const said = [e.nothingToRecord ?? '', ...e.printed.map((p) => `${p.section ?? ''} ${p.label} ${p.value}`), ...e.notes];
  for (const text of said) {
    const m = RANGE.exec(text);
    const [from, to] = [parseFlexibleDate(m?.[1], 'DMY'), parseFlexibleDate(m?.[2], 'DMY')];
    if (from && to && from <= to) return { from, to };
  }
  const years = new Set(said.flatMap((t) => [...t.matchAll(/(?<![\d/£.,-])(20\d{2})(?![\d/-]|[.,]\d)/g)].map((m) => m[1]!)));
  const [year] = years;
  if (years.size !== 1 || !year) return undefined;
  const whole = { from: `${year}-01-01`, to: `${year}-12-31` };
  return isISODate(whole.from) ? whole : undefined;
}

const OUT = /\b(spen[dt]|spending|purchases|paid out|money out|payments out|outgoings|debits)\b/i;
const IN = /\b(repaid|repayments?|paid in|money in|payments? in|payments? received|credits)\b/i;

/** The headline totals it prints: of money out, and of money in. */
export function summaryTotals(e: Extraction): { out?: number; in?: number } {
  const [a] = e.accounts;
  const labelled = (is: RegExp, not: RegExp) => {
    const values = e.printed.flatMap((p) => {
      const label = `${p.section ?? ''} ${p.label}`;
      const amount = /\btotals?\b/i.test(label) && is.test(label) && !not.test(label) ? parseAmount(p.value) : null;
      return amount === null ? [] : [Math.abs(amount)];
    });
    // Two different totals of one kind (this year's and last year's) say neither is the one.
    return new Set(values).size === 1 ? values[0] : undefined;
  };
  const out = a?.statedMoneyOut != null ? Math.abs(a.statedMoneyOut) : labelled(OUT, IN);
  const into = a?.statedMoneyIn != null ? Math.abs(a.statedMoneyIn) : labelled(IN, OUT);
  return { ...(out !== undefined ? { out } : {}), ...(into !== undefined ? { in: into } : {}) };
}

/** What it is, when the reader left that out: "An annual summary from Example Bank for 1 Jan 2025 to 31 Dec 2025: …". */
export function summaryWords(e: Extraction): string {
  const period = summaryPeriod(e);
  const from = e.institutionName ?? e.accounts[0]?.institutionName;
  const totals = summaryTotals(e);
  const amounts = [totals.out !== undefined ? `${formatMoney(totals.out)} out` : '', totals.in !== undefined ? `${formatMoney(totals.in)} in` : ''].filter(Boolean).join(' and ');
  return `An annual summary${from ? ` from ${from}` : ''}${period ? ` for ${formatDate(period.from)} to ${formatDate(period.to)}` : ''}: totals only${amounts ? ` (${amounts})` : ''}, with no list of payments and no balance.`.slice(0, 300);
}

/**
 * Its totals against the payments its account has recorded on the same days, in words; none when it
 * says no days or no total. Never a reason to hold it: a refund, a fee or a day posted either side of
 * the year can make the two differ.
 */
export function summaryAgainstRecorded(e: Extraction, account: Account, recorded: readonly Transaction[]): string | undefined {
  const period = summaryPeriod(e);
  const totals = summaryTotals(e);
  if (!period || (totals.out === undefined && totals.in === undefined)) return undefined;
  const rows = recorded.filter((t) => !t.pending && t.currency === account.currency && t.date >= period.from && t.date <= period.to);
  const days = `${formatDate(period.from)} to ${formatDate(period.to)}`;
  if (!rows.length) return `${account.name} has no payments recorded from ${days}, the days it sums up.`;
  const money = (v: number) => formatMoney(v, { currency: account.currency });
  const parts = (['out', 'in'] as const).flatMap((way) => {
    const printed = totals[way];
    if (printed === undefined) return [];
    const list = rows.filter((t) => (way === 'out' ? t.amount < 0 : t.amount > 0));
    const sum = Math.abs(list.reduce((s, t) => s + toMinor(t.amount), 0));
    const count = `${list.length} ${list.length === 1 ? 'payment' : 'payments'} ${way}`;
    return [sum === toMinor(printed) ? `its ${money(printed)} ${way} matches the ${count} recorded` : `it prints ${money(printed)} ${way}, and the ${count} recorded ${list.length === 1 ? 'comes' : 'come'} to ${money(fromMinor(sum))}`];
  });
  return `Against ${account.name} from ${days}: ${parts.join('; ')}.`;
}
