// A tax year's Self Assessment return, box by box (docs/FORMULAS.md §20): what the records give for
// each box on the year's forms, what you told the app (returns.json), and the liability worked out
// from the boxes as HMRC works it out (shared/taxcalc.ts), with what is still to pay and when.
//
// Each box says where its figure came from (the records, your entry, a nil you confirmed) or that it
// is missing, so a gap is never shown as a zero. The calculation reads the boxes as entered on the
// return (whole pounds where the form takes them), so the liability is the return's, not a second
// estimate beside it.

import { movesDirectorLoan } from '../../shared/company';
import type { CgtProblemCode } from '../../shared/cgt';
import type { ReturnBoxView, ReturnCheck, ReturnForeignTax, ReturnPageView, ReturnQuestion, ReturnTrace, TaxReturnView } from '../../shared/api';
import { formatDate, today, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import { withShareText } from '../../shared/ownership';
import { saFormsFor, type SaBoxDef, type SaFormSet } from '../../shared/saforms';
import { notCountedAmounts } from '../../shared/not-counted';
import type { Figure, ReturnEntry, Transaction } from '../../shared/schema';
import { computeTax, planLabel, type ForeignSource, type StudentLoanPlan, type TaxCalcInput } from '../../shared/taxcalc';
import { childBenefitWeeks, codingOutLimit, formTaxYear, parseTaxYear, saDeadlines, taxYear as makeTaxYear, taxYearParams, TREATY_DIVIDEND_RATE, type TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { allowances, dividendsOf, interestBox, interestOf, pensionTotals, reliefAtSource, unplacedText } from './allowances';
import type { BalanceEngine } from './balances';
import { cgtLossBoxes, cgtYear, disposalTraces, MISSING_SALE_PROBLEMS, PLATFORM_GAINS, platformGains, PROCEEDS_PROBLEMS, soldApart, cryptoSales, madeOn } from './cgt';
import { countryCode, countryShown, dividendBoxes, foreignDividends, given, TREATY_RATE_CHOICES, treatyLimit, treatyRate, treatyRateKey, treatyShare } from './foreign-dividends';
import { figureAccount, myFigureGbp, myRowPounds, mySumFiguresGbp, mySumGbp, rowPounds, sumFiguresGbp, sumGbp, unconverted } from './fx';
import { childBenefitOf } from './child-benefit';
import { overlapWarning } from './figure-overlap';
import { giftAidOnce } from './gift-aid';
import { benefitsIn, employerYears, figuresOnce, jobEntries, jobSlug, payerKey, type EmployerYear, type PaySource } from './sources';
import { ownerStatusOf } from './selfassessment';
import { leftOutText, notInBox, rateKey, ratesOf, rateText, taxCurrencies } from './tax-currencies';

type Value = number | string | boolean | null;

const inYear = (d: string | undefined, ty: TaxYear) => Boolean(d && d >= ty.start && d <= ty.end);
/** Pence down (or up) to whole pounds, still in pence: HMRC's £down and £up. */
const floorPounds = (pence: number) => Math.floor(pence / 100 + 1e-9) * 100;
const ceilPounds = (pence: number) => Math.ceil(pence / 100 - 1e-9) * 100;
const pounds = (n: number, round: SaBoxDef['round']) => (round === 'pence' ? fromMinor(toMinor(n)) : round === 'up' ? Math.ceil(fromMinor(toMinor(n)) - 1e-9) : Math.floor(fromMinor(toMinor(n)) + 1e-9));

/** A rate as words: 0.18 is "18%". */
const percent = (rate: number) => `${Math.round(rate * 1000) / 10}%`;

/** The most untaxed foreign interest TR 3 box 3 takes, in pounds: more goes on the Foreign pages (SA100 notes, TRG 3 and 5). */
const FOREIGN_INTEREST_ON_TR3 = 2000;

/** The keys of the questions, and what each needs. */
const Q = {
  employment: 'q:employment',
  selfEmployment: 'q:self-employment',
  partnership: 'q:partnership',
  property: 'q:property',
  trusts: 'q:trusts',
  residence: 'q:residence',
  foreignOther: 'q:foreign-other',
  lessCommon: 'q:less-common',
  allJobs: 'q:all-jobs',
  additional: 'q:additional',
  pensionsBenefits: 'q:pensions-benefits',
  otherIncome: 'q:other-income',
  otherDirectorships: 'q:other-directorships',
  benefitsExpenses: 'q:benefits-expenses',
  giftAid: 'q:gift-aid',
  childBenefit: 'q:child-benefit',
  marriage: 'q:marriage-allowance',
  studentLoan: 'q:student-loan',
  postgraduate: 'q:postgraduate-loan',
  inCode: 'q:underpaid-in-code',
  refunded: 'q:refunded',
  capitalGains: 'q:capital-gains',
  fundIncome: 'q:fund-income',
} as const;

/** One question's possible answers (yes/no unless listed). */
const CHOICES: Partial<Record<string, { value: string; label: string }[]>> = {
  [Q.marriage]: [
    { value: 'none', label: 'Neither' },
    { value: 'transferring', label: 'I transfer it to my spouse or civil partner' },
    { value: 'receiving', label: 'My spouse or civil partner transfers it to me' },
  ],
  [Q.studentLoan]: [
    { value: 'none', label: 'No student loan' },
    { value: 'not-started', label: 'A loan, but repayments were not due before 6 April (still studying, or Plan 5)' },
    { value: 'plan1', label: 'Plan 1, repayments due' },
    { value: 'plan2', label: 'Plan 2, repayments due' },
    { value: 'plan4', label: 'Plan 4, repayments due' },
    { value: 'plan5', label: 'Plan 5, repayments due (from April 2026)' },
  ],
};

interface BoxOpts {
  /** The figure from the records (undefined: the records say nothing; null: they show none for certain). */
  records?: Value | undefined;
  /** Where the records' figure came from. */
  trace?: ReturnTrace[];
  basis?: string;
  notes?: string[];
  /** Your entry may set it. */
  editable?: boolean;
  /** Needed for the return: unknown is a gap that stops it being ready. */
  required?: boolean;
  /** The records' figure needs checking (a figure so far, days not covered). */
  check?: string | undefined;
  /** Shown even when blank (a Yes/No the form says you must answer). */
  always?: boolean;
  /** What a nil means here: not allowed (a figure or answer is needed), "None" written in, or 0 entered. */
  nil?: 'refused' | 'none' | 'zero';
}

/**
 * The year's return. `entriesOverride` stands in for what returns.json holds (a proposal checking its
 * answers as the ones before it leave the return).
 */
export function taxReturn(store: Store, label?: string, engine?: BalanceEngine, now: ISODate = today(), entriesOverride?: Record<string, ReturnEntry>): TaxReturnView | null {
  const ty = (label ? parseTaxYear(label) : null) ?? makeTaxYear(Number(now.slice(0, 4)) - 1);
  const found = saFormsFor(ty.label);
  if (!found) return null;
  const forms = found.forms;
  const params = taxYearParams(ty);
  // One job's answers are on one page, whichever page of it they were given on.
  const years = employerYears(store, ty);
  const { entries, doubts: entryDoubts } = jobEntries(store, ty, entriesOverride ?? store.taxReturn(ty.label)?.entries ?? {}, years);
  const entry = (key: string): ReturnEntry | undefined => entries[key];
  const answer = (key: string): Value | undefined => entry(key)?.value;
  const allow = allowances(store, ty.label, now, engine);
  const finished = ty.end < now;
  // What the year holds in other currencies that no figure of yours settles, and the words beside a box for
  // what is not in it. A box with something left out is to check: never a nil, nor a figure that looks whole.
  const currencies = taxCurrencies(store, ty, entries);
  const notCounted = (id: string): string | undefined => {
    const item = currencies.find((c) => c.id === id);
    return item?.left.map((n) => notInBox(item, n)).join(' ') || undefined;
  };
  const whole = <T extends Value | undefined>(records: T, id: string, check?: string): { records: T | null; check?: string } => {
    const left = notCounted(id);
    return { records: left && !records ? null : records, ...(check || left ? { check: [check, left].filter(Boolean).join(' ') } : {}) };
  };

  const pages: ReturnPageView[] = [];
  const questions: ReturnQuestion[] = [];
  const blockers: TaxReturnView['readiness']['blockers'] = [];
  const checks: ReturnCheck[] = [];

  // ─── Questions ──────────────────────────────────────────────────────────────────────────────
  const ask = (key: string, text: string, opts: { help?: string; choices?: ReturnQuestion['choices']; inferred?: ReturnQuestion['inferred']; coverage: ReturnQuestion['coverage']; notCovered?: string }) => {
    const e = entry(key);
    const choices = opts.choices ?? CHOICES[key];
    const q: ReturnQuestion = {
      key,
      text,
      ...(opts.help ? { help: opts.help } : {}),
      ...(choices ? { choices } : {}),
      answer: e ? e.value : opts.inferred ? opts.inferred.answer : null,
      state: e ? 'answered' : opts.inferred ? 'inferred' : 'unanswered',
      ...(opts.inferred ? { inferred: opts.inferred } : {}),
      ...(e?.note ? { note: e.note } : {}),
      coverage: opts.coverage,
      ...(opts.notCovered ? { notCovered: opts.notCovered } : {}),
    };
    questions.push(q);
    const yes = q.answer === true;
    if (q.state === 'unanswered') blockers.push({ key, kind: 'question', text: `Answer: ${text}` });
    else if (yes && opts.coverage === 'not-covered') blockers.push({ key, kind: 'not-covered', text: opts.notCovered ?? `${text}: Counting House does not prepare this part of the return.` });
    return q.answer;
  };
  const isYes = (v: Value | undefined) => v === true;

  // ─── Employment (SA102), one page per job ──────────────────────────────────────────────────
  const jobs = years.filter((e) => e.chosen.gross_pay || e.chosen.tax_deducted);
  ask(Q.employment, 'Were you an employee, director, office holder or agency worker in the year?', {
    coverage: 'covered',
    ...(jobs.length ? { inferred: { answer: true, why: `${jobs.length} ${jobs.length === 1 ? 'job has' : 'jobs have'} pay in your records for the year` } } : {}),
  });
  const employedQ = questions.at(-1)!.answer;
  if (employedQ === true && !jobs.length) blockers.push({ key: Q.employment, kind: 'missing', text: 'Employment: no job with pay in your records for the year. Add each job’s P60 figures (Settings → Tax documents) and its page appears' });
  if (jobs.length)
    ask(Q.allJobs, `Are these all your jobs and PAYE pensions for the year: ${jobs.map((j) => j.payer || 'an employer').join(', ')}?`, {
      coverage: 'covered',
      help: 'Each job needs its own Employment page. A job missing here needs its figures (its P60 or P45) in Settings → Tax documents, or uploaded on the Import page.',
    });
  if (questions.find((q) => q.key === Q.allJobs)?.answer === false) blockers.push({ key: Q.allJobs, kind: 'missing', text: 'A job missing from the return: add its P60 or P45 figures (Settings → Tax documents)' });
  ask(Q.otherDirectorships, 'Were you a director of any company that is not one of the jobs below (one that paid you nothing, or a dormant one)?', {
    help: 'Each directorship needs its own Employment page, even with no pay. The one exception is a registered charity or community interest company that you had no pay, benefits or dividends from, nor from a company connected with it.',
    coverage: 'not-covered',
    notCovered: 'A directorship with no pay needs its own Employment page (SA102): add it on the return yourself, with the director and close company boxes.',
  });
  const benefitsInKind = benefitsIn(store, ty);
  const benefitsQ = ask(Q.benefitsExpenses, 'Did you have taxable benefits from a job that were not payrolled (a P11D), tips not on a P60, or work expenses your employer did not repay?', {
    coverage: 'figures',
    help: 'For example a company car or private medical insurance on a P11D, professional subscriptions, or business mileage in your own car. The boxes for each job open for you to fill in.',
    ...(benefitsInKind.length ? { inferred: { answer: true, why: 'Your records have benefits in kind for the year' } } : {}),
  });

  const companies = store.companies;
  const dividends = dividendsOf(store, ty);
  const dividendLines = dividends.lines;
  const sa102Inputs: { key: string; pay: number; income: number; slEarned: number; tax: number }[] = [];
  for (const job of jobs) {
    const slug = jobSlug(job.key);
    const base = `SA102:${slug}`;
    const page = newPage(forms, 'SA102', job.payer || 'An employer', base);
    const p = job.chosen.gross_pay;
    const t = job.chosen.tax_deducted;
    // Its company: the one linked to the job, else of its own name, else of another it goes by (not one that is another job's).
    const called = (names: readonly string[]) => companies.filter((c) => names.some((n) => payerKey(n) === payerKey(c.name)));
    const linked = companies.filter((c) => job.employmentId && c.employmentId === job.employmentId);
    const named = linked.length ? linked : called([job.payer]);
    const matches = named.length ? named : called(job.names).filter((c) => !c.employmentId);
    const company = matches[0];
    const whichCompany = matches.length > 1 ? `More than one company in your records may be this job’s (${matches.map((c) => c.name).join(', ')}), and this is the first of them. Link the job’s company to it, or enter the right one here` : undefined;
    const so = (s: PaySource | undefined) => (s && !s.final ? `${describe(s)}: not the whole year yet. Its P60 (or a P45 for a job you left) gives the figure to enter.` : undefined);
    const pay = box(page, '1', {
      ...whole(p?.amount, `pay:${slug}`, so(p)),
      trace: p ? sourceTrace(store, p, 'pay') : [],
      basis: p ? describe(p) : 'No pay figure for this job',
      required: true,
      editable: true,
      nil: 'refused',
    });
    const tax = box(page, '2', {
      ...whole(t?.amount, `tax:${slug}`, so(t)),
      trace: t ? sourceTrace(store, t, 'tax') : [],
      basis: t ? describe(t) : 'Not in your records: its P60, P45, or HMRC’s page for the job (Check your Income Tax) gives it. If no tax was taken off, say None',
      required: true,
      editable: true,
    });
    const tips = isYes(benefitsQ) ? box(page, '3', { editable: true }) : null;
    box(page, '4', { records: job.payeReference ?? (store.employment(job.employmentId)?.payeReference ?? undefined), basis: job.payeReference ? 'From the job’s records' : 'Not in your records: on its P60 or P45 (“None” if it has none)', editable: true, required: true, nil: 'none' });
    box(page, '5', { records: job.payer, basis: 'The employer’s name in your records', editable: true });
    const director = box(page, '6', { editable: true, required: true, always: true, nil: 'refused', basis: 'Only you know: answer Yes or No (the form says you must)' });
    if (director === true) {
      box(page, '6.1', { editable: true, basis: 'Only if you stopped being a director before 6 April' });
      const close = box(page, '7', { editable: true, required: true, always: true, nil: 'refused', basis: 'A UK company controlled by its directors, or by five or fewer shareholders (CTA 2010 s.439): HMRC’s notes say what counts' });
      if (close === true) {
        box(page, '7.1', { records: company?.name ?? job.payer, basis: company ? 'The company in your records: its full name' : 'The employer’s name in your records: its full name', check: whichCompany, editable: true, required: true, nil: 'refused' });
        box(page, '7.2', { records: company?.number, basis: company?.number ? 'Its Companies House number in your records' : 'Not in your records: its Companies House number', check: whichCompany, editable: true, required: true, nil: 'refused' });
        // Dividends from it: the year's dividends whose payer is this company (they are also in TR 3 box 4).
        const names = new Set([payerKey(job.payer), ...(company ? [payerKey(company.name)] : []), ...job.names.map(payerKey)]);
        const from = dividendLines.filter((l) => names.has(payerKey(l.label.replace(/\s*\(.*$/, ''))));
        const sum = from.reduce((s, l) => s + toMinor(l.amount), 0);
        box(page, '7.3', {
          records: from.length ? fromMinor(sum) : undefined,
          trace: from.map((l) => ({ label: l.label, amount: l.amount, ...(l.date ? { date: l.date } : {}) })),
          basis: from.length ? 'Its dividends in your records (also in TR 3 box 4)' : 'No dividends from it in your records: say None if it paid you none (the form takes 0); one you received goes in TR 3 box 4 too',
          check: whichCompany,
          editable: true,
          required: true,
          nil: 'zero',
        });
        const holding = company?.holdings.length ? company.holdings.reduce((best, h) => (h.totalShares ? Math.max(best, (h.shares / h.totalShares) * 100) : best), 0) : undefined;
        box(page, '7.4', {
          records: holding ? Math.round(holding * 100) / 100 : undefined,
          basis: holding ? 'Your shares as a share of all its shares, from your records: the form wants it by nominal value, at its highest in the year (check if its classes differ in value)' : 'Not in your records: the highest percentage of its share capital you held in the year, by nominal value',
          check: [whichCompany, holding && company!.holdings.some((h) => !h.totalShares) ? 'Some holdings do not say how many shares the company has' : undefined].filter(Boolean).join('. ') || undefined,
          editable: true,
          required: true,
          nil: 'zero',
        });
      }
    }
    box(page, '8', { editable: true, basis: 'Only for work inside the off-payroll rules (IR35)' });
    // Benefits and expenses: your figures, or benefits in kind figures under the job.
    let benefits = 0;
    let expenses = 0;
    let slBenefits = 0;
    let payrolled = 0;
    if (isYes(benefitsQ)) {
      const bik = job.benefits ?? [];
      payrolled = toMinor(num(box(page, '1.1', { editable: true, basis: 'Only payrolled cars, vans, fuel, medical insurance and goods (already in box 1): they do not count towards student loan repayments' })));
      for (const b of ['9', '10', '11', '12', '13', '14', '15', '16']) {
        const v = box(page, b, b === '15' && bik.length ? { records: fromMinor(sumFiguresGbp(store, bik)), trace: figureTrace(store, bik), basis: 'Benefits in kind in your records: put each in the box its P11D section gives', editable: true, check: 'Split it across the boxes as the P11D does' } : { editable: true });
        if (typeof v === 'number') {
          benefits += toMinor(v);
          if (b === '12' || b === '16') slBenefits += toMinor(v);
        }
      }
      for (const b of ['17', '18', '19', '20']) {
        const v = box(page, b, { editable: true });
        if (typeof v === 'number') expenses += toMinor(v);
      }
    }
    const payV = typeof pay === 'number' ? pay : 0;
    const tipsV = typeof tips === 'number' ? tips : 0;
    // HMRC's grouping (c1.1, c1.5, c1.5a–c): pay and tips down to the pound, benefits down, expenses
    // up, and expenses no more than the job's pay and benefits. The student loan's own (c27.1a–c):
    // pay, tips, boxes 12 and 16, less payrolled benefits, down; expenses up.
    const payGroup = floorPounds(toMinor(payV) + toMinor(tipsV));
    const benefitGroup = floorPounds(benefits);
    const expenseGroup = ceilPounds(expenses);
    const income = payGroup + benefitGroup - Math.min(floorPounds(toMinor(payV) + toMinor(tipsV) + benefits), expenseGroup);
    const slEarned = floorPounds(toMinor(payV) + toMinor(tipsV) + slBenefits - payrolled) - expenseGroup;
    sa102Inputs.push({ key: base, income: fromMinor(income), slEarned: fromMinor(slEarned), tax: typeof tax === 'number' ? tax : 0, pay: payV });
    pages.push(page);
  }
  // Benefits that go on no page, as no one job here gave them. What is on a page may be another benefit, so each is asked about by itself.
  if (isYes(benefitsQ))
    for (const f of benefitsInKind.filter((x) => !jobs.some((j) => j.benefits?.includes(x)))) {
      const key = `q:benefit-placed:${f.id}`;
      const what = `${f.payer ? `from ${f.payer} ` : ''}(${f.label})`;
      const help = `${formatMoney(f.amount, { currency: f.currency })} in your records is on no Employment page, as it is not known which job here gave it. Enter it in boxes 9 to 16 of that job’s page, or add the job’s pay in Settings → Tax documents and it goes there by itself. Say Yes once it is there, or if it does not belong on your return.`;
      if (ask(key, `Have you dealt with the benefit ${what}, which is on no Employment page?`, { coverage: 'covered', help }) === false) blockers.push({ key, kind: 'missing', text: `The benefit ${what} is on no Employment page: enter it in boxes 9 to 16 of its job’s page` });
    }

  // ─── Interest and dividends (TR 3) ───────────────────────────────────────────────────────────
  const tr3 = newPage(forms, 'TR3');
  // Interest: outside ISAs and pensions, from the same working as Tax → Allowances.
  const interestTrace: ReturnTrace[] = allow.savings.lines.map((l) => ({ label: l.label, amount: l.amount, ...(l.date ? { date: l.date } : {}), ...(l.accountId ? { ref: { type: 'account' as const, id: l.accountId } } : {}) }));
  const interestNotes: string[] = [];
  let interestCheck: string | undefined;
  const missing = allow.savings.missing;
  if (missing.length) {
    const byAccount = new Map<string, string[]>();
    for (const mm of missing) (byAccount.get(mm.name) ?? byAccount.set(mm.name, []).get(mm.name)!).push(mm.noData ? 'no data for the year' : `${formatDate(mm.from)} – ${formatDate(mm.to)}`);
    interestCheck = `Interest may be missing: ${[...byAccount].map(([n, d]) => `${n} (${d.join(', ')})`).join('; ')}. The bank’s annual interest statement is the reliable figure.`;
  }
  for (const c of allow.savings.confirmedNil) interestNotes.push(`${c.name}: ${formatDate(c.from)} – ${formatDate(c.to)} counted as no interest on your confirmation${c.note ? ` (“${c.note}”)` : ''}.`);
  const interest = interestOf(store, ty);
  const interestLeft = [notCounted('interest'), ...interest.unsure.map(unplacedText)].filter(Boolean).join(' ');
  if (interestLeft || interest.doubts.length) interestCheck = [interestCheck, interestLeft, ...interest.doubts].filter(Boolean).join(' ');
  box(tr3, '1', { editable: true, basis: 'Interest paid after tax was taken off (the net amount): rare now, most is paid gross. Interest you put here must come out of box 2' });
  const untaxed = box(tr3, '2', {
    records: allow.savings.interest > 0 ? allow.savings.interest : allow.savings.lines.length || !missing.length || interestLeft ? 0 : undefined,
    trace: interestTrace,
    basis: 'Interest outside ISAs and pensions: from your transactions and interest statements, as on Tax → Allowances',
    notes: interestNotes,
    editable: true,
    check: interestCheck,
    ...(interestBox(interest, entries).noneRefused ? { nil: 'refused' as const } : {}),
  });
  box(tr3, '3', { editable: true, basis: 'Interest from abroad with no tax taken off (up to £2,000): none found in your records' });

  // Dividends: UK companies (box 4); on a trading platform, each dividend by its ISIN: UK ones in
  // box 4, foreign ones on the Foreign page with the tax taken off them.
  const foreign = foreignDividends(store, ty, dividends);
  const dividendBox = dividendBoxes(foreign, entries);
  const ukTrace: ReturnTrace[] = [];
  for (const l of dividendLines) {
    const split = foreign.split.get(l);
    if (split) {
      if (split.ukMinor) ukTrace.push({ label: `${l.label}: dividends on UK shares (GB ISINs)`, amount: fromMinor(split.ukMinor) });
      continue;
    }
    ukTrace.push({ label: l.label, amount: l.amount, ...(l.date ? { date: l.date } : {}), ...(l.accountId ? { ref: { type: 'account' as const, id: l.accountId } } : {}) });
  }
  const ukDiv = box(tr3, '4', {
    records: fromMinor(foreign.ukMinor),
    trace: ukTrace,
    basis: 'Dividends outside ISAs and pensions: vouchers, and the UK part of a platform’s dividends',
    notes: ['Dividends from a close company you are a director of go here too, and again in that job’s box 7.3.'],
    editable: true,
    check: [...(foreign.unsplit.length ? [`${foreign.unsplit.join('; ')}: if any of it was paid by companies abroad, it belongs on the Foreign page instead.`] : []), ...(notCounted('dividends') ? [notCounted('dividends')] : []), ...foreign.box4.unsure.map(unplacedText), ...foreign.box4.doubts].join(' ') || undefined,
    ...(dividendBox.uk.noneRefused ? { nil: 'refused' as const } : {}),
  });
  box(tr3, '5', { editable: true, basis: 'Distributions from unit trusts, OEICs and investment trusts held outside ISAs: none found in your records' });

  // Pensions, benefits and other income: figures you give, when you say you had them.
  const pensionsQ = ask(Q.pensionsBenefits, 'Did you get a State Pension, a private pension or annuity, or taxable state benefits (Jobseeker’s Allowance, contribution-based ESA, Carer’s Allowance) in the year?', { coverage: 'figures' });
  const otherQ = ask(Q.otherIncome, 'Did you have other UK income not on any other page, such as casual earnings or commission, that was not taxed through PAYE?', { coverage: 'figures', help: 'Not self-employment (that has its own question), and not income from abroad.' });
  const tr3Values: Record<string, number> = {};
  if (isYes(pensionsQ)) {
    for (const b of ['8', '11', '12', '13', '14', '15', '16']) tr3Values[b] = num(box(tr3, b, { editable: true }));
    if (!['8', '11', '13', '15', '16'].some((b) => entry(`TR3:${b}`))) blockers.push({ key: 'TR3:8', kind: 'missing', text: 'SA100 TR 3: the pensions or benefits you said you had (boxes 8 to 16)' });
  }
  if (isYes(otherQ)) {
    for (const b of ['17', '18', '19']) tr3Values[b] = num(box(tr3, b, { editable: true, ...(b === '17' ? { required: true, nil: 'refused' as const } : {}) }));
    box(tr3, '21', { editable: true, required: true, nil: 'refused' });
  }
  pages.push(tr3);

  // ─── Foreign (SA106): foreign dividends, with Foreign Tax Credit Relief ─────────────────────
  const foreignOnTr3 = dividendBox.onIncomePage;
  let foreignPage: ReturnPageView | null = null;
  let tr3Foreign = 0;
  const foreignSources: ForeignSource[] = [];
  let foreignTaxable = 0;
  const foreignTax: ReturnForeignTax[] = [];
  // What is still to give of a country's dividends, or of any, in words.
  const openOf = new Map(foreign.rows.map((row) => [row.country, [notCounted(`dividends:${row.country}`), notCounted(`dividends-stated:${row.country}`), ...row.unsure.map(unplacedText), ...row.doubts].filter(Boolean).join(' ')] as const));
  const foreignOpen = [...openOf].filter(([country, text]) => text && entry(`SA106:${country}:B`) === undefined).map(([, text]) => text).join(' ');
  if (foreign.rows.length) {
    if (foreignOnTr3) {
      tr3Foreign = num(box(tr3, '6', { records: fromMinor(foreign.grossMinor - foreign.taxMinor), trace: foreign.trace, basis: 'Foreign dividends after the foreign tax (deduction relief): all your dividends are within £500, so no Foreign page is needed', editable: true }));
      box(tr3, '7', { records: fromMinor(foreign.taxMinor), trace: foreign.taxTrace, basis: 'The foreign tax taken off them: for HMRC’s information, not a credit', editable: true });
    } else {
      foreignPage = newPage(forms, 'SA106', undefined, 'SA106');
      const add = (b: ReturnBoxView) => {
        foreignPage!.boxes.push(b);
        return b.value;
      };
      let totalF = 0;
      for (const { row, taxNoneRefused } of dividendBox.countries) {
        const rb = `SA106:${row.country}`;
        const open = openOf.get(row.country) || undefined;
        add(makeBox(forms, 'SA106', 'A', `${rb}:A`, entries, { records: countryCode(row.country), required: true, basis: `From the ISINs of the shares that paid them (${row.isins.slice(0, 3).join(', ')}${row.isins.length > 3 ? '…' : ''}): the country of the company, which an ISIN usually but not always gives`, editable: true, nil: 'refused' }));
        const b = num(add(makeBox(forms, 'SA106', 'B', `${rb}:B`, entries, { records: row.grossMinor || !open ? fromMinor(row.grossMinor) : null, trace: row.trace, basis: 'Dividends before foreign tax: what was paid in plus the tax taken off', editable: true, nil: 'refused', check: open })));
        // Column C is the lower of the tax taken off and what the country's treaty with the UK allows; any more is reclaimed there.
        const code = countryShown(entries, row.country);
        const { rate, assumed } = treatyRate(entries, row.country);
        const yourB = given(entries, `${rb}:B`);
        const { allowedMinor, known } = treatyLimit(row, rate, yourB === undefined ? undefined : toMinor(yourB));
        const [takenOff, allowed, over] = [row.taxMinor, allowedMinor, row.taxMinor - allowedMinor].map(fromMinor) as [number, number, number];
        const yourC = given(entries, `${rb}:C`);
        if (row.taxMinor || (yourC ?? 0) > 0)
          ask(treatyRateKey(row.country), `How much tax does ${code}’s tax treaty with the UK let it take from your dividends?`, {
            coverage: 'covered',
            choices: TREATY_RATE_CHOICES,
            help: `Column C, and the relief, take no more than that share of each dividend, whatever was taken off: the rest is reclaimed from ${code}, not claimed here. HMRC’s Digest of Double Taxation Treaties lists each country’s rate. Choose 0% for a country HMRC’s SA106 notes give no relief for, and no limit for one with no treaty. For a rate not listed, give your own figure in column C.`,
            inferred: { answer: String(TREATY_DIVIDEND_RATE), why: 'It is what most treaties allow; look up this one', assumed: true },
          });
        const rest = `${formatMoney(takenOff)} was taken off, and ${known ? `${formatMoney(over)} of it` : 'some of it'} is over the`;
        const most = rate === null ? undefined : treatyShare(toMinor(b), rate);
        const c = num(
          add(
            makeBox(forms, 'SA106', 'C', `${rb}:C`, entries, {
              records: allowed || null,
              basis: over > 0 ? `${rest} ${rate}% of a dividend ${assumed ? 'most tax treaties allow' : 'you say its tax treaty allows'}: that part is not credited here, but reclaimed from ${code}` : 'The tax taken off, in pounds at each payment’s exchange rate: at most what the tax treaty allows',
              notes: yourC !== undefined && most !== undefined && toMinor(yourC) > most + Math.max(1, row.payments.length) ? [`Your figure is more than ${rate}% of column B (${formatMoney(fromMinor(most))}), the most ${assumed ? 'tax treaties allow' : 'you say its tax treaty allows'}: column C takes the lower of the two.`] : [],
              editable: true,
              ...(taxNoneRefused ? { nil: 'refused' as const } : {}),
              check: [over > 0 && assumed ? `${rest} ${rate}% most tax treaties allow, so ${formatMoney(allowed)} is here. Confirm ${code}’s rate, or choose its own, in the questions above.` : undefined, notCounted(`dividend-tax:${row.country}`)].filter(Boolean).join(' ') || undefined,
            }),
          ),
        );
        // Your own column C says how much of the tax is claimed, whatever the rate.
        const left = !row.leftTax.length && entry(`${rb}:C`) ? Math.max(0, fromMinor(row.taxMinor - toMinor(c))) : known ? over : null;
        if (row.taxMinor) foreignTax.push({ row: row.country, country: code, rate, assumed, takenOff, allowed, claimed: c, over: left });
        const claim = add(makeBox(forms, 'SA106', 'E', `${rb}:E`, entries, { records: c > 0 ? true : null, basis: c > 0 ? 'Claim the relief: it takes the foreign tax off the UK tax on these dividends' : 'Nothing in column C, so no relief to claim', editable: true }));
        const f = claim === true ? b : Math.max(0, b - c);
        add(makeBox(forms, 'SA106', 'F', `${rb}:F`, {}, { records: f, basis: claim === true ? 'Claiming the relief: the same as column B' : 'Column B less column C', check: entry(`${rb}:B`) ? undefined : open }));
        totalF += toMinor(f);
        if (claim === true && c > 0) foreignSources.push({ label: code, amount: b, taxTaken: c });
      }
      add(makeBox(forms, 'SA106', '6', 'SA106:6', {}, { records: fromMinor(totalF), basis: 'The total of column F', check: foreignOpen || undefined }));
      foreignTaxable = fromMinor(totalF);
      if (foreign.note) foreignPage.boxes[0]!.notes.push(foreign.note);
    }
  }
  // ─── Reliefs (TR 4) ──────────────────────────────────────────────────────────────────────────
  const tr4 = newPage(forms, 'TR4');
  const pen = pensionTotals(store, ty);
  const ras = reliefAtSource(store, ty, pen);
  const hasRas = ras.accounts.length > 0 || ras.documents.length > 0;
  const rasBox = box(tr4, '1', {
    ...whole(ras.personalGross > 0 ? ras.personalGross : hasRas ? 0 : null, 'pension', ras.doubts.join(' ') || undefined),
    trace: [...ras.accounts.map((a) => ({ label: a.name, ref: { type: 'account' as const, id: a.id } })), ...ras.documents.map((s) => ({ label: s.label, amount: fromMinor(s.personalGross) }))],
    basis: hasRas ? 'What you paid into personal pensions yourself, plus the 20% the provider claimed: not what an employer paid' : 'No personal pension you pay into yourself in your records',
    notes: hasRas ? ['Contributions from your employer, or taken from pay before tax, do not go here.'] : [],
    editable: true,
  });
  const gift = giftAidOnce(store, ty);
  const untagged = gift.charity.length - gift.aided.length;
  const giftQ = ask(Q.giftAid, 'Did you make Gift Aid donations in the year (or want to treat some made after 5 April as made in it)?', {
    coverage: 'figures',
    ...(gift.paid > 0 ? { inferred: { answer: true, why: 'Donations in your records are tagged “gift-aid”' } } : {}),
    help: untagged > 0 ? `${untagged === 1 ? 'One charity payment in your records is' : `${untagged} charity payments in your records are`} not tagged “gift-aid”: only donations you made a Gift Aid declaration for count.` : 'Only donations you made a Gift Aid declaration for count.',
  });
  let giftNet = 0;
  if (isYes(giftQ)) {
    giftNet = num(box(tr4, '5', { records: gift.paid > 0 ? gift.paid : undefined, trace: [...gift.aided.map((t) => txTrace(t, fromMinor(t.giftPence))), ...figureTrace(store, gift.figures)], basis: gift.paid > 0 ? 'Donations tagged “gift-aid”, and Gift Aid figures from documents' : 'Enter what you gave under Gift Aid (what you paid, not the charity’s extra)', editable: true, required: true, nil: 'refused', check: gift.aided.length && gift.figures.length ? 'Both tagged donations and a document’s figures: check none is counted twice' : undefined }));
    box(tr4, '6', { editable: true, basis: 'One-off donations you do not expect to repeat' });
    const back = num(box(tr4, '7', { editable: true, basis: 'Part of box 5 you want treated as given in the year before (only by the time you send that year’s return)' }));
    giftNet = giftNet - Math.min(back, giftNet) + num(box(tr4, '8', { editable: true }));
  }
  pages.push(tr4);

  // ─── Student loans, Child Benefit, Marriage Allowance (TR 5) ───────────────────────────────
  const tr5 = newPage(forms, 'TR5');
  const hasLoanAccount = store.accounts.some((a) => a.type === 'student_loan');
  // Every job's, one with no pay in your records too.
  const slDeducted = years.reduce((s, y) => s + toMinor(y.chosen.student_loan_deducted?.amount ?? 0), 0);
  const postgraduate = years.flatMap((y) => (y.postgraduateLoan ? [y.postgraduateLoan[0]!] : []));
  const loansTogether = years.some((y) => y.loansTogether);
  // A P60 can print nil: only an amount taken says that repayments were due.
  const postgraduateTaken = postgraduate.some((s) => s.amount > 0 || s.figures.some((f) => f.amount > 0));
  const partYear = (list: (PaySource | undefined)[]) => (list.some((s) => s && !s.final) ? 'Not the whole year yet: each job’s P60 (or the last payslip of a job you left) gives the figure to enter.' : undefined);
  const slQ = ask(Q.studentLoan, 'Had Student Loans Company told you your repayments were due before 6 April? Which plan?', {
    coverage: 'covered',
    ...(!hasLoanAccount && slDeducted === 0 ? { inferred: { answer: 'none', why: 'No student loan in your records' } } : {}),
    help: `${slDeducted > 0 ? `Your employers took ${formatMoney(fromMinor(slDeducted))} of student loan repayments off your pay, so repayments were due: choose your plan. ` : ''}${params.studentLoan?.plan5 === null ? `Plan 5 loans (courses from August 2023) have no repayments due for ${ty.label}.` : ''}`,
  });
  const plans: StudentLoanPlan[] = typeof slQ === 'string' && /^plan[1245]$/.test(slQ) && !(slQ === 'plan5' && params.studentLoan?.plan5 === null) ? [slQ as StudentLoanPlan] : [];
  const pgQ = ask(Q.postgraduate, 'Did you have a Postgraduate Loan with repayments due before 6 April?', { coverage: 'covered', ...(postgraduateTaken ? { inferred: { answer: true, why: 'Repayments were taken off your pay' } } : !hasLoanAccount ? { inferred: { answer: false, why: 'No student loan in your records' } } : {}) });
  if (isYes(pgQ)) plans.push('postgraduate');
  box(tr5, 'SL1', { records: plans.length ? true : null, basis: plans.length ? `Repayments were due (${plans.map(planLabel).join(', ')})` : 'Leave blank: no repayments were due before 6 April' });
  const slBox = plans.some((x) => x !== 'postgraduate') || slDeducted > 0 ? num(box(tr5, 'SL2', { ...whole(fromMinor(slDeducted), 'student-loan', [loansTogether && 'Payslips here take a Postgraduate Loan too, which may be in this figure: the P60 gives each, and that one goes in the box below.', partYear(years.map((y) => y.chosen.student_loan_deducted))].filter(Boolean).join(' ') || undefined), trace: years.flatMap((j) => (j.chosen.student_loan_deducted ? sourceTrace(store, j.chosen.student_loan_deducted, 'student loan') : [])), basis: 'Taken off your pay: from each job’s P60 or payslips', editable: true })) : 0;
  const pgBox = isYes(pgQ) || postgraduateTaken ? num(box(tr5, 'SL3', { ...whole(postgraduate.length ? fromMinor(postgraduate.reduce((x, s) => x + toMinor(s.amount), 0)) : undefined, 'postgraduate-loan', partYear(postgraduate)), trace: postgraduate.flatMap((s) => sourceTrace(store, s, 'Postgraduate Loan')), editable: true, required: true, basis: 'Postgraduate Loan repayments taken off your pay (P60)' })) : 0;

  const benefit = childBenefitOf(store, ty);
  const cbQ = ask(Q.childBenefit, 'Did you or a partner get Child Benefit in the year, with your income the higher of the two?', {
    coverage: 'covered',
    ...(benefit.rows.length || benefit.figures.length ? { inferred: { answer: true, why: 'Child Benefit payments are in your records: say No if your partner’s income was higher' } } : {}),
    help: `The charge applies only to the partner with the higher income, once it is over ${formatMoney(params.hicbc.threshold, { decimals: 0 })} (also when someone else claims for a child living with you and pays you for its upkeep).`,
  });
  let childBenefit = 0;
  if (isYes(cbQ)) {
    const cbWeeks = childBenefitWeeks(ty);
    childBenefit = num(box(tr5, 'CB1', { records: benefit.amount || undefined, trace: [...figureTrace(store, benefit.figures), ...benefit.rows.map((t) => txTrace(t, rowPounds(store, t)))], basis: `Child Benefit for the weeks whose Monday falls in the year (${formatDate(cbWeeks.from, { year: true })} to ${formatDate(cbWeeks.to, { year: true })}), yours and your partner’s`, editable: true, required: true, nil: 'refused', check: benefit.amount ? 'Payments in your records: check they are the year’s weeks, not arrears for an earlier year' : undefined }));
    box(tr5, 'CB2', { editable: true, required: true });
    box(tr5, 'CB3', { editable: true });
  }
  const maQ = ask(Q.marriage, 'Marriage Allowance: do you transfer part of your personal allowance to a spouse or civil partner, or do they transfer theirs to you?', { coverage: 'covered', inferred: { answer: 'none', why: 'Nothing in your records suggests it' } });
  if (maQ === 'transferring') box(tr5, 'MA1–5', { editable: true, required: true, basis: 'Their name, National Insurance number and date of birth, and the date you married: not kept here' });
  pages.push(tr5);

  // ─── Finishing (TR 6) and the tax code boxes (SA110) ───────────────────────────────────────
  const tr6 = newPage(forms, 'TR6');
  const refunds = finished ? hmrcRefunds(store, ty) : [];
  const refundQ = ask(Q.refunded, 'Did HMRC (or Jobcentre Plus) refund you any of this year’s income tax during the year, outside your pay?', {
    coverage: 'covered',
    help: [
      'For example a refund after you stopped work. A refund through your pay is already in your P60 figures, and a refund of an earlier year’s tax does not count.',
      ...(refunds.length ? [`From HMRC in the year: ${refunds.map((t) => `${formatMoney(t.amount)} on ${formatDate(t.date)}`).join(', ')}. HMRC pays refunds for the year before from June, so check what each was for.`] : []),
    ].join(' '),
  });
  const refunded = isYes(refundQ) ? num(box(tr6, '1', { editable: true, required: true, basis: 'Refunds of this year’s income tax HMRC paid you in the year', trace: refunds.map((t) => txTrace(t, rowPounds(store, t))) })) : 0;
  const noCoding = box(tr6, '2', { editable: true, basis: 'Leave blank to let HMRC try to collect a bill under £3,000 through your tax code (when the return is sent online by 30 December and you have enough pay or pension through PAYE)' });
  box(tr6, '3', { editable: true, basis: 'Leave blank to let HMRC try to collect next year’s tax on savings, casual earnings or the Child Benefit charge through your tax code' });
  pages.push(tr6);

  const inCodeQ = ask(Q.inCode, 'Did your tax code for the year collect underpaid tax for an earlier year or a debt, or has HMRC put this year’s underpayment into next year’s code?', {
    coverage: 'covered',
    help: `Your P2 PAYE Coding Notices say so (“amount of underpaid tax for earlier years”, “estimated underpayment”). ${inCodeHint(store, ty)}`,
  });
  let earlier = 0;
  let debt = 0;
  let nextCode = 0;
  if (isYes(inCodeQ)) {
    const sa110 = newPage(forms, 'SA110');
    earlier = num(box(sa110, '7', { editable: true, basis: `From the ${formTaxYear(ty)} coding notice (P2): “amount of underpaid tax for earlier years”` }));
    nextCode = num(box(sa110, '8', { editable: true, basis: `From the ${formTaxYear(makeTaxYear(ty.startYear + 1))} coding notice: “estimated underpayment for ${formTaxYear(ty)}”` }));
    debt = num(box(sa110, '9', { editable: true, basis: `From the ${formTaxYear(ty)} coding notice: an outstanding debt it collected` }));
    if (!['7', '8', '9'].some((b) => entry(`SA110:${b}`))) blockers.push({ key: 'SA110:7', kind: 'missing', text: 'SA110 boxes 7 to 9: the amounts your coding notices give' });
    pages.push(sa110);
  }

  // ─── Capital gains (SA108) ───────────────────────────────────────────────────────────────────
  // From your trades, account by account (./cgt.ts): a platform's own figures only for an account whose sales are
  // not all worked out, and always to check; and what is missing said.
  const cg = cgtYear(store, ty, now);
  const byTrades = cg.basis === 'trades' || cg.basis === 'part';
  const gainsFig = platformGains(store, ty);
  // What stops the working being whole. Sales that do not say what of are said another way while they are all there is.
  const lacking = cg.disposals.length ? cg.problems : cg.problems.filter((p) => p.code !== 'unread-trade');
  // On a joint account, your share: each owner has their own part of the gain and of what the sale raised.
  const [gainsRec, lossesRec] = [fromMinor(cg.gainsMinor), fromMinor(cg.lossesMinor)];
  // By the day each was sold, as the working has them.
  const coins = cryptoSales(store, ty).map((x) => x.t);
  const rows = [...store.accounts.filter((a) => a.type === 'gia').flatMap((a) => store.transactions(a.id).filter((t) => inYear(madeOn(t), ty) && t.category === 'trade' && t.amount > 0)), ...coins.filter((t) => t.amount > 0)];
  const isCrypto = (t: Transaction) => store.account(t.accountId)?.type === 'crypto';
  const crypto = coins.length > 0;
  // Crypto goes in a section of its own: with your trades worked out, this one is of shares and funds alone.
  const worked = cg.disposals.length > 0;
  const sales = worked ? rows.filter((t) => !isCrypto(t)) : rows;
  // What they raised before the costs of selling, whoever's gains are counted: what the limit is on (TMA 1970 s8C).
  const proceeds = worked ? fromMinor(cg.grossMinor) : fromMinor(mySumGbp(store, sales));
  const disposals = worked ? cg.count : new Set(sales.map((t) => `${t.date}|${t.description.replace(/^.*·\s*/, '')}`)).size;
  const allProceeds = worked ? fromMinor(cg.grossMinor + mySumGbp(store, rows.filter(isCrypto))) : proceeds;
  // Sales, gains or losses in a currency with no exchange rate: what they come to in pounds, and so whether the
  // page is needed, is not known until you say. The page is there for you to: `cgOpen` is what you have yet to give.
  const salesLeft = unconverted(store, sales);
  const cgLeft = salesLeft.length > 0 || unconverted(store, [], gainsFig).length > 0;
  const cgOpen = currencies.filter((c) => ['sales', 'gains', 'losses'].includes(c.id) && c.left.length);
  const raised = [...(proceeds > 0 || !salesLeft.length ? [formatMoney(proceeds)] : []), ...salesLeft.map(notCountedAmounts)].join(', and ');
  const reportProceeds = params.cgtReportingProceeds ?? params.cgtAnnualExemptAmount * 4;
  // Gains not in the records for sales that are: unknown, never a nil.
  const gainsUnknown = (sales.length > 0 || cg.count > 0) && !gainsFig.length && cg.basis !== 'trades';
  // Each thing the working lacks is said once, on the box of the gains it stops: yours there settles it.
  const cgOpenProblems = entry('SA108:26') ? [] : lacking;
  const mustReport = gainsRec > params.cgtAnnualExemptAmount || allProceeds > reportProceeds || (lossesRec > gainsRec && lossesRec > 0);
  if (gainsUnknown && !cg.disposals.length && !entry('SA108:26')) blockers.push({ key: 'q:capital-gains', kind: 'missing', text: `The gains or losses on ${raised} of sales: not in your records (a platform’s realised gains report gives them, for SA108 boxes 26 and 27)` });
  for (const p of cgOpenProblems) blockers.push({ key: 'SA108:26', kind: p.effect === 'unknown' ? 'missing' : 'check', text: p.text });
  const cgQ = ask(Q.capitalGains, 'Did you sell or give away shares, funds, crypto or other assets outside ISAs and pensions (apart from those in your records)?', {
    coverage: 'figures',
    help: `Your records show ${disposals ? `${disposals} disposals worth ${raised}` : gainsFig.length ? 'gains or losses, but not the sales that made them' : 'no disposals'}. The Capital Gains page is needed when proceeds are over ${formatMoney(reportProceeds, { decimals: 0 })}, gains are over ${formatMoney(params.cgtAnnualExemptAmount, { decimals: 0 })}, or you want to claim a loss.`,
    inferred: { answer: false, why: disposals || gainsFig.length ? 'Only the disposals already in your records' : 'None in your records' },
  });
  let gains: TaxCalcInput['gains'] | undefined;
  // The year's totals with your own figures in their boxes, while that page is open for them.
  const cgShown = cgLeft || lacking.length > 0 || gainsUnknown || ['24', '26', '27', '45', '47'].some((b) => num(answer(`SA108:${b}`)) > 0);
  const final = (key: string, records: number) => (cgShown && entry(key) ? num(answer(key)) : records);
  const [raisedV, gainsV, lossesV] = [typeof answer('SA108:24') === 'number' ? final('SA108:24', allProceeds) : allProceeds, final('SA108:26', gainsRec), final('SA108:27', lossesRec)];
  const cgNeeded = mustReport || isYes(cgQ) || raisedV > reportProceeds || gainsV > params.cgtAnnualExemptAmount || lossesV > gainsV;
  if (gainsFig.length || worked || lacking.length || isYes(cgQ) || cgShown) {
    gains = { gains: fromMinor(floorPounds(toMinor(gainsRec))), losses: fromMinor(ceilPounds(toMinor(lossesRec))) };
    // Not needed, its boxes are only there for what you can say in pounds: nothing else in them is missing.
    if (cgNeeded || cgShown) {
      const sa108 = newPage(forms, 'SA108');
      const known = gainsFig.length > 0 || byTrades;
      // With none of its sales here and one missing, a box is empty and to check: not a nil.
      const none = lacking.length ? null : undefined;
      // What is wrong with the working, on each box it touches: while the page is needed, or your gains are not given.
      const wrong = (affects: (code: CgtProblemCode) => boolean = () => true) => (cgNeeded || cgOpenProblems.length ? lacking.filter((p) => affects(p.code)).map((p) => p.text).join(' ') || undefined : undefined);
      // A sale that is not here is in none of them, its proceeds with it.
      const raisedCheck = wrong((c) => PROCEEDS_PROBLEMS.has(c) || (c === 'corporate-action' && cg.unreadSales.length > 0));
      const platformCheck = cg.basis === 'platform' && cgNeeded ? PLATFORM_GAINS : undefined;
      const both = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' ') || undefined;
      const working = 'Each share matched with purchases the same day, then in the 30 days after, then with the pool of the rest at its average cost, across your taxable accounts';
      const traces = (amount: Parameters<typeof disposalTraces>[2], gains = false) => disposalTraces(store, cg, amount, now, { gains });
      const platformTrace = (kind: Figure['kind']) => figureTrace(store, cg.platform.filter((f) => f.kind === kind));
      const saleTrace = () => cg.unreadSales.slice(0, 50).map((t) => ({ ...txTrace(t, myRowPounds(store, t)), label: withShareText(t.payee ?? t.description, store.account(t.accountId)) }));
      box(sa108, '23', { records: disposals || none, trace: worked ? [...traces(() => 1), ...saleTrace()].map(({ amount: _counted, ...t }) => t) : [], basis: worked ? 'All of one share or fund sold on one day is one disposal' : 'Sales on different days, or of different shares, count separately', editable: true, required: cgNeeded, check: wrong((c) => MISSING_SALE_PROBLEMS.has(c) || ((c === 'unread-trade' || c === 'corporate-action') && cg.unreadSales.length > 0)) });
      box(sa108, '24', {
        ...whole(disposals ? proceeds : none, 'sales', raisedCheck),
        trace: worked ? [...traces((d) => d.grossProceeds), ...saleTrace()] : sales.slice(0, 50).map((t) => ({ ...txTrace(t, myRowPounds(store, t)), label: withShareText(t.payee ?? t.description, store.account(t.accountId)) })),
        basis: worked ? 'What the sales raised, before the costs of selling' : 'What the sales raised',
        editable: true,
        required: cgNeeded,
        ...(salesLeft.length ? { nil: 'refused' as const } : {}),
      });
      // Nothing known yet is not nothing; a nil every sale agrees on is.
      const someUnknown = cg.unreadSales.length > 0 || cg.disposals.some((x) => x.d.gainMinor === null);
      const partly = (minor: number) => (someUnknown && !minor ? null : fromMinor(minor));
      // Yours that leaves less taxed than the sales here come to is counted, and said. Each sale's can be rounded to the pound.
      const lower = (b: '26' | '27', minor: number, also = '') => {
        const less = (toMinor(num(answer(`SA108:${b}`))) - minor) * (b === '26' ? -1 : 1);
        return entry(`SA108:${b}`) && byTrades && less > 300 + 100 * cg.count ? [`Check this: your records come to ${formatMoney(fromMinor(minor))}${someUnknown ? ' without the sales not worked out' : ''}, and your figure is counted.${also}`] : [];
      };
      const g = num(
        box(sa108, '26', {
          ...whole(known ? (byTrades ? partly(cg.gainsMinor) : gainsRec) : none, 'gains', both(platformCheck, wrong())),
          trace: [...platformTrace('capital_gain'), ...traces((_, r) => (!r ? null : r.day > 0 ? fromMinor(r.part) : 0), true)],
          basis: byTrades ? `${working}. Fees and stamp duty count as cost` : 'The platform’s realised gains for the year',
          notes: byTrades ? [...lower('26', cg.gainsMinor), `Ordinary gains${params.cgtRates ? ` at ${percent(params.cgtRates.lower)} and ${percent(params.cgtRates.higher)}` : ''}: Business Asset Disposal Relief (${percent(params.badrRate)}) and Investors’ Relief are not worked out.`, 'HMRC wants your computations with the return: each disposal below is one.', ...(cg.platform.length ? [`${cg.platform.length === 1 ? 'One figure in it is a platform’s own' : `${cg.platform.length} figures in it are platforms’ own`}, for an account whose sales are not all worked out. ${PLATFORM_GAINS}`] : gainsFig.length ? [`Your platform’s own figures are ${formatMoney(fromMinor(mySumFiguresGbp(store, gainsFig.filter((f) => f.kind === 'capital_gain'))))} of gains and ${formatMoney(fromMinor(mySumFiguresGbp(store, gainsFig.filter((f) => f.kind === 'capital_loss')) || 0))} of losses. ${PLATFORM_GAINS}`] : [])] : [],
          editable: true,
          required: cgNeeded,
        }),
      );
      const l = num(
        box(sa108, '27', {
          ...whole(known ? (byTrades ? partly(cg.lossesMinor) : lossesRec) : none, 'losses', wrong()),
          trace: [...platformTrace('capital_loss'), ...traces((_, r) => (!r ? null : r.day < 0 ? fromMinor(-r.part) : 0), true)],
          basis: byTrades ? working : 'The platform’s realised losses for the year',
          notes: lower('27', cg.lossesMinor, ' Losses of earlier years go in box 45, not here.'),
          editable: true,
          required: cgNeeded,
        }),
      );
      // Less than one of them is known, or in pounds: no cost that would add up with the rest.
      box(sa108, '25', {
        records: disposals && known && !cgLeft ? (byTrades ? partly(cg.costsMinor) : fromMinor(toMinor(proceeds) - toMinor(gainsRec) + toMinor(lossesRec))) : none,
        trace: traces((d) => (d.allowableCost === null || d.disposalCosts === null ? null : fromMinor(toMinor(d.allowableCost) + toMinor(d.disposalCosts))), true),
        basis: byTrades ? 'What the shares sold cost, with the costs of buying and selling them' : 'Proceeds less gains plus losses',
        editable: true,
        required: cgNeeded,
        check: wrong(),
      });
      // Losses of earlier years, by the gains and losses the boxes above hold, in whole pounds as they are entered.
      const [gainPounds, lossPounds] = [floorPounds(toMinor(g)), ceilPounds(toMinor(l))];
      const past = cgtLossBoxes(store, ty, gainPounds, lossPounds, now);
      // What this year uses of them rests on its own gains and losses: known by its sales, or given by you.
      const ownDoubt = past.broughtForwardMinor ? [...new Set([...(entry('SA108:26') && entry('SA108:27') ? [] : [...cg.problems.map((p) => p.text), ...(cg.basis === 'platform' ? [PLATFORM_GAINS] : [])]), ...soldApart(store, cg).problems.map((p) => p.text)])].join(' ') || undefined : undefined;
      const hasPast = past.broughtForwardMinor > 0 || Boolean(past.check);
      // Yours is counted, and said when your records come to other than it: each box is in whole pounds.
      const given = (b: '45' | '47', least: number, most: number, more: string) => {
        const yours = entry(`SA108:${b}`) ? toMinor(num(answer(`SA108:${b}`))) : undefined;
        if (yours === undefined || (yours >= least - 300 && yours <= most + 300)) return [];
        return [`Check this: your records come to ${least === most ? '' : `between ${formatMoney(fromMinor(least))} and `}${formatMoney(fromMinor(most))}, and your figure is counted. ${more}`];
      };
      const box45 = num(box(sa108, '45', { ...(hasPast ? { records: past.usedKnown ? fromMinor(past.usedMinor) : null, check: both(past.check, ownDoubt) } : {}), editable: true, basis: 'Losses from earlier years you reported that this year uses: only down to the annual exempt amount (the working below says how much can be)', trace: past.sources, notes: given('45', past.usedMinor, past.mostUsedMinor, 'A year uses all it can, down to the exempt amount. A loss HMRC was told of that is not here can be added to your capital gains records.') }));
      // Empty because it is not known, it still counts for what is left whatever the earlier year came to.
      const bf = past.usedKnown || entry('SA108:45') ? box45 : fromMinor(past.usedMinor);
      const left47 = (had: number) => had - Math.min(had, toMinor(bf)) + Math.max(0, lossPounds - gainPounds);
      if (past.carriedMinor > 0 || hasPast || entry('SA108:47')) box(sa108, '47', { records: past.carriedKnown ? fromMinor(past.broughtForwardMinor - Math.min(past.broughtForwardMinor, toMinor(bf)) + Math.max(0, lossPounds - gainPounds)) : null, check: both(past.check, ownDoubt ?? (lossPounds > gainPounds ? wrong() : undefined)), editable: true, notes: given('47', left47(past.broughtForwardMinor), left47(past.mostMinor), 'It is what is left after box 45, with this year’s own loss once it is more than its gains.'), basis: 'Losses of earlier years left after box 45, and this year’s once they are more than its gains', trace: past.sources });
      gains = { gains: fromMinor(gainPounds), losses: fromMinor(lossPounds), broughtForward: fromMinor(ceilPounds(toMinor(bf))) };
      pages.push(sa108);
      const allYours = ['23', '24', '25', '26', '27'].every((b) => entry(`SA108:${b}`));
      if (cgNeeded && (!byTrades || (isYes(cgQ) && !allYours))) blockers.push({ key: 'SA108', kind: 'not-covered', text: byTrades ? 'You sold other things that are not in your records: add each sale of shares to your capital gains records, or work out the rest yourself and give the totals in the boxes.' : 'The Capital Gains page needs your own computations (share matching, costs, exchange rates): Counting House fills in the totals from your platform’s figures but does not work them out.' });
    }
  }
  if (((gainsUnknown && !(entry('SA108:26') && entry('SA108:27'))) || cgNeeded) && !byTrades) blockers.push({ key: 'cgt-rates', kind: 'not-covered', text: `Capital gains: only ordinary gains${params.cgtRates ? ` at ${percent(params.cgtRates.lower)} and ${percent(params.cgtRates.higher)}` : ''} are worked out here, not Business Asset Disposal Relief (${percent(params.badrRate)}), Investors’ Relief, carried interest or tax already paid on a property return.` });
  if (crypto) blockers.push({ key: 'crypto', kind: 'not-covered', text: 'Crypto disposals: Counting House does not work out their gains. They go in their own section of the Capital Gains page.' });
  // Income a fund kept adds to what its units cost, because it was taxed as yours: it goes on the return too.
  const kept = store.cgtAdjustments.flatMap((a) => ((a.kind === 'notional_distribution' || a.kind === 'excess_reportable_income') && inYear(a.date, ty) ? [a] : []));
  if (kept.length && ask(Q.fundIncome, 'Is the income your funds kept in the year in the interest and dividend boxes?', { coverage: 'covered', help: `You gave ${kept.map((a) => `${formatMoney(a.amountGbp)} on ${formatDate(a.date)}${a.name ? ` (${a.name})` : ''}`).join(', ')} as adding to what your units cost. It does because it is taxed as income: a UK fund’s in TR 3, an offshore fund’s on the Foreign page. Counting House does not put it there.` }) === false) blockers.push({ key: Q.fundIncome, kind: 'missing', text: 'The income your funds kept: put it in the interest and dividend boxes' });

  // ─── Areas Counting House does not prepare ───────────────────────────────────────────────────
  const side = store.transactions().filter((t) => inYear(t.date, ty) && t.category === 'side-income' && t.amount > 0 && !movesDirectorLoan(t, store));
  const sideFigures = figuresOnce(store, ty, 'self_employment_income');
  const sideTotal = fromMinor(sumGbp(store, side) + sumFiguresGbp(store, sideFigures));
  const sideLeft = unconverted(store, side, sideFigures);
  ask(Q.selfEmployment, 'Did you do any work for yourself in the year (freelancing, a side business, selling things you made or bought to sell), however small?', {
    coverage: 'not-covered',
    notCovered: 'Self-employment is not prepared here. Up to £1,000 of income may be covered by the trading allowance, but not income from your employer or a company you are connected with: check, and if it must be reported, fill in the Self-employment pages (SA103) yourself; the tax here leaves out the profit and its Class 4 NI.',
    ...(sideTotal > 0 || sideLeft.length ? { inferred: { answer: true, why: `${[...(sideTotal > 0 ? [formatMoney(sideTotal)] : []), ...sideLeft.map(notCountedAmounts)].join(', and ')} of side income in your records` } } : {}),
  });
  // Rent up to the property allowance is no Yes to a question about more than it. Nor is it a No: a document can
  // give what was left after costs, or one of several lets.
  const rents = figuresOnce(store, ty, 'rental_income');
  const rent = fromMinor(sumFiguresGbp(store, rents));
  const rentLeft = unconverted(store, [], rents);
  const allowance = formatMoney(params.propertyAllowance, { decimals: 0 });
  const rentFound = [...(rent > 0 ? [formatMoney(rent)] : []), ...rentLeft.map(notCountedAmounts)].join(', and ');
  // Records do not say which rent is a lodger's, so its exemption is said wherever the rent is.
  const lodgerRent = `rent for furnished rooms in your own home and comes to ${formatMoney(params.rentARoomLimit, { decimals: 0 })} or less for the year (${formatMoney(params.rentARoomLimit / 2, { decimals: 0 })} if you share the income), it is tax-free under the Rent a Room Scheme`;
  const lodgerHelp = `If all of it is ${lodgerRent}: answer No, as there is no tax on it and nothing to add. Any other rent over ${allowance} is a Yes: it is not in what you owe here, nor in the check against the ${formatMoney(codingOutLimit, { decimals: 0 })} a tax code can collect.`;
  ask(Q.property, `Did you have income from UK property (rent, or renting a room) over ${allowance}?`, {
    coverage: 'not-covered',
    notCovered: 'UK property pages (SA105) are not prepared here, and the tax worked out here leaves the rent out.',
    help: `${rentFound && rent <= params.propertyAllowance ? `Your records have ${rentFound} of rental income${rentLeft.length ? '' : `, within the ${allowance} property allowance`}. The allowance is for all your rent of the year, before any costs. ` : ''}${lodgerHelp}`,
    ...(rent > params.propertyAllowance ? { inferred: { answer: true, why: `${rentFound} of rental income in your records` } } : {}),
  });
  ask(Q.partnership, 'Were you in a partnership?', { coverage: 'not-covered', notCovered: 'Partnership pages (SA104) are not prepared here.' });
  ask(Q.trusts, 'Did you receive income from a trust, settlement or a deceased person’s estate?', { coverage: 'not-covered', notCovered: 'Trust pages (SA107) are not prepared here.' });
  ask(Q.foreignOther, 'Did you have any income from abroad not shown on these pages: interest from a foreign account, a foreign pension, rent from property abroad, or dividends from foreign shares held outside the platforms in your records?', {
    coverage: 'not-covered',
    notCovered: 'Foreign income other than the dividends shown is not prepared here: it goes on the Foreign pages (SA106), or TR 3 box 3 for up to £2,000 of untaxed foreign interest.',
  });
  ask(Q.lessCommon, 'Any of these: a State Pension lump sum, a benefit from pre-owned assets, pension payments not through pay into a retirement annuity, an employer’s scheme or an overseas scheme, Blind Person’s Allowance, or (over State Pension age with income over £35,000) a Winter Fuel Payment?', {
    coverage: 'not-covered',
    notCovered: 'These boxes (TR 3 boxes 9, 10 and 20, TR 4 boxes 2 to 4 and 13 to 16, the Winter Fuel Payment charge on TR 5) are not prepared here, and the tax worked out here leaves them out.',
  });
  ask(Q.residence, 'Were you not resident in the UK, or resident in another country as well, for any of the year, or making a claim on the Residence pages (the foreign income and gains regime, Overseas Workday Relief)?', { coverage: 'not-covered', notCovered: 'Residence pages (SA109) are not prepared here, and the tax worked out here assumes you were UK resident all year.' });
  ask(Q.additional, 'Anything for the Additional information pages: interest from gilts, bonds or peer-to-peer lending, life insurance gains, share schemes, employment lump sums, a pension savings tax charge, or relief for losses?', {
    coverage: 'not-covered',
    notCovered: 'The Additional information pages (SA101) are not prepared here.',
    help: `Includes a charge when pension savings (yours and your employers’) go over your annual allowance (${formatMoney(allow.pension.annualAllowance, { decimals: 0 })} for the year${allow.pension.annualAllowance < params.pensionAnnualAllowance ? ', reduced: Tax → Allowances says why' : ''}) and what you carried forward.`,
  });

  // ─── Exchange rates ─────────────────────────────────────────────────────────────────────────
  // What is in the boxes at one rate for the year, or at each day's published one, is yours to check: your
  // Yes settles it, for that rate or that set of them.
  for (const r of ratesOf(currencies)) if (ask(rateKey(r), `Have you checked what is in ${r.currency} against the exchange rates a return needs?`, { coverage: 'covered', help: rateText(r) }) === false) blockers.push({ key: rateKey(r), kind: 'check', text: rateText(r) });

  // ─── The calculation, from the boxes ────────────────────────────────────────────────────────
  const poa = poaMade(store, ty, entries);
  const employment = sa102Inputs.reduce((s, j) => s + toMinor(j.income), 0);
  const paye = sa102Inputs.reduce((s, j) => s + toMinor(j.tax), 0) + toMinor(tr3Values['12'] ?? 0) + toMinor(tr3Values['14'] ?? 0) + toMinor(tr3Values['19'] ?? 0);
  const taxedInterest = num(answer('TR3:1') ?? null);
  // Pensions and benefits as one group, other income net of its expenses, each down to the pound (c1.52, c1.53).
  const pensionsGroup = floorPounds(['8', '11', '13', '15', '16'].reduce((s, b) => s + toMinor(tr3Values[b] ?? 0), 0));
  const otherGroup = floorPounds(Math.max(0, toMinor(tr3Values['17'] ?? 0) - toMinor(tr3Values['18'] ?? 0)));
  const ukInterest = pounds((taxedInterest * 100) / 80, 'down') + pounds(num(untaxed), 'down');
  const ukDividends = pounds(num(ukDiv), 'down') + pounds(num(answer('TR3:5') ?? null), 'down');
  const foreignDividendsTotal = foreignOnTr3 ? pounds(tr3Foreign, 'down') : pounds(foreignTaxable, 'down');
  // Gift Aid: the year's net gifts rounded up, grossed up, rounded up again (c4.56–c4.57).
  const giftGross = giftNet > 0 ? Math.ceil(Math.ceil(giftNet - 1e-9) / (1 - params.reliefAtSourceRate) - 1e-9) : 0;
  const rasGross = pounds(num(rasBox), 'up');
  // The student loan's own income (HMRC's stage 27): pay, tips and the loan's benefits by job, pensions
  // and taxable benefits; unearned is interest, dividends, foreign income, Jobseeker's Allowance and
  // other income; less pension contributions with relief on the return.
  const slEarned = sa102Inputs.reduce((s, j) => s + toMinor(j.slEarned), 0) + floorPounds(['8', '11', '16'].reduce((s, b) => s + toMinor(tr3Values[b] ?? 0), 0));
  const slUnearned = toMinor(ukInterest + ukDividends + foreignDividendsTotal + pounds(num(answer('TR3:3') ?? null), 'down')) + floorPounds(toMinor(tr3Values['15'] ?? 0)) + otherGroup;
  // Paying through the tax code: only with pay or a pension through PAYE, online by 30 December, and not refused.
  const codingBy = saDeadlines(ty).find((d) => d.kind === 'online-through-code')!.date;
  const canCode = (jobs.length > 0 || (tr3Values['11'] ?? 0) > 0) && now <= codingBy && noCoding !== true;
  const input: TaxCalcInput = {
    ty,
    scottish: store.profile.taxRegion === 'scotland',
    nonSavings: { employment: fromMinor(employment), pensions: fromMinor(pensionsGroup), other: fromMinor(otherGroup) },
    savings: ukInterest + pounds(num(answer('TR3:3') ?? null), 'down'),
    dividends: ukDividends + foreignDividendsTotal,
    ...(foreignSources.length ? { foreignDividends: foreignSources } : {}),
    bandExtension: { reliefAtSource: rasGross, giftAid: giftGross },
    ...(maQ === 'transferring' ? { marriageAllowance: 'transferred' as const } : maQ === 'receiving' ? { marriageAllowance: 'received' as const } : {}),
    ...(childBenefit > 0 ? { childBenefit } : {}),
    ...(gains ? { gains } : {}),
    ...(plans.length ? { studentLoan: { plans, deductedByEmployers: slBox, postgraduateDeductedByEmployers: pgBox, earned: fromMinor(slEarned), unearned: fromMinor(slUnearned), deductions: rasGross } } : {}),
    // Tax on taxed interest: the net amount × 25%, up to the penny, in whole pence (c11.27).
    deducted: { paye: fromMinor(paye), taxedInterest: fromMinor(Math.ceil((toMinor(taxedInterest) * 25) / 100 - 1e-9)) },
    earlierYearsInCode: earlier,
    outstandingDebtInCode: debt,
    thisYearInNextCode: nextCode,
    refundedInYear: refunded,
    paymentsOnAccountMade: poa.amount ?? 0,
    codeOut: canCode,
  };
  const calc = computeTax(input);
  if (poa.amount === null) blockers.push({ key: 'owed:poa-made', kind: 'missing', text: `Payments on account you made for ${ty.label}: ${poa.why}` });
  const calcNoCoding = computeTax({ ...input, codeOut: false });
  // Rent is in no box, so in none of what is owed: said with those figures, since it can take a bill past what a tax code collects.
  const rentLeftOut = questions.find((q) => q.key === Q.property)?.answer === true;
  const underLimit = canCode && toMinor(calcNoCoding.balancing) < toMinor(codingOutLimit);
  const leftOut = `The tax and what is left to pay here leave out your rent from UK property. If all of it is ${lodgerRent}: add nothing, and answer No to the question on UK property. For any other rent over ${allowance}, work out the tax on it yourself and add it.${underLimit ? ` With that tax you may owe ${formatMoney(codingOutLimit, { decimals: 0 })} or more, which is too much to collect through your tax code.` : ''}`;
  // The foreign page's relief box: the relief worked out.
  if (foreignPage && calc.reducers.some((r) => r.id === 'foreign-tax-credit')) {
    const relief = -(calc.reducers.find((r) => r.id === 'foreign-tax-credit')!.tax ?? 0);
    foreignPage.boxes.push(makeBox(forms, 'SA106', '2', 'SA106:2', entries, { records: relief, basis: 'The relief as worked out below (optional: HMRC works it out if you leave it blank)' }));
  }
  if (foreignPage) pages.splice(pages.indexOf(tr3) + 1, 0, foreignPage);

  // ─── TR 2: which pages, from the answers ────────────────────────────────────────────────────
  const tr2 = newPage(forms, 'TR2');
  const qa = (key: string) => questions.find((q) => q.key === key)?.answer;
  // A page's Yes or No rests on its question: until that is answered, the box is too.
  const open = (...keys: string[]) => keys.some((k) => questions.find((q) => q.key === k)?.state === 'unanswered');
  const yesNo = (key: string, records: boolean | null, basis: string, dependsOn: string[] = []) =>
    tr2.boxes.push(makeBox(forms, 'TR2', key, `TR2:${key}`, {}, open(...dependsOn) && records !== true ? { required: true, basis: 'Answer the question above first', always: true } : { records, basis, always: true }));
  // A directorship not among the jobs needs a page too, though none is made here. You say that there are some, not how many.
  const directorships = isYes(qa(Q.otherDirectorships));
  const jobPages = `${jobs.length} Employment ${jobs.length === 1 ? 'page' : 'pages'}`;
  yesNo('Q1', jobs.length > 0 || directorships, directorships ? `${jobs.length ? `${jobPages} here, and one` : 'One'} to add yourself for each other directorship` : jobs.length ? jobPages : 'No employment', [Q.employment]);
  if (directorships) tr2.boxes.push(makeBox(forms, 'TR2', 'Q1 number', 'TR2:Q1 number', {}, { records: jobs.length + 1, basis: `One per job or directorship: at least this many, with ${jobs.length ? `${jobs.length} here and ` : ''}one other directorship`, check: 'If you had more than one other directorship, add one for each of the rest' }));
  else if (jobs.length) tr2.boxes.push(makeBox(forms, 'TR2', 'Q1 number', 'TR2:Q1 number', {}, { records: jobs.length, basis: 'One per job or directorship' }));
  yesNo('Q2', isYes(qa(Q.selfEmployment)), 'Your answer below', [Q.selfEmployment]);
  yesNo('Q3', isYes(qa(Q.partnership)), 'Your answer below', [Q.partnership]);
  yesNo('Q4', isYes(qa(Q.property)), 'Your answer below', [Q.property]);
  const dividendsLeft = currencies.find((c) => c.id === 'dividends' && c.left.length);
  // Other income from abroad needs the Foreign pages, unless it is all untaxed interest that TR 3 box 3 takes.
  const abroad = isYes(qa(Q.foreignOther));
  const interestAbroad = num(answer('TR3:3'));
  const mayBeInBox3 = abroad && interestAbroad > 0 && interestAbroad <= FOREIGN_INTEREST_ON_TR3;
  const abroadPages = abroad && !mayBeInBox3;
  const q5Settled = Boolean(foreignPage) || isYes(qa(Q.residence)) || abroadPages;
  if (mayBeInBox3 && !q5Settled) tr2.boxes.push(makeBox(forms, 'TR2', 'Q5', 'TR2:Q5', {}, { required: true, basis: 'Not known: TR 3 box 3 has your foreign interest, which needs no Foreign pages if it is all you had. If so, answer No to the question on other income from abroad; if you had any more, this is Yes', always: true }));
  else if (dividendsLeft && foreign.countryUnknown && !q5Settled) tr2.boxes.push(makeBox(forms, 'TR2', 'Q5', 'TR2:Q5', {}, { required: true, basis: `Not known: nothing says which country these dividends are from (${dividendsLeft.left.map(notCountedAmounts).join('; ')})`, always: true }));
  else yesNo('Q5', q5Settled, foreignPage ? (dividendBox.limitUnknown ? 'Foreign dividends, and some of the year’s dividends have no exchange rate in Settings or are to check, so they are not known to be within the £500 the Income page takes' : 'Foreign dividends over the £500 the Income page takes, with relief for the foreign tax') : abroadPages ? 'Your answer below: other income from abroad goes on the Foreign pages (SA106), which you add yourself' : 'No foreign income needing the Foreign pages');
  yesNo('Q6', isYes(qa(Q.trusts)), 'Your answer below', [Q.trusts]);
  if (cgOpen.length && !cgNeeded) tr2.boxes.push(makeBox(forms, 'TR2', 'Q7', 'TR2:Q7', {}, { required: true, basis: `Not known: no exchange rate in Settings for ${cgOpen.map((c) => `${c.what.toLowerCase()} (${c.left.map(notCountedAmounts).join('; ')})`).join(' or ')}`, always: true }));
  else if (!cgNeeded && !entry('SA108:26') && lacking.some((p) => MISSING_SALE_PROBLEMS.has(p.code))) tr2.boxes.push(makeBox(forms, 'TR2', 'Q7', 'TR2:Q7', {}, { required: true, basis: `Not known: a sale ${lacking.some((p) => p.code === 'missing-disposal') ? 'is' : 'may be'} missing from your records`, always: true }));
  else yesNo('Q7', cgNeeded, cgNeeded ? 'Over a reporting limit, or a loss to claim' : disposals || gainsFig.length ? `Not needed: ${disposals || raisedV ? `proceeds ${formatMoney(raisedV)} and ` : ''}gains ${formatMoney(gainsV)} are under the limits` : 'No disposals');
  yesNo('Q8', isYes(qa(Q.residence)), 'Your answer below', [Q.residence]);
  yesNo('Q9', isYes(qa(Q.additional)), 'Your answer below', [Q.additional]);
  pages.unshift(tr2);

  // ─── Other currencies ───────────────────────────────────────────────────────────────────────
  // What is in no box for want of an exchange rate, each thing until your own figure or answer settles it.
  for (const i of currencies) for (const n of i.left) blockers.push({ key: `currency:${i.id}:${n.currency}`, kind: 'missing', text: leftOutText(i, n) });

  // ─── Readiness ──────────────────────────────────────────────────────────────────────────────
  // A box to check only for what is left out of it is listed already, as that.
  const listed = new Set(currencies.filter((i) => i.left.length).map((i) => notCounted(i.id)));
  // What the gains' working lacks is listed already, box 26 or not: its other boxes follow.
  const follows108 = (page: ReturnPageView, b: ReturnBoxView) => page.id === 'SA108' && cgOpenProblems.length > 0 && ['23', '24', '25', '26', '27'].includes(b.box);
  // Column F and its total follow each country's B, which is listed itself.
  const follows = (page: ReturnPageView, b: ReturnBoxView) => page.id === 'SA106' && (b.box === 'F' || b.box === '6');
  const where = (page: ReturnPageView, b: ReturnBoxView) => `${page.form} ${page.page}${page.instance ? ` (${page.instance})` : ''} box ${b.box}`;
  for (const page of pages)
    for (const b of page.boxes) {
      // TR 2's boxes follow the questions, which are listed already.
      if (page.id === 'TR2') continue;
      if (b.state === 'missing') blockers.push({ key: b.key, kind: 'missing', text: `${where(page, b)}: ${b.label.replace(/ [–-] .*$/, '')}` });
      else if (b.state === 'check' && !listed.has(b.check) && !follows(page, b) && !follows108(page, b)) blockers.push({ key: b.key, kind: 'check', text: `${where(page, b)}: ${b.check ?? 'check this figure'}` });
      // A minus HMRC takes none of is the box's own to settle, whatever another box lacks: that alone, as the rest is listed there.
      else if (b.state === 'check' && follows108(page, b) && wrongSign(b)) blockers.push({ key: b.key, kind: 'check', text: `${where(page, b)}: ${wrongSign(b)}` });
    }
  if (!finished) blockers.unshift({ key: 'year', kind: 'not-covered', text: `The tax year ends on ${formatDate(ty.end)}: these are the figures so far.` });
  if (!found.own) blockers.unshift({ key: 'forms', kind: 'not-covered', text: `HMRC has not published the ${ty.label} forms yet: the boxes are those of the ${forms.taxYear} forms.` });

  // ─── Checks: the return against the rest of the app ────────────────────────────────────────
  const payTotal = jobs.reduce((s, j) => s + toMinor(j.chosen.gross_pay?.amount ?? 0), 0);
  const payBoxes = sa102Inputs.reduce((s, j) => s + toMinor(j.pay), 0);
  checks.push({ label: 'Pay on the Employment pages matches Tax → Pay', ok: payTotal === payBoxes, detail: `${formatMoney(fromMinor(payBoxes))} on the pages; ${formatMoney(fromMinor(payTotal))} from the same sources${payTotal === payBoxes ? '' : ': a box you set differs'}` });
  checks.push({ label: 'Interest matches Tax → Allowances', ok: toMinor(num(untaxed)) === toMinor(allow.savings.interest), detail: `${formatMoney(num(untaxed))} in TR 3 box 2; ${formatMoney(allow.savings.interest)} on Tax → Allowances` });
  const divReturn = toMinor(num(ukDiv)) + foreign.grossMinor;
  checks.push({ label: 'Dividends match Tax → Allowances', ok: Math.abs(divReturn - toMinor(allow.dividends.amount)) <= 5, detail: `${formatMoney(fromMinor(divReturn))} across TR 3 and the Foreign page; ${formatMoney(allow.dividends.amount)} against the dividend allowance${foreign.note ? ` (${foreign.note})` : ''}` });
  const allowBand = allow.taxBand?.band;
  const calcBand = calc.taxableIncome > calc.higherRateLimit ? 'additional' : calc.taxableIncome > calc.basicRateLimit ? 'higher' : calc.taxableIncome > 0 ? 'basic' : 'none';
  if (allowBand) checks.push({ label: 'Tax band matches Tax → Allowances', ok: allowBand === calcBand, detail: `${calcBand} rate on the return; ${allowBand} rate on Allowances${allowBand === calcBand ? '' : ' (Allowances works from your records alone, the return from its boxes)'}` });
  const hmrcPayments = store.hmrc.filter((r) => r.type === 'payment' && r.taxYear === ty.label);
  if (hmrcPayments.length) {
    const hmrcTax = hmrcPayments.reduce((s, r) => s + toMinor(r.type === 'payment' ? r.tax : 0), 0);
    checks.push({ label: 'Tax on pay matches HMRC’s record of your payments', ok: hmrcTax === paye, detail: `${formatMoney(fromMinor(paye))} on the return; ${formatMoney(fromMinor(hmrcTax))} in HMRC’s record` });
  }
  const settlement = store.hmrc.filter((r) => r.type === 'settlement' && r.taxYear === ty.label).sort((a, b) => (a.type === 'settlement' && b.type === 'settlement' ? a.asOf.localeCompare(b.asOf) : 0)).at(-1);
  if (settlement && settlement.type === 'settlement' && settlement.amount !== undefined) {
    const theirs = settlement.outcome === 'overpaid' ? -settlement.amount : settlement.outcome === 'underpaid' ? settlement.amount : 0;
    checks.push({ label: 'The balance matches HMRC’s working out of the year', ok: Math.abs(toMinor(theirs) - toMinor(calcNoCoding.balancing)) <= 100, detail: `${formatMoney(calcNoCoding.balancing)} here; ${formatMoney(theirs)} on HMRC’s page of ${formatDate(settlement.asOf)}` });
  }

  const owner = ownerStatusOf(store, ty.label);
  return {
    taxYear: { label: ty.label, start: ty.start, end: ty.end, finished },
    overlapWarning: overlapWarning(store, ty, [rents, sideFigures, benefitsInKind, gift.figures]),
    forms: { taxYear: forms.taxYear, edition: forms.edition, own: found.own },
    questions,
    pages,
    ...(foreignTax.length ? { foreignTax } : {}),
    calculation: calc,
    owed: {
      liability: calc.totalLiability,
      deductedAtSource: calc.deductedAtSource,
      balance: calcNoCoding.balancing,
      paymentsOnAccountMade: input.paymentsOnAccountMade ?? 0,
      paymentsOnAccountWhy: poa.why,
      withoutCoding: { dueJanuary: calcNoCoding.dueJanuary, dueJuly: calcNoCoding.dueJuly, poa: calcNoCoding.paymentsOnAccount },
      withCoding: calc.codable > 0 && canCode ? { coded: calc.codable, dueJanuary: calc.dueJanuary, dueJuly: calc.dueJuly, by: codingBy } : null,
      ...(rentLeftOut ? { leftOut } : {}),
      codingOutLimit,
      januaryDue: `${ty.startYear + 2}-01-31`,
      julyDue: `${ty.startYear + 2}-07-31`,
      ownerStatus: owner.status ?? null,
    },
    readiness: { ready: blockers.length === 0, blockers },
    checks,
  };

  // ─── Helpers that close over the year ───────────────────────────────────────────────────────
  function box(page: ReturnPageView, boxNo: string, opts: BoxOpts): Value {
    const b = makeBox(forms, page.id, boxNo, `${page.keyPrefix}:${boxNo}`, entries, opts);
    const doubt = entryDoubts.get(b.key);
    if (doubt) Object.assign(b, { state: 'check', check: [doubt, b.check].filter(Boolean).join(' '), clearable: true } satisfies Partial<ReturnBoxView>);
    page.boxes.push(b);
    return b.value;
  }
}

// ─── Building boxes ─────────────────────────────────────────────────────────────────────────────

function newPage(forms: SaFormSet, id: string, instance?: string, keyPrefix?: string): ReturnPageView {
  const def = forms.pages.find((p) => p.id === id)!;
  return { id, form: def.form, page: def.page, title: def.title, ...(instance ? { instance } : {}), keyPrefix: keyPrefix ?? id, boxes: [] };
}

const NO_MINUS = 'HMRC does not accept a minus in this box';
const CHANGE_MINUS = 'Enter it again without the minus, or clear it.';
const MINUS_OF_RECORDS = 'Check the records it comes from.';
/** What a box to check says of a minus it takes none of, without anything else it says; undefined when it has none. */
const wrongSign = (b: ReturnBoxView): string | undefined => {
  const from = b.check?.indexOf(NO_MINUS) ?? -1;
  if (from < 0) return undefined;
  const said = b.check!.slice(from);
  const last = [CHANGE_MINUS, MINUS_OF_RECORDS].find((x) => said.includes(x))!;
  return said.slice(0, said.indexOf(last) + last.length);
};

function makeBox(forms: SaFormSet, pageId: string, boxNo: string, key: string, entries: Record<string, ReturnEntry>, opts: BoxOpts): ReturnBoxView {
  const def = forms.pages.find((p) => p.id === pageId)!.sections.flatMap((s) => s.boxes).find((b) => b.box === boxNo)!;
  const e = entries[key];
  const records = opts.records;
  const hasRecords = records !== undefined;
  let value: Value;
  let state: ReturnBoxView['state'];
  let basis = opts.basis ?? '';
  if (e && !(e.value === null && opts.nil === 'refused')) {
    value = e.value;
    state = e.value === null ? 'nil' : 'yours';
    basis = e.value === null ? 'None, as you confirmed' : 'Your figure';
  } else if (hasRecords && records !== null && records !== 0 && records !== false) {
    value = records;
    state = opts.check ? 'check' : 'records';
  } else if (hasRecords && (records === 0 || records === null || records === false)) {
    // The records show none for certain: a nil, left blank on the form (a Yes/No still answered No).
    value = def.kind === 'yesno' ? false : records === 0 && opts.required ? 0 : null;
    state = opts.check ? 'check' : 'nil';
  } else {
    value = null;
    state = opts.required ? 'missing' : 'blank';
  }
  // A minus HMRC takes none of is still counted, so it is said: an entry from before they were refused, or a sum of your records.
  const minus = def.kind === 'money' && typeof value === 'number' && value < 0 && !def.signed;
  if (minus) state = 'check';
  const check = [minus ? `${NO_MINUS}, and ${formatMoney(num(value))} is counted as it is. ${e ? CHANGE_MINUS : MINUS_OF_RECORDS}` : undefined, e ? undefined : opts.check].filter(Boolean).join(' ');
  const nilText = state === 'nil' ? (opts.nil === 'none' ? 'None' : opts.nil === 'zero' ? (def.kind === 'money' ? '0.00' : '0') : '') : '';
  const entered = nilText || enteredAs(def, value, 'online');
  const paper = nilText ? (opts.nil === 'zero' ? '0' : nilText) : enteredAs(def, value, 'paper');
  return {
    key,
    box: def.box,
    ...(def.page ? { page: def.page } : {}),
    label: def.label,
    kind: def.kind,
    ...(def.round ? { round: def.round } : {}),
    value: def.kind === 'money' && typeof value === 'number' ? value : value,
    entered,
    ...(paper !== entered ? { paper } : {}),
    ...(e && hasRecords ? { fromRecords: records ?? null } : {}),
    state,
    basis,
    ...(check ? { check } : {}),
    ...(minus && e ? { clearable: true } : {}),
    trace: opts.trace ?? [],
    notes: [...(opts.notes ?? []), ...(e?.note ? [`Your note: ${e.note}`] : [])],
    editable: opts.editable ?? false,
    ...(opts.nil === 'refused' ? { nilRefused: true } : {}),
    ...(opts.always ? { always: true } : {}),
  };
}

/**
 * The figure as you type it in: online, pounds and pence as the records give it (HMRC's calculation
 * rounds income down to the pound itself, and keeps the pence of tax taken off); on paper, whole
 * pounds rounded as the form says (income down, expenses and tax paid up). An X, Yes or No.
 */
function enteredAs(def: SaBoxDef, value: Value, how: 'online' | 'paper'): string {
  if (value === null || value === undefined) return '';
  if (def.kind === 'money' && typeof value === 'number') {
    if (how === 'online' || def.round === 'pence') return fromMinor(toMinor(value)).toFixed(2);
    return String(pounds(value, def.round ?? 'down'));
  }
  if (def.kind === 'yesno') return value === true ? 'Yes' : value === false ? 'No' : String(value);
  if (def.kind === 'x') return value === true ? 'X' : '';
  if (def.kind === 'percent' && typeof value === 'number') return `${value}%`;
  return String(value);
}

function num(v: Value | undefined): number {
  return typeof v === 'number' ? v : 0;
}

function describe(s: PaySource): string {
  if (s.kind === 'yours') return 'Your figure in Settings → Tax documents';
  if (s.label === 'P60') return 'Its P60';
  if (s.kind === 'year') return 'A document for the whole year';
  if (s.kind === 'payslips') return `${s.label}`;
  if (s.records) return `HMRC’s record of its payments to ${formatDate(s.asOf)}${s.final ? ' (the job has ended)' : ''}`;
  if (s.payslipId) return `The year to date on its payslip of ${formatDate(s.payslip?.date ?? s.asOf)}${s.later ? `, and ${s.later.length} payslip${s.later.length === 1 ? '' : 's'} after it` : ''}${s.final ? ' (the job has ended)' : ''}`;
  return `A document ${s.label}${s.final ? ' (the job has ended)' : ''}`;
}

function sourceTrace(store: Store, s: PaySource, what: string): ReturnTrace[] {
  return [
    ...figureTrace(store, s.figures),
    ...(s.records ?? []).map((r) => ({ label: `HMRC’s record of a payment: ${what}`, amount: what === 'tax' ? r.tax : r.taxablePay, date: r.payDate, ref: { type: 'hmrc' as const, id: r.id } })),
    ...(s.payslipId ? [{ label: `Payslip: ${what} for the year to date`, amount: s.payslip?.amount ?? s.amount, date: s.payslip?.date ?? s.asOf, ref: { type: 'payslip' as const, id: s.payslipId } }] : []),
    ...(s.later ?? []).map((f) => ({ label: `Payslip after it: ${what}`, amount: f.amount, date: f.date ?? f.periodEnd ?? s.asOf, ref: { type: 'figure' as const, id: f.id } })),
  ];
}

function figureTrace(store: Store, list: Figure[]): ReturnTrace[] {
  return list.map((f) => ({ label: withShareText(`${f.label}${f.payer ? `, ${f.payer}` : ''}`, figureAccount(store, f)), amount: fromMinor(myFigureGbp(store, f)), ...(f.date ?? f.periodEnd ? { date: (f.date ?? f.periodEnd)! } : {}), ref: { type: 'figure' as const, id: f.id } }));
}

function txTrace(t: Transaction, amount: number): ReturnTrace {
  return { label: t.payee ?? t.description, amount, date: t.date, ref: { type: 'transaction', id: t.id, accountId: t.accountId } };
}

// ─── Records the boxes read ─────────────────────────────────────────────────────────────────────

/** Payments from HMRC into your bank during the year (refunds of tax, say): for you to say what each was. */
function hmrcRefunds(store: Store, ty: TaxYear): Transaction[] {
  return store.transactions().filter((t) => inYear(t.date, ty) && t.amount > 0 && /\bHMRC\b|HM REVENUE|INLAND REVENUE/i.test(`${t.description} ${t.payee ?? ''} ${t.counterpartyName ?? ''}`) && !/CHILD BENEFIT|TAX CREDIT|TAX-FREE CHILDCARE|CHB/i.test(t.description));
}

/** What the year's tax codes suggest: a code below the usual allowance can mean HMRC collected something through it. Only the coding notice settles it. */
function inCodeHint(store: Store, ty: TaxYear): string {
  const codes = [...new Set(store.hmrc.filter((r) => r.type === 'tax-code' && r.taxYear === ty.label).map((r) => (r.type === 'tax-code' ? r.code : '')))];
  const usual = Math.floor(taxYearParams(ty).personalAllowance / 10);
  const lower = codes.filter((c) => /^\d+L$/.test(c) && Number(c.slice(0, -1)) < usual);
  return lower.length ? `Your records have the code ${lower.join(', ')} for the year, below the usual ${usual}L: its coding notice says why.` : 'A code below the usual one, or a K code, is a sign to check.';
}

/**
 * Payments on account already made for the year: yours (`owed:poa-made`), else none when the year
 * before had no return (HMRC sets them only from a return); otherwise unknown (null).
 */
function poaMade(store: Store, ty: TaxYear, entries: Record<string, ReturnEntry> = store.taxReturn(ty.label)?.entries ?? {}): { amount: number | null; why: string } {
  const yours = entries['owed:poa-made'];
  if (yours) return { amount: typeof yours.value === 'number' ? yours.value : 0, why: 'Your figure' };
  const before = ownerStatusOf(store, makeTaxYear(ty.startYear - 1).label);
  if (before.status === 'not-needed' || before.status === 'told-hmrc') return { amount: 0, why: `None: there was no ${makeTaxYear(ty.startYear - 1).label} return to set them` };
  if (!before.status && !before.sendsReturns) return { amount: 0, why: `None, as far as the app knows: you have not said you sent a ${makeTaxYear(ty.startYear - 1).label} return` };
  return { amount: null, why: `Your ${makeTaxYear(ty.startYear - 1).label} return may have set payments on account for this year: your HMRC statement shows them` };
}

export type { EmployerYear };
