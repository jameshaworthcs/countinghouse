// A company's papers for its directors (docs/FORMULAS.md §22, "Dividends declared" and "Salary and
// dividends"): each dividend it declared against the reserves its books show that day, with the voucher
// for each shareholder and the board's minutes; and what a salary and a dividend come to in tax, as
// arithmetic on figures you type in.
//
// Two rules keep company and personal data apart here. The dividends are the company's own records, read
// with its ledger one company at a time and served only from its own routes. The salary and dividend model
// is a pure function of its input: it takes no store, no company and no account, so nothing of yours (your
// pay, your other income, your loan) can reach it unless you type it.

import type { DividendDocument, DividendReserves, DividendView, LedgerPosting, SalaryDividendModel, SalaryDividendRow } from '../../shared/api';
import { longDate } from '../../shared/accounts-filing';
import { taxOnProfits } from '../../shared/corporation-tax';
import type { ISODate } from '../../shared/dates';
import { DIVIDEND_DISCLAIMER, SALARY_DIVIDEND_LABEL } from '../../shared/disclaimers';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import type { Company, CompanyDividend, SalaryDividendInput } from '../../shared/schema';
import { computeTax } from '../../shared/taxcalc';
import { directorNiLimitsFor, EMPLOYER_NI_RULES, EMPLOYER_NI_THROUGH, employerNiFor, parseTaxYear, taxYear, taxYearParams } from '../../shared/uk';
import { reservesOn } from './ledger';

// ─── Dividends declared ──────────────────────────────────────────────────────────────────────────────

/** A source that posted to dividends: a payment's row, a journal crediting the director's loan. */
interface Paid {
  id: string;
  date: ISODate;
  minor: number;
}

/**
 * Which postings paid which dividend: the rows it names; else, for one that names none, the first
 * posting to dividends on or after the day it was declared, of exactly its total, that no other has. A
 * dividend with none is declared and not paid, as far as the books show.
 */
function paidBy(dividends: readonly CompanyDividend[], postings: readonly LedgerPosting[]): Map<string, Paid[]> {
  const sources = new Map<string, Paid>();
  for (const p of postings) {
    if (p.ledger !== 'dividends') continue;
    const key = `${p.source.kind}:${p.source.id}`;
    const e = sources.get(key) ?? sources.set(key, { id: p.source.id, date: p.date, minor: 0 }).get(key)!;
    e.minor += p.amount;
  }
  const free = new Map([...sources].sort(([, a], [, b]) => a.date.localeCompare(b.date)));
  const out = new Map<string, Paid[]>();
  const take = (d: CompanyDividend, keys: string[]) => {
    out.set(d.id, keys.map((k) => free.get(k)!));
    for (const k of keys) free.delete(k);
  };
  for (const d of dividends) if (d.transactionIds?.length) take(d, [...free].filter(([, s]) => d.transactionIds!.includes(s.id)).map(([k]) => k));
  for (const d of inOrder(dividends)) {
    if (d.transactionIds?.length) continue;
    const match = [...free].find(([, s]) => s.minor === toMinor(d.totalAmount) && s.date >= d.declaredOn);
    take(d, match ? [match[0]] : []);
  }
  return out;
}

/** Dividends in the order they were declared; two on one day in the order of their ids, so the same records always read the same. */
const inOrder = (list: readonly CompanyDividend[]): CompanyDividend[] => [...list].sort((a, b) => a.declaredOn.localeCompare(b.declaredOn) || a.id.localeCompare(b.id));

/**
 * The profits available for a dividend on the day it was declared, as the books show them (CA 2006 s830;
 * the same reserve the ledger checks a payment against): the profit and loss reserve that day, without
 * this dividend, less any declared before it and not yet paid. Pence. Interim figures: the period's own
 * depreciation, accruals and tax are in them only once posted.
 */
