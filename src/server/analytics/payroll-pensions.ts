// Pension money paid through payroll (docs/FORMULAS.md §11, "Payroll pensions"): what each payslip
// took for the pension and what the employer added on top, and the rows in a pension account that are
// that money arriving there. A row is a payslip's when it is your deduction and the employer's together,
// to the penny, arriving within two months of the pay date. The money then belongs to the payslip's
// tax year, split as the payslip splits it, whenever the provider invested it.

import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import { addDays, maxDate, type ISODate } from '../../shared/dates';
import { toMinor } from '../../shared/money';
import type { Account, PayslipRecord, Transaction } from '../../shared/schema';
import { parseTaxYear } from '../../shared/uk';
import { namesOf } from '../employments';
import type { Store } from '../store';
import { employerCostsOf, payslipGaps } from './payslips';
import { payerKey } from './sources';

/** Days after a pay date within which its pension money arrives in the scheme. */
export const PAYROLL_ARRIVAL_DAYS = 62;
/** Days before a pay date a row may be dated: a scheme can date the money by the payroll's run. */
const EARLY_DAYS = 7;

const PENSION_LINE = /pension|superannuation|\bavc\b/i;
/** Rows that can be pension money arriving: contributions, the employer's, or not categorised yet. */
const ARRIVAL_CATEGORIES = new Set(['contribution', 'employer-contribution']);

/** One payslip's pension money, in pence. */
export interface PayslipPension {
  payslip: PayslipRecord;
  employmentId: string;
  employee: number;
  employer: number;
  /**
   * Set when `employee` is a rise in the year to date that can cover payslips not imported: the first day their
   * money can have reached the account.
   */
  coversSince?: ISODate;
}

export interface PayrollPensions {
  /** Each payslip with pension money, oldest first. */
  slips: PayslipPension[];
  /** Rows in pension accounts that are a payslip's pension money arriving, by transaction id. */
  paired: Map<string, PayslipPension>;
  /** The pension account each job pays into, by job id. */
  accountOf: Map<string, string>;
}

/** Pension accounts money can be paid into (not a State Pension or a defined-benefit scheme). */
export const contributoryPension = (a: Account) => ACCOUNT_TYPE_META[a.type].pension && a.type !== 'state_pension' && a.type !== 'db_pension';

/** A job's payslips with pension money: the deduction lines it prints, and the employer's from its year to date. */
function slipsOf(store: Store, employmentId: string): PayslipPension[] {
  const all = store.payslips.filter((p) => p.employmentId === employmentId).sort((a, b) => a.payDate.localeCompare(b.payDate) || a.id.localeCompare(b.id));
  const out: PayslipPension[] = [];
  for (const year of new Set(all.map((p) => p.taxYear))) {
    const list = all.filter((p) => p.taxYear === year);
    const afterGap = new Set(payslipGaps(list).map((g) => g.before.id));
    /** Whether the pay printed shows that no payslip is missing just before this one. */
    const followsOn = (p: PayslipRecord, i: number) => p.yearToDate.gross !== undefined && p.totals.payments !== undefined && (i === 0 || list[i - 1]!.yearToDate.gross !== undefined) && !afterGap.has(p.id);
    list.forEach((p, i) => {
      const lines = p.deductions.filter((d) => PENSION_LINE.test(d.label));
      const previous = i > 0 ? list[i - 1]!.yearToDate.pension : 0;
      const employee = lines.length
        ? lines.reduce((s, d) => s + toMinor(d.amount), 0)
        : p.yearToDate.pension !== undefined && previous !== undefined
          ? toMinor(p.yearToDate.pension) - toMinor(previous)
          : 0;
      const employer = toMinor(employerCostsOf(list, i).pension ?? 0);
      if (employee <= 0 && employer <= 0) return;
      const coversSince = lines.length || followsOn(p, i) ? undefined : i > 0 ? addDays(list[i - 1]!.payDate, 1) : maxDate(parseTaxYear(year)!.start, store.employment(employmentId)?.startedOn);
      out.push({ payslip: p, employmentId, employee: Math.max(0, employee), employer: Math.max(0, employer), ...(coversSince ? { coversSince } : {}) });
    });
  }
  return out;
}

/**
 * Each payslip paired with the first unused row of its money in the window after its pay date: your deduction and
 * the employer's in one row or, failing that, in a row each.
 */
