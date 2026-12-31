// A company's papers for its directors (docs/FORMULAS.md §22, "Dividends declared" and "Salary and
// dividends"): each dividend it declared against the reserves its books show that day, with the voucher
// for each shareholder and the board's minutes; and what a salary and a dividend come to in tax, as
// arithmetic on figures you type in.
//
// Two rules keep company and personal data apart here. The dividends are the company's own records, read
// with its ledger one company at a time and served only from its own routes. The salary and dividend model
// is a pure function of its input: it takes no store, no company and no account, so nothing of yours (your
// pay, your other income, your loan) can reach it unless you type it.

import type { DividendDocument, DividendReserves, DividendsAvailable, DividendTax, DividendView, LedgerPosting, SalaryDividendModel, SalaryDividendRow } from '../../shared/api';
import { longDate } from '../../shared/accounts-filing';
import { taxOnProfits } from '../../shared/corporation-tax';
import { addDays, formatSpan, type ISODate } from '../../shared/dates';
import { DIVIDEND_DISCLAIMER, SALARY_DIVIDEND_LABEL } from '../../shared/disclaimers';
import { ledgerCode } from '../../shared/ledger';
import { formatMoney, fromMinor, plainDecimal, toMinor } from '../../shared/money';
import type { Company, CompanyDividend, SalaryDividendInput } from '../../shared/schema';
import { computeTax } from '../../shared/taxcalc';
import { directorNiLimitsFor, EMPLOYER_NI_RULES, EMPLOYER_NI_THROUGH, employerNiFor, parseTaxYear, SCOTTISH_BANDS_THROUGH, taxYear, taxYearParams } from '../../shared/uk';
import { companyCorporationTax, type CtInput } from './corporation-tax';
import { reservesOn, type Ledger, type LedgerSource } from './ledger';

// ─── Dividends declared ──────────────────────────────────────────────────────────────────────────────

/** What posted to dividends: a payment's row, a journal crediting the director's loan. */
interface Paid {
  key: string;
  id: string;
  date: ISODate;
  minor: number;
}

/** A dividend may be paid a few days before the board meets to minute it. */
const PAID_BEFORE_DAYS = 7;
/** Parts that only add up to the total are looked for this long after it was declared, among this many payments at most. */
const PARTS_WITHIN_DAYS = 92;
const PARTS_AMONG = 12;

/** The postings to dividends, added up by what posted them, oldest first. Money back on one is no payment. */
function sourcesOf(postings: readonly LedgerPosting[]): Paid[] {
  const sources = new Map<string, Paid>();
  for (const p of postings) {
    if (p.ledger !== 'dividends') continue;
    const key = `${p.source.kind}:${p.source.id}`;
    const e = sources.get(key) ?? sources.set(key, { key, id: p.source.id, date: p.date, minor: 0 }).get(key)!;
    e.minor += p.amount;
  }
  return [...sources.values()].filter((s) => s.minor > 0).sort((x, y) => x.date.localeCompare(y.date) || x.key.localeCompare(y.key));
}

/** The earliest payment of each of these amounts, each a different one, or undefined when one is missing. */
function eachOf(amounts: readonly number[], from: readonly Paid[]): Paid[] | undefined {
  const left = [...from];
  const out: Paid[] = [];
  for (const minor of amounts) {
    const i = left.findIndex((s) => s.minor === minor);
    if (i < 0) return undefined;
    out.push(...left.splice(i, 1));
  }
  return out;
}

/**
 * The payments that add up to a total, when only one set of amounts does (its earliest payments); undefined
 * when none does, or more than one: which paid it is then for the owner to say.
 */
function partsOf(total: number, from: readonly Paid[]): Paid[] | undefined {
  const among = from.slice(0, PARTS_AMONG);
  const found = new Map<string, number[]>();
  for (let mask = 1; mask < 1 << among.length; mask++) {
    const amounts = among.flatMap((s, i) => (mask & (1 << i) ? [s.minor] : []));
    if (amounts.length < 2 || amounts.reduce((n, x) => n + x, 0) !== total) continue;
    amounts.sort((x, y) => x - y);
    found.set(amounts.join(), amounts);
    if (found.size > 1) return undefined;
  }
  const only = [...found.values()][0];
  return only && eachOf(only, among);
}

