// HMRC's pages on gov.uk, read from their text layer on this machine, with no Claude (docs/INGESTION.md,
// "HMRC's pages"). A printed or saved gov.uk page has its words as text, in one layout per page kind,
// so each kind has a reader here. A page no reader knows goes to Claude as before.
//
// What each page gives (shared/schema.ts, ExtractedHmrc):
//   Check your Income Tax: taxable income from an employer → one `payment` per pay date (the
//     employer's own reports to HMRC), and the job's estimate or leaving date;
//   Check your Income Tax: your taxable income for a year → each job's pay for the year (figures);
//   PAYE Service: employment details → the `employment` as HMRC shows it that day;
//   PAYE Service: all activity → `tax-code` notices and `event`s (a job started or ended);
//   Check how much Income Tax you paid → the year's `settlement`;
//   Check your State Pension: summary → the `state-pension-forecast`; NI record → `ni-year`s.
//
// And three forms with one official layout each, whoever makes the PDF:
//   P60 (End of Year Certificate) → the job's pay, tax, NI and student loan for the year (figures);
//   P45 (leaving a job) → the `employment` as it ended, and its pay and tax to that day (figures);
//   SA302 (Self Assessment tax calculation) → the year's `settlement`.
// Each has arithmetic of its own, which must hold; else the document goes to the model.

import { runProcess } from './claude-cli';
import { diffDays, formatDate, makeDate, type ISODate } from '../../shared/dates';
import { formatMoney } from '../../shared/money';
import { ExtractionSchema, type Extraction, type ExtractedFigure, type ExtractedHmrc } from '../../shared/schema';
import { taxYearOf, taxYear as makeTaxYear } from '../../shared/uk';
import { payeReference, payerKey } from '../analytics/sources';
import { eachForm, KINDS, timesOn, together, withoutCopies } from './bundle';

/** Bump when a reader changes what it reads. */
export const GOVUK_ENGINE_VERSION = 'govuk-2';

/** A page's text: as laid out (columns kept apart), and in the order it was drawn (one block after another). */
export interface PageText {
  layout: string;
  raw: string;
  /** The pages (from 1) with a picture on them, whose words are in neither text; not given when that cannot be told. */
  pictures?: ReadonlySet<number>;
}

/** The pages of a PDF with a picture on them (`pdfimages -list`); undefined when it cannot be told. */
async function pagesWithPictures(file: string, cwd: string): Promise<ReadonlySet<number> | undefined> {
  const r = await runProcess('pdfimages', ['-list', file], { cwd, timeoutMs: 30_000 }).catch(() => undefined);
  // Its two lines of headings are printed when there are none.
  if (r?.code !== 0 || !/^page\s+num\s+type\b/.test(r.stdout)) return undefined;
  return new Set([...r.stdout.matchAll(/^ *(\d+) +\d+ +[a-z]+ /gm)].map((m) => Number(m[1])));
}

/** The text of a PDF, both ways, or null when it has none (a scan). */
export async function pdfText(file: string, cwd: string): Promise<PageText | null> {
  try {
    const [layout, raw] = await Promise.all([runProcess('pdftotext', ['-layout', file, '-'], { cwd, timeoutMs: 30_000 }), runProcess('pdftotext', ['-raw', file, '-'], { cwd, timeoutMs: 30_000 })]);
    if (layout.code !== 0 || raw.code !== 0 || raw.stdout.replace(/\s/g, '').length < 40) return null;
    const pictures = await pagesWithPictures(file, cwd);
    return { layout: layout.stdout, raw: raw.stdout, ...(pictures ? { pictures } : {}) };
  } catch {
    // No pdftotext here: Claude reads the page as before.
    return null;
  }
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** "27 August 2026", "30 September2026", "19August 2026" → ISO; null when it is not a date. */
export function parseLongDate(text: string): ISODate | null {
  const m = /^\s*(\d{1,2})\s*([A-Za-z]+)\s*(\d{4})\s*$/.exec(text);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]!.toLowerCase());
  if (month < 0) return null;
  const day = Number(m[1]);
  if (day < 1 || day > 31) return null;
  return makeDate(Number(m[3]), month + 1, day);
}

/** "£1,150.00", "1,150.00", "-120.45", "£6,750" → pounds; null when it is not an amount. */
export function parseMoney(text: string): number | null {
  const m = /^\s*(-)?\s*£?\s*(-)?([\d,]+(?:\.\d{1,2})?)\s*$/.exec(text);
  if (!m) return null;
  const n = Number(m[3]!.replace(/,/g, ''));
  return Number.isFinite(n) ? (m[1] || m[2] ? -n : n) : null;
}

/** The day a browser printed the page: "01/10/2026, 15:49" in its header. */
function printedOn(text: string): ISODate | null {
  const m = /\b(\d{2})\/(\d{2})\/(\d{4}),\s*\d{1,2}:\d{2}\b/.exec(text);
  return m ? makeDate(Number(m[3]), Number(m[2]), Number(m[1])) : null;
}

/** The page's lines, trimmed and without blanks or the site's own menus and footers. */
function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l && !CHROME.some((re) => re.test(l)));
}

const CHROME = [
  /^(Cookies|Accessibility statement|Privacy policy|Terms and conditions|Help using GOV\.UK|Contact|Rhestr o Wasanaethau Cymraeg)\b/i,
  /Open Government Licence|Crown copyright|opens in new tab|beta-feedback|report-technical-problem|^Beta\b|^newTab=|^you-earn\/\)|^https?:\/\//i,
  /^(Sign out|Account home|Messages|Form tracker|Profile and settings|Business tax account|Check progress|English Cymraeg|Back|Get help|Hide|message|PAYE ?Service|View details|View payments|Other actions|Print (this|your) .*)$/i,
  // The service's menu on one line, and the footer's licence line as it wraps.
  /^Account home\b.*\bSign out$/i,
  /^All content is available under the Open Government/i,
];

/** "2025 to 2026" → "2025/26". */
const yearLabel = (start: number) => `${start}/${String((start + 1) % 100).padStart(2, '0')}`;

const extraction = (e: Partial<Extraction>): Extraction => ExtractionSchema.parse({ documentType: 'tax_document', institutionName: 'HM Revenue & Customs', confidence: 'high', ...e });

