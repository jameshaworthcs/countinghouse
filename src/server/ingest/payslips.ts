// Payslips read from their text layer on this machine, with no Claude (docs/INGESTION.md, "Payslips
// read on this machine"). A payroll prints the same layout every month, so a layout read once by rule
// is read the same way every time, in full: every payment and deduction line, the totals, the codes
// and the year-to-date column. A payslip in another layout, or a scan, goes to Claude as before.
//
// Three layouts are known, each a reader below (`READERS`):
//   SAP paystubs (a boxed table: PAYMENTS | DEDUCTIONS, then CUMULATIVES; amounts as 1.234,56 with
//     a trailing minus for a negative), read from the page laid out;
//   the classic UK payslip (EMPLOYER, DATE, TAX CODE, PAY METHOD, PERIOD headings; a YEAR TO DATE
//     column; EMPLOYERS N.I.; NET PAY), read in the order its text was drawn;
//   a table of payments and one of deductions, side by side or one under the other, as Sage,
//     BrightPay, Xero and others print them, read by their labels and columns.
//
// A payslip checks itself, so none is believed that does not: its lines must come to the totals it
// prints, and those to its net pay (`payslipAddsUp`), else it goes to the model.
//
// Your name and National Insurance number are on both and are never kept: only the NI category
// letter is.

import { endOfMonth, makeDate, parseFlexibleDate, type ISODate } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import { hasNiNumber, isNiNumber, withoutNiNumbers } from '../../shared/privacy';
import { ExtractionSchema, type ExtractedFigure, type ExtractedPayslip, type Extraction, type PayslipLine, type PayslipYtdKey } from '../../shared/schema';
import { taxYearOf } from '../../shared/uk';
import { payeReference } from '../analytics/sources';
import { payslipId } from '../ids';
import { eachForm, timesOn, together, withoutCopies } from './bundle';
import type { PageText } from './govuk';

/** Bump when a reader changes what it reads. */
export const PAYSLIP_ENGINE_VERSION = 'payslip-2';

/** Which reader read it, for the import's record. */
export interface PayslipReading {
  extraction: Extraction;
  layout: 'sap' | 'uk' | 'table';
}

/** Each layout, with what it prints once on every payslip: how many of them are in a PDF (./bundle.ts). */
const READERS: { layout: PayslipReading['layout']; marks: (page: PageText) => number; read: (page: PageText) => Extraction | null }[] = [
  { layout: 'sap', marks: timesOn(/\bCUMULATIVES\b/), read: (page) => readSapPaystub(page.layout) },
  { layout: 'uk', marks: timesOn(/^\s*YEAR TO DATE\b/m), read: (page) => readUkPayslip(page.raw) },
  { layout: 'table', marks: (page) => page.layout.split('\n').filter(isPaymentsHeading).length, read: (page) => readPayslipTable(page.layout) },
];

/**
 * The payslips a PDF holds, in a layout known here, each read in full from its own page and adding up;
 * null when it has none, or when any of it cannot be read so. The same one printed again is counted once.
 */
export function readPayslipPage(text: PageText): PayslipReading | null {
  for (const { layout, marks, read } of READERS) {
    const all = eachForm(text, 'payslip', marks, read);
    if (!all) continue;
    if (!all.every((e) => e.payslips.every(payslipAddsUp))) return null;
    const slips = withoutCopies(all, (e) => e.payslips.map(payslipId).join('|'));
    return slips && { extraction: together(slips, all.length), layout };
  }
  return null;
}

/** "1.234,56" → 1234.56, "172,39-" → -172.39; null when it is not an amount. */
export function sapAmount(text: string): number | null {
  const m = /^\s*(-)?([\d.]+),(\d{2})(-)?\s*$/.exec(text);
  if (!m) return null;
  const n = Number(`${m[2]!.replace(/\./g, '')}.${m[3]}`);
  return Number.isFinite(n) ? (m[1] || m[4] ? -n : n) : null;
}

/** "1,012.50", "-120.45" → pounds; null when it is not an amount. */
function ukAmount(text: string): number | null {
  const m = /^\s*(-)?£?([\d,]+\.\d{2})(-)?\s*$/.exec(text);
  if (!m) return null;
  const n = Number(m[2]!.replace(/,/g, ''));
  return Number.isFinite(n) ? (m[1] || m[3] ? -n : n) : null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "05-Oct-2026" → ISO. */
function ukDate(text: string): ISODate | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(text.trim());
  const month = m ? MONTHS.indexOf(m[2]!.toLowerCase()) : -1;
  return m && month >= 0 ? makeDate(Number(m[3]), month + 1, Number(m[1])) : null;
}

