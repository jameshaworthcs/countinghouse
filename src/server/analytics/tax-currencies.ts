// What a tax year's figures hold in other currencies (docs/FORMULAS.md §2 and §20), one thing a return asks
// about at a time: what is in none of its boxes, for want of an exchange rate, and what is in them at a
// rate, published for each day or Settings' one, which a return must not rest on unchecked. Read by Self Assessment prep and the
// return, so neither can show a gap as nothing. Your own figure in a thing's own box settles it on the
// return, and no other box does; prep reads the records alone (no entries), so nothing settles it there.

import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import { formatDate } from '../../shared/dates';
import { notCountedAmounts, type NotCounted } from '../../shared/not-counted';
import type { Figure, ReturnEntry, Transaction } from '../../shared/schema';
import type { TaxYear } from '../../shared/uk';
import { shortHash } from '../fsutil';
import type { Store } from '../store';
import { dividendsOf, incomeRecords, interestBox, interestOf, type Records } from './allowances';
import { countryShown, dividendBoxes, foreignDividends, type TaxTaken } from './foreign-dividends';
import { FX_RULES, fxBookOf, mergeRates, ratesUsed, unconverted, type RateUsed } from './fx';
import { childBenefitOf } from './child-benefit';
import { giftAidOnce } from './gift-aid';
import { benefitsIn, employerYears, figuresOnce, isPayslipFigure, jobEntries, jobSlug } from './sources';

/** What a thing is to a return: income, sales of investments, or a figure that is neither (tax taken off, a relief, a loss). */
export type CurrencyGroup = 'income' | 'sales' | 'other';

export interface TaxCurrencyItem {
  /** "interest", "dividends", "pay:job-oak", "sales"… */
  id: string;
  what: string;
  /** "are", not "is". */
  many: boolean;
  group: CurrencyGroup;
  /** Income whose tax HMRC does not usually collect by itself. */
  notice: boolean;
  /** What settles it on the return, in words ("enter it in pounds in TR 3 box 2"). */
  settle: string;
  /** In none of the year's figures. */
  left: NotCounted[];
  /** In them, and the rates they were turned into pounds at. */
  rates: TaxRate[];
  /** `left` is counted, with the rest of these statements in pounds, but in another box: which part of them it is, is not known. */
  statedBy?: string[];
}

type Entries = Record<string, ReturnEntry>;
/** Rows and documents, and tax that is in a currency of its own. */
type Amounts = Partial<Pick<Records, 'rows'>> & { figures?: readonly (Figure | TaxTaken)[] };

/**
 * The rates a year's figures rest on. `set` names every rate of that currency and kind the year's records
 * use, settled by an answer of yours or not: so it changes when any of them does, and not as you answer. For
 * Settings' one rate it names the days it stood in for, since a published rate can move a day onto it or off
 * it; with none published it stands for every day, and `set` is empty.
 */
export type TaxRate = RateUsed & { set: string };

/** The question that has you check a rate, and the rate (or the year's set of published ones) it was asked of: another is asked about again. */
export const rateKey = (r: TaxRate): string => `q:exchange-rate:${r.currency}:${r.from === 'settings' ? r.low : r.from}${r.set && `-${r.set}`}`;

