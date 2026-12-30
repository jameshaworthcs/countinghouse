// Which figures count for a job's tax year when several documents state it (docs/FORMULAS.md §11,
// "One source per employer and year").
//
// A job's pay for a year can be stated by its P60, its P45, HMRC's taxable-income pages and the
// payslips themselves. Adding them up counted one job two or three times; taking any year-to-date
// page as if it were a P60 froze that employer's pay at the page's date. So each employer's year has
// candidate sources, all of them kept and shown, and exactly one counts (`chooseSource`):
//
//   1. your own figure, typed in Settings → Tax documents;
//   2. a document for the whole tax year: a P60, or HMRC's figure for a finished year;
//   3. otherwise the most recent of the rest, as at its latest date: a document's figure to date (a
//      P45, an HMRC page) or the payslips so far. On the same date a document, which states the
//      total, wins over a sum of payslips.

import { diffDays, formatDate, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import type { Employment, Figure, FigureKind, HmrcRecord, PayslipRecord, ReturnEntry } from '../../shared/schema';
import type { TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { matchEmployment, namesOf } from '../employments';
import { sumFiguresGbp } from './fx';
import { countedSoFar, payslipOf } from './payslips';

/** An employer's name reduced for comparing: "Larchwood Data Ltd" and "LARCHWOODDATA" are one. */
export const payerKey = (name: string | undefined) =>
  (name ?? '')
    .toLowerCase()
    .replace(/\b(ltd|limited|plc|llp|uk)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

/**
 * An employer PAYE reference tidied for comparing: "123 AB456", "123/AB456", "123 / ab456" and "123AB456"
 * are "123/AB456". Anything else in the field (a company number, say) is not one: undefined. With nothing
 * between its parts it must be one or two letters, then at most six digits: all digits can be another number,
 * and "123PA00012345" is HMRC's Accounts Office reference.
 */
export function payeReference(text: string | undefined): string | undefined {
  const m = /^\s*(\d{3})\s*[/ ]\s*([A-Za-z0-9]{1,10})\s*$/.exec(text ?? '') ?? /^\s*(\d{3})([A-Za-z]{1,2}\d{1,6}[A-Za-z]?)\s*$/.exec(text ?? '');
  return m ? `${m[1]}/${m[2]!.toUpperCase()}` : undefined;
}

/**
 * A payslip's figure (one pay period) rather than a P60's (the whole year): by the document it came
 * from, else by a period much shorter than a year.
 */
export function isPayslipFigure(store: Store, f: Figure): boolean {
  const doc = f.source.importId ? store.imports.find((i) => i.id === f.source.importId)?.documentType : undefined;
  if (doc) return doc === 'payslip';
  return Boolean(f.periodStart && f.periodEnd && diffDays(f.periodStart, f.periodEnd) < 200);
}

/** A job's part of the keys of its Employment page on a return ("SA102:job-oak:1"). */
export const jobSlug = (key: string): string => key.replace(/[^a-z0-9-]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

/** The figures that make up a job's tax year. */
export const PAY_KINDS = ['gross_pay', 'tax_deducted', 'national_insurance', 'student_loan_deducted'] as const satisfies readonly FigureKind[];
export type PayKind = (typeof PAY_KINDS)[number];

/** Words that name a Postgraduate Loan: its repayments have a box of their own on a P60 and on the return. */
const POSTGRADUATE = /postgrad|\bPGL\b/i;
/** A loan figure that is a Postgraduate Loan's, not a student loan's (its label is the document's own words). */
export const isPostgraduateLoan = (f: Pick<Figure, 'kind' | 'label'>): boolean => f.kind === 'student_loan_deducted' && POSTGRADUATE.test(f.label);

/** A figure belongs to a tax year by its label, else by the day it ends. */
export const figureInYear = (f: Figure, ty: TaxYear) => f.taxYear === ty.label || (!f.taxYear && Boolean((f.periodEnd ?? f.date) && (f.periodEnd ?? f.date)! >= ty.start && (f.periodEnd ?? f.date)! <= ty.end));

/**
 * Which figures are one employer's: the names and PAYE references that occur together on a figure
 * belong to one employer, so a P60 under "Halden Systems Limited" and an HMRC page under "HALDEN SYSTEMS LIMITED, 123/AB456"
 * are the same job. Names are compared reduced (`payerKey`).
 */
export class Employers {
  private parent = new Map<string, string>();
  private names = new Map<string, Map<string, number>>();
  private refs = new Map<string, string>();

  constructor(figures: Pick<Figure, 'payer' | 'payerReference'>[]) {
    for (const f of figures) {
      const name = payerKey(f.payer);
      const ref = payeReference(f.payerReference);
      const nodes = [name ? `n:${name}` : null, ref ? `r:${ref}` : null].filter((x): x is string => x !== null);
      for (const n of nodes) this.find(n);
      if (nodes.length === 2) this.union(nodes[0]!, nodes[1]!);
    }
    for (const f of figures) {
      const node = this.nodeOf(f);
      if (!node) continue;
      const root = this.find(node);
      if (f.payer) {
        const counts = this.names.get(root) ?? this.names.set(root, new Map()).get(root)!;
        counts.set(f.payer, (counts.get(f.payer) ?? 0) + 1);
      }
      const ref = payeReference(f.payerReference);
      if (ref && !this.refs.has(root)) this.refs.set(root, ref);
    }
  }

  private find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let r = x;
    while (this.parent.get(r) !== r) r = this.parent.get(r)!;
    this.parent.set(x, r);
    return r;
  }

  private union(a: string, b: string) {
    const [ra, rb] = [this.find(a), this.find(b)];
    if (ra !== rb) this.parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }

  private nodeOf(f: Pick<Figure, 'payer' | 'payerReference'>): string | null {
    const ref = payeReference(f.payerReference);
    if (ref) return `r:${ref}`;
    const name = payerKey(f.payer);
    return name ? `n:${name}` : null;
  }

  /** The employer a figure is from: one key per employer, whatever name or reference it came under. */
  keyOf(f: Pick<Figure, 'payer' | 'payerReference'>): string {
    const node = this.nodeOf(f);
    return node ? this.find(node) : '';
  }

  /** The employer a name belongs to (the payslips' or the bank's name for it). */
  keyOfName(name: string | undefined): string {
    const key = payerKey(name);
    return key ? this.find(`n:${key}`) : '';
  }

  /** Every name the employer's figures give it, most used first. */
  namesOf(key: string): string[] {
    return [...(this.names.get(key) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([n]) => n);
  }

  referenceOf(key: string): string | undefined {
    return this.refs.get(key);
  }
}

/** One document's (or the payslips', or your own) statement of a figure for a job's tax year. */
export interface PaySource {
  /** `year`: a document for the whole tax year; `to-date`: one for the year so far; `payslips`: the payslips added up; `yours`: typed by you. */
  kind: 'yours' | 'year' | 'to-date' | 'payslips';
  /** How it is described: "P60", "the whole year", "to 27 Jul 2026", "3 payslips so far", "your figure". */
  label: string;
  /** The day it is true at: the end of what it covers, or the last payslip's date. */
  asOf: ISODate;
  /** The whole year's figure: nothing more will come for this job and year. */
  final: boolean;
  amount: number;
  figures: Figure[];
  /** HMRC's records of the job's payments it adds up (its figures are then none). */
  records?: Extract<HmrcRecord, { type: 'payment' }>[];
  /** The payslip whose year-to-date column it is (its figures are then none). */
  payslipId?: string;
  /** That column's own amount and the day of its payslip: the rest of the source's is `later`. */
  payslip?: { amount: number; date: ISODate };
  /** Figures of payslips paid after it that do not print one, counted on top. */
  later?: Figure[];
  /** The import it came from (none for payslips, which are several, or for your own). */
  importId?: string;
}

/** A job's tax year: for each kind of figure, the source that counts and the others that state it. */
export interface EmployerYear {
  key: string;
  /** The job (employments.json), when the figures are under one. */
  employmentId?: string;
  /** The keys its figures have, or had, while under no job: its names' and PAYE references' (`jobEntries`). */
  before?: string[];
  /** Benefits in kind it gave, each on one job's page at most. */
  benefits?: Figure[];
  /** The day the job ended, when HMRC or you say it has. */
  endedOn?: string;
  /** The employer's name: its P60's, else the name its figures use most. */
  payer: string;
  /** Every name its figures give it. */
  names: string[];
  payeReference?: string;
  chosen: Partial<Record<PayKind, PaySource>>;
  /** Every source for each kind, the one that counts first. */
  sources: Partial<Record<PayKind, PaySource[]>>;
  /** Its Postgraduate Loan repayments, where a document gives them apart: never in `student_loan_deducted`. The one that counts first. */
  postgraduateLoan?: PaySource[];
  /** Its student loan comes from payslips that take a Postgraduate Loan too, so the one amount may hold both. */
  loansTogether?: boolean;
}

/** Figures added up in pounds, each from its own currency (fx.ts). */
const sum = (store: Store, figures: Figure[]) => fromMinor(sumFiguresGbp(store, figures));
const latest = (dates: (string | undefined)[]) => dates.filter((d): d is string => Boolean(d)).sort().at(-1);

/** The amount an HMRC payment record gives for a kind of pay figure (taxable pay, tax, NI). */
const paymentAmount = (r: Extract<HmrcRecord, { type: 'payment' }>, kind: PayKind): number | undefined => (kind === 'gross_pay' ? r.taxablePay : kind === 'tax_deducted' ? r.tax : kind === 'national_insurance' ? r.ni : undefined);

/** The day a job ended: yours, else HMRC's (its employment page, or the account's "employment ended"). */
export function jobEndedOn(store: Store, employmentId: string | undefined): string | undefined {
  if (!employmentId) return undefined;
  const yours = store.employment(employmentId)?.endedOn;
  if (yours) return yours;
  return latest(
    store.hmrc.flatMap((r) => (r.employmentId !== employmentId ? [] : r.type === 'employment' && r.endedOn ? [r.endedOn] : r.type === 'event' && r.event === 'ended' ? [r.date] : [])),
  );
}

/**
 * The candidate sources for one job's figures of one kind in one tax year: its payslips, each
 * document, your own figures, and HMRC's record of its payments. A document (or HMRC's record) to a
 * day on or after the job ended is final for the year: nothing more comes from a job you left.
 */
export function candidateSources(store: Store, figures: Figure[], ty: TaxYear, extra: { payments?: Extract<HmrcRecord, { type: 'payment' }>[]; kind?: PayKind; endedOn?: string | undefined; slips?: PayslipRecord[] } = {}): PaySource[] {
  const out: PaySource[] = [];
  const ended = extra.endedOn && extra.endedOn >= ty.start && extra.endedOn <= ty.end ? extra.endedOn : undefined;
  const payslips = figures.filter((f) => isPayslipFigure(store, f));
  if (payslips.length) {
    const periods = new Set(payslips.map((f) => `${f.periodStart ?? ''}|${f.periodEnd ?? f.date ?? ''}`)).size;
    out.push({ kind: 'payslips', label: `${periods} payslip${periods === 1 ? '' : 's'}, so far`, asOf: latest(payslips.map((f) => f.date ?? f.periodEnd)) ?? ty.end, final: false, amount: sum(store, payslips), figures: payslips });
  }
  // A figure you typed for the year (Settings → Tax documents): not a payslip, from no document.
  const yours = figures.filter((f) => !f.source.importId && !isPayslipFigure(store, f));
  if (yours.length) out.push({ kind: 'yours', label: 'your figure', asOf: latest(yours.map((f) => f.periodEnd)) ?? ty.end, final: true, amount: sum(store, yours), figures: yours });
  const byImport = new Map<string, Figure[]>();
  for (const f of figures) if (f.source.importId && !isPayslipFigure(store, f)) (byImport.get(f.source.importId) ?? byImport.set(f.source.importId, []).get(f.source.importId)!).push(f);
  for (const [importId, list] of byImport) {
    const end = latest(list.map((f) => f.periodEnd ?? (f.periodStart ? undefined : ty.end)));
    const whole = !end || end >= ty.end;
    const p60 = store.imports.find((i) => i.id === importId)?.documentType === 'p60';
    out.push({
      kind: whole ? 'year' : 'to-date',
      label: p60 ? 'P60' : whole ? 'the whole year' : `to ${formatDate(end)}`,
      asOf: whole ? ty.end : end,
      final: whole || Boolean(ended && end >= ended),
      amount: sum(store, list),
      figures: list,
      importId,
    });
  }
  const payments = (extra.payments ?? []).filter((r) => extra.kind && paymentAmount(r, extra.kind) !== undefined);
  if (payments.length && extra.kind) {
    const asOf = latest(payments.map((r) => r.payDate))!;
    const minor = payments.reduce((x, r) => x + toMinor(paymentAmount(r, extra.kind!)!), 0);
    out.push({ kind: 'to-date', label: `HMRC to ${formatDate(asOf)}`, asOf, final: Boolean(ended && asOf >= ended), amount: fromMinor(minor), figures: [], records: payments });
  }
  // The payroll's own count: the year to date on the job's latest payslip that prints it, with any
  // payslips after it that do not (analytics/payslips.ts). Its pay is taxable pay.
  if (extra.slips?.length && extra.kind) {
    const ytd = countedSoFar(store, extra.slips, extra.kind, payslips);
    if (ytd) out.push({ kind: 'to-date', label: `year to date on the payslip of ${formatDate(ytd.payslip.payDate)}${ytd.later.length ? `, and ${ytd.later.length} payslip${ytd.later.length === 1 ? '' : 's'} after it` : ''}`, asOf: ytd.asOf, final: Boolean(ended && ytd.asOf >= ended), amount: ytd.amount, figures: [], payslipId: ytd.payslip.id, payslip: { amount: ytd.printed, date: ytd.payslip.payDate }, ...(ytd.later.length ? { later: ytd.later } : {}), ...(ytd.payslip.source.importId ? { importId: ytd.payslip.source.importId } : {}) });
  }
  return out;
}

/** The source that counts, of several stating one figure (the rules at the top of this file). */
export function chooseSource(store: Store, candidates: PaySource[]): PaySource | undefined {
  const rank = (s: PaySource) => (s.kind === 'yours' ? 3 : s.kind === 'year' ? 2 : 0);
  const p60 = (s: PaySource) => (s.importId && store.imports.find((i) => i.id === s.importId)?.documentType === 'p60' ? 1 : 0);
  return [...candidates].sort(
    (a, b) =>
      rank(b) - rank(a) ||
      p60(b) - p60(a) ||
      b.asOf.localeCompare(a.asOf) ||
      // On the same date: a document (or HMRC's record) over the payslips, then a document over
      // HMRC's record, then the later import.
      Number(b.kind !== 'payslips') - Number(a.kind !== 'payslips') ||
      Number(Boolean(b.importId)) - Number(Boolean(a.importId)) ||
      (b.importId ?? '').localeCompare(a.importId ?? ''),
  )[0];
}

/**
 * Every job's tax year in `ty`, with the source of each figure that counts. A job is its figures'
 * `employmentId`; figures under none are grouped by name and PAYE reference (`Employers`), and go with the
 * one job of yours they name when it has figures of its own in the year. A payslip in
 * full under none goes with its own figures, else with the job of yours it names, else by its name.
 */
export function employerYears(store: Store, ty: TaxYear, kinds: readonly PayKind[] = PAY_KINDS): EmployerYear[] {
  const figures = store.figures.filter((f) => (kinds as readonly string[]).includes(f.kind) && figureInYear(f, ty));
  const payments = store.hmrc.filter((r): r is Extract<HmrcRecord, { type: 'payment' }> => r.type === 'payment' && r.taxYear === ty.label);
  const slips = store.payslips.filter((p) => p.taxYear === ty.label).sort((a, b) => a.payDate.localeCompare(b.payDate) || a.id.localeCompare(b.id));
  const ofRecord = (r: { employer?: string | undefined; payeReference?: string | undefined }) => ({ payer: r.employer, payerReference: r.payeReference });
  const employers = new Employers([...figures.filter((f) => !f.employmentId), ...[...payments, ...slips].filter((r) => !r.employmentId).map(ofRecord)]);
  // Figures under no job (typed in Settings, say) are a job's when they name it and it has its own in the year:
  // as a second employer they would count its pay twice. A name two jobs share, or one that goes with another
  // PAYE reference than the job's, is nobody's.
  const inJobs = new Set([...figures, ...payments, ...slips].flatMap((r) => r.employmentId ?? []));
  const jobsNamed = new Map<string, Set<string>>();
  for (const who of [...figures, ...payments.map((r) => ({ ...r, ...ofRecord(r) }))]) {
    if (who.employmentId) continue;
    const job = matchEmployment(store.employments, { employer: who.payer ?? '', payeReference: who.payerReference })?.employment;
    const key = employers.keyOf(who);
    const ref = employers.referenceOf(key);
    if (job && inJobs.has(job.id) && !(ref && job.payeReference && ref !== job.payeReference)) (jobsNamed.get(key) ?? jobsNamed.set(key, new Set()).get(key)!).add(job.id);
  }
  const placed = (key: string) => (jobsNamed.get(key)?.size === 1 ? `job:${[...jobsNamed.get(key)!][0]!}` : `name:${key}`);
  const keyOf = (f: Figure) => (f.employmentId ? `job:${f.employmentId}` : placed(employers.keyOf(f)));
  const keyOfRecord = (r: Parameters<typeof ofRecord>[0] & { employmentId?: string | undefined }) => (r.employmentId ? `job:${r.employmentId}` : placed(employers.keyOf(ofRecord(r))));
  const keyOfSlip = (p: PayslipRecord) => {
    const own = p.employmentId ? undefined : figures.find((f) => payslipOf(store, [f]) === p);
    const job = p.employmentId ?? (own ? own.employmentId : matchEmployment(store.employments, p)?.employment.id);
    return job ? `job:${job}` : own ? keyOf(own) : keyOfRecord(p);
  };
  const groups = new Map<string, { figures: Figure[]; payments: typeof payments; slips: PayslipRecord[] }>();
  const group = (key: string) => groups.get(key) ?? groups.set(key, { figures: [], payments: [], slips: [] }).get(key)!;
  for (const f of figures) group(keyOf(f)).figures.push(f);
  for (const r of payments) group(keyOfRecord(r)).payments.push(r);
  // A job that only a payslip in full shows: its year to date is a source too.
  for (const p of slips) group(keyOfSlip(p)).slips.push(p);
  const out: EmployerYear[] = [];
  for (const [key, g] of groups) {
    const employmentId = key.startsWith('job:') ? key.slice(4) : undefined;
    const job = store.employment(employmentId);
    const endedOn = jobEndedOn(store, employmentId);
    const chosen: EmployerYear['chosen'] = {};
    const sources: EmployerYear['sources'] = {};
    const countedFirst = (candidates: PaySource[]) => {
      const pick = chooseSource(store, candidates)!;
      return [pick, ...candidates.filter((c) => c !== pick)];
    };
    const wholeYear = (s: PaySource) => s.kind === 'year' || s.kind === 'yours';
    const pgFigures = g.figures.filter(isPostgraduateLoan);
    const postgraduateLoan = pgFigures.length ? countedFirst(candidateSources(store, pgFigures, ty, { endedOn })) : undefined;
    for (const kind of kinds) {
      const of = g.figures.filter((f) => f.kind === kind && !isPostgraduateLoan(f));
      const candidates = candidateSources(store, of, ty, { payments: g.payments, kind, endedOn, slips: g.slips });
      // A document for the year with a Postgraduate Loan and no student loan: what its payslips call a student loan is that.
      if (!candidates.length || (kind === 'student_loan_deducted' && postgraduateLoan && wholeYear(postgraduateLoan[0]!) && !candidates.some(wholeYear))) continue;
      sources[kind] = countedFirst(candidates);
      chosen[kind] = sources[kind][0]!;
    }
    if (!Object.keys(chosen).length && !postgraduateLoan) continue;
    const loan = chosen.student_loan_deducted;
    const loansTogether = Boolean(loan && (loan.payslipId || loan.kind === 'payslips') && g.slips.some((p) => p.deductions.some((d) => POSTGRADUATE.test(d.label))));
    const named = [...new Set([...(job ? [job.employer, ...job.aliases] : []), ...g.figures.flatMap((f) => (f.payer ? [f.payer] : [])), ...g.payments.flatMap((r) => (r.employer ? [r.employer] : []))])];
    const yearName = job?.employer ?? (chosen.gross_pay?.kind === 'year' || chosen.gross_pay?.kind === 'yours' ? chosen.gross_pay.figures.find((f) => f.payer)?.payer : undefined) ?? (key.startsWith('name:') ? employers.namesOf(key.slice(5))[0] : undefined) ?? named[0] ?? '';
    const ref = job?.payeReference ?? (key.startsWith('name:') ? employers.referenceOf(key.slice(5)) : undefined);
    const refs = [job?.payeReference, ...g.figures.map((f) => f.payerReference), ...g.payments.map((r) => r.payeReference)].flatMap((r) => payeReference(r) ?? []);
    const before = employmentId ? [...new Set([...named.flatMap((name) => (payerKey(name) ? [`name:n:${payerKey(name)}`] : [])), ...refs.map((r) => `name:r:${r}`)])] : [];
    out.push({ key, ...(employmentId ? { employmentId } : {}), ...(before.length ? { before } : {}), ...(endedOn ? { endedOn } : {}), payer: yearName, names: named, ...(ref ? { payeReference: ref } : {}), chosen, sources, ...(postgraduateLoan ? { postgraduateLoan } : {}), ...(loansTogether ? { loansTogether } : {}) });
  }
  // Benefits in kind go where pay under the same name or PAYE reference does; else to the one job they name.
  // Whose each is by its copies too: one for the year that names no job is the job's whose dated copy it stands for.
  const benefits = [...eachOnce(store.figures.filter((f) => f.kind === 'benefit_in_kind' && figureInYear(f, ty)), ty, store.employments).whose];
  const unlinked = [...figures.map((f) => ({ f, who: f, key: keyOf(f) })), ...payments.map((r) => ({ f: r, who: ofRecord(r), key: keyOfRecord(r) })), ...slips.map((p) => ({ f: p, who: ofRecord(p), key: keyOfSlip(p) }))].filter((x) => !x.f.employmentId);
  const together = benefits.length ? new Employers([...unlinked.map((x) => x.who), ...benefits.flatMap(([, who]) => (who.employmentId ? [] : [who]))]) : undefined;
  for (const [f, who] of benefits) {
    const root = together!.keyOf(who);
    const isNamed = (y: EmployerYear) => Boolean(y.before?.includes(`name:n:${payerKey(who.payer)}`));
    // Its own reference first: two jobs under one name are one employer here, which has the first one's. So of
    // a name two jobs share, a reference another figure gives says nothing of this one.
    const ref = payeReference(who.payerReference) ?? (out.filter((y) => y.employmentId && isNamed(y)).length > 1 ? undefined : together!.referenceOf(root));
    const only = (list: EmployerYear[]) => (list.length === 1 ? list[0] : undefined);
    const jobs = out.filter((y) => y.employmentId && !(ref && y.payeReference && y.payeReference !== ref));
    const paid = new Set(root ? unlinked.filter((x) => together!.keyOf(x.who) === root).map((x) => x.key) : []);
    // Two jobs under this name with this reference: neither says which gave it, so it is asked about.
    const given = payeReference(who.payerReference);
    const same = store.employments.filter((e) => given && e.payeReference === given && namesOf(e).some((name) => payerKey(name) && payerKey(name) === payerKey(who.payer)));
    const named = same.length > 1 ? undefined : matchEmployment(store.employments, { employer: who.payer ?? '', payeReference: who.payerReference })?.employment.id;
    const page = who.employmentId
      ? out.find((y) => y.employmentId === who.employmentId)
      : paid.size
        ? only(out.filter((y) => paid.has(y.key)))
        : (jobs.find((y) => y.employmentId === named) ?? only(jobs.filter((y) => isNamed(y) || y.before?.some((k) => k === `name:r:${ref}`))));
    if (page) (page.benefits ??= []).push(f);
  }
  return out.sort((a, b) => a.payer.localeCompare(b.payer));
}

/** Why a copy is in no total, as Settings → Tax documents says it. */
export const SAYS_AGAIN = 'Looks like a copy of another figure here, so it is not in the total. Delete it if it is one.';
/** Kinds a statement gives as one amount for its days, so one for days inside another's is part of it. */
const RUNNING: ReadonlySet<FigureKind> = new Set(['interest_paid', 'interest_tax_deducted', 'dividends_paid', 'pension_contribution_employee', 'pension_contribution_employer', 'pension_tax_relief']);

/** Whose a figure is: the job or account it is under, and what it prints of who gave it. */
export type Whose = Pick<Figure, 'employmentId' | 'payerReference' | 'accountId' | 'payer'>;

/**
 * Of a year's figures of one kind, those that name no tax year and say again what another does, and why: the
 * same amount from the same payer or account for the same days, or a statement for days that are in another's.
 * One that is not a statement is a copy only with the same label: two benefits can be of one amount. Two jobs
 * or PAYE references are two payers, whatever their names; a figure that names only its job has the reference
 * that job has (`jobs`). One that does not say whose it is stands for one job's copies, or one account's: the
 * first found is whose it is, and another's is an amount of its own. Those that say most of whose they are go
 * first, so the order they were added in changes nothing. `whose`: for each figure kept, whose it is by itself
 * and by its copies.
 */
function eachOnce(figures: readonly Figure[], ty: TaxYear, jobs: readonly Employment[]): { copies: Map<Figure, string>; whose: Map<Figure, Whose> } {
  const out = new Map<Figure, string>();
  const last = (f: Figure) => f.periodEnd ?? f.date;
  const whole = (f: Figure) => !last(f);
  const spans = (f: Figure) => whole(f) || Boolean(f.periodStart && f.periodEnd && f.periodStart < f.periodEnd);
  const from = (f: Figure) => (whole(f) ? ty.start : (f.periodStart ?? last(f)!));
  const to = (f: Figure) => last(f) ?? ty.end;
  // Two jobs can be under one name: figures that name different ones, or give different references, are never one.
  const refOf = (f: Whose) => payeReference(f.payerReference) ?? f.payerReference?.trim().toUpperCase();
  // Its own PAYE reference, else its job's: what tells a figure that names a job from one that gives a reference. Any other
  // reference it gives ("Scheme 7") says nothing of which job, so its job's still does.
  const payeOf = (f: Whose) => payeReference(f.payerReference) ?? jobs.find((j) => j.id === f.employmentId)?.payeReference;
  // A job with no PAYE reference known is still not the one a reference is another job's by.
  const anothers = (a: Whose, b: Whose) => Boolean(a.employmentId && !b.employmentId && !payeOf(a) && jobs.some((j) => j.payeReference && j.payeReference === payeOf(b)));
  const differ = (a: string | undefined, b: string | undefined) => Boolean(a && b && a !== b);
  // Beside a known job, a PAYE reference and any other ("Scheme 7") are not two jobs': the other says nothing of which.
  const otherKind = (a: Whose, b: Whose) => Boolean(a.employmentId || b.employmentId) && Boolean(payeReference(a.payerReference)) !== Boolean(payeReference(b.payerReference));
  const sameJob = (a: Whose, b: Whose) => !differ(a.employmentId, b.employmentId) && (otherKind(a, b) || !differ(refOf(a), refOf(b))) && (Boolean(a.employmentId && b.employmentId) || (!differ(payeOf(a), payeOf(b)) && !anothers(a, b) && !anothers(b, a)));
  const sameWho = (a: Whose, b: Whose) => sameJob(a, b) && (a.accountId && b.accountId ? a.accountId === b.accountId : Boolean(payerKey(a.payer)) && payerKey(a.payer) === payerKey(b.payer));
  /** How much says two figures are one job's or account's, beyond the payer's name. */
  const shared = (a: Whose, b: Whose) => [a.employmentId && a.employmentId === b.employmentId, payeOf(a) && payeOf(a) === payeOf(b), a.accountId && a.accountId === b.accountId, refOf(a) && refOf(a) === refOf(b)].filter(Boolean).length;
  /** Whose a figure is, with what a copy of it says that it does not. */
  const learnt = (a: Whose, b: Whose): Whose => ({
    payer: a.payer,
    accountId: a.accountId ?? b.accountId,
    employmentId: a.employmentId ?? b.employmentId,
    // A PAYE reference first. Anything else there does not tell jobs apart, so it is not learnt of a known one.
    payerReference: [a, b].find((x) => payeReference(x.payerReference))?.payerReference ?? (a.employmentId || !b.employmentId ? (a.payerReference ?? (a.employmentId ? undefined : b.payerReference)) : undefined),
  });
  const isCopy = (a: Figure, b: Figure) => a.currency === b.currency && a.amount === b.amount && (whole(b) || to(a) === to(b)) && (from(a) === from(b) || !spans(a) || !spans(b)) && (RUNNING.has(a.kind) || payerKey(a.label) === payerKey(b.label));
  // A job, then a PAYE reference, an account, any other reference, and last those that say none of them.
  const says = (f: Figure) => (f.employmentId ? 8 : 0) + (payeReference(f.payerReference) ? 4 : 0) + (f.accountId ? 2 : 0) + (refOf(f) ? 1 : 0);
  const words = (f: Figure) => [f.employmentId, refOf(f), f.accountId, payerKey(f.payer), payerKey(f.label), f.currency, String(f.amount), f.createdAt, f.id].map((x) => x ?? '').join('\n');
  const byWhose = (a: Figure, b: Figure) => says(b) - says(a) || (words(a) < words(b) ? -1 : 1);
  // The one that reaches furthest first: of a year so far given twice, it has the other in it.
  const byReach = (a: Figure, b: Figure) => to(b).localeCompare(to(a)) || from(a).localeCompare(from(b));
  // That is of statements. Any other is a copy or not whatever its days, so whose it is comes before them.
  const order = (a: Figure, b: Figure) => (RUNNING.has(a.kind) ? byReach(a, b) || byWhose(a, b) : says(b) - says(a) || byReach(a, b) || byWhose(a, b));
  const kept = figures.filter((f) => f.taxYear).sort(byWhose).map((f): { f: Figure; whose: Whose } => ({ f, whose: f }));
  for (const f of figures.filter((x) => !x.taxYear).sort(order)) {
    const its = kept.filter((o) => sameWho(f, o.whose));
    // One known to be its job's before one that names none, which may be another job's.
    const copied = its.filter((o) => isCopy(f, o.f)).sort((a, b) => shared(f, b.whose) - shared(f, a.whose))[0];
    if (copied) {
      out.set(f, SAYS_AGAIN);
      copied.whose = learnt(copied.whose, f);
    } else if (RUNNING.has(f.kind) && spans(f) && its.some(({ f: o }) => spans(o) && from(f) <= to(o) && from(o) <= to(f))) out.set(f, 'Not in the total: its days are also in another figure’s here.');
    else kept.push({ f, whose: f });
  }
  return { copies: out, whose: new Map(kept.map((k) => [k.f, k.whose])) };
}

/** The figures of one kind that say again what another does, and why (`eachOnce`). */
export const repeats = (figures: readonly Figure[], ty: TaxYear, jobs: readonly Employment[]): Map<Figure, string> => eachOnce(figures, ty, jobs).copies;

/** The year's figures of a kind, each once: without the dated copies that Settings → Tax documents leaves out of its total. */
export function figuresOnce(store: Pick<Store, 'figures' | 'employments'>, ty: TaxYear, kind: FigureKind): Figure[] {
  const figures = store.figures.filter((f) => f.kind === kind && figureInYear(f, ty));
  const copies = repeats(figures, ty, store.employments);
  return figures.filter((f) => !copies.has(f));
}

/** The year's benefits in kind, whoever gave them. */
export const benefitsIn = (store: Pick<Store, 'figures' | 'employments'>, ty: TaxYear): Figure[] => figuresOnce(store, ty, 'benefit_in_kind');

/**
 * Each employer's pay (or tax, or another payroll figure) for a tax year, from the one source that
 * counts, so nothing counts twice. `final` when it is the whole year's figure.
 */
export function payByEmployer(store: Store, ty: TaxYear, kind: PayKind = 'gross_pay') {
  return employerYears(store, ty)
    .filter((e) => e.chosen[kind])
    .map((e) => {
      const source = e.chosen[kind]!;
      return { key: e.key, ...(e.employmentId ? { employmentId: e.employmentId } : {}), payer: e.payer, names: e.names, ...(e.payeReference ? { payeReference: e.payeReference } : {}), source, final: source.final, figures: source.figures, amount: source.amount, others: (e.sources[kind] ?? []).slice(1) };
    });
}

type Entries = Record<string, ReturnEntry>;
const pageOf = (key: string) => `SA102:${jobSlug(key)}`;

/** The Employment pages whose answers are a job's now: those its figures had under its names, that no other job has or could have had. */
const pagesBefore = (years: readonly EmployerYear[], job: EmployerYear): string[] =>
  [...new Set((job.before ?? []).map(pageOf))].filter((page) => !years.some((y) => pageOf(y.key) === page || (y !== job && y.before?.some((k) => pageOf(k) === page))));

/** The other keys in returns.json a box's answer is under, on the pages its job had before: yours there replaces them. */
export function entryKeysBefore(store: Store, ty: TaxYear, key: string): string[] {
  const years = employerYears(store, ty);
  const job = years.find((y) => key.startsWith(`${pageOf(y.key)}:`));
  return job ? pagesBefore(years, job).map((page) => `${page}${key.slice(pageOf(job.key).length)}`) : [];
}

/**
 * Your answers on a year's return, those on an Employment page a job had before moved to the page it has now
 * (FORMULAS.md §11). Two that differ are one, the later, but never a nil over an answer that is something; and a
 * nil for pay or tax does not hide the year's figure that came under no job, since it was for a second page of it.
 * `doubts`: by box, what to check where that chose for you. Nothing stored changes.
 */
export function jobEntries(store: Store, ty: TaxYear, given: Entries, years: readonly EmployerYear[] = employerYears(store, ty)): { entries: Entries; doubts: Map<string, string> } {
  const entries = { ...given };
  const doubts = new Map<string, string>();
  const isNil = (e: ReturnEntry) => e.value === null || e.value === 0;
  const said = ({ value: v }: ReturnEntry) => (v === null ? 'None' : v === true ? 'Yes' : v === false ? 'No' : typeof v === 'number' ? formatMoney(v) : v);
  for (const job of years) {
    const page = pageOf(job.key);
    for (const old of pagesBefore(years, job)) {
      for (const [key, theirs] of Object.entries(entries)) {
        if (!key.startsWith(`${old}:`)) continue;
        const to = `${page}${key.slice(old.length)}`;
        const ours = entries[to];
        delete entries[key];
        if (!ours) entries[to] = theirs;
        else if (ours.value !== theirs.value) {
          const keep = isNil(ours) !== isNil(theirs) ? (isNil(ours) ? theirs : ours) : theirs.updatedAt > ours.updatedAt ? theirs : ours;
          entries[to] = keep;
          // Words you typed, and a share of a company, are not repeated: only amounts are hidden in privacy mode.
          const quoted = [ours, theirs].every((e) => typeof e.value !== 'string') && !to.endsWith(':7.4');
          doubts.set(to, `This job had two pages, ${quoted ? `where you gave ${said(theirs)} and ${said(ours)}: ${said(keep)} is used` : 'with different answers here: one is used'}. Give the right one to settle it.`);
        }
      }
    }
    for (const [box, kind] of [['1', 'gross_pay'], ['2', 'tax_deducted']] as const) {
      const key = `${page}:${box}`;
      const e = entries[key];
      const whole = job.chosen[kind];
      // Only a figure for the year that came under no job, so had a page of its own.
      if (!job.employmentId || !e || !isNil(e) || (whole?.kind !== 'yours' && whole?.kind !== 'year') || !whole.amount || whole.figures.some((f) => f.employmentId)) continue;
      delete entries[key];
      doubts.set(key, `You gave ${said(e)} here, but ${whole.kind === 'yours' ? 'your figure' : 'the document'} for the year in Settings → Tax documents is ${formatMoney(whole.amount)}, which counts: this job had two pages. Clear your answer to settle it, or correct the figure in Settings.`);
    }
  }
  return { entries, doubts };
}