/** A tax code as printed, split from its basis: "1257L M1" → 1257L, not cumulative. */
function taxCodeOf(text: string | undefined): { taxCode: string; cumulative?: boolean } | null {
  const t = (text ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!t) return null;
  const basis = /^(.+?)\s*(?:\/|\s)\s*(M1|W1|X|W1\/M1|WK1\/MTH1)$/.exec(t);
  return basis ? { taxCode: basis[1]!, cumulative: false } : { taxCode: t };
}

// What a deduction line is, by its words.
const IS_TAX = /^(income\s+)?tax\b(?!\s*credit)|^paye\b/i;
const IS_NI = /\bnic\b|\bn\.?i\.?\b|national insurance/i;
const IS_PENSION = /pension|superannuation|\bavc\b/i;
const IS_STUDENT_LOAN = /student\s*loan|postgrad|\bpgl\b|\bsl\b/i;
const IS_DEDUCTION = new RegExp([IS_TAX, IS_NI, IS_PENSION, IS_STUDENT_LOAN, /deduction|union|charity|give as you earn|payroll giving|attachment|court order|advance|loan|cycle|salary sacrifice|repayment/i].map((r) => r.source).join('|'), 'i');

const sum = (lines: PayslipLine[], re: RegExp): number | null => {
  const of = lines.filter((l) => re.test(l.label));
  return of.length ? fromMinor(of.reduce((x, l) => x + toMinor(l.amount), 0)) : null;
};

/**
 * The figures a payslip gives for its period (as the reader always has): its gross (the total of its
 * payments), and the tax, NI, pension and student loan taken. The tax code goes on the gross.
 */
export function payslipFigures(p: ExtractedPayslip): ExtractedFigure[] {
  const taxYear = taxYearOf(p.payDate).label;
  const base = { currency: 'GBP', taxYear, payer: p.employer, ...(p.periodStart ? { periodStart: p.periodStart } : {}), ...(p.periodEnd ? { periodEnd: p.periodEnd } : {}), ...(p.payeReference ? { payerReference: p.payeReference } : {}) };
  const gross = p.totals.payments ?? fromMinor(p.payments.reduce((x, l) => x + toMinor(l.amount), 0));
  const out: ExtractedFigure[] = [{ ...base, kind: 'gross_pay', label: 'Total pay', amount: gross, ...(p.taxCode ? { taxCode: `${p.taxCode}${p.cumulative === false ? ' M1' : ''}` } : {}) } as ExtractedFigure];
  const kinds: [ExtractedFigure['kind'], RegExp, string][] = [
    ['tax_deducted', IS_TAX, 'Tax'],
    ['national_insurance', IS_NI, 'National Insurance'],
    ['pension_contribution_employee', IS_PENSION, 'Pension'],
    ['student_loan_deducted', IS_STUDENT_LOAN, 'Student loan'],
  ];
  for (const [kind, re, label] of kinds) {
    const amount = sum(p.deductions, re);
    if (amount !== null) out.push({ ...base, kind, label, amount } as ExtractedFigure);
  }
  return out;
}

/**
 * Do a payslip's lines add up to the totals it prints, and its totals to its net pay (with any pay
 * not taxed, which some layouts print apart from the total)? What does not, in words; none when it
 * adds up.
 */
export function payslipProblems(p: ExtractedPayslip): string[] {
  const notes: string[] = [];
  const total = (lines: PayslipLine[]) => lines.reduce((x, l) => x + toMinor(l.amount), 0);
  if (p.totals.payments !== undefined && total(p.payments) !== toMinor(p.totals.payments)) notes.push(`The payment lines read come to ${fromMinor(total(p.payments)).toFixed(2)}, not the ${p.totals.payments.toFixed(2)} printed: check them against the payslip.`);
  if (p.totals.deductions !== undefined && total(p.deductions) !== toMinor(p.totals.deductions)) notes.push(`The deduction lines read come to ${fromMinor(total(p.deductions)).toFixed(2)}, not the ${p.totals.deductions.toFixed(2)} printed: check them against the payslip.`);
  if (p.totals.payments !== undefined && p.totals.deductions !== undefined && p.totals.net !== undefined) {
    const net = toMinor(p.totals.payments) - toMinor(p.totals.deductions);
    const withExtra = net + toMinor(p.totals.nonTaxable ?? 0);
    if (net !== toMinor(p.totals.net) && withExtra !== toMinor(p.totals.net)) notes.push(`Its pay less its deductions is ${fromMinor(net).toFixed(2)}, not the net pay of ${p.totals.net.toFixed(2)} printed.`);
  }
  return notes;
}

/** A payslip that confirms its own figures: it prints its total pay and net pay, and adds up. */
export const payslipAddsUp = (p: ExtractedPayslip) => p.totals.payments !== undefined && p.totals.net !== undefined && !payslipProblems(p).length;