function pair(slips: PayslipPension[], rows: Transaction[], used: ReadonlyMap<string, unknown>): Map<string, PayslipPension> {
  const out = new Map<string, PayslipPension>();
  for (const s of slips) {
    const want = s.employee + s.employer;
    const from = addDays(s.payslip.payDate, -EARLY_DAYS);
    const to = addDays(s.payslip.payDate, PAYROLL_ARRIVAL_DAYS);
    const find = (amount: number, category?: string) => rows.find((t) => !used.has(t.id) && !out.has(t.id) && t.date >= from && t.date <= to && toMinor(t.amount) === amount && (!category || t.category === category));
    const both = find(want);
    const yours = both ?? find(s.employee, 'contribution');
    const theirs = both ?? find(s.employer, 'employer-contribution');
    if (yours && theirs) for (const t of [yours, theirs]) out.set(t.id, s);
  }
  return out;
}

/**
 * A payslip's rise in the year to date can cover payslips not imported, whose money the account's own rows give as
 * well. Take it off the rise, but only when the rows since then prove to be that money: your contributions up to the
 * pay date add up to the rise to the penny, or are all of one amount and one more of it, this payslip's own, makes
 * the rise. Anything else is left to count in full, since counting too much is safer than too little.
 */
function withoutMissing(s: PayslipPension, rows: Transaction[], used: ReadonlyMap<string, unknown>): { slip: PayslipPension; ownMayBeIn: boolean } | undefined {
  const { payDate } = s.payslip;
  const before = rows.filter((t) => !used.has(t.id) && t.category === 'contribution' && t.date >= s.coversSince! && t.date <= payDate);
  if (!before.length) return undefined;
  const own = s.employee - before.reduce((sum, t) => sum + toMinor(t.amount), 0);
  if (own !== 0 && !before.every((t) => toMinor(t.amount) === own)) return undefined;
  return { slip: { ...s, employee: own }, ownMayBeIn: own > 0 && before.some((t) => t.date >= addDays(payDate, -EARLY_DAYS)) };
}

/**
 * Which pension account each job pays into, and the rows there that are its payslips' money: the
 * account the job names (`pensionAccountId`), else the one that names the job (`pension.employer`),
 * else the one where its payslips' money arrives (two payslips paired, or its only one).
 */
export function payrollPensions(store: Store): PayrollPensions {
  const accounts = store.accounts.filter(contributoryPension);
  const rows = new Map(accounts.map((a) => [a.id, store.transactions(a.id).filter((t) => t.amount > 0 && !t.transferGroup && (!t.category || ARRIVAL_CATEGORIES.has(t.category)))]));
  let slips: PayslipPension[] = [];
  const paired = new Map<string, PayslipPension>();
  const accountOf = new Map<string, string>();
  for (const job of store.employments) {
    const own = slipsOf(store, job.id);
    if (!own.length) continue;
    slips.push(...own);
    const named = accounts.find((a) => a.id === job.pensionAccountId) ?? accounts.find((a) => a.pension?.employer && namesOf(job).some((n) => payerKey(n) === payerKey(a.pension!.employer)));
    const tries = (named ? [named] : accounts).map((a) => ({ a, hits: pair(own, rows.get(a.id) ?? [], paired) }));
    const best = tries.sort((x, y) => new Set(y.hits.values()).size - new Set(x.hits.values()).size)[0];
    if (!best) continue;
    if (!named && new Set(best.hits.values()).size < Math.min(2, own.length)) continue;
    accountOf.set(job.id, best.a.id);
    for (const [id, s] of best.hits) paired.set(id, s);
  }
  const arrived = new Set(paired.values());
  slips = slips.map((s) => {
    const account = accountOf.get(s.employmentId);
    if (!s.coversSince || !account || arrived.has(s)) return s;
    // Another job paying into the account at the time: its money cannot be told from this one's.
    const shared = store.employments.some((job) => job.id !== s.employmentId && (accountOf.get(job.id) ?? job.pensionAccountId) === account && (job.startedOn ?? '') <= s.payslip.payDate && (job.endedOn ?? s.payslip.payDate) >= s.coversSince!);
    const found = shared ? undefined : withoutMissing(s, rows.get(account)!, paired);
    if (!found) return s;
    // What is left is this payslip's own money, which arrives as any payslip's does; unless one of those rows was it.
    if (!found.ownMayBeIn) for (const [id, slip] of pair([found.slip], rows.get(account)!, paired)) paired.set(id, slip);
    return found.slip;
  });
  return { slips, paired, accountOf };
}