/**
 * What paid each dividend: the rows and journals it names; else, for one that names none, from a week
 * before the day it was declared, whichever is complete first of one payment of its total, a payment of
 * each shareholder's amount, and payments that add up to it in only one way. `unmatched` are the payments
 * of dividends that none has: a dividend with nothing paid may be one of them, which the books cannot tell.
 */
function paidBy(dividends: readonly CompanyDividend[], postings: readonly LedgerPosting[]): { of: Map<string, Paid[]>; unmatched: Paid[] } {
  let free = sourcesOf(postings);
  const of = new Map<string, Paid[]>();
  const take = (d: CompanyDividend, sources: Paid[]) => {
    of.set(d.id, [...sources].sort((x, y) => x.date.localeCompare(y.date)));
    free = free.filter((s) => !sources.includes(s));
  };
  const named = (d: CompanyDividend) => [...(d.transactionIds ?? []), ...(d.journalIds ?? [])];
  for (const d of dividends) if (named(d).length) take(d, free.filter((s) => named(d).includes(s.id)));
  for (const d of inOrder(dividends)) {
    if (named(d).length) continue;
    const from = free.filter((s) => s.date >= addDays(d.declaredOn, -PAID_BEFORE_DAYS));
    const total = toMinor(d.totalAmount);
    const ways = [eachOf([total], from), eachOf(d.shareholders.map((h) => toMinor(h.amount)), from), partsOf(total, from.filter((s) => s.date <= addDays(d.declaredOn, PARTS_WITHIN_DAYS)))].filter((w): w is Paid[] => w !== undefined);
    const last = (w: Paid[]) => w.reduce((x, s) => (s.date > x ? s.date : x), '');
    take(d, ways.reduce<Paid[] | undefined>((best, w) => (!best || last(w) < last(best) ? w : best), undefined) ?? []);
  }
  return { of, unmatched: free };
}

/** Dividends in the order they were declared; two on one day in the order of their ids, so the same records always read the same. */
const inOrder = (list: readonly CompanyDividend[]): CompanyDividend[] => [...list].sort((a, b) => a.declaredOn.localeCompare(b.declaredOn) || a.id.localeCompare(b.id));

const pence = (minor: number) => formatMoney(fromMinor(minor));

/**
 * The Corporation Tax on the profits to a day that the books do not hold yet (FORMULAS.md §22, "Dividends
 * declared"): each CT period to then, by the CT600 filed for it when it had ended, else by the computation
 * on what was posted by that day, less every Corporation Tax charge posted by then. A period in the books
 * whose tax cannot be worked out gives `unknown`, with why: no figure is made up for it. A charge posted on
 * a day of that period settles it: the owner has accounted for its tax.
 */
export function taxNotPosted({ src, company, engine, ledger }: { src: LedgerSource; company: Company; engine: CtInput['engine']; ledger: Ledger }, on: ISODate): DividendTax {
  const first = company.books?.ledgerFrom ?? company.books?.incorporatedOn ?? on;
  const postings = ledger.postings.filter((p) => p.date <= on);
  const ct = companyCorporationTax({ src, company, engine, today: on, ledger: { ...ledger, postings, assets: ledger.assets.filter((a) => a.acquired <= on) } });
  const charges = postings.filter((p) => p.ledger === 'corporation-tax-charge' && p.date >= first && !(p.adjusts && p.adjusts < first));
  const posted = charges.reduce((s, p) => s + p.amount, 0);
  let total = 0;
  if (!ct?.periods.length && postings.some((p) => p.date >= first && ledgerCode(p.ledger)?.kind === 'income')) return { estimated: 0, posted, unknown: 'It is said to be outside the charge to Corporation Tax, but its books have income: check that in its settings.' };
  // A period over before the books start is in their opening balances.
  for (const p of (ct?.periods ?? []).filter((x) => x.end >= first)) {
    if (p.end <= on && p.ct600?.taxPayable !== undefined) total += p.ct600.taxPayable;
    else if (p.payable !== null && !p.unsure) total += p.payable;
    else {
      const own = charges.filter((x) => x.date >= p.start && x.date <= p.end);
      const left = posted - total;
      if (!own.length || left <= 0) return { estimated: 0, posted, unknown: `The Corporation Tax for ${formatSpan(p.start, p.end)} cannot be worked out here: ${p.payable === null ? 'these books start within it' : p.unsure!.join('; ')}.` };
      total += left;
    }
  }
  return { estimated: Math.max(0, total - posted), posted };
}