function finish(p: ExtractedPayslip, layout: string): Extraction {
  const problems = payslipProblems(p);
  return ExtractionSchema.parse({
    documentType: 'payslip',
    institutionName: p.employer,
    documentDate: p.payDate,
    figures: payslipFigures(p),
    payslips: [p],
    notes: [`A ${layout} payslip, read in full: ${p.payments.length} payment line${p.payments.length === 1 ? '' : 's'}, ${p.deductions.length} deduction line${p.deductions.length === 1 ? '' : 's'}, the totals and the year to date.`, ...problems],
    confidence: problems.length ? 'medium' : 'high',
  });
}

/** A monthly period from its pay date, when the date is a month's last day (a payroll's period end). */
const monthOf = (date: ISODate): { periodStart: ISODate; periodEnd: ISODate } | null => (endOfMonth(date) === date ? { periodStart: `${date.slice(0, 8)}01`, periodEnd: date } : null);

// ─── SAP paystubs ─────────────────────────────────────────────────────────────────────────────────

const SAP_YTD: [RegExp, PayslipYtdKey][] = [
  [/^Gross Pay$/i, 'gross'],
  [/^Taxable Pay$/i, 'taxable'],
  [/^Tax$/i, 'tax'],
  [/^NI Employee\b/i, 'ni'],
  [/^NI Employer\b/i, 'niEmployer'],
  [/^Pension Employee$/i, 'pension'],
  [/^Pension Employer$/i, 'pensionEmployer'],
  [/^Student Loan\b/i, 'studentLoan'],
];

/** An SAP paystub, from its laid-out text; null when it is not one. */
export function readSapPaystub(text: string): Extraction | null {
  if (!/\bPAYMENTS\b/.test(text) || !/\bCUMULATIVES\b/.test(text) || !/Week\/Month No\./.test(text) || !/Tax Code:/.test(text)) return null;
  const field = (label: string) => new RegExp(`${label}\\s*([^|]*?)\\s*\\|`).exec(text)?.[1]?.trim() || undefined;
  const date = /Date:\s*(\d{2})\.(\d{2})\.(\d{4})/.exec(text);
  const payDate = date ? makeDate(Number(date[3]), Number(date[2]), Number(date[1])) : null;
  if (!payDate) return null;
  const rows = text.split('\n');
  const cellsOf = (line: string) => line.split('|').map((c) => c.trim());

  // The address box: the company, then (after "PRIVATE & CONFIDENTIAL" and your name) your payroll number.
  const box = rows.slice(0, rows.findIndex((l) => /TO OPEN|Date:/.test(l)) + 1 || 30).map((l) => cellsOf(l).filter(Boolean).join(' ')).filter((l) => l && !/^-+$/.test(l));
  const company = box.find((l) => !/PRIVATE|CONFIDENTIAL|^\d|^(Mr|Mrs|Ms|Miss|Dr|Mx)\b/i.test(l));
  const payrollNumber = box.find((l) => /^\d{5,12}$/.test(l));
  const employerField = field('Employer:');
  const employer = company ?? employerField;
  if (!employer) return null;

  // The PAYMENTS | DEDUCTIONS table, to its totals.
  const payments: PayslipLine[] = [];
  const deductions: PayslipLine[] = [];
  let totals: ExtractedPayslip['totals'] = {};
  const start = rows.findIndex((l) => /\bPAYMENTS\b/.test(l) && /\bDEDUCTIONS\b/.test(l));
  for (const line of rows.slice(start + 1)) {
    const c = cellsOf(line);
    if (c.length < 7) continue;
    if (/^TOTAL PAYMENTS/i.test(c[1]!)) {
      totals = { ...(sapAmount(c[4]!) !== null ? { payments: sapAmount(c[4]!)! } : {}), ...(sapAmount(c[6]!) !== null ? { deductions: sapAmount(c[6]!)! } : {}) };
      break;
    }
    const amount = sapAmount(c[4]!);
    if (c[1] && amount !== null) {
      const [quantity, rate] = [sapAmount(c[2]!), sapAmount(c[3]!)];
      payments.push({ label: c[1], amount, ...(quantity ? { quantity } : {}), ...(rate ? { rate } : {}) });
    }
    const taken = sapAmount(c[6]!);
    if (c[5] && taken !== null) deductions.push({ label: c[5], amount: taken });
  }
  if (start < 0 || totals.payments === undefined) return null;

  // CUMULATIVES: the year to date.
  const yearToDate: ExtractedPayslip['yearToDate'] = {};
  const cum = rows.findIndex((l) => /CUMULATIVES/.test(l));
  for (const line of rows.slice(cum + 1)) {
    const c = cellsOf(line).filter((x, i, all) => i > 0 && i < all.length - 1);
    for (let i = 0; i + 1 < c.length; i++) {
      const key = SAP_YTD.find(([re]) => re.test(c[i]!))?.[1];
      const value = key ? sapAmount(c[i + 1]!) : null;
      if (key && value !== null && yearToDate[key] === undefined) yearToDate[key] = value;
    }
  }
  const net = /NET PAYMENT\s*\|\s*([\d.,]+-?)/.exec(text)?.[1];
  const claims = /NET CLAIMS\s*\|\s*([\d.,]+-?)/.exec(text)?.[1];
  if (net && sapAmount(net) !== null) totals.net = sapAmount(net)!;
  // Expense claims paid with the pay, on top of its payments: not taxed.
  if (claims && sapAmount(claims)) totals.nonTaxable = sapAmount(claims)!;

  const code = taxCodeOf(field('Tax Code:'));
  const letter = /NI Code:\s*([A-Z])\b/.exec(text)?.[1];
  const number = /Week\/Month No\.\s*(\d{1,2})/.exec(text)?.[1];
  const month = monthOf(payDate);
  const others = employerField && employerField !== employer ? [employerField] : [];
  const p: ExtractedPayslip = {
    employer,
    otherNames: others,
    ...(payrollNumber ? { payrollNumber } : {}),
    payDate,
    ...(month ?? {}),
    ...(number ? { periodNumber: Number(number) } : {}),
    ...(month ? { frequency: 'monthly' as const } : {}),
    ...(code ?? {}),
    ...(letter ? { niLetter: letter } : {}),
    ...(field('Pay Method:') ? { payMethod: field('Pay Method:')! } : {}),
    ...(field('Department:') ? { department: withoutNiNumbers(field('Department:')!) } : {}),
    payments,
    deductions,
    totals,
    employerCosts: {},
    yearToDate,
  };
  return finish(p, 'SAP');
}