/** "Check your Income Tax": taxable income, Income Tax and NI from one employer, pay date by pay date. */
function taxableIncomeFromEmployer(page: PageText): Extraction | null {
  const text = lines(page.raw).join('\n');
  const head = /Taxable income from\s+([\s\S]+?)\s+Income Tax and National Insurance paid to\s+(\d{1,2}\s*[A-Za-z]+\s*\d{4})/.exec(text);
  if (!head || !/Taxable income \(£\)/.test(text)) return null;
  const employer = head[1]!.replace(/\s+/g, ' ').trim();
  const paidTo = parseLongDate(head[2]!);
  if (!paidTo) return null;
  const hmrc: ExtractedHmrc[] = [];
  const sums: [number, number, number] = [0, 0, 0];
  let total: number[] | null = null;
  for (const line of text.split('\n')) {
    const row = /^(\d{1,2} [A-Za-z]+ \d{4}) (-?[\d,]+\.\d{2}) (-?[\d,]+\.\d{2})(?: (-?[\d,]+\.\d{2}))?$/.exec(line);
    if (row) {
      const payDate = parseLongDate(row[1]!);
      const [pay, tax, ni] = [parseMoney(row[2]!), parseMoney(row[3]!), row[4] ? parseMoney(row[4]) : null];
      if (!payDate || pay === null || tax === null) continue;
      sums[0] += Math.round(pay * 100);
      sums[1] += Math.round(tax * 100);
      sums[2] += Math.round((ni ?? 0) * 100);
      hmrc.push({ type: 'payment', employer, payDate, taxablePay: pay, tax, ...(ni !== null ? { ni } : {}), taxYear: taxYearOf(payDate).label });
      continue;
    }
    const t = /^Total (-?[\d,]+\.\d{2}) (-?[\d,]+\.\d{2})(?: (-?[\d,]+\.\d{2}))?$/.exec(line);
    if (t) total = [parseMoney(t[1]!)!, parseMoney(t[2]!)!, t[3] ? parseMoney(t[3])! : 0];
  }
  if (!hmrc.length) return null;
  const notes = [`HMRC's record of the pay ${employer} reported, pay date by pay date, to ${formatDate(paidTo)}.`];
  const totalsAgree = !total || total.every((v, i) => Math.round(v * 100) === sums[i]);
  if (!totalsAgree) notes.push(`The rows do not add up to the page's printed total (${total!.map((v) => v.toFixed(2)).join(', ')}): check them against the page.`);
  const estimate = /estimate your annual taxable income from them will be\s*£([\d,]+(?:\.\d{2})?)/.exec(text.replace(/\n/g, ' '));
  const ended = /paid up to (\d{1,2}\s*[A-Za-z]+\s*\d{4}) when your employment with them ended/.exec(text.replace(/\n/g, ' '));
  const endedOn = ended ? parseLongDate(ended[1]!) : null;
  if (estimate || endedOn) {
    hmrc.push({ type: 'employment', employer, asOf: paidTo, taxYear: taxYearOf(paidTo).label, ...(estimate ? { estimatedPay: parseMoney(estimate[1]!)! } : {}), ...(endedOn ? { endedOn } : {}) });
    if (estimate) notes.push(`HMRC estimates £${estimate[1]} of taxable pay from ${employer} this year: an estimate, kept with the job, never counted as income.`);
  }
  return extraction({ documentDate: paidTo, hmrc, notes, confidence: totalsAgree ? 'high' : 'medium' });
}

/** "Check your Income Tax": your taxable income for a tax year, job by job. */
function yearTaxableIncome(page: PageText): Extraction | null {
  const all = lines(page.raw);
  const text = all.join('\n');
  const head = /Your taxable income for\s+(\d{1,2}\s*[A-Za-z]+\s*\d{4})\s+to\s+(\d{1,2}\s*[A-Za-z]+\s*\d{4})/.exec(text);
  if (!head) return null;
  const [from, to] = [parseLongDate(head[1]!), parseLongDate(head[2]!)];
  if (!from || !to) return null;
  const ty = taxYearOf(from);
  const start = all.findIndex((l) => /^Your income from employment$/i.test(l));
  if (start < 0) return null;
  const figures: ExtractedFigure[] = [];
  let name: string[] = [];
  let pending: { employer: string; amount: number; ref?: string } | null = null;
  const flush = () => {
    if (pending) {
      figures.push({
        kind: 'gross_pay',
        label: 'Taxable income from employment',
        amount: pending.amount,
        currency: 'GBP',
        periodStart: from,
        periodEnd: to,
        taxYear: ty.label,
        payer: pending.employer,
        payerReference: pending.ref ?? null,
        accountLast4: null,
        taxCode: null,
        work: null,
      });
    }
    pending = null;
    name = [];
  };
  for (const line of all.slice(start + 1)) {
    if (/^(Your income from|HM Revenue & Customs$)/i.test(line)) break;
    const amount = /^£[\d,]+(?:\.\d{2})?$/.test(line) ? parseMoney(line) : null;
    if (amount !== null && name.length && !pending) {
      pending = { employer: name.join(' ').replace(/\s+/g, ' ').trim(), amount };
      continue;
    }
    const ref = /^Employer PAYE reference:?\s*(.+)$/i.exec(line);
    if (ref && pending) {
      const tidy = payeReference(ref[1]);
      if (tidy) pending.ref = tidy;
      continue;
    }
    if (/^Check the income details sent to us$/i.test(line)) {
      flush();
      continue;
    }
    if (/^Tax code at end of year/i.test(line)) continue;
    if (!pending) name.push(line);
  }
  flush();
  if (!figures.length) return null;
  return extraction({
    documentDate: to,
    figures,
    notes: [`HMRC's record of your taxable pay from each job for ${ty.label}. The page shows no tax taken off; each job's own page, or its P60, has that.`],
  });
}