/** Everything in another currency the year's return rests on that you have not settled with a figure of your own (`given`: none for what the records alone give). */
export function taxCurrencies(store: Store, ty: TaxYear, given: Entries = store.taxReturn(ty.label)?.entries ?? {}): TaxCurrencyItem[] {
  const jobs = employerYears(store, ty);
  const { entries } = jobEntries(store, ty, given, jobs);
  const inYear = (d: string | undefined) => Boolean(d && d >= ty.start && d <= ty.end);
  const figuresOf = (...kinds: Figure['kind'][]) => store.figures.filter((f) => kinds.includes(f.kind) && (f.taxYear === ty.label || (!f.taxYear && inYear(f.periodEnd ?? f.date))));
  const has = (...keys: string[]) => keys.some((k) => entries[k] !== undefined);
  const no = (key: string) => entries[key]?.value === false;
  const out: (Omit<TaxCurrencyItem, 'rates'> & { rates: RateUsed[] })[] = [];
  /** Every rate the year's records use, whether or not a figure of yours settles what it is of. */
  const inUse: RateUsed[] = [];
  /** `counted` and `left` are told apart by the working when it says so; else by whether each has a rate. */
  const add = (item: Pick<TaxCurrencyItem, 'id' | 'what' | 'settle'> & { many?: boolean; group?: CurrencyGroup; notice?: boolean; statedBy?: string[]; settled: boolean }, of: Amounts, left: Amounts = of) => {
    const rates = ratesUsed(store, of.rows ?? [], of.figures ?? []);
    inUse.push(...rates);
    if (item.settled) return;
    const { settled: _settled, ...rest } = item;
    const found = { left: unconverted(store, left.rows ?? [], left.figures ?? []), rates };
    if (found.left.length || found.rates.length) out.push({ many: false, group: 'income', notice: true, ...rest, ...found });
  };

  // ── Pay, job by job: from the one source that counts, so a payslip and a P60 are never both here.
  const income = incomeRecords(store, ty);
  for (const job of jobs) {
    const page = `SA102:${jobSlug(job.key)}`;
    const who = job.payer || 'a job';
    add({ id: `pay:${jobSlug(job.key)}`, what: `Pay from ${who}`, settle: 'enter it in pounds in box 1 of its Employment page', settled: has(`${page}:1`) }, { figures: job.chosen.gross_pay?.figures ?? [] });
    add({ id: `tax:${jobSlug(job.key)}`, what: `Tax taken off pay from ${who}`, group: 'other', settle: 'enter it in pounds in box 2 of its Employment page', settled: has(`${page}:2`) }, { figures: job.chosen.tax_deducted?.figures ?? [] });
  }
  add({ id: 'student-loan', what: 'Student loan repayments', many: true, group: 'other', settle: 'enter them in pounds in TR 5', settled: has('TR5:SL2') }, { figures: jobs.flatMap((job) => job.chosen.student_loan_deducted?.figures ?? []) });
  add({ id: 'postgraduate-loan', what: 'Postgraduate Loan repayments', many: true, group: 'other', settle: 'enter them in pounds in TR 5', settled: has('TR5:SL3') }, { figures: jobs.flatMap((job) => job.postgraduateLoan?.[0]!.figures ?? []) });
  const byJobs = { settle: 'add its P60, or say that the jobs listed are all of yours', settled: has('q:all-jobs') || no('q:employment') };
  add({ id: 'take-home', what: 'Take-home pay', ...byJobs }, { rows: income.takeHome });
  add({ id: 'bonuses', what: 'Bonuses', many: true, ...byJobs }, { rows: income.bonuses });
  add({ id: 'benefits-in-kind', what: 'Benefits from a job', many: true, settle: 'enter them in pounds on its Employment page', settled: no('q:benefits-expenses') || Object.keys(entries).some((k) => /^SA102:.*:(9|1[0-6])$/.test(k)) }, { figures: benefitsIn(store, ty) });

  // ── Interest and dividends: what their own working counts and leaves out.
  const interest = interestOf(store, ty);
  add({ id: 'interest', what: 'Interest', notice: false, settle: 'enter the year’s interest in pounds in TR 3 box 2 (or None, once it is in box 1 or 3)', settled: interestBox(interest, entries).settled }, interest.counted, interest.left);
  add({ id: 'interest-tax', what: 'Tax taken off interest', group: 'other', settle: 'enter the interest after tax in pounds in TR 3 box 1', settled: has('TR3:1') }, { figures: figuresOf('interest_tax_deducted') });
  // Dividends by the box they go in: foreign ones have a row for each country, with the tax taken off them beside it.
  const dividends = dividendsOf(store, ty);
  const foreign = foreignDividends(store, ty, dividends);
  const boxes = dividendBoxes(foreign, entries);
  const inBox4 = dividends.counted.filter((_, i) => !foreign.split.has(dividends.lines[i]!));
  add(
    { id: 'dividends', what: 'Dividends', many: true, settle: 'enter the year’s UK dividends in pounds in TR 3 box 4 (or None, once they are in box 5)', settled: boxes.uk.settled },
    { rows: [...inBox4.flatMap((c) => c.rows), ...[...foreign.split.values()].flatMap((x) => x.uk)], figures: [...inBox4.flatMap((c) => c.figures), ...foreign.box4.taxed] },
    foreign.box4.left,
  );
  // Column B has the tax in it, so rests on its rate too; box 6 is after it.
  for (const { row, settled, taxSettled } of boxes.countries) {
    const name = boxes.onIncomePage ? row.country : countryShown(entries, row.country);
    const at = boxes.onIncomePage ? ['TR 3 box 6', 'TR 3 box 7'] : [`column B for ${name} on the Foreign page`, `column C for ${name} on the Foreign page`];
    add({ id: `dividends:${row.country}`, what: `Dividends from ${name}`, many: true, settle: `enter them${boxes.onIncomePage ? '' : ', before the tax taken off,'} in pounds in ${at[0]}`, settled }, { ...row.counted, figures: [...row.counted.figures, ...(boxes.onIncomePage ? [] : row.taxed)] }, row.left);
    add({ id: `dividends-stated:${row.country}`, what: `Dividends from ${name}`, many: true, statedBy: row.stated.by, settle: `enter them, before the tax taken off, in pounds in ${at[0]}, and take them out of TR 3 box 4`, settled }, {}, { rows: row.stated.rows });
    add({ id: `dividend-tax:${row.country}`, what: `Tax taken off dividends from ${name}`, group: 'other', settle: `enter it in pounds in ${at[1]}`, settled: taxSettled }, { figures: row.taxed }, { figures: row.leftTax });
  }

  // ── Other income: your answer about each says what there was, or that there was none.
  add({ id: 'side-income', what: 'Side income', settle: 'answer the question on work for yourself', settled: has('q:self-employment') }, { rows: income.side.rows, figures: figuresOnce(store, ty, 'self_employment_income') });
  add({ id: 'rent', what: 'Rent', settle: 'answer the question on property', settled: has('q:property') }, { figures: figuresOnce(store, ty, 'rental_income') });
  add({ id: 'other-income', what: 'Other income', settle: 'enter it in pounds in TR 3 box 17, or say you had none', settled: no('q:other-income') || has('TR3:17') }, income.other);
  add({ id: 'benefits', what: 'Benefits', many: true, settle: 'enter the taxed ones in pounds in TR 3, or say you had none', settled: no('q:pensions-benefits') || has('TR3:8', 'TR3:11', 'TR3:13', 'TR3:15', 'TR3:16') }, { rows: income.benefits });

  // ── Sales, gains and losses.
  const sales = store.accounts.filter((a) => a.type === 'gia' || a.type === 'crypto').flatMap((a) => store.transactions(a.id).filter((t: Transaction) => inYear(t.date) && t.category === 'trade' && t.amount > 0));
  add({ id: 'sales', what: 'Sales of investments', many: true, group: 'sales', settle: 'enter what they raised in pounds in box 24 of the Capital Gains page', settled: typeof entries['SA108:24']?.value === 'number' }, { rows: sales });
  add({ id: 'gains', what: 'Gains', many: true, group: 'sales', settle: 'enter them in pounds in box 26 of the Capital Gains page', settled: has('SA108:26') }, { figures: figuresOf('capital_gain') });
  add({ id: 'losses', what: 'Losses', many: true, group: 'other', settle: 'enter them in pounds in box 27 of the Capital Gains page', settled: has('SA108:27') }, { figures: figuresOf('capital_loss') });

  // ── Reliefs and Child Benefit: figures a return takes that are not income.
  add({ id: 'pension', what: 'Pension contributions', many: true, group: 'other', settle: 'enter what you paid, gross, in pounds in TR 4 box 1', settled: has('TR4:1') }, { figures: figuresOf('pension_contribution_employee', 'pension_tax_relief').filter((f) => !f.employmentId && !isPayslipFigure(store, f)) });
  const gifts = giftAidOnce(store, ty);
  add({ id: 'gift-aid', what: 'Gift Aid donations', many: true, group: 'other', settle: 'enter them in pounds in TR 4 box 5', settled: no('q:gift-aid') || has('TR4:5') }, { rows: gifts.aided, figures: gifts.figures });
  const benefit = childBenefitOf(store, ty);
  add({ id: 'child-benefit', what: 'Child Benefit', group: 'other', settle: 'enter it in pounds in TR 5', settled: no('q:child-benefit') || has('TR5:CB1') }, { figures: benefit.figures, rows: benefit.rows.filter((t) => t.currency !== 'GBP' && !ACCOUNT_TYPE_META[store.account(t.accountId)?.type ?? 'current'].pension) });
  const all = mergeRates(inUse);
  const setOf = (r: RateUsed) => (r.from === 'settings' && !fxBookOf(store).span(r.currency) ? '' : shortHash('fx', ...all.filter((x) => x.currency === r.currency && x.from === r.from).flatMap((x) => x.used)).slice(0, 8));
  return out.map((i) => ({ ...i, rates: i.rates.map((r) => ({ ...r, set: setOf(r) })) }));
}