// ─── The classic UK payslip ───────────────────────────────────────────────────────────────────────

const UK_YTD: [RegExp, PayslipYtdKey][] = [
  [/^Total Pay$/i, 'gross'],
  [/^Taxable Pay$/i, 'taxable'],
  [/^Tax$/i, 'tax'],
  [/^Tax Credit$/i, 'taxCredit'],
  [/^N\.?I\.? Employee$/i, 'ni'],
  [/^N\.?I\.? Employer$/i, 'niEmployer'],
  [/^N\.?I\.? Pay$/i, 'niablePay'],
  [/^SSP$/i, 'ssp'],
  [/^SMP$/i, 'smp'],
  [/^Pension Employee$/i, 'pension'],
  [/^Pension Employer$/i, 'pensionEmployer'],
  [/^Student Loan$/i, 'studentLoan'],
];

/** A line of labels and amounts ("Basic Pay 1,012.50 Income Tax 0.00"): each label with its numbers. */
function pairsOf(line: string): { label: string; numbers: number[] }[] {
  const out: { label: string; numbers: number[] }[] = [];
  for (const token of line.split(' ')) {
    const n = /^-?[\d,]+\.\d{2}-?$/.test(token) ? ukAmount(token) : null;
    const last = out.at(-1);
    if (n !== null) {
      if (last) last.numbers.push(n);
      continue;
    }
    if (!last || last.numbers.length) out.push({ label: token, numbers: [] });
    else last.label = `${last.label} ${token}`;
  }
  return out.filter((p) => p.numbers.length);
}