/** "PAYE Service": one job as HMRC shows it (dates, payroll number, PAYE reference, code). */
function employmentDetails(page: PageText): Extraction | null {
  const all = lines(page.raw);
  const text = all.join('\n');
  const head = /Employment details for\s+([\s\S]+?)\n(?=(?:Start date|End date|Estimated taxable|P45 amount|Tax code|Payroll number)\b)/.exec(text);
  if (!head) return null;
  const employer = head[1]!.replace(/\s+/g, ' ').trim();
  const asOf = printedOn(page.raw) ?? printedOn(page.layout);
  if (!asOf) return null;
  const field = (label: RegExp) => {
    const m = label.exec(text);
    return m ? m[1]!.trim() : undefined;
  };
  const startedOn = field(/^Start date\s+(.+)$/m);
  const endedOn = field(/^End date\s+(.+)$/m);
  const estimated = field(/Estimated taxable\s*\n?\s*income\s*\n?\s*(£[\d,]+(?:\.\d{2})?)/);
  const leaving = field(/^P45 amount\s+(£[\d,]+(?:\.\d{2})?)/m);
  const code = /^Tax code\s+([A-Z0-9]{1,8})(\s+(?:Week\s*1\s*\/\s*Month\s*1|W1\/M1|M1|W1|X))?/m.exec(text);
  const payroll = /^Payroll number\s+([A-Za-z0-9]{1,20})\s*$/m.exec(text);
  const ref = /Employer PAYE\s*\n?\s*reference\s*\n?\s*(\d{3}\s*\/\s*[A-Z0-9]+)/.exec(text);
  const record: ExtractedHmrc = {
    type: 'employment',
    employer,
    asOf,
    taxYear: taxYearOf(asOf).label,
    ...(ref && payeReference(ref[1]) ? { payeReference: payeReference(ref[1])! } : {}),
    ...(payroll ? { payrollNumber: payroll[1]! } : {}),
    ...(startedOn && parseLongDate(startedOn) ? { startedOn: parseLongDate(startedOn)! } : {}),
    ...(endedOn && parseLongDate(endedOn) ? { endedOn: parseLongDate(endedOn)! } : {}),
    ...(estimated && parseMoney(estimated) !== null ? { estimatedPay: parseMoney(estimated)! } : {}),
    ...(leaving && parseMoney(leaving) !== null ? { leavingPay: parseMoney(leaving)! } : {}),
    ...(code ? { code: code[1]!, cumulative: !code[2] } : {}),
  };
  return extraction({ documentDate: asOf, hmrc: [record], notes: [`HMRC's PAYE record of your job at ${employer}, as on ${formatDate(asOf)}.`] });
}

/** "PAYE Service": all activity on your PAYE account (tax codes issued, jobs started and ended). */
function payeActivity(page: PageText): Extraction | null {
  if (!/All activity on your PAYE/i.test(page.layout)) return null;
  const asOf = printedOn(page.layout) ?? printedOn(page.raw);
  if (!asOf) return null;
  const all = lines(page.layout).filter((l) => !/All activity on your PAYE|^account$|PAYE Service - GOV\.UK|^\d{2}\/\d{2}\/\d{4},/.test(l));
  const STARTS = /^(Your updated tax code for|New employment at|Employment ended at|Tax year started|Personal Allowance of)/i;
  const hmrc: ExtractedHmrc[] = [];
  let text: string[] = [];
  let last: ExtractedHmrc | null = null;
  // Entries begin at the first one: anything above it is the page's heading.
  const first = all.findIndex((l) => STARTS.test(l));
  for (const line of first >= 0 ? all.slice(first) : all) {
    const date = parseLongDate(line);
    if (date && text.length) {
      const entry = text.join(' ').replace(/\s+/g, ' ').trim();
      last = activityEntry(entry, date);
      if (last) hmrc.push(last);
      text = [];
      continue;
    }
    if (!text.length && !STARTS.test(line) && last && last.type === 'event') {
      // A line after an entry's date that starts no new entry says more about it.
      last.text = `${last.text} ${line}`.slice(0, 500);
      continue;
    }
    if (!text.length && !STARTS.test(line) && last && last.type === 'tax-code') continue;
    text.push(line);
  }
  if (!hmrc.length) return null;
  const codes = hmrc.filter((r) => r.type === 'tax-code').length;
  return extraction({ documentDate: asOf, hmrc, notes: [`HMRC's PAYE account activity as on ${formatDate(asOf)}: ${codes} tax code${codes === 1 ? '' : 's'} issued, and ${hmrc.length - codes} other event${hmrc.length - codes === 1 ? '' : 's'}.`] });
}

function activityEntry(entry: string, date: ISODate): ExtractedHmrc | null {
  const ty = taxYearOf(date).label;
  const code = /^Your updated tax code for (.+?) is ([A-Z0-9]{1,8})(?:\s*(Week\s*1\s*\/\s*Month\s*1|W1\/M1|M1|W1|X))?\b/i.exec(entry);
  if (code) return { type: 'tax-code', employer: code[1]!.trim(), date, code: code[2]!.toUpperCase(), cumulative: !code[3], taxYear: ty };
  const started = /^New employment at (.+)$/i.exec(entry);
  if (started) return { type: 'event', employer: started[1]!.trim(), date, event: 'started', text: entry };
  const ended = /^Employment ended at (.+)$/i.exec(entry);
  if (ended) return { type: 'event', employer: ended[1]!.trim(), date, event: 'ended', text: entry };
  const allowance = /^Personal Allowance of £([\d,]+(?:\.\d{2})?) added/i.exec(entry);
  if (allowance) return { type: 'event', date, event: 'allowance', text: entry, amount: parseMoney(allowance[1]!)! };
  if (/^Tax year started/i.test(entry)) return { type: 'event', date, event: 'year-started', text: entry };
  return { type: 'event', date, event: 'other', text: entry.slice(0, 500) };
}

/** "Check how much Income Tax you paid": HMRC's working out of a finished year, and how it was settled. */
function taxYouPaid(page: PageText): Extraction | null {
  const text = lines(page.raw).join(' ');
  if (!/Check how much Income Tax you paid/i.test(text)) return null;
  const year = /for (\d{1,2} [A-Za-z]+ (\d{4})) to (\d{1,2} [A-Za-z]+ \d{4})/.exec(text);
  if (!year) return null;
  const ty = makeTaxYear(Number(year[2]));
  const asOf = printedOn(page.raw) ?? printedOn(page.layout);
  if (!asOf) return null;
  const owe = /Tax you owe £([\d,]+(?:\.\d{2})?)/.exec(text);
  const refund = /(?:We owe you|You are owed|Your refund is) £([\d,]+(?:\.\d{2})?)/i.exec(text);
  const calc = /(\d{1,2} [A-Za-z]+ \d{4}) Amount as shown on your tax calculation letter £([\d,]+(?:\.\d{2})?)/i.exec(text);
  const payments = [...text.matchAll(/(\d{1,2} [A-Za-z]+ \d{4}) You paid by ([a-z ]+?) £([\d,]+(?:\.\d{2})?)/gi)].flatMap((m) => {
    const date = parseLongDate(m[1]!);
    return date ? [{ date, amount: parseMoney(m[3]!)!, how: m[2]!.trim() }] : [];
  });
  const outstanding = owe ? parseMoney(owe[1]!)! : refund ? -parseMoney(refund[1]!)! : 0;
  const underpaid = /paid too little|You owe|Why you owed tax/i.test(text) || Boolean(calc);
  const outcome = refund || /paid too much|repayment/i.test(text) ? 'overpaid' : underpaid ? 'underpaid' : 'settled';
  const record: ExtractedHmrc = {
    type: 'settlement',
    taxYear: ty.label,
    asOf,
    outcome,
    ...(calc ? { amount: parseMoney(calc[2]!)!, ...(parseLongDate(calc[1]!) ? { calculatedOn: parseLongDate(calc[1]!)! } : {}) } : {}),
    outstanding,
    payments,
  };
  return extraction({ documentDate: asOf, hmrc: [record], notes: [`HMRC's working out of ${ty.label}: ${outcome === 'underpaid' ? 'tax was still owed' : outcome === 'overpaid' ? 'tax was overpaid' : 'nothing owed either way'}; ${outstanding > 0 ? `${formatMoney(outstanding)} still to pay` : outstanding < 0 ? `${formatMoney(-outstanding)} to be repaid` : 'nothing outstanding'} on ${formatDate(asOf)}.`] });
}