/** The rates the year's figures rest on, each once, and whether sales are among what they turned into pounds. */
export function ratesOf(items: readonly TaxCurrencyItem[]): (TaxRate & { sales: boolean })[] {
  const all = items.flatMap((i) => i.rates.map((r) => ({ key: rateKey(r), r, sales: i.group === 'sales' })));
  return mergeRates(all.map((x) => x.r)).map((r) => {
    const { set } = all.find((x) => x.r.currency === r.currency && x.r.from === r.from)!.r;
    return { ...r, set, sales: all.some((x) => x.sales && x.key === rateKey({ ...r, set })) };
  });
}

/** Something that is in no figure, why, and what to do about it. */
export const leftOutText = (i: Pick<TaxCurrencyItem, 'what' | 'many' | 'settle' | 'statedBy'>, n: NotCounted): string =>
  i.statedBy
    ? `${i.what} in ${n.currency} (${notCountedAmounts(n)}) are counted in TR 3 box 4, with the rest of the statement they are in (${i.statedBy.join('; ')}), and belong on the Foreign page. ${n.currency} has no exchange rate in Settings to say how much of it they are. Add one, or ${i.settle}.`
    : `${i.what} in ${n.currency} (${notCountedAmounts(n)}) ${i.many ? 'are' : 'is'} in none of these figures: ${n.currency} has no exchange rate in Settings. Add one, or ${i.settle}.`;