export function dividendReserves(d: CompanyDividend, all: readonly CompanyDividend[], postings: readonly LedgerPosting[]): DividendReserves {
  const paid = paidBy(all, postings);
  const paidThen = (x: CompanyDividend) => (paid.get(x.id) ?? []).filter((s) => s.date <= d.declaredOn).reduce((n, s) => n + s.minor, 0);
  const before = inOrder(all).slice(0, inOrder(all).findIndex((x) => x.id === d.id));
  const committed = before.reduce((n, x) => n + Math.max(0, toMinor(x.totalAmount) - paidThen(x)), 0);
  const available = reservesOn(postings, d.declaredOn) + paidThen(d) - committed;
  const after = available - toMinor(d.totalAmount);
  const money = (minor: number) => formatMoney(fromMinor(minor));
  return {
    on: d.declaredOn,
    available,
    committed,
    after,
    sufficient: after >= 0,
    ...(after < 0
      ? { warning: `The books show ${available > 0 ? `only ${money(available)}` : 'no profits'} available for distribution on ${longDate(d.declaredOn)}, ${money(-after)} less than this dividend. A dividend may be paid only out of profits available for the purpose (Companies Act 2006 s830): one paid beyond them is unlawful, and a shareholder who knew or should have known must repay it (s847). Bring the books up to date, or do not pay it.` }
      : {}),
  };
}

/** Every dividend a company declared, newest first, each with its reserves and what paid it. */
export function dividendViews(company: Pick<Company, 'books'>, postings: readonly LedgerPosting[]): DividendView[] {
  const all = company.books?.dividends ?? [];
  const paid = paidBy(all, postings);
  return inOrder(all)
    .reverse()
    .map((d) => {
      const sources = paid.get(d.id) ?? [];
      return { ...d, reserves: dividendReserves(d, all, postings), paid: { amount: fromMinor(sources.reduce((n, s) => n + s.minor, 0)), ...(sources.length ? { on: sources.at(-1)!.date } : {}) } };
    });
}

type Papers = Pick<Company, 'name' | 'number'>;
/** A rate a share as pounds, with every digit it has: £12.50, £0.00125. */
const rate = (n: number): string => {
  const digits = n.toFixed(7).replace(/0+$/, '');
  const [whole, part = ''] = digits.split('.');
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
 * when the books show them: otherwise that is left for the board to settle, with the warning above it.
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
            ? `2. The board considered the company’s financial position from its accounting records to ${longDate(d.declaredOn)}, which showed profits available for distribution of ${formatMoney(fromMinor(reserves.available))}. Having regard to those profits, to the company’s liabilities as they fell due and to section 830 of the Companies Act 2006, the board was satisfied that the dividend below could lawfully be paid.`
            : `2. The company’s accounting records to ${longDate(d.declaredOn)} do not show profits available for distribution (Companies Act 2006, section 830) enough for the dividend below. The board is to settle this before the dividend is paid: [record here the accounts relied on, or withdraw the dividend].`,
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

/** A document as plain text. */
export function documentText(doc: DividendDocument): string {
  const width = Math.max(...doc.pages.flatMap((p) => p.rows.map(([k]) => k.length)));
  const page = (p: DividendDocument['pages'][number]) => [p.heading.toUpperCase(), '', ...p.rows.map(([k, v]) => `${k.padEnd(width)}  ${v}`), '', ...p.paragraphs.flatMap((x) => [x, '']), 'Signed: ______________________________', p.signature].join('\n');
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
  const plans = input.studentLoanPlan ? { plans: [input.studentLoanPlan], deductedByEmployers: 0 } : undefined;
  const personal = (employment: number, dividends: number) => computeTax({ ty, scottish: input.scottish, nonSavings: { employment: fromMinor(employment), other: input.otherPersonalIncome }, savings: 0, dividends: fromMinor(dividends), ...(plans ? { studentLoan: plans } : {}) });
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
      ...(input.studentLoanPlan ? ['A student loan is worked out as Self Assessment does: dividends count in full once income that is not earned is over £2,000. A repayment is not a tax, so it is in your take-home and not in the rate.'] : []),
      ...(input.employmentAllowanceEligible ? [`The Employment Allowance is set against this salary first, up to £${employer.employmentAllowance.toLocaleString('en-GB')}. A company cannot claim it when its only director is its only employee paid above the secondary threshold${employer.allowanceLiabilityLimit ? `, or when its employer’s National Insurance was £${employer.allowanceLiabilityLimit.toLocaleString('en-GB')} or more the year before` : ''}.`] : []),
      'Not looked at: State Pension years (a salary below the lower earnings limit earns none), the minimum wage for a director with a contract of employment, and whether the company has the reserves on the day (Companies Act 2006 s830).',
    ],
  };
}