/** "Check your State Pension": your State Pension summary (the forecast). */
function statePensionSummary(page: PageText): Extraction | null {
  const text = lines(page.raw).join(' ');
  if (!/Your State Pension summary/i.test(text)) return null;
  const forecast = /Your forecast is £([\d,]+\.\d{2}) a week,? £([\d,]+\.\d{2}) a month,? £([\d,]+\.\d{2}) a year/i.exec(text);
  if (!forecast) return null;
  const asOf = printedOn(page.raw) ?? printedOn(page.layout);
  if (!asOf) return null;
  const from = /get your State Pension on (\d{1,2} [A-Za-z]+ \d{4})/i.exec(text);
  const recordTo = /based on your National Insurance record up to (\d{1,2} [A-Za-z]+ \d{4})/i.exec(text);
  const assumes = /assumes that you.?ll contribute another (\d+) years?/i.exec(text);
  const years = /You currently have (\d+) years? on your record and you need at least (\d+) years?/i.exec(text);
  const record: ExtractedHmrc = {
    type: 'state-pension-forecast',
    asOf,
    weekly: parseMoney(forecast[1]!)!,
    monthly: parseMoney(forecast[2]!)!,
    annual: parseMoney(forecast[3]!)!,
    ...(from && parseLongDate(from[1]!) ? { payableFrom: parseLongDate(from[1]!)! } : {}),
    ...(recordTo && parseLongDate(recordTo[1]!) ? { recordTo: parseLongDate(recordTo[1]!)! } : {}),
    ...(assumes ? { assumesYears: Number(assumes[1]) } : {}),
    ...(years ? { qualifyingYears: Number(years[1]), yearsNeeded: Number(years[2]) } : {}),
    ...(/is the most you can get/i.test(text) ? { maximum: true } : {}),
  };
  return extraction({ documentDate: asOf, hmrc: [record], notes: [`Your State Pension forecast on ${formatDate(asOf)}: £${forecast[1]} a week (£${forecast[3]} a year)${from ? `, from ${from[1]}` : ''}.`] });
}

/** "Check your State Pension": your National Insurance record, year by year. */
function niRecord(page: PageText): Extraction | null {
  const all = lines(page.raw);
  if (!all.some((l) => /^Your National Insurance$/i.test(l) || /Your National Insurance record/i.test(l))) return null;
  const asOf = printedOn(page.raw) ?? printedOn(page.layout);
  if (!asOf) return null;
  const hmrc: ExtractedHmrc[] = [];
  let current: { start: number; lines: string[] } | null = null;
  const close = () => {
    if (!current) return;
    const text = current.lines.join(' ').replace(/\s+/g, ' ').trim();
    const status = /^Full year/i.test(text) ? 'full' : /^Year is not full/i.test(text) ? 'not-full' : /not available yet/i.test(text) ? 'not-available' : 'other';
    const contributions = [...text.matchAll(/(Paid employment|Self-employment|National Insurance credits|Voluntary contributions?|Class \d[^:]*):\s*£([\d,]+(?:\.\d{2})?)/gi)].map((m) => ({ kind: m[1]!, amount: parseMoney(m[2]!)! }));
    const voluntary = /Pay a voluntary contribution of £([\d,]+(?:\.\d{2})?) by (\d{1,2} [A-Za-z]+ \d{4})/i.exec(text);
    hmrc.push({
      type: 'ni-year',
      asOf,
      taxYear: yearLabel(current.start),
      status,
      contributions,
      ...(voluntary ? { voluntaryCost: parseMoney(voluntary[1]!)!, ...(parseLongDate(voluntary[2]!) ? { payBy: parseLongDate(voluntary[2]!)! } : {}) } : {}),
      text: text.slice(0, 500),
    });
    current = null;
  };
  for (const line of all) {
    const year = /^(\d{4}) to (\d{4})\s*(.*)$/.exec(line);
    if (year && Number(year[2]) === Number(year[1]) + 1) {
      close();
      current = { start: Number(year[1]), lines: year[3] ? [year[3]] : [] };
      continue;
    }
    if (current) {
      if (/^(Print|View payable gaps|Check your State Pension|Show your National Insurance)/i.test(line) || /^\d{2}\/\d{2}\/\d{4},/.test(line)) {
        close();
        continue;
      }
      current.lines.push(line);
    }
  }
  close();
  if (!hmrc.length) return null;
  return extraction({ documentDate: asOf, hmrc, notes: [`Your National Insurance record on ${formatDate(asOf)}: ${hmrc.length} tax year${hmrc.length === 1 ? '' : 's'}.`] });
}

// ─── Forms: P60, P45 and SA302 ───────────────────────────────────────────────────────────────────

/** An amount as these forms print it: "3,286.00", or pounds and pence in boxes of their own ("3,286 00", "3,286 . 00 p"). */
const FORM_AMOUNT = /£?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\s*\.\s*|\s+)(\d{2})(?!\d)\s*(R\b)?/g;
/** The amounts on a piece of a line, in pence; "R" beside one is a refund. */
const formAmounts = (text: string): number[] => [...text.matchAll(FORM_AMOUNT)].map((m) => (Number(m[1]!.replace(/,/g, '')) * 100 + Number(m[2])) * (m[3] ? -1 : 1));
const pounds = (pence: number) => pence / 100;
/** A PAYE tax code, and whether it was worked out week by week or month by month. */
const FORM_CODE = /\b([SC]?(?:K?\d{1,4}[LMNTP]?|BR|D[0-3]|NT|0T))(?:\s*(M1|W1|X|W1\/M1))?(?=\s|$)/;

/** What is under a label, in its column: the first words of the next line with any. */
function underLabel(rows: readonly string[], label: RegExp, skip = /^$/): string | undefined {
  const i = rows.findIndex((l) => label.test(l));
  if (i < 0) return undefined;
  const at = label.exec(rows[i]!)!.index;
  for (const row of rows.slice(i + 1, i + 5)) {
    const cell = [...row.matchAll(/\S+(?: \S+)*/g)].find((m) => Math.abs(m.index - at) <= 3)?.[0];
    if (cell && !skip.test(cell)) return cell;
  }
  return undefined;
}