/** The same beside the box it would be in. */
export const notInBox = (i: Pick<TaxCurrencyItem, 'statedBy'>, n: NotCounted): string =>
  i.statedBy ? `${notCountedAmounts(n)}: not in this box but in TR 3 box 4, with the rest of the statement they are in (${i.statedBy.join('; ')}), as ${n.currency} has no exchange rate in Settings.` : `${notCountedAmounts(n)}: not in this box, as ${n.currency} has no exchange rate in Settings.`;

/** A published rate this many days old is as good as the day's own: a weekend and a bank holiday or two. */
const FRESH_RATE_DAYS = 5;

/** What the rates a year's figures were turned into pounds at mean for a return: one for them all, or each day's own. */
export function rateText(r: TaxRate & { sales?: boolean }): string {
  const needs = `A return needs the rate for the day each was paid, or HMRC’s average for the year where its notes allow that.${r.sales ? ' For what you sold, it needs two: what it cost at the rate on the day you bought it, and what it raised at the rate on the day you sold it (HMRC’s CG78310).' : ''}`;
  const rates = r.low === r.high ? `${r.low}` : `${r.low} to ${r.high}`;
  if (r.from === 'dated') return `Check the exchange rates: amounts in ${r.currency} are turned into pounds at the published rate for each one’s own day (${rates}).${r.apart > FRESH_RATE_DAYS ? ` Some days had no rate of their own: the one used was up to ${r.apart} days older.` : ''} ${needs}`;
  const at = {
    settings: `the one rate in Settings (${rates}), whatever their day`,
    later: `the first published rate recorded (${rates}, for ${formatDate(r.used[0]!.slice(0, 10), { year: true })}), which is after the day they were paid`,
    older: `an old published rate (${rates}), up to ${r.apart} days before the day they were paid: none within ${FX_RULES.carryDays} days of it is recorded, and there is none in Settings`,
  }[r.from];
  return `Check the exchange rate: amounts in ${r.currency} are turned into pounds at ${at}. ${needs}`;
}