/** The classic UK payslip, from its text in drawing order; null when it is not one. */
export function readUkPayslip(text: string): Extraction | null {
  const rows = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const after = (heading: RegExp) => {
    const i = rows.findIndex((l) => heading.test(l));
    return i >= 0 ? rows[i + 1] : undefined;
  };
  if (!rows.some((l) => /^YEAR TO DATE\b/.test(l)) || !rows.includes('EMPLOYER') || !rows.includes('TAX CODE') || !rows.some((l) => /^PAY [\d,]+\.\d{2}$/.test(l) || l === 'NET')) return null;
  const employer = after(/^EMPLOYER$/);
  const payDate = ukDate(after(/^DATE$/) ?? '');
  if (!employer || !payDate) return null;
  const period = /^([A-Za-z]{3})-(\d{4})$/.exec(after(/^PERIOD$/) ?? '');
  const periodMonth = period ? MONTHS.indexOf(period[1]!.toLowerCase()) : -1;
  const periodStart = period && periodMonth >= 0 ? makeDate(Number(period[2]), periodMonth + 1, 1) : null;

  // Your NI number and its table letter ("AB 12 34 56 C - A"): only the letter is kept, and a
  // department printed before them.
  const niLine = rows[rows.findIndex((l) => /N\.I\. NUMBER AND TABLE/.test(l)) + 1] ?? '';
  const niLetter = hasNiNumber(niLine) ? /-\s*([A-Z])\s*$/.exec(niLine)?.[1] : undefined;
  const department = niLetter ? withoutNiNumbers(niLine).replace('[NI number]', '').replace(/-\s*[A-Z]\s*$/, '').trim() : '';

  // The year to date, then the payment and deduction lines, to TOTAL.
  const yearToDate: ExtractedPayslip['yearToDate'] = {};
  const payments: PayslipLine[] = [];
  const deductions: PayslipLine[] = [];
  const start = rows.findIndex((l) => /^YEAR TO DATE\b/.test(l));
  let inYtd = true;
  for (const line of rows.slice(start + 1)) {
    if (/^TOTAL$/.test(line)) break;
    const pairs = pairsOf(line);
    if (!pairs.length) continue;
    const ytd = pairs.length === 1 && pairs[0]!.numbers.length === 1 ? UK_YTD.find(([re]) => re.test(pairs[0]!.label))?.[1] : undefined;
    if (inYtd && ytd) {
      yearToDate[ytd] = pairs[0]!.numbers[0]!;
      continue;
    }
    inYtd = false;
    const line_ = (p: { label: string; numbers: number[] }): PayslipLine => {
      const amount = p.numbers.at(-1)!;
      const [rate, quantity] = p.numbers.length === 3 ? [p.numbers[0]!, p.numbers[1]!] : p.numbers.length === 2 ? [p.numbers[0]!, undefined] : [undefined, undefined];
      return { label: p.label, amount, ...(rate !== undefined ? { rate } : {}), ...(quantity !== undefined ? { quantity } : {}) };
    };
    if (pairs.length >= 2) {
      payments.push(line_(pairs[0]!));
      deductions.push(line_(pairs[1]!));
    } else if (IS_DEDUCTION.test(pairs[0]!.label)) deductions.push(line_(pairs[0]!));
    else payments.push(line_(pairs[0]!));
  }

  const amountAfter = (heading: RegExp) => {
    const v = after(heading);
    return v ? ukAmount(v.replace(/^PAY /, '').replace(/^N\.I\. /, '')) : null;
  };
  const totals: ExtractedPayslip['totals'] = {};
  const totalPay = amountAfter(/^TOTAL PAY$/);
  const taxable = amountAfter(/^TAXABLE PAY$/);
  const nonTaxable = amountAfter(/^NON-TAXABLE PAY$/);
  const deducted = (() => {
    // "DEDUCTIONS" heads the deductions column too; the total is the one after TOTAL PAY.
    const i = rows.findIndex((l) => /^TOTAL PAY$/.test(l));
    const j = rows.findIndex((l, k) => k > i && /^DEDUCTIONS$/.test(l));
    return i >= 0 && j >= 0 && rows[j + 1] ? ukAmount(rows[j + 1]!) : null;
  })();
  const net = /^PAY ([\d,]+\.\d{2})$/.exec(rows.find((l, k) => k > 0 && rows[k - 1] === 'NET' && /^PAY /.test(l)) ?? '')?.[1];
  if (totalPay !== null) totals.payments = totalPay;
  if (taxable !== null) totals.taxable = taxable;
  if (nonTaxable !== null) totals.nonTaxable = nonTaxable;
  if (deducted !== null) totals.deductions = deducted;
  if (net) totals.net = ukAmount(net)!;
  const employerNi = /^N\.I\. ([\d,]+\.\d{2})$/.exec(after(/^EMPLOYERS$/) ?? '')?.[1];
  const code = taxCodeOf(after(/^TAX CODE$/));
  const payMethod = after(/^PAY METHOD$/);

  const p: ExtractedPayslip = {
    employer,
    otherNames: [],
    payDate,
    ...(periodStart ? { periodStart, periodEnd: endOfMonth(periodStart), periodLabel: `${period![1]}-${period![2]}`, frequency: 'monthly' as const } : {}),
    ...(code ?? {}),
    ...(niLetter ? { niLetter } : {}),
    ...(payMethod ? { payMethod } : {}),
    ...(department ? { department: withoutNiNumbers(department) } : {}),
    payments,
    deductions,
    totals,
    employerCosts: employerNi ? { ni: ukAmount(employerNi)! } : {},
    yearToDate,
  };
  return finish(p, 'UK');
}

// ─── A table of payments and one of deductions (Sage, BrightPay, Xero and others) ────────────────

/** A piece of a laid-out line: words a single space apart, and where they start. */
interface Cell {
  text: string;
  start: number;
}
const cellsIn = (line: string): Cell[] => [...line.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ text: m[0], start: m.index }));