/** `taxNotPosted`, each day worked out once. */
export function taxByDay(input: Parameters<typeof taxNotPosted>[0]): TaxOn {
  const days = new Map<ISODate, DividendTax>();
  return (on) => days.get(on) ?? days.set(on, taxNotPosted(input, on)).get(on)!;
}
export type TaxOn = (on: ISODate) => DividendTax;
/** With no way to work the tax out, it is not known: never nothing. */
const TAX_UNKNOWN: TaxOn = () => ({ estimated: 0, posted: 0, unknown: 'The Corporation Tax on its profits has not been worked out.' });

const taxNote = (t: DividendTax, on: ISODate) =>
  t.unknown
    ? `${t.unknown} Until it is, the books cannot show what is available for a dividend: post the tax, or have it worked out.`
    : `${pence(t.estimated)} is taken off for Corporation Tax on the profits to ${longDate(on)} that the books do not hold yet: an estimate, until the charge is posted.`;
/** Payments no dividend has, and dividends with nothing paid: the same money, perhaps, counted twice. */
const unmatchedNote = (minor: number, sources: readonly Paid[]) =>
  `${sources.length === 1 ? `A payment of ${pence(sources[0]!.minor)} coded to dividends on ${longDate(sources[0]!.date)} matches` : `${sources.length} payments coded to dividends match`} no dividend recorded here, so up to ${pence(minor)} may be taken off twice: once as paid, once as declared. Name the rows that paid each dividend on its record, or record the dividend they paid.`;

/**
 * The profits available for a dividend on the day it was declared, as the books show them (CA 2006 ss830
 * and 836; the same reserve the ledger checks a payment against): the profit and loss reserve that day,
 * without this dividend, less any declared before it and not yet paid, less Corporation Tax not posted.
 * Pence. Interim figures: the period's own depreciation and accruals are in them only once posted.
 */