const plainForm = (text: string) => text.replace(/\f/g, '\n').replace(/[‘’]/g, "'").split('\n').map((l) => l.replace(/\s+$/, ''));
/** The employer named under "…full name and address", never a line of the form's own words. */
const isName = (s: string | undefined): s is string => Boolean(s && /[A-Za-z]{2}/.test(s) && s.length <= 120 && !/[:£]|\b(postcode|address|employer|employee|date|reference)\b/i.test(s));

/** One table letter's line on a P60: what was earned up to each limit, as printed, and what you paid, in pence. */
interface NiLine {
  letter: string;
  lel: string;
  toPt: string;
  toUel: string;
  paid: number;
}

/**
 * A P60's National Insurance table: a line for each table letter, whose last amount is what you paid.
 * Every line of it is read, or there is no answer (null): what was paid under a letter with an empty
 * cell, or a refund ("R"), cannot be checked against anything else on the form, and leaving it out would
 * give less than you paid.
 */
function niLines(rows: readonly string[]): NiLine[] | null {
  // Under the last of its headings, which name the limits, to the next part of the form.
  const from = rows.findLastIndex((l) => /Earnings Limit|Primary Threshold|\((?:LEL|PT|UEL)\)|contributions due/i.test(l)) + 1;
  const length = rows.slice(from).findIndex((l) => /\b(statutory|student loan|postgraduate loan|PAYE reference|employer'?s? (?:full )?name|final tax code)\b/i.test(l));
  const out: NiLine[] = [];
  for (const [i, l] of rows.entries()) {
    const inTable = from > 0 && i >= from && (length < 0 || i < from + length);
    // A letter on its own is a line whose amounts are somewhere else.
    if (!(inTable ? /\d|^\s*[A-Z]\s*$/ : /^\s*[A-Z]\s+£?\s*[\d,]+\s+£?\s*[\d,]+\b/).test(l)) continue;
    const m = /^\s*([A-Z])\s+£?\s*([\d,]+)\s+£?\s*([\d,]+)\s+£?\s*([\d,]+)\s+(£?\s*[\d,]+(?:\s*\.\s*|\s+)\d{2})\s*(?:p\s*)?$/.exec(l);
    const [paid] = m ? formAmounts(m[5]!) : [];
    if (!m || paid === undefined) return null;
    out.push({ letter: m[1]!, lel: m[2]!, toPt: m[3]!, toUel: m[4]!, paid });
  }
  // Contributions printed in a way this does not read are not left out unsaid; nor is a letter twice.
  if ((!out.length && /National Insurance contributions|\bNIC\b/i.test(rows.join('\n'))) || new Set(out.map((n) => n.letter)).size !== out.length) return null;
  return out;
}

const LOAN = /\b(Student|Postgraduate)\s+Loans?(?:\s*\(?PGL\)?)?(?:\s+deductions?)?\b/gi;
/** What starts another part of a P60: an amount on its line is that part's. */
const OTHER_PART = /\b(?:PAYE reference|employer|employee|(?:student|postgraduate) loan|statutory|certificate|final tax code|name|address|works|payroll|National Insurance)\b/i;

const stripLoanWords = (text: string) =>
  text
    .replace(/\bin this (?:employment|job)\b/gi, ' ')
    .replace(/\(?\s*whole\s*£\s*s?\s*only\s*\)?/gi, ' ')
    .replace(/[:.…]+(?=\s|$)/g, ' ')
    .trim();

/**
 * What a P60 says was taken for a Student Loan and a Postgraduate Loan, each in whole pounds beside its label or
 * under it (skipping continuation lines of the form's own words like "in this employment" and "(whole £s only)").
 * Null when either is printed in a way this does not read (a refund, "R", pence, two of one kind, words with a
 * number under it, or figures under two labels on one line), as leaving it out would lose it; an empty box is none.
 */
function loanDeductions(rows: readonly string[]): { label: string; amount: number }[] | null {
  const out: { label: string; amount: number }[] = [];
  const amountIn = (text: string): number | null | undefined => {
    const rest = stripLoanWords(text);
    if (!/\d/.test(rest)) return undefined;
    const m = /^£?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:(?:\.|\s+)00)?$/.exec(rest);
    return m ? Number(m[1]!.replace(/,/g, '')) : null;
  };
  for (const [i, row] of rows.entries()) {
    const labels = [...row.matchAll(LOAN)];
    for (const [k, m] of labels.entries()) {
      const sameLineRaw = row.slice(m.index + m[0].length, labels[k + 1]?.index);
      const sameLineClean = sameLineRaw.replace(/\bin this (?:employment|job)\b/gi, ' ');
      const sameOther = OTHER_PART.exec(sameLineClean);
      let amount = amountIn(sameOther ? sameLineClean.slice(0, sameOther.index) : sameLineClean);
      if (amount === undefined) {
        for (const rawUnder of rows.slice(i + 1)) {
          const trimmed = rawUnder.trim();
          if (!trimmed) continue;
          const cleaned = trimmed.replace(/\bin this (?:employment|job)\b/gi, ' ');
          const other = OTHER_PART.exec(cleaned);
          const chunk = other ? cleaned.slice(0, other.index) : cleaned;
          // Continuation lines of the form's own words ("in this employment", "(whole £s only)", or bare "£") sit above the box.
          if (!other && !stripLoanWords(chunk).replace(/^£\s*$/, '')) continue;
          // Of two labels on one line, whose an amount under them is cannot be told.
          if (labels.length === 1) {
            const parsed = amountIn(chunk);
            if (parsed !== undefined) amount = parsed;
          } else if (/\d/.test(chunk)) {
            amount = null;
          }
          break;
        }
      }
      if (amount === null) return null;
      if (amount !== undefined) out.push({ label: `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1).toLowerCase()} Loan deductions`, amount });
    }
  }
  return new Set(out.map((l) => l.label)).size === out.length ? out : null;
}

/**
 * A P60. "In previous employment(s)" and "In this employment" must come to "Total for year", for pay and
 * for tax. The figures are this employment's: another's are on its own P45 or P60.
 */
export function readP60(page: PageText): Extraction | null {
  const rows = plainForm(page.layout);
  const text = rows.join('\n');
  const year = /\bto 5 April\s*,?\s*(\d{4})\b/i.exec(text);
  if (!/\bP60\b/.test(text) || !KINDS.p60.test(text) || !year) return null;
  const row = (label: RegExp) => {
    const line = rows.find((l) => label.test(l));
    return line === undefined ? undefined : formAmounts(line.slice(label.exec(line)!.index + label.exec(line)![0].length));
  };
  const [before, here, total] = [row(/In previous employment\(?s?\)?/i), row(/In this employment/i), row(/Total for (?:the )?year/i)];
  // An empty first line is no job before this one.
  if (!here || here.length !== 2 || !total || total.length !== 2 || before === undefined || (before.length !== 0 && before.length !== 2)) return null;
  if ([0, 1].some((i) => (before[i] ?? 0) + here[i]! !== total[i]!)) return null;

  const ni = niLines(rows);
  if (!ni) return null;
  const employer = [/employer'?s? (?:full )?name\s*:?\s{1,}(\S+(?: \S+)*)$/i].map((re) => rows.map((l) => re.exec(l)?.[1]).find(isName)).find(Boolean) ?? underLabel(rows, /(?:your )?employer'?s? (?:full )?name(?: and address)?/i, /postcode/i);
  if (!isName(employer)) return null;
  const ref = /(\d{3})\s*\/\s*([A-Z0-9]{1,10})\b/.exec(rows.find((l) => /PAYE reference/i.test(l)) ?? '') ?? /(\d{3})\s*\/\s*([A-Z0-9]{1,10})\b/.exec(underLabel(rows, /(?:employer )?PAYE reference/i) ?? '');
  const code = FORM_CODE.exec(/(?:final )?tax code\s*:?\s*(.*)$/im.exec(rows.find((l) => /final tax code/i.test(l)) ?? '')?.[1] ?? '');
  const loans = loanDeductions(rows);
  if (!loans) return null;
  const taxYear = yearLabel(Number(year[1]) - 1);
  const base = { currency: 'GBP', periodStart: null, periodEnd: null, taxYear, payer: employer, payerReference: ref ? payeReference(`${ref[1]}/${ref[2]}`) ?? null : null, accountLast4: null, taxCode: null, work: null };
  const figures: ExtractedFigure[] = [
    { ...base, kind: 'gross_pay', label: 'Pay in this employment', amount: pounds(here[0]!), taxCode: code ? `${code[1]}${code[2] ? ' M1' : ''}` : null },
    { ...base, kind: 'tax_deducted', label: 'Tax deducted in this employment', amount: pounds(here[1]!) },
    ...(ni.length ? [{ ...base, kind: 'national_insurance' as const, label: 'Employee’s National Insurance contributions', amount: pounds(ni.reduce((s, n) => s + n.paid, 0)) }] : []),
    ...loans.map((l) => ({ ...base, kind: 'student_loan_deducted' as const, label: l.label, amount: l.amount })),
  ];
  return extraction({
    documentType: 'p60',
    institutionName: employer,
    figures,
    printed: [
      ...(before.length ? [{ section: 'Pay and Income Tax', label: 'Pay in previous employment(s)', value: formatMoney(pounds(before[0]!)) }, { section: 'Pay and Income Tax', label: 'Tax deducted in previous employment(s)', value: formatMoney(pounds(before[1]!)) }] : []),
      ...ni.flatMap((n) => [
        { section: 'National Insurance contributions', label: `Table letter ${n.letter}: earnings at the Lower Earnings Limit (LEL)`, value: `£${n.lel}` },
        { section: 'National Insurance contributions', label: `Table letter ${n.letter}: earnings above the LEL, to the Primary Threshold (PT)`, value: `£${n.toPt}` },
        { section: 'National Insurance contributions', label: `Table letter ${n.letter}: earnings above the PT, to the Upper Earnings Limit`, value: `£${n.toUel}` },
      ]),
    ],
    notes: [`Your P60 for ${taxYear} from ${employer}: pay and tax in this and any previous employment come to the year’s total it prints.${before.some((v) => v) ? ' What an employment before it paid is not counted from here: its own P45 or P60 has it.' : ''}`],
  });
}

/** What every part of a P45 prints: the job as it ended, and its totals to that day, in pence. */
interface P45Boxes {
  endedOn: ISODate;
  code: RegExpExecArray;
  payToDate: number;
  taxToDate: number;
  reference: string;
}

/** What follows a label on its line, or on the next lines in its column. */
function afterLabel(rows: readonly string[], label: RegExp, is: RegExp): RegExpExecArray | null {
  for (const [i, line] of rows.entries()) {
    const m = label.exec(line);
    if (!m) continue;
    const beside = is.exec(line.slice(m.index + m[0].length));
    if (beside) return beside;
    for (const row of rows.slice(i + 1, i + 3)) {
      const under = is.exec(row.slice(Math.max(0, m.index - 3)));
      if (under) return under;
    }
  }
  return null;
}

const P45_AMOUNT = /£\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\s*\.\s*|\s+)\d{2}(?!\d)/;
const p45Amount = (rows: readonly string[], label: RegExp) => {
  const m = afterLabel(rows, label, P45_AMOUNT);
  return m ? formAmounts(m[0])[0] : undefined;
};