const PAYMENTS_HEADING = /^(payments?|earnings|pay (?:and allowances|elements|items)|additions)\b/i;
const DEDUCTIONS_HEADING = /\bdeductions\b/i;
/** The headings of a table's columns of numbers, and what each is. */
const COLUMN_WORDS: [RegExp, 'quantity' | 'rate' | 'amount' | 'toDate'][] = [
  [/^(units?|hours|hrs|qty|quantity|days)$/i, 'quantity'],
  [/^(rate|unit rate)$/i, 'rate'],
  [/^(amount|this period|current|value|total|£|amount £|amount \(£\))$/i, 'amount'],
  [/^(year to date|ytd|to date|ytd amount|year-to-date)$/i, 'toDate'],
];
/** The line that heads a payslip's payments, with its columns: one on each payslip. */
const isPaymentsHeading = (line: string) => PAYMENTS_HEADING.test(line.trim()) && cellsIn(line).slice(1).some((c) => COLUMN_WORDS.some(([re]) => re.test(c.text)));
const NUMBER = /(?<![\w.,/])-?£?-?[\d,]*\d(?:\.\d{1,4})?-?(?![\w/]|\.\d)/g;
/** What ends a table: its own total, the next one's heading, or the totals under them. */
const TABLE_ENDS = /\b(net pay|this period|year to date|total (?:gross|pay|payments|earnings|deductions|net)|gross pay|employers?['’]?s? (?:contributions?|ni|nic|pension)|taxable (?:pay|gross))\b/i;
const COMPANY = /\b(ltd|limited|plc|llp|cic|university|college|council|school|trust)\.?$/i;

interface TableLine {
  label: string;
  amount: number;
  toDate?: number;
  quantity?: number;
  rate?: number;
}

/**
 * The lines under a heading, from the part of each line between two columns of the page. Each number is
 * told by its column's heading: the last are the amount, and the year to date where the table has
 * one; before them a quantity and a rate, kept when both are there. Null when a line has fewer
 * numbers than its headings need, as which one is missing cannot be told.
 */
function tableLines(rows: readonly string[], heading: string): { lines: TableLine[]; total?: TableLine } | null {
  // "Payments  Units  Rate  Amount": the table's own name first, then its columns.
  const roles = cellsIn(heading).slice(1).flatMap((c) => COLUMN_WORDS.find(([re]) => re.test(c.text))?.[1] ?? []);
  const last = roles.includes('toDate') ? (['amount', 'toDate'] as const) : (['amount'] as const);
  if (roles.includes('toDate') && roles.indexOf('toDate') < roles.indexOf('amount')) return null;
  const lines: TableLine[] = [];
  for (const row of rows) {
    const numbers = [...row.matchAll(NUMBER)];
    // A number inside the label ("Student Loan Plan 2") has no pence and only a space before the next.
    const money = numbers.filter((m) => /\.\d{2,4}-?$/.test(m[0]));
    const label = row.slice(0, money[0]?.index ?? row.length).replace(/\s+/g, ' ').trim();
    if (!money.length) {
      if (label && TABLE_ENDS.test(label)) break;
      continue;
    }
    if (!label || money.length < last.length) return null;
    const values = money.map((m) => Number(m[0].replace(/[£,-]/g, '')) * (m[0].includes('-') ? -1 : 1));
    const own = values.slice(-last.length);
    const before = values.slice(0, -last.length);
    const line: TableLine = { label, amount: fromMinor(toMinor(own[0]!)), ...(own[1] !== undefined ? { toDate: fromMinor(toMinor(own[1])) } : {}), ...(before.length === 2 ? { quantity: before[0]!, rate: before[1]! } : {}) };
    if (TABLE_ENDS.test(label)) return { lines, total: line };
    lines.push(line);
  }
  return { lines };
}

/**
 * The value printed for a label: after it on its line ("Tax Code: 1257L"), else under it, where its
 * column is. `is`: what the value must look like, so a label with nothing by it takes no other's.
 */
function labelled(rows: readonly string[], label: RegExp, is: RegExp): string | undefined {
  for (const [i, row] of rows.entries()) {
    for (const m of row.matchAll(new RegExp(label.source, `${label.flags.replace('g', '')}g`))) {
      const beside = /^\s*:?\s?(\S+(?: \S+)*)/.exec(row.slice(m.index + m[0].length))?.[1];
      if (beside && is.test(beside)) return is.exec(beside)![0];
      const under = rows.slice(i + 1).find((l) => l.trim());
      const cell = under ? cellsIn(under).find((c) => Math.abs(c.start - m.index) <= 2) : undefined;
      if (cell && is.test(cell.text)) return is.exec(cell.text)![0];
    }
  }
  return undefined;
}

/** An amount printed after a label on its line: the first, which is this period's. */
function amountAfterLabel(rows: readonly string[], label: RegExp): number | undefined {
  for (const row of rows) {
    const m = new RegExp(`${label.source}\\s*:?\\s*£?\\s*(-?[\\d,]+\\.\\d{2})(?!\\d)`, 'i').exec(row);
    if (m) return Number(m.at(-1)!.replace(/,/g, ''));
  }
  return undefined;
}

const DAY = /\d{1,2}[ /.-](?:\d{1,2}|[A-Za-z]{3,9})[ /.-]\d{2,4}/;
const PERIOD = new RegExp(`(${DAY.source})\\s*(?:-|–|to)\\s*(${DAY.source})`);
const TAX_CODE = /^(?:[SC]?(?:K?\d{1,4}[LMNTP]?|BR|D[0-3]|NT|0T))(?:\s*(?:\/|\s)?\s*(?:M1|W1|X|W1\/M1|WK1\/MTH1))?\b/i;
/** The year to date, as a list of labels ending "TD" (Sage) gives it. */
const TD_LABELS: [RegExp, PayslipYtdKey][] = [
  [/Total Gross Pay TD/, 'gross'],
  [/Gross for Tax TD/, 'taxable'],
  [/Tax paid TD/, 'tax'],
  [/Earnings for NI TD/, 'niablePay'],
  [/National Insurance TD/, 'ni'],
  [/Employee Pension TD/, 'pension'],
  [/Employer Pension TD/, 'pensionEmployer'],
  [/Student Loan TD/, 'studentLoan'],
];

/** A payslip with a table of payments and one of deductions, from its laid-out text; null when it is not one, or does not add up. */
export function readPayslipTable(text: string): Extraction | null {
  const rows = text.replace(/\f/g, '\n').split('\n');
  if (!/\bnet pay\b/i.test(text) || !/\btax code\b/i.test(text)) return null;
  const start = rows.findIndex(isPaymentsHeading);
  if (start < 0) return null;
  const beside = DEDUCTIONS_HEADING.exec(rows[start]!);
  let payments: ReturnType<typeof tableLines>;
  let deductions: ReturnType<typeof tableLines>;
  if (beside) {
    // Side by side: the page is cut where the second table's heading starts.
    const at = beside.index;
    const under = rows.slice(start + 1);
    const end = under.findIndex((l) => TABLE_ENDS.test(l));
    const both = under.slice(0, end < 0 ? undefined : end);
    // A label or number across the cut would be read as two.
    if (both.some((l) => /\S/.test(l[at - 1] ?? ' ') && /\S/.test(l[at] ?? ' '))) return null;
    payments = tableLines(both.map((l) => l.slice(0, at)), rows[start]!.slice(0, at));
    deductions = tableLines(both.map((l) => l.slice(at)), rows[start]!.slice(at));
  } else {
    const next = rows.findIndex((l, i) => i > start && DEDUCTIONS_HEADING.test(cellsIn(l)[0]?.text ?? '') && !/total/i.test(l));
    if (next < 0) return null;
    payments = tableLines(rows.slice(start + 1, next), rows[start]!);
    deductions = tableLines(rows.slice(next + 1), rows[next]!);
  }
  if (!payments?.lines.length || !deductions) return null;

  const total = payments.total?.amount ?? amountAfterLabel(rows, /\b(?:total gross pay|total payments|total earnings|total pay|gross pay)\b(?! TD)/);
  const net = amountAfterLabel(rows, /\bnet pay\b/);
  const taken = deductions.total && /deductions/i.test(deductions.total.label) ? deductions.total.amount : amountAfterLabel(rows, /\btotal deductions\b/);
  const sumOf = (list: readonly TableLine[]) => list.reduce((x, l) => x + toMinor(l.amount), 0);
  // Its deductions come to what is between its pay and its net pay, whether or not it prints their total.
  if (total === undefined || net === undefined || sumOf(payments.lines) !== toMinor(total) || toMinor(total) - sumOf(deductions.lines) !== toMinor(net)) return null;

  const payDate = parseFlexibleDate(labelled(rows, /\b(?:pay(?:ment)? date|date paid|paid on|process date)\b/i, DAY), 'DMY');
  if (!payDate) return null;
  // The employer by its label, else the one line above or below the tables that is a company's name.
  const outside = [...rows.slice(0, start), ...rows.slice(start + 1).filter((l) => !/\d\.\d{2}/.test(l))];
  const named = labelled(rows, /(?:^|\s{2,})(?:employer|company)(?: name)?(?=\s*:)/i, /^[A-Za-z0-9].*$/);
  const companies = [...new Set(outside.flatMap((l) => cellsIn(l).map((c) => c.text)).filter((t) => COMPANY.test(t) && !/:/.test(t)))];
  const employer = named ?? (companies.length === 1 ? companies[0] : undefined);
  if (!employer) return null;

  const period = PERIOD.exec(rows.find((l) => /\bperiod\b/i.test(l) && PERIOD.test(l)) ?? '');
  const [from, to] = [parseFlexibleDate(period?.[1], 'DMY'), parseFlexibleDate(period?.[2], 'DMY')];
  const often = /\b(fortnightly|four.?weekly|weekly|monthly)\b/i.exec(labelled(rows, /\b(?:pay(?:ment)? (?:period|frequency)|frequency)\b/i, /^[A-Za-z -]*(?:weekly|monthly|fortnightly)\b/i) ?? '')?.[1]?.toLowerCase().replace(/^four.?weekly$/, 'four-weekly');
  const frequency = often as ExtractedPayslip['frequency'];
  const dates = from && to && from <= to ? { periodStart: from, periodEnd: to } : frequency === 'monthly' ? (monthOf(payDate) ?? {}) : {};
  const periodNumber = Number(labelled(rows, /\b(?:tax (?:period|month|week)|period (?:number|no\.?)|month (?:number|no\.?)|week (?:number|no\.?))\b/i, /^(?:month |week )?\d{1,2}\b/i)?.replace(/\D/g, '') ?? NaN);
  const code = taxCodeOf(labelled(rows, /\btax code\b/i, TAX_CODE));
  const letter = labelled(rows, /\bNI (?:table|category|code|letter)(?: letter)?\b/i, /^[A-Z]\b(?! ?\w)/);
  const payroll = labelled(rows, /\b(?:payroll|employee|works) (?:number|no\.?|ref(?:erence)?)(?=\W|$)/i, /^(?=[A-Za-z]*\d)[A-Za-z0-9]{1,20}\b/);
  const paye = payeReference(labelled(rows, /\bPAYE ref(?:erence)?\.?/i, /^\d{3} ?\/ ?[A-Za-z0-9]{1,10}/));
  const method = labelled(rows, /\bpay(?:ment)? method\b/i, /^[A-Za-z][A-Za-z ]{1,38}/);

  // The year to date: a list of its own, else the tables' own column. Employer's costs, from theirs.
  const yearToDate: ExtractedPayslip['yearToDate'] = {};
  for (const [re, key] of TD_LABELS) {
    const v = amountAfterLabel(rows, re);
    if (v !== undefined) yearToDate[key] = v;
  }
  const toDate = (list: readonly TableLine[], re: RegExp) => {
    const of = list.filter((l) => re.test(l.label) && l.toDate !== undefined);
    return of.length ? fromMinor(of.reduce((x, l) => x + toMinor(l.toDate!), 0)) : undefined;
  };
  const employers = rows.flatMap((l) => {
    const m = /^\s*(employers?['’]?s? (?:NI|NIC|national insurance|pension)\b[^\d£]*)£?([\d,]+\.\d{2})(?:\s+£?([\d,]+\.\d{2}))?\s*$/i.exec(l);
    // One headed "TD" is the year to date, not this period's.
    return m && !/\bTD\b|to date/i.test(m[1]!) ? [{ label: m[1]!.trim(), amount: ukAmount(m[2]!)!, ...(m[3] ? { toDate: ukAmount(m[3])! } : {}) }] : [];
  });
  const [ownNi, ownPension] = [employers.find((l) => !/pension/i.test(l.label)), employers.find((l) => /pension/i.test(l.label))];
  const column: [PayslipYtdKey, number | undefined][] = [
    ['gross', payments.total?.toDate],
    ['tax', toDate(deductions.lines, IS_TAX)],
    ['ni', toDate(deductions.lines, IS_NI)],
    ['pension', toDate(deductions.lines, IS_PENSION)],
    ['studentLoan', toDate(deductions.lines, IS_STUDENT_LOAN)],
    ['niEmployer', ownNi?.toDate],
    ['pensionEmployer', ownPension?.toDate],
  ];
  for (const [key, v] of column) if (v !== undefined && yearToDate[key] === undefined) yearToDate[key] = v;

  const line = (l: TableLine): PayslipLine => ({ label: withoutNiNumbers(l.label), amount: l.amount, ...(l.quantity ? { quantity: l.quantity } : {}), ...(l.rate ? { rate: l.rate } : {}) });
  const p: ExtractedPayslip = {
    employer: withoutNiNumbers(employer),
    otherNames: [],
    ...(paye ? { payeReference: paye } : {}),
    ...(payroll && !isNiNumber(payroll) ? { payrollNumber: payroll } : {}),
    payDate,
    ...dates,
    ...(Number.isInteger(periodNumber) && periodNumber >= 1 && periodNumber <= 56 ? { periodNumber } : {}),
    ...(frequency ? { frequency } : {}),
    ...(code ?? {}),
    ...(letter ? { niLetter: letter.trim() } : {}),
    ...(method ? { payMethod: method.trim() } : {}),
    payments: payments.lines.map(line),
    deductions: deductions.lines.map(line),
    totals: { payments: total, ...(taken !== undefined ? { deductions: taken } : {}), net },
    employerCosts: { ...(ownNi ? { ni: ownNi.amount } : {}), ...(ownPension ? { pension: ownPension.amount } : {}) },
    yearToDate,
  };
  return payslipAddsUp(p) ? finish(p, 'UK') : null;
}