export function dividendReserves(d: CompanyDividend, all: readonly CompanyDividend[], postings: readonly LedgerPosting[], taxOn: TaxOn = TAX_UNKNOWN, { of: paid, unmatched } = paidBy(all, postings)): DividendReserves {
  const paidThen = (x: CompanyDividend) => (paid.get(x.id) ?? []).filter((s) => s.date <= d.declaredOn).reduce((n, s) => n + s.minor, 0);
  const total = toMinor(d.totalAmount);
  const ordered = inOrder(all);
  const index = ordered.findIndex((x) => x.id === d.id);
  const before = ordered.slice(0, index);
  // The closing reserve already includes payments for later declarations on the same day.
  const laterPaid = ordered.slice(index + 1).reduce((n, x) => n + (x.declaredOn === d.declaredOn ? paidThen(x) : 0), 0);
  const committed = before.reduce((n, x) => n + Math.max(0, toMinor(x.totalAmount) - paidThen(x)), 0);
  const tax = taxOn(d.declaredOn);
  const reserve = reservesOn(postings, d.declaredOn) + paidThen(d) + laterPaid;
  const available = reserve - committed - tax.estimated;
  const after = available - total;
  // Payments of dividends near an unpaid or current declaration that are no dividend's here: perhaps of one that looks unpaid.
  const earliestUnpaid = before.find((x) => toMinor(x.totalAmount) > paidThen(x))?.declaredOn ?? d.declaredOn;
  const loose = unmatched.filter((s) => s.date >= addDays(earliestUnpaid, -PAID_BEFORE_DAYS) && s.date <= d.declaredOn);
  const twice = Math.min(loose.reduce((n, s) => n + s.minor, 0), committed + Math.max(0, total - paidThen(d)));
  const day = longDate(d.declaredOn);
  const shown = available > 0 ? `only ${pence(available)}` : 'no profits';
  const less = tax.estimated ? `, after ${pence(tax.estimated)} for Corporation Tax not posted yet` : '';
  const law = 'A dividend may be paid only out of profits available for the purpose (Companies Act 2006 s830): one paid beyond them is unlawful, and a shareholder who knew or should have known must repay it (s847).';
  const warning =
    after < 0 && after + twice >= 0
      ? `The books cannot say whether there were profits enough for this dividend on ${day}: they show ${shown} available${less}, but ${unmatchedNote(twice, loose).replace(/^A /, 'a ')}`
      : after < 0
        ? `The books show ${shown} available for distribution on ${day}${less}, ${pence(-after)} less than this dividend. ${law} Bring the books up to date, or do not pay it.`
        : tax.unknown
          ? taxNote(tax, d.declaredOn)
          : undefined;
  return {
    on: d.declaredOn,
    reserve,
    committed,
    tax,
    available,
    after,
    sufficient: after >= 0 && !tax.unknown,
    ...(twice ? { unmatched: { amount: twice, payments: loose.map((s) => ({ id: s.id, date: s.date, amount: s.minor })) } } : {}),
    ...(warning ? { warning } : {}),
    notes: [...(tax.estimated ? [taxNote(tax, d.declaredOn)] : []), ...(twice && !(after < 0 && after + twice >= 0) ? [unmatchedNote(twice, loose)] : [])],
  };
}

/** Every dividend a company declared, newest first, each with its reserves and what paid it. */
export function dividendViews(company: Pick<Company, 'books'>, postings: readonly LedgerPosting[], taxOn: TaxOn = TAX_UNKNOWN): DividendView[] {
  const all = company.books?.dividends ?? [];
  const payments = paidBy(all, postings);
  return inOrder(all)
    .reverse()
    .map((d) => {
      const sources = payments.of.get(d.id) ?? [];
      return { ...d, reserves: dividendReserves(d, all, postings, taxOn, payments), paid: { amount: fromMinor(sources.reduce((n, s) => n + s.minor, 0)), ...(sources.length ? { on: sources.at(-1)!.date, by: sources.map((s) => s.id) } : {}) } };
    });
}

/** What the books show could be declared on a day (pence): the reserve, less dividends declared and not paid, less Corporation Tax not posted. */
export function availableForDividends(company: Pick<Company, 'books'>, postings: readonly LedgerPosting[], on: ISODate, taxOn: TaxOn = TAX_UNKNOWN): DividendsAvailable {
  const declared = (company.books?.dividends ?? []).filter((d) => d.declaredOn <= on);
  const { of: paid, unmatched } = paidBy(declared, postings.filter((p) => p.date <= on));
  const unpaid = declared.reduce((s, d) => s + Math.max(0, toMinor(d.totalAmount) - (paid.get(d.id) ?? []).reduce((n, x) => n + x.minor, 0)), 0);
  const reserve = reservesOn(postings, on);
  const tax = taxOn(on);
  const twice = Math.min(unpaid, unmatched.reduce((n, s) => n + s.minor, 0));
  return { on, reserve, unpaid, tax, available: reserve - unpaid - tax.estimated, notes: [...(tax.estimated || tax.unknown ? [taxNote(tax, on)] : []), ...(twice ? [unmatchedNote(twice, unmatched)] : [])] };
}

type Papers = Pick<Company, 'name' | 'number'>;
/** A rate a share as pounds, with every digit it has: £12.50, £0.00125. */
const rate = (n: number): string => {
  const [whole, part = ''] = plainDecimal(n).split('.');
  return `£${Number(whole).toLocaleString('en-GB')}.${part.padEnd(2, '0')}`;
};
const shares = (n: number): string => n.toLocaleString('en-GB', { maximumFractionDigits: 6 });
const companyLine = (c: Papers) => `${c.name}${c.number ? ` (registered number ${c.number})` : ''}`;