/** The tax week or month a P45 prints: a number beside its label, or alone under it; undefined when its box is empty. */
function p45Period(rows: readonly string[], label: RegExp): number | undefined {
  const line = rows.find((l) => label.test(l));
  const beside = line && /^\s*(\d{1,2})\b(?![,.]\d)/.exec(line.slice(label.exec(line)!.index + label.exec(line)![0].length))?.[1];
  const under = beside ? undefined : underLabel(rows, label);
  const n = beside ?? (under && /^\d{1,2}$/.test(under) ? under : undefined);
  return n === undefined ? undefined : Number(n);
}

function p45Boxes(page: PageText): P45Boxes | null {
  const rows = plainForm(page.layout);
  if (!/\bP45\b/.test(rows.join('\n'))) return null;
  const left = afterLabel(rows, /(?<!at )leaving date(?: DD MM YYYY)?/i, /(\d{2})[ /.](\d{2})[ /.](\d{4})/);
  const endedOn = left ? makeDate(Number(left[3]), Number(left[2]), Number(left[1])) : null;
  const code = afterLabel(rows, /Tax Code at leaving date/i, FORM_CODE);
  const [payToDate, taxToDate] = [p45Amount(rows, /Total pay to date/i), p45Amount(rows, /Total tax to date/i)];
  const ref = afterLabel(rows, /Employer PAYE reference/i, /(\d{3})\s*\/\s*([A-Z0-9]{1,10})\b/) ?? /^\s*(\d{3})\s*\/\s*([A-Z0-9]{1,10})\b/m.exec(rows.join('\n'));
  if (!endedOn || !code || payToDate === undefined || taxToDate === undefined || !ref || taxToDate > payToDate) return null;
  // The last pay is in the tax month it ended, or one beside it: 1 is 6 April to 5 May. One paid by the
  // week has a week in its place, and it is that week or up to four beside it.
  const month = p45Period(rows, /Month number/i);
  const taxMonth = ((Number(endedOn.slice(5, 7)) + 8 - (Number(endedOn.slice(8)) < 6 ? 1 : 0)) % 12) + 1;
  if (month !== undefined && Math.abs(month - taxMonth) > 1) return null;
  const week = p45Period(rows, /Week number/i);
  const taxWeek = Math.floor(diffDays(taxYearOf(endedOn).start, endedOn) / 7) + 1;
  if (week !== undefined && Math.abs(week - taxWeek) > 4) return null;
  return { endedOn, code, payToDate, taxToDate, reference: payeReference(`${ref[1]}/${ref[2]}`)! };
}