/**
 * The voucher for each shareholder of a dividend: who paid what to whom, on how many shares, and when.
 * There has been no tax credit on a dividend since 6 April 2016, and no tax is taken off it.
 */
export function dividendVouchers(company: Papers, d: CompanyDividend, reserves: DividendReserves): DividendDocument {
  return {
    kind: 'voucher',
    title: `Dividend voucher${d.shareholders.length > 1 ? 's' : ''}: ${company.name}, ${longDate(d.declaredOn)}`,
    ...(reserves.warning ? { warning: reserves.warning } : {}),
    pages: d.shareholders.map((h, i) => ({
      heading: 'Dividend voucher',
      rows: [
        ['Company', companyLine(company)],
        ['Voucher number', `${d.id.slice(4)}-${i + 1}`],
        ['Dividend', `${d.interimOrFinal === 'interim' ? 'Interim' : 'Final'} dividend on its ${d.shareClass} shares`],
        ['Declared on', longDate(d.declaredOn)],
        ['Paid on', d.paidOn ? longDate(d.paidOn) : 'Not yet paid'],
        ['Shareholder', h.name],
        ['Shares held', `${shares(h.shares)} ${d.shareClass}`],
        ['Dividend per share', rate(d.ratePerShare)],
        ['Dividend payable', formatMoney(h.amount)],
      ],
      paragraphs: ['No tax has been taken off this dividend, and there is no tax credit with it. Keep this voucher for your tax records.'],
      signature: `${d.directorName}, Director, for ${company.name}`,
    })),
    disclaimer: DIVIDEND_DISCLAIMER,
  };
}

/**
 * The minutes of the board meeting that declared a dividend. An interim dividend is the directors' own to
 * pay; a final one is for the members to declare on the board's recommendation (the model articles,
 * article 30). The minutes say the directors were satisfied of the profits available (CA 2006 s830) only
 * when the books show them, Corporation Tax not posted yet taken off (`dividendReserves`): otherwise that
 * is left for the board to settle, with the warning above it.
 */
export function boardMinutes(company: Papers, d: CompanyDividend, reserves: DividendReserves): DividendDocument {
  const total = formatMoney(d.totalAmount);
  const what = `${d.interimOrFinal === 'interim' ? 'an interim' : 'a final'} dividend of ${rate(d.ratePerShare)} a share on the ${shares(d.sharesHeld)} ${d.shareClass} shares, ${total} in all`;
  const pay = d.paidOn ? `, to be paid on ${longDate(d.paidOn)}` : '';
  return {
    kind: 'minutes',
    title: `Minutes of a meeting of the board of ${company.name}, ${longDate(d.declaredOn)}`,
    ...(reserves.warning ? { warning: reserves.warning } : {}),
    pages: [
      {
        heading: 'Minutes of a meeting of the board of directors',
        rows: [
          ['Company', companyLine(company)],
          ['Held on', longDate(d.declaredOn)],
          ['Held at', d.meetingLocation ?? 'Not recorded'],
          ['Present', `${d.directorName} (Director, in the chair)`],
        ],
        paragraphs: [
          '1. The chair reported that notice of the meeting had been given and that a quorum was present.',
          reserves.sufficient
            ? `2. The board considered the company’s financial position from its accounting records to ${longDate(d.declaredOn)}, which showed profits available for distribution of ${pence(reserves.available)}${reserves.tax.estimated ? `, after ${pence(reserves.tax.estimated)} estimated for Corporation Tax not yet entered in them` : ''}. Having regard to those profits, to the company’s liabilities as they fell due and to section 830 of the Companies Act 2006, the board was satisfied that the dividend below could lawfully be paid.`
            : `2. The company’s accounting records to ${longDate(d.declaredOn)} do not settle that there are profits available for distribution (Companies Act 2006, section 830) enough for the dividend below${reserves.tax.unknown ? ', the Corporation Tax on its profits not having been worked out' : ''}. The board is to settle this before the dividend is paid: [record here the accounts relied on, or withdraw the dividend].`,
          d.interimOrFinal === 'interim' ? `3. It was resolved to pay ${what}${pay}, to the shareholders on the register on ${longDate(d.declaredOn)}.` : `3. It was resolved to recommend to the members that they declare ${what}${pay}, to the shareholders on the register on ${longDate(d.declaredOn)}.`,
          `4. The dividend is payable as follows: ${d.shareholders.map((h) => `${h.name}, ${shares(h.shares)} shares, ${formatMoney(h.amount)}`).join('; ')}.`,
          ...(d.note ? [`5. ${d.note}`] : []),
          'There being no further business, the meeting closed.',
        ],
        signature: `${d.directorName}, chair of the meeting`,
      },
    ],
    disclaimer: DIVIDEND_DISCLAIMER,
  };
}

/** On one line: a break typed into a note or a name must not look like a heading, a warning or a signature of the paper's own. */
const oneLine = (s: string) => s.replace(/[\s\u0085\u2028\u2029]+/g, ' ').trim();

/** A document as plain text. */
export function documentText(doc: DividendDocument): string {
  const width = Math.max(...doc.pages.flatMap((p) => p.rows.map(([k]) => k.length)));
  const page = (p: DividendDocument['pages'][number]) => [p.heading.toUpperCase(), '', ...p.rows.map(([k, v]) => `${k.padEnd(width)}  ${oneLine(v)}`), '', ...p.paragraphs.flatMap((x) => [oneLine(x), '']), 'Signed: ______________________________', oneLine(p.signature)].join('\n');
  return `${[...(doc.warning ? [`WARNING: ${doc.warning}`] : []), ...doc.pages.map(page), doc.disclaimer].join('\n\n----------------------------------------\n\n')}\n`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** A document as a page to print, each voucher on a sheet of its own: no script, and nothing fetched. */
export function documentHtml(doc: DividendDocument): string {
  const page = (p: DividendDocument['pages'][number]) =>
    `<section><h1>${escapeHtml(p.heading)}</h1><table>${p.rows.map(([k, v]) => `<tr><th scope="row">${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}</table>${p.paragraphs.map((x) => `<p>${escapeHtml(x)}</p>`).join('')}<p class="signature">Signed:</p><p>${escapeHtml(p.signature)}</p></section>`;
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<title>${escapeHtml(doc.title)}</title>
<style>
body { font-family: Georgia, "Times New Roman", serif; font-size: 11pt; line-height: 1.5; color: #000; background: #fff; margin: 2cm auto; max-width: 17cm; }
section { page-break-after: always; } h1 { font-size: 16pt; }
table { border-collapse: collapse; width: 100%; margin: 12pt 0; } th, td { text-align: left; vertical-align: top; padding: 4pt 0; border-bottom: 0.5pt solid #999; } th { width: 5cm; font-weight: normal; }
.signature { margin-top: 36pt; border-bottom: 0.5pt solid #000; width: 8cm; } .warning { border: 1.5pt solid #000; padding: 8pt; } .note { font-size: 9pt; }
</style>
</head>
<body>
${doc.warning ? `<p class="warning"><strong>Warning.</strong> ${escapeHtml(doc.warning)}</p>\n` : ''}${doc.pages.map(page).join('\n')}
<p class="note">${escapeHtml(doc.disclaimer)}</p>
</body>
</html>
`;
}

// ─── Salary and dividends ────────────────────────────────────────────────────────────────────────────

/** A percentage as hundredths of a per cent, so the sums are whole numbers: 0.138 is 1380. */
const hundredths = (r: number) => Math.round(r * 10_000);
/**
 * National Insurance on an amount (pence) at a rate, to the nearest penny, a halfpenny or less left out
 * (Social Security (Contributions) Regulations 2001 reg 12).
 */
const ni = (minor: number, r: number): number => (minor > 0 ? Math.ceil((2 * minor * hundredths(r) - 10_000) / 20_000) : 0);

/** One salary worked through: what the company pays, what is left for a dividend, and what reaches you. */
function modelRow(input: SalaryDividendInput, startYear: number, salaryPounds: number, label: string): SalaryDividendRow {
  const ty = taxYear(startYear);
  const p = taxYearParams(ty);
  const employer = employerNiFor(ty)!;
  const limits = directorNiLimitsFor(ty)!;
  const employee = p.employeeNi!;
  const profit = toMinor(input.companyProfitBeforeSalary);
  const salary = toMinor(salaryPounds);
  const pension = toMinor(input.employerPensionContribution);

  // The company: the salary, its National Insurance and the pension come off the profit; the rest is taxed.
  const employerNi = ni(salary - toMinor(employer.secondaryThreshold), employer.rate);
  const allowance = input.employmentAllowanceEligible ? Math.min(employerNi, toMinor(employer.employmentAllowance)) : 0;
  const taxable = profit - salary - (employerNi - allowance) - pension;
  const ct = taxOnProfits({ start: `${startYear}-04-01`, end: `${startYear + 1}-03-31`, profit: Math.max(0, Math.floor(taxable / 100)), associated: input.associatedCompanies, closeInvestmentHolding: false });
  const corporationTax = ct.parts.reduce((s, x) => s + x.net, 0);
  const afterTax = taxable - corporationTax;
  const available = Math.max(0, afterTax);
  const wanted = input.dividendDrawn === undefined ? available : toMinor(input.dividendDrawn);
  const dividend = Math.min(wanted, available);

  // You: National Insurance on the salary over the year (a director's earnings period), and the income
  // tax and student loan that the salary and dividend add to what your other income alone would bear.
  const pt = toMinor(limits.primaryThreshold);
  const uel = toMinor(limits.upperEarningsLimit);
  const employeeNi = ni(Math.min(salary, uel) - pt, employee.mainRate) + ni(salary - uel, employee.upperRate);
  // To the loan your other income is earned, as pay and pensions are; only the dividend is not (FORMULAS.md §20).
  const other = toMinor(input.otherPersonalIncome);
  const loan = (employment: number, dividends: number) => (input.studentLoanPlan ? { studentLoan: { plans: [input.studentLoanPlan], deductedByEmployers: 0, earned: fromMinor(employment + other), unearned: fromMinor(dividends) } } : {});
  const personal = (employment: number, dividends: number) => computeTax({ ty, scottish: input.scottish, nonSavings: { employment: fromMinor(employment), other: input.otherPersonalIncome }, savings: 0, dividends: fromMinor(dividends), ...loan(employment, dividends) });
  const [withBoth, without] = [personal(salary, dividend), personal(0, 0)];
  const incomeTax = toMinor(withBoth.incomeTaxDue) - toMinor(without.incomeTaxDue);
  const studentLoan = toMinor(withBoth.studentLoan?.due ?? 0) - toMinor(without.studentLoan?.due ?? 0);
  const dividendTax = withBoth.lines.filter((l) => l.id.includes('dividend')).reduce((s, l) => s + toMinor(l.tax ?? 0), 0);

  const taxes = corporationTax + (employerNi - allowance) + employeeNi + incomeTax;
  const takeHome = salary + dividend - employeeNi - incomeTax - studentLoan;
  const pounds = fromMinor;
  return {
    label,
    salary: pounds(salary),
    employerNi: pounds(employerNi),
    employmentAllowance: pounds(allowance),
    employerPension: pounds(pension),
    taxableProfit: pounds(taxable),
    corporationTax: pounds(corporationTax),
    marginalRelief: pounds(ct.parts.reduce((s, x) => s + x.marginalRelief, 0)),
    availableForDividend: pounds(available),
    dividend: pounds(dividend),
    retained: pounds(afterTax - dividend),
    employeeNi: pounds(employeeNi),
    incomeTax: pounds(incomeTax),
    dividendTax: pounds(dividendTax),
    studentLoan: pounds(studentLoan),
    totalTax: pounds(taxes),
    takeHome: pounds(takeHome),
    // Per cent to two decimal places, of the profit all of it comes out of.
    effectiveRate: profit > 0 ? Math.round((taxes / profit) * 10_000) / 100 : 0,
    ...(taxable < 0 ? { loss: true as const } : {}),
    ...(wanted > available ? { dividendCapped: true as const } : {}),
  };
}

/**
 * What a director's salary and dividend come to in tax (FORMULAS.md §22, "Salary and dividends"):
 * Corporation Tax with marginal relief, the employer's and the director's National Insurance and income
 * tax on the salary and dividend you type in, beside the salaries usually compared (none, the secondary
 * threshold and the personal allowance). Arithmetic on your inputs, not tax advice. `problem` for a tax
 * year whose rates are not covered.
 */
export function salaryDividendModel(input: SalaryDividendInput): SalaryDividendModel | { problem: string } {
  const ty = parseTaxYear(input.taxYear);
  const employer = ty && employerNiFor(ty);
  const limits = ty && directorNiLimitsFor(ty);
  if (!ty || !employer || !limits || !taxYearParams(ty).employeeNi) return { problem: `Only ${taxYear(EMPLOYER_NI_RULES[0]!.from).label} to ${taxYear(EMPLOYER_NI_THROUGH).label} are covered: the National Insurance rates for ${input.taxYear} are not here.` };
  const p = taxYearParams(ty);
  const points: [number, string][] = [
    [0, 'No salary'],
    [employer.secondaryThreshold, 'The secondary threshold: no employer’s National Insurance'],
    [p.personalAllowance, 'The personal allowance'],
  ];
  const yours = modelRow(input, ty.startYear, input.directorSalary, 'Your salary');
  const grid = [...points.filter(([salary]) => toMinor(salary) !== toMinor(input.directorSalary)).map(([salary, label]) => modelRow(input, ty.startYear, salary, label)), { ...yours, label: points.find(([s]) => toMinor(s) === toMinor(input.directorSalary))?.[1] ?? 'Your salary', yours: true as const }].sort((a, b) => a.salary - b.salary);
  return {
    label: SALARY_DIVIDEND_LABEL,
    taxYear: ty.label,
    input,
    result: yours,
    comparison: grid,
    rates: {
      secondaryThreshold: employer.secondaryThreshold,
      employerNi: employer.rate,
      employmentAllowance: employer.employmentAllowance,
      primaryThreshold: limits.primaryThreshold,
      upperEarningsLimit: limits.upperEarningsLimit,
      employeeNi: p.employeeNi!.mainRate,
      employeeNiUpper: p.employeeNi!.upperRate,
      personalAllowance: p.personalAllowance,
      dividendAllowance: p.dividendAllowance,
      dividendRates: p.dividendTaxRates,
    },
    assumptions: [
      `The company’s accounting period is the financial year from 1 April ${ty.startYear}, its profit all trading profit, and it is not a close investment-holding company.`,
      'You are a director for the whole tax year, on category A, paid in it; you have no benefits, and no reliefs or Child Benefit.',
      'Your other income is taxed as pay or a pension would be, before the dividends; the tax shown is what the salary and dividend add to it.',
      ...(input.studentLoanPlan ? ['A student loan is worked out as Self Assessment does: your salary and other income count as earned, and dividends count in full once they are over £2,000. A repayment is not a tax, so it is in your take-home and not in the rate.'] : []),
      ...(input.employmentAllowanceEligible ? [`The Employment Allowance is set against this salary first, up to £${employer.employmentAllowance.toLocaleString('en-GB')}. A company cannot claim it when its only director is its only employee paid above the secondary threshold${employer.allowanceLiabilityLimit ? `, or when its employer’s National Insurance was £${employer.allowanceLiabilityLimit.toLocaleString('en-GB')} or more the year before` : ''}.`] : []),
      ...(input.scottish && ty.startYear > SCOTTISH_BANDS_THROUGH ? [`Scotland has not set its income tax bands for ${ty.label} here yet: ${taxYear(SCOTTISH_BANDS_THROUGH).label}’s are used, until the Scottish Budget confirms them.`] : []),
      'Not looked at: State Pension years (a salary below the lower earnings limit earns none), the minimum wage for a director with a contract of employment, and whether the company has the reserves on the day (Companies Act 2006 s830).',
    ],
  };
}