/**
 * A P45: the job as it ended, and its pay and tax. "This employment" is filled in only when it differs
 * from the total to date (a job before it in the same year), and can be no more than that. The copy for
 * you, which names the employer: the parts for a new one do not (`readP45s`).
 */
export function readP45(page: PageText): Extraction | null {
  const rows = plainForm(page.layout);
  const text = rows.join('\n');
  const boxes = /Details of employee leaving work/i.test(text) ? p45Boxes(page) : null;
  const employer = underLabel(rows, /Employer name and address/i);
  if (!boxes || !isName(employer)) return null;
  const { endedOn, code, payToDate, taxToDate, reference } = boxes;
  const [payHere, taxHere] = [p45Amount(rows, /Total pay in this employment/i), p45Amount(rows, /Total tax in this employment/i)];
  // Both of this employment's boxes or neither, and no more than the total.
  if ((payHere === undefined) !== (taxHere === undefined) || (payHere ?? 0) > payToDate || (taxHere ?? 0) > taxToDate) return null;
  const [pay, tax] = [pounds(payHere ?? payToDate), pounds(taxHere ?? taxToDate)];
  const ty = taxYearOf(endedOn);
  const signed = afterLabel(rows, /(?:^|\s)Date(?: DD MM YYYY)?(?=\s)/, /(\d{2})[ /.](\d{2})[ /.](\d{4})/);
  const madeOn = signed ? makeDate(Number(signed[3]), Number(signed[2]), Number(signed[1])) : null;
  const asOf = madeOn && madeOn >= endedOn ? madeOn : endedOn;
  const payroll = afterLabel(rows, /Works number\/Payroll number/i, /(?:^|\s)((?=[A-Za-z]*\d)[A-Za-z0-9]{1,20})\s*$/);
  const monthly = Boolean(code[2]) || /Week 1\/Month 1\s*X\b/i.test(text);
  const base = { currency: 'GBP', periodStart: ty.start, periodEnd: endedOn, taxYear: ty.label, payer: employer, payerReference: reference, accountLast4: null, taxCode: null, work: null };
  return extraction({
    institutionName: employer,
    documentDate: asOf,
    figures: [
      { ...base, kind: 'gross_pay', label: payHere !== undefined ? 'Total pay in this employment' : 'Total pay to date', amount: pay, taxCode: `${code[1]}${monthly ? ' M1' : ''}` },
      { ...base, kind: 'tax_deducted', label: taxHere !== undefined ? 'Total tax in this employment' : 'Total tax to date', amount: tax },
    ],
    hmrc: [{ type: 'employment', employer, payeReference: reference, asOf, taxYear: ty.label, endedOn, leavingPay: pay, code: code[1]!, cumulative: !monthly, ...(payroll ? { payrollNumber: payroll[1]! } : {}) }],
    ...(payHere !== undefined ? { printed: [{ section: 'Last entries', label: 'Total pay to date', value: formatMoney(pounds(payToDate)) }, { section: 'Last entries', label: 'Total tax to date', value: formatMoney(pounds(taxToDate)) }] } : {}),
    notes: [`Your P45 from ${employer}: you left on ${formatDate(endedOn)}, with pay and tax there to that day in ${ty.label}.`],
  });
}

/**
 * An SA302: Self Assessment's working out of a year. Its income less its allowances must come to the
 * income taxed, its bands to the tax charged, and that less the tax already taken to what is due or overpaid.
 */
export function readSa302(page: PageText): Extraction | null {
  const rows = plainForm(page.layout).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const text = rows.join('\n');
  const title = /\b(?:SA302|Tax calculation)\b[^\n]*?\b(20\d{2})\s*(?:-|\/|–|to)\s*(?:20)?(\d{2})\b/i.exec(text);
  if (!title || Number(title[2]) !== (Number(title[1]) + 1) % 100 || !/Total income received/i.test(text)) return null;
  const asOf = rows.slice(0, 12).map((l) => parseLongDate(/(\d{1,2} ?[A-Za-z]+ ?\d{4})$/.exec(l)?.[1] ?? '')).find(Boolean) ?? printedOn(page.raw) ?? printedOn(page.layout);
  if (!asOf || asOf < `${Number(title[1]) + 1}-04-06`) return null;
  const items = rows.flatMap((l, row) => {
    const m = /^(.*?)\s*£\s?(-?[\d,]+\.\d{2})$/.exec(l);
    const value = m ? parseMoney(m[2]!) : null;
    return m && value !== null ? [{ label: m[1]!.trim(), pence: Math.round(value * 100), row }] : [];
  });
  const at = (re: RegExp, from = 0) => items.findIndex((x, i) => i >= from && re.test(x.label));
  const [income, taxed] = [at(/^Total income received$/i), at(/^Total income on which tax is due$/i)];
  if (income < 0 || taxed < income) return null;
  const sum = (list: { pence: number }[]) => list.reduce((s, x) => s + x.pence, 0);
  const less = items.slice(income + 1, taxed).filter((x) => /^(?:minus|less)\b/i.test(x.label));
  // Allowances past the income leave nothing to tax.
  if (Math.max(0, items[income]!.pence - sum(less)) !== items[taxed]!.pence) return null;

  // "Basic rate £37,700.00 at 20%": each band is that much at that rate. HMRC taxes whole pounds, so most
  // come to an exact penny; a rate with a fraction of a percent (8.75% on dividends) can be a penny either
  // way, as it is rounded. The sums below are to the penny.
  const bands = items.slice(taxed + 1).flatMap((x) => {
    const m = /£\s?([\d,]+(?:\.\d{2})?)\s*(?:at|x|@)\s*([\d.]+)\s*%$/i.exec(x.label);
    return m ? [{ ...x, of: Math.round(Number(m[1]!.replace(/,/g, '')) * 100), rate: Number(m[2]) }] : [];
  });
  if (bands.some((b) => Math.abs(Math.round((b.of * b.rate) / 100) - b.pence) > 1) || sum(bands.map((b) => ({ pence: b.of }))) !== items[taxed]!.pence) return null;
  const charged = at(/^(?:Total )?Income Tax charged$/i, taxed + 1);
  const taken = rows.findIndex((l) => /^(?:minus|less) tax (?:already )?(?:deducted|paid)/i.test(l));
  const end = items.length - 1 - [...items].reverse().findIndex((x) => /\b(?:due|overpaid|repayable|repayment due)$/i.test(x.label));
  if (charged < 0 || end >= items.length || end <= charged || sum(bands) !== items[charged]!.pence) return null;
  // What is added to the tax charged (Class 4 and the like), a subtotal of the two, then what was taken
  // already, under a heading of its own; nothing was when there is no such heading.
  const from = taken < 0 ? end : items.findIndex((x, i) => i > charged && x.row >= taken);
  const between = items.slice(charged + 1, from);
  const added = between.filter((x) => /^plus\b/i.test(x.label));
  const owed = items[charged]!.pence + sum(added);
  if (between.some((x) => !/^plus\b/i.test(x.label) && x.pence !== owed)) return null;
  const already = items.slice(from, end).filter((x) => !/^total\b/i.test(x.label));
  const final = items[end]!;
  const over = /overpaid|repay/i.test(final.label);
  if (owed - sum(already) !== (over ? -final.pence : final.pence)) return null;

  const outstanding = pounds(over ? -final.pence : final.pence);
  const taxYear = yearLabel(Number(title[1]));
  return extraction({
    documentDate: asOf,
    hmrc: [{ type: 'settlement', taxYear, asOf, outcome: outstanding > 0 ? 'underpaid' : outstanding < 0 ? 'overpaid' : 'settled', ...(final.pence ? { amount: pounds(final.pence) } : {}), calculatedOn: asOf, outstanding, payments: [] }],
    printed: items.filter((x) => x.label).map((x) => ({ section: `Tax calculation ${taxYear}`, label: x.label, value: formatMoney(pounds(x.pence)) })),
    notes: [`HMRC’s Self Assessment calculation for ${taxYear}: ${formatMoney(pounds(items[income]!.pence))} of income, ${formatMoney(pounds(owed))} of tax, and ${formatMoney(pounds(sum(already)))} of it taken already, so ${outstanding > 0 ? `${formatMoney(outstanding)} to pay` : outstanding < 0 ? `${formatMoney(-outstanding)} overpaid` : 'nothing either way'}, on ${formatDate(asOf)}. It does not show what you have paid since.`],
  });
}

/** Each P60: one from each job, or for each year. The same one printed again is counted once. */
function readP60s(text: PageText): Extraction | null {
  const all = eachForm(text, 'p60', timesOn(/\bTotal for (?:the )?year\b/i), readP60);
  // Two of one job and year must agree in every figure and code, however the employer's name is written.
  const forms = all && withoutCopies(all, (e) => [payerKey(e.institutionName ?? undefined), e.figures[0]!.taxYear].join('|'), (e) => JSON.stringify([e.figures.map((f) => [f.kind, f.label, f.amount, f.taxCode, f.payerReference]), e.printed]));
  // One PAYE scheme under two names in a year is one job renamed, or two: which cannot be told here.
  const schemes = (forms ?? []).flatMap((e) => (e.figures[0]!.payerReference ? [`${e.figures[0]!.payerReference}|${e.figures[0]!.taxYear}`] : []));
  return forms && new Set(schemes).size === schemes.length ? together(forms, all.length) : null;
}

/**
 * Each P45. One is several pages: your copy (Part 1A), and the parts for a new employer (2 and 3), which
 * say the same of the job without naming the employer. Each of those must be of a copy read here.
 */
function readP45s(text: PageText): Extraction | null {
  const all = eachForm(text, 'p45', timesOn(/\bTotal pay to date\b/i), (page) => {
    const boxes = p45Boxes(page);
    const read = readP45(page);
    if (!boxes || (!read && /\bEmployer name and address\b/i.test(page.layout))) return null;
    return { read, says: [boxes.reference, boxes.endedOn, boxes.code[1], boxes.payToDate, boxes.taxToDate].join('|') };
  });
  const yours = all?.filter((p) => p.read) ?? [];
  if (!all || !yours.length || all.some((p) => !yours.some((y) => y.says === p.says))) return null;
  const read = yours.map((p) => p.read!);
  // Two of one employer, left on one day, must agree in everything they say.
  const forms = withoutCopies(read, (e) => [e.figures[0]!.payerReference, e.figures[0]!.periodEnd].join('|'));
  return forms && together(forms, read.length);
}

/** Each SA302: one for each year. */
function readSa302s(text: PageText): Extraction | null {
  const all = eachForm(text, 'sa302', timesOn(/\bTotal income received\b/i), readSa302);
  const forms = all && withoutCopies(all, (e) => e.hmrc.map((h) => ('taxYear' in h ? h.taxYear : '')).join('|'));
  return forms && together(forms, all.length);
}

const FORMS: { name: string; read: (text: PageText) => Extraction | null }[] = [
  { name: 'P60', read: readP60s },
  { name: 'P45', read: readP45s },
  { name: 'SA302', read: readSa302s },
];

/** Read a PDF of P60s, of P45s or of SA302s, or null when it is not one, or any of it cannot be read (./bundle.ts). */
export function readHmrcForm(text: PageText): { name: string; extraction: Extraction } | null {
  for (const { name, read } of FORMS) {
    const e = read(text);
    if (e) return { name, extraction: e };
  }
  return null;
}

const READERS = [taxableIncomeFromEmployer, yearTaxableIncome, employmentDetails, payeActivity, taxYouPaid, statePensionSummary, niRecord];

/** Read a gov.uk page from HMRC's services, or null when it is not one this knows. */
export function readGovUkPage(page: PageText): Extraction | null {
  const text = `${page.raw}\n${page.layout}`;
  if (!/GOV\.UK|tax\.service\.gov\.uk|account\.hmrc\.gov\.uk|HM Revenue & Customs/i.test(text)) return null;
  // Not one with a form printed beside it, which would be left out unsaid.
  if (KINDS.p60.test(text) || KINDS.p45.test(text) || KINDS.sa302.test(text) || KINDS.payslip.test(text)) return null;
  for (const read of READERS) {
    const e = read(page);
    if (e) return e;
  }
  return null;
}
