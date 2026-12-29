// A company's books (companies.json, `books`): its periods and what it must file and pay by when,
// worked out from its dates and the UK rules (shared/uk.ts, "Companies"), and checked against what it
// has filed. Pure: no store, no clock (today is passed in). docs/FORMULAS.md §22, "Company books".
//
// Company deadlines are the company's, never yours: they are served from the company's own routes
// (routes/company-books.ts) and never join a personal figure or route (DECISIONS 2026-11-26).

import type { Alert } from './api';
import { addDays, addYears, diffDays, formatDate, formatSpan, type ISODate } from './dates';
import { DEADLINE_LEAD_DAYS, DEADLINE_WARN_DAYS } from './deadlines';
import { FIXED_ASSET_CLASS_META } from './ledger';
import { addMoney, formatMoney, fromMinor, plainDecimal, toMinor } from './money';
import type { Company, CompanyBooks, CompanyBooksSetup, CompanyDividend, CompanyDividendInput, CompanyFiling, CompanyFilingKind, Journal, VatCorrection, VatDisclosure, VatScheme, VatSchemeChange } from './schema';
import {
  ACCOUNTING_PERIOD_RULES,
  accountsFilingDeadline,
  confirmationStatementDue,
  ct600Due,
  CT_PERIOD_RULES,
  ctPaymentDue,
  defaultAccountingReferenceDate,
  firstAccountingPeriodEnd,
  lastDayOfMonths,
  longerThanMonths,
  monthsAfter,
  nextAccountingPeriodEnd,
  ruleOn,
  VAT_FLAT_RATE_RULES,
  vatPeriodEnd,
  vatReturnDue,
  type VatStagger,
} from './uk';

/** A period worked out here, or one you (or HMRC's notice) set. */
export interface BooksPeriod {
  start: ISODate;
  end: ISODate;
  source: 'worked-out' | 'yours';
}

/** A Corporation Tax accounting period, with the period of account its last day falls in (FA 1998 Sch 18 para 14(2)). */
export interface CtPeriod extends BooksPeriod {
  periodOfAccount: { start: ISODate; end: ISODate };
}

/** A VAT period, by the stagger in force when it began, and the return filed for it. */
export interface VatPeriod {
  start: ISODate;
  end: ISODate;
  stagger: VatStagger;
  filing?: CompanyFiling;
}

export type DeadlineStatus = 'done' | 'upcoming' | 'due-soon' | 'overdue';

/** One thing a company must file or pay, by when, and whether a filing recorded here does it. */
export interface CompanyDeadline {
  /** `kind:period end`: one per kind and period (an unmatched filing's is `kind:period end:filing id`). */
  id: string;
  kind: CompanyFilingKind;
  period: { start?: ISODate; end: ISODate };
  due: ISODate;
  /** done: a filing recorded here does it; overdue: past its day; due-soon: within 60 days (`DEADLINE_LEAD_DAYS`), after the period ends (not confirmation statements); upcoming: later. */
  status: DeadlineStatus;
  /** Days from today to the due day (negative: since). */
  days: number;
  title: string;
  /** Who it goes to. */
  to: 'Companies House' | 'HMRC';
  /** The rule its day comes from, in short. */
  rule: string;
  filing?: CompanyFiling;
  /** Filed (or paid) after its due day. */
  filedLate?: boolean;
  /** A filing that matches no period worked out here: listed so nothing you recorded is hidden. */
  unmatched?: true;
  /** Corporation Tax done because there is nothing to pay: a £0 payment recorded, or its CT600 saying so. */
  nothingToPay?: true;
}

/** Periods are listed this far: up to the one containing the day given. A guard against a loop on a hand-edited record. */
const MAX_PERIODS = 600;

const byStart = <T extends { start: ISODate }>(list: readonly T[]): T[] => [...list].sort((a, b) => a.start.localeCompare(b.start));

/**
 * Accounting reference periods (CA 2006 ss391–392) from incorporation up to the one containing `until`:
 * the first to the reference date (yours, or the default), then 12 months at a time; a period you set
 * (one shortened or extended) is used as it is, the one before it ending the day before it starts, and
 * the next ones following on from its end (its end is the new reference date).
 */
export function accountingPeriodsOf(books: Pick<CompanyBooksSetup, 'incorporatedOn' | 'accountingReferenceDate' | 'periods'>, until: ISODate): BooksPeriod[] {
  const yours = byStart(books.periods);
  const ard = books.accountingReferenceDate ?? defaultAccountingReferenceDate(books.incorporatedOn);
  const out: BooksPeriod[] = [];
  let cursor = books.incorporatedOn;
  let prevEnd: ISODate | undefined;
  while (cursor <= until && out.length < MAX_PERIODS) {
    const own = yours.find((p) => p.start <= cursor && p.end >= cursor);
    let end: ISODate;
    if (own) end = own.end;
    else {
      end = prevEnd ? nextAccountingPeriodEnd(prevEnd) : firstAccountingPeriodEnd(books.incorporatedOn, ard);
      const next = yours.find((p) => p.start > cursor);
      if (next && next.start <= end) end = addDays(next.start, -1);
    }
    out.push({ start: cursor, end, source: own ? 'yours' : 'worked-out' });
    prevEnd = end;
    cursor = addDays(end, 1);
  }
  return out;
}

/**
 * When the company came within the charge to Corporation Tax (CTA 2009 s9: carrying on business or a
 * source of income, such as interest; not only trade), as far as the books say: the day given; none
 * when it is dormant for Corporation Tax (null); from incorporation when not given, an assumption the
 * company's page labels (`withinChargeAssumed`).
 */
export function withinChargeFrom(books: Pick<CompanyBooksSetup, 'incorporatedOn' | 'withinChargeFrom'>): ISODate | undefined {
  return books.withinChargeFrom === null ? undefined : (books.withinChargeFrom ?? books.incorporatedOn);
}

/** Whether the day it came within the charge is the assumed one (incorporation), not one the books give. */
export function withinChargeAssumed(books: Pick<CompanyBooksSetup, 'withinChargeFrom'>): boolean {
  return books.withinChargeFrom === undefined;
}

/**
 * Corporation Tax accounting periods (CTA 2009 ss9–10) up to the one containing `until`: from the day
 * the company came within the charge (`withinChargeFrom`), each ending on the first of 12 months from
 * its beginning, the end of its period of account, and the day before it started to trade (s10(1)(d));
 * periods you set (HMRC's notice) are used as they are, the one before ending the day before. Dormant
 * for Corporation Tax (null): only the periods you set.
 */
export function ctPeriodsOf(books: Pick<CompanyBooksSetup, 'incorporatedOn' | 'accountingReferenceDate' | 'periods' | 'tradeStartedOn' | 'withinChargeFrom' | 'ctPeriods'>, until: ISODate): CtPeriod[] {
  const yours = byStart(books.ctPeriods);
  const start = withinChargeFrom(books);
  const trade = books.tradeStartedOn ?? undefined;
  const first = [start, yours[0]?.start].filter((d): d is ISODate => Boolean(d)).sort()[0];
  if (!first) return [];
  // Periods of account far enough on for the last CT period's own (one you set can end later).
  const lastYours = yours.at(-1)?.end;
  const poas = accountingPeriodsOf(books, lastYours && lastYours > until ? lastYours : until);
  const poaOf = (d: ISODate) => poas.find((p) => p.start <= d && p.end >= d);
  const out: CtPeriod[] = [];
  let cursor = first;
  while (cursor <= until && out.length < MAX_PERIODS) {
    const own = yours.find((p) => p.start <= cursor && p.end >= cursor);
    let end: ISODate;
    if (own) end = own.end;
    else {
      // Not within the charge here: on to the next period you set, or to the day it came within it.
      if (!start || cursor < start) {
        const next = [yours.find((p) => p.start > cursor)?.start, start && start > cursor ? start : undefined].filter((d): d is ISODate => Boolean(d)).sort()[0];
        if (!next) break;
        cursor = next;
        continue;
      }
      const poa = poaOf(cursor);
      if (!poa) break;
      end = lastDayOfMonths(cursor, CT_PERIOD_RULES.maxMonths);
      if (poa.end < end) end = poa.end;
      // Starting to trade ends a period (s10(1)(d)): the next begins on the day it started.
      if (trade && trade > cursor && trade <= end) end = addDays(trade, -1);
      const next = yours.find((p) => p.start > cursor);
      if (next && next.start <= end) end = addDays(next.start, -1);
    }
    const poa = poaOf(end);
    out.push({ start: cursor, end, source: own ? 'yours' : 'worked-out', periodOfAccount: poa ? { start: poa.start, end: poa.end } : { start: cursor, end } });
    cursor = addDays(end, 1);
  }
  return out;
}

/** The stagger in force on a day: the latest schedule entry from then or before (the first before any). */
function staggerOn(schedule: NonNullable<CompanyBooksSetup['vat']>['schedule'], d: ISODate): VatStagger {
  let s = schedule[0]!.stagger;
  for (const e of [...schedule].sort((a, b) => a.from.localeCompare(b.from))) if (e.from <= d) s = e.stagger;
  return s;
}

/**
 * VAT periods (VAT Regulations 1995 reg 25(1)) from registration up to the one containing `until` (or
 * its last registered day): the first from the registration day to `firstPeriodEnd` or its stagger's
 * period end; then by the stagger in force, the annual year running 12 months from its schedule entry;
 * a schedule change starts a period on its day. A filed return's own period wins: one that starts on a
 * period's first day, or (with no start) ends within the period, sets where it ends.
 */
export function vatPeriodsOf(books: Pick<CompanyBooksSetup, 'vat'> & { filings?: readonly CompanyFiling[] }, until: ISODate): VatPeriod[] {
  const vat = books.vat;
  if (!vat?.schedule.length) return [];
  const schedule = [...vat.schedule].sort((a, b) => a.from.localeCompare(b.from));
  const filed = sortFilings((books.filings ?? []).filter((f) => f.kind === 'vat'));
  const used = new Set<string>();
  const lastDay = vatLastDay(vat);
  const last = lastDay && lastDay < until ? lastDay : until;
  const out: VatPeriod[] = [];
  let cursor = vat.registeredFrom;
  while (cursor <= last && out.length < MAX_PERIODS) {
    const stagger = staggerOn(schedule, cursor);
    let end: ISODate;
    if (cursor === vat.registeredFrom && vat.firstPeriodEnd && vat.firstPeriodEnd >= cursor) end = vat.firstPeriodEnd;
    else if (stagger === 'annual') {
      // 12-month years from the day annual accounting began.
      let yearStart = [...schedule].reverse().find((e) => e.from <= cursor)?.from ?? vat.registeredFrom;
      end = lastDayOfMonths(yearStart, 12);
      while (end < cursor) {
        yearStart = addDays(end, 1);
        end = lastDayOfMonths(yearStart, 12);
      }
    } else end = vatPeriodEnd(stagger, cursor);
    const change = schedule.find((e) => e.from > cursor);
    if (change && change.from <= end) end = addDays(change.from, -1);
    if (lastDay && lastDay < end) end = lastDay;
    // A final return may be recorded to the day the cancellation took effect.
    const latest = lastDay && end === lastDay ? vat.deregisteredOn! : end;
    const filing = filed.find((f) => !used.has(f.id) && (f.periodStart ? f.periodStart === cursor && f.periodEnd >= cursor : f.periodEnd >= cursor && f.periodEnd <= latest));
    if (filing) {
      used.add(filing.id);
      end = filing.periodEnd;
    }
    out.push({ start: cursor, end, stagger, ...(filing ? { filing } : {}) });
    cursor = addDays(end, 1);
  }
  return out;
}

// ─── The scheme a company accounts for VAT by (FORMULAS.md §22, "VAT returns") ──────────────────────

/** What each scheme is called. */
export const VAT_SCHEME_LABELS: Record<VatScheme, string> = {
  cash: 'Cash accounting: VAT when paid (VAT Notice 731)',
  standard: 'Standard accounting: VAT at the tax point (VAT Notice 700)',
  'flat-rate': 'Flat Rate Scheme: a percentage of turnover (VAT Notice 733)',
};

/** A trade sector of the Flat Rate Scheme, with its percentages by the day they apply from. */
export interface FlatRateSector {
  id: string;
  label: string;
  rates: readonly { from: ISODate; percent: number }[];
}
const sector = (id: string, label: string, percent: number, later: readonly { from: ISODate; percent: number }[] = []): FlatRateSector => ({ id, label, rates: [{ from: '2017-04-01', percent }, ...later] });
/** The three sectors cut while hospitality had a temporary VAT rate (15 July 2020 to 31 March 2022). */
const hospitality = (id: string, label: string, percent: number, first: number, second: number) =>
  sector(id, label, percent, [
    { from: '2020-07-15', percent: first },
    { from: '2021-10-01', percent: second },
    { from: '2022-04-01', percent },
  ]);
/**
 * The Flat Rate Scheme's sectors and percentages (VAT Notice 733 para 4.3, which gives them on GOV.UK's
 * "VAT Flat Rate Scheme: work out your flat rate"; as published when checked in December 2026), dated
 * from 1 April 2017, the day of the scheme's rules here (`VAT_FLAT_RATE_RULES`); earlier ones are not
 * covered. A new rate is a row on its sector.
 */
export const VAT_FLAT_RATE_SECTORS: readonly FlatRateSector[] = [
  sector('accountancy', 'Accountancy or book-keeping', 14.5),
  sector('advertising', 'Advertising', 11),
  sector('agricultural-services', 'Agricultural services', 11),
  sector('other-activity', 'Any other activity not listed elsewhere', 12),
  sector('architecture-engineering', 'Architect, civil and structural engineer or surveyor', 14.5),
  sector('animal-care', 'Boarding or care of animals', 12),
  sector('business-services', 'Business services not listed elsewhere', 12),
  hospitality('catering', 'Catering services including restaurants and takeaways', 12.5, 4.5, 8.5),
  sector('it-consultancy', 'Computer and IT consultancy or data processing', 14.5),
  sector('computer-repair', 'Computer repair services', 10.5),
  sector('entertainment-journalism', 'Entertainment or journalism', 12.5),
  sector('estate-agency', 'Estate agency or property management services', 12),
  sector('farming', 'Farming or agriculture not listed elsewhere', 6.5),
  sector('film-video', 'Film, radio, television or video production', 13),
  sector('financial-services', 'Financial services', 13.5),
  sector('forestry-fishing', 'Forestry or fishing', 10.5),
  sector('building', 'General building or construction services', 9.5),
  sector('hairdressing', 'Hairdressing or other beauty treatment services', 13),
  sector('hiring', 'Hiring or renting goods', 9.5),
  hospitality('hotel', 'Hotel or accommodation', 10.5, 0, 5.5),
  sector('investigation-security', 'Investigation or security', 12),
  sector('building-labour-only', 'Labour-only building or construction services', 14.5),
  sector('laundry', 'Laundry or dry-cleaning services', 12),
  sector('legal', 'Lawyer or legal services', 14.5),
  sector('library-museum', 'Library, archive, museum or other cultural activity', 9.5),
  sector('management-consultancy', 'Management consultancy', 14),
  sector('manufacturing-metal', 'Manufacturing fabricated metal products', 10.5),
  sector('manufacturing-food', 'Manufacturing food', 9),
  sector('manufacturing-other', 'Manufacturing not listed elsewhere', 9.5),
  sector('manufacturing-textiles', 'Manufacturing yarn, textiles or clothing', 9),
  sector('membership', 'Membership organisation', 8),
  sector('mining', 'Mining or quarrying', 10),
  sector('packaging', 'Packaging', 9),
  sector('photography', 'Photography', 11),
  sector('post-office', 'Post offices', 5),
  sector('printing', 'Printing', 8.5),
  sector('publishing', 'Publishing', 11),
  hospitality('pub', 'Pubs', 6.5, 1, 4),
  sector('real-estate', 'Real estate activity not listed elsewhere', 14),
  sector('repair-goods', 'Repairing personal or household goods', 10),
  sector('repair-vehicles', 'Repairing vehicles', 8.5),
  sector('retail-food', 'Retailing food, confectionery, tobacco, newspapers or children’s clothing', 4),
  sector('retail-pharmacy', 'Retailing pharmaceuticals, medical goods, cosmetics or toiletries', 8),
  sector('retail-other', 'Retailing not listed elsewhere', 7.5),
  sector('retail-vehicles', 'Retailing vehicles or fuel', 6.5),
  sector('secretarial', 'Secretarial services', 13),
  sector('social-work', 'Social work', 11),
  sector('sport', 'Sport or recreation', 8.5),
  sector('transport', 'Transport or storage, including couriers, freight, removals and taxis', 10),
  sector('travel-agency', 'Travel agency', 10.5),
  sector('veterinary', 'Veterinary medicine', 11),
  sector('wholesale-agricultural', 'Wholesaling agricultural products', 8),
  sector('wholesale-food', 'Wholesaling food', 7.5),
  sector('wholesale-other', 'Wholesaling not listed elsewhere', 8.5),
];
export const flatRateSector = (id: string | undefined): FlatRateSector | undefined => VAT_FLAT_RATE_SECTORS.find((s) => s.id === id);

type VatSetup = NonNullable<CompanyBooksSetup['vat']>;
const schemeRows = (vat: Pick<VatSetup, 'registeredFrom' | 'scheme' | 'schemeHistory'>): VatSchemeChange[] => [
  { effectiveFrom: vat.registeredFrom, scheme: vat.scheme },
  ...[...(vat.schemeHistory ?? [])].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom)),
];
/** The scheme in force on a day: the latest change from then or before, else the one from registration. */
export function vatSchemeOn(vat: Pick<VatSetup, 'registeredFrom' | 'scheme' | 'schemeHistory'>, date: ISODate): VatSchemeChange {
  const rows = schemeRows(vat);
  let on = rows[0]!;
  for (const r of rows) if (r.effectiveFrom <= date) on = r;
  return on;
}
/** Whether a scheme counts VAT when paid (cash accounting, the Flat Rate Scheme's cash based turnover) or at the tax point. */
export const vatBasis = (s: Pick<VatSchemeChange, 'scheme' | 'turnoverMethod'>): 'payment' | 'tax-point' => (s.scheme === 'cash' || (s.scheme === 'flat-rate' && s.turnoverMethod !== 'basic') ? 'payment' : 'tax-point');

/** The day a supply counts as made, its tax point: the day it was invoiced, or paid if that came first (VATA 1994 s6(4)). */
export const suppliedOn = (paid: ISODate, invoiced: ISODate | undefined): ISODate => (invoiced && invoiced < paid ? invoiced : paid);
/** The last day a deregistered company is registered for VAT: the day before `deregisteredOn`, from which its registration is cancelled (HMRC VATDREG14000). */
export const vatLastDay = (vat: Pick<VatSetup, 'deregisteredOn'>): ISODate | undefined => (vat.deregisteredOn ? addDays(vat.deregisteredOn, -1) : undefined);
/** Whether a company is registered for VAT on a day: from the day it registers, and before the day its registration is cancelled from. */
export const vatRegisteredOn = (vat: Pick<VatSetup, 'registeredFrom' | 'deregisteredOn'>, date: ISODate): boolean => date >= vat.registeredFrom && !(vat.deregisteredOn && date >= vat.deregisteredOn);

/**
 * Where a supply's VAT belongs, by the schemes in force (FORMULAS.md §22, "VAT returns"): the day it is
 * counted on, and the scheme it is worked out by. `invoiced` is the day it was invoiced (else its
 * payment's), `paid` its payment's. Its tax point is the earlier: a payment received before the invoice is
 * itself the tax point, as far as it goes (VATA 1994 s6(4)), a deposit say. So it counts:
 *
 * - at its tax point when the scheme then counts by tax points (standard accounting, or flat rate
 *   turnover by the basic method), so its later payment is not counted again (Notice 731 para 3.1);
 * - else on payment; but not paid when the company moved to counting by tax points, on the last day
 *   before the move, when everything outstanding is accounted for (Notice 731 para 6.4; 733 para 9.6);
 * - and not paid when the company deregistered, on its last registered day: the final return takes
 *   everything supplied by then (VAT Regulations 1995 reg 63(1); Notice 731 para 6.12).
 *
 * One supplied before registration is on its tax point, in no return, whenever it is paid: VAT on a
 * purchase then is claimed under reg 111 or not at all.
 *
 * Made under the Flat Rate Scheme and paid under cash accounting, it keeps the flat rate (733 para 9.6);
 * made under cash accounting and paid under the Flat Rate Scheme, it takes the flat rate (para 9.3).
 */
export function vatCountedOn(vat: Pick<VatSetup, 'registeredFrom' | 'deregisteredOn' | 'scheme' | 'schemeHistory'>, invoiced: ISODate, paid: ISODate): { day: ISODate; scheme: VatSchemeChange; outstanding?: true } {
  const taxPoint = suppliedOn(paid, invoiced);
  const made = vatSchemeOn(vat, taxPoint);
  if (vatBasis(made) === 'tax-point' || taxPoint < vat.registeredFrom) return { day: taxPoint, scheme: made };
  const left = schemeRows(vat).find((r) => r.effectiveFrom > taxPoint && r.effectiveFrom <= paid && vatBasis(r) === 'tax-point');
  if (left) {
    const day = addDays(left.effectiveFrom, -1);
    return { day, scheme: vatSchemeOn(vat, day), outstanding: true };
  }
  // The last day it can be counted on: its payment's, or the company's last registered day.
  const lastDay = vatLastDay(vat);
  const final = lastDay && taxPoint <= lastDay && paid > lastDay ? lastDay : undefined;
  const then = vatSchemeOn(vat, final ?? paid);
  return { day: final ?? paid, scheme: made.scheme === 'flat-rate' && then.scheme === 'cash' ? made : then, ...(final ? { outstanding: true as const } : {}) };
}

/** The days a company joined the Flat Rate Scheme, with the scheme it left (none: from registration). */
export function flatRateJoins(vat: Pick<VatSetup, 'registeredFrom' | 'scheme' | 'schemeHistory'>): { on: ISODate; from?: VatScheme }[] {
  const rows = schemeRows(vat);
  // A row from the day of registration says more of the first one: it is no change.
  const steps = rows.filter((r, i) => rows[i + 1]?.effectiveFrom !== r.effectiveFrom);
  return steps.flatMap((r, i) => (r.scheme === 'flat-rate' && steps[i - 1]?.scheme !== 'flat-rate' ? [{ on: r.effectiveFrom, ...(steps[i - 1] ? { from: steps[i - 1]!.scheme } : {}) }] : []));
}

/** The Flat Rate Scheme's percentage on a day, in hundredths of a per cent (14.5% is 1450), with how it is made up. */
export interface FlatRate {
  hundredths: number;
  /** Before the first-year reduction. */
  base: number;
  discount: number;
  from: 'percent' | 'limited-cost' | 'sector';
  sector?: FlatRateSector;
}
/**
 * The percentage a flat rate scheme row charges on `date`: the one given, else 16.5% for a limited cost
 * business, else its sector's then; less 1 percentage point, where taken, until the day before the
 * first anniversary of registering for VAT (Notice 733 paras 4.3, 4.4 and 4.7). Undefined with no rate.
 */
export function flatRateOn(row: VatSchemeChange, registeredFrom: ISODate, date: ISODate): FlatRate | undefined {
  const rules = ruleOn(VAT_FLAT_RATE_RULES, date);
  const s = flatRateSector(row.flatRateSector);
  const percent = row.flatRatePercent ?? (row.limitedCostTrader ? rules.limitedCostPercent : s && ruleOn(s.rates, date).percent);
  if (percent === undefined) return undefined;
  const base = Math.round(percent * 100);
  const discount = row.firstYearDiscount && date < addYears(registeredFrom, 1) ? Math.min(base, Math.round(rules.firstYearPoints * 100)) : 0;
  return { hundredths: base - discount, base, discount, from: row.flatRatePercent !== undefined ? 'percent' : row.limitedCostTrader ? 'limited-cost' : 'sector', ...(s ? { sector: s } : {}) };
}

/** What is wrong with a company's VAT schemes, in words. */
function vatSchemeProblems(books: Pick<CompanyBooksSetup, 'vat'> & { filings?: readonly CompanyFiling[] }): string[] {
  const vat = books.vat!;
  const out: string[] = [];
  const history = vat.schemeHistory ?? [];
  const day = (d: ISODate) => formatDate(d);
  if (history.some((r, i) => i > 0 && r.effectiveFrom <= history[i - 1]!.effectiveFrom)) out.push('The VAT scheme’s changes must be in order of date, one a day.');
  for (const [i, r] of history.entries()) {
    const what = `The VAT scheme from ${day(r.effectiveFrom)}`;
    if (r.effectiveFrom < vat.registeredFrom) out.push(`${what} starts before registration (${day(vat.registeredFrom)}).`);
    if (vat.deregisteredOn && r.effectiveFrom >= vat.deregisteredOn) out.push(`${what} starts after the last day of registration.`);
    if (r.scheme === 'flat-rate') {
      if (r.flatRateSector && !flatRateSector(r.flatRateSector)) out.push(`${what}: there is no flat rate sector "${r.flatRateSector}" (VAT Notice 733 para 4.3).`);
      else if (!flatRateOn(r, vat.registeredFrom, r.effectiveFrom)) out.push(`${what}: give its flat rate sector, its percentage, or that it is a limited cost business (VAT Notice 733 section 4).`);
      if (r.limitedCostTrader && r.flatRatePercent !== undefined && r.flatRatePercent !== ruleOn(VAT_FLAT_RATE_RULES, r.effectiveFrom).limitedCostPercent) out.push(`${what}: a limited cost business pays ${ruleOn(VAT_FLAT_RATE_RULES, r.effectiveFrom).limitedCostPercent}% whatever its sector (VAT Notice 733 para 4.4), not ${r.flatRatePercent}%.`);
    } else if (r.flatRateSector || r.flatRatePercent !== undefined || r.limitedCostTrader !== undefined || r.firstYearDiscount !== undefined || r.turnoverMethod) out.push(`${what} is not the Flat Rate Scheme: a sector, percentage or turnover method is only for that.`);
    // Cash accounting starts and stops with a VAT period (Notice 731 paras 3.1 and 6.1); the Flat Rate Scheme may be left within one (733 para 12.1).
    const before = i > 0 ? history[i - 1]!.scheme : vat.scheme;
    if (r.effectiveFrom > vat.registeredFrom && before !== r.scheme && before !== 'flat-rate' && r.scheme !== 'flat-rate' && vatPeriodsOf(books, r.effectiveFrom).at(-1)?.start !== r.effectiveFrom) out.push(`${what} does not start on a VAT period’s first day: cash accounting is joined and left between periods (VAT Notice 731 paras 3.1 and 6.1).`);
  }
  if (vat.scheme === 'flat-rate' && !history.some((r) => r.effectiveFrom <= vat.registeredFrom && r.scheme === 'flat-rate')) out.push('The Flat Rate Scheme from registration needs its sector or percentage: give it in the scheme history, from the day of registration.');
  return out;
}

// ─── Prior-period adjustments (FORMULAS.md §22, "Prior-period adjustments") ──────────────────────────

/**
 * Why a journal's `priorPeriodAdjustment` does not fit the company's accounting periods, in words, or
 * undefined: the period it corrects is one of them, over before the journal's own period begins; it is
 * not an opening balance; and no line spreads over days or brings in a fixed asset (the register works
 * those out from the journal's own day, so they would not restate the earlier period).
 */
export function priorPeriodProblem(books: Pick<CompanyBooksSetup, 'incorporatedOn' | 'accountingReferenceDate' | 'periods'>, j: Pick<Journal, 'date' | 'lines' | 'opening' | 'priorPeriodAdjustment'>): string | undefined {
  const ppa = j.priorPeriodAdjustment;
  if (!ppa) return undefined;
  if (j.opening) return 'An opening balance is not a prior-period adjustment: it is one or the other.';
  const periods = accountingPeriodsOf(books, j.date);
  const target = periods.find((p) => p.end === ppa.forPeriodId);
  const own = periods.at(-1);
  if (!own || own.end < j.date) return 'A prior-period adjustment is dated after incorporation, in the period the error was found.';
  if (!target || target.end >= own.start) return `It corrects the period to ${formatDate(ppa.forPeriodId)}, which is not an accounting period over before ${formatDate(own.start)}: an error in the period of its own day is corrected with an ordinary journal.`;
  if (j.lines.some((l) => l.covers)) return 'A line of a prior-period adjustment covers no period: it restates the period it names, whole.';
  if (j.lines.some((l) => l.asset || l.reduces)) return 'A fixed asset is not brought in or reduced by a prior-period adjustment: its depreciation is worked out from the day it is posted, so the earlier period would not be restated.';
  return undefined;
}

// ─── Dividends declared (FORMULAS.md §22, "Dividends") ───────────────────────────────────────────────

/** Whether a holder's amount is their shares at the rate, each to the penny: a rate that does not divide evenly may be a penny out for each holder. */
export const atRate = (shares: number, ratePerShare: number, amountMinor: number): boolean => Math.abs(shares * ratePerShare * 100 - amountMinor) <= 1 + 1e-6;

/** Why a dividend does not add up, in words (empty: it does). Whether the company may pay it is another matter (analytics/director-pack.ts). */
export function dividendProblems(d: CompanyDividendInput, books: Pick<CompanyBooksSetup, 'incorporatedOn'>): string[] {
  const out: string[] = [];
  if (d.declaredOn < books.incorporatedOn) out.push(`It is declared on ${formatDate(d.declaredOn)}, before the company was incorporated.`);
  if (d.paidOn && d.paidOn < d.declaredOn) out.push(`It is paid (${formatDate(d.paidOn)}) before it is declared (${formatDate(d.declaredOn)}).`);
  const paid = d.shareholders.reduce((s, h) => s + toMinor(h.amount), 0);
  if (paid !== toMinor(d.totalAmount)) out.push(`The shareholders’ dividends add up to ${formatMoney(fromMinor(paid))}, not ${formatMoney(d.totalAmount)}.`);
  const shares = d.shareholders.reduce((s, h) => s + h.shares, 0);
  if (Math.abs(shares - d.sharesHeld) > 1e-6) out.push(`The shareholders hold ${shares.toLocaleString('en-GB')} shares between them, not ${d.sharesHeld.toLocaleString('en-GB')}.`);
  for (const h of d.shareholders) if (!atRate(h.shares, d.ratePerShare, toMinor(h.amount))) out.push(`${h.shares.toLocaleString('en-GB')} shares at £${plainDecimal(d.ratePerShare)} each are ${formatMoney(fromMinor(Math.round(h.shares * d.ratePerShare * 100)))}, not ${formatMoney(h.amount)}: every share of a class carries the same dividend.`);
  return out;
}

/** Rows and journals more than one dividend says paid it, in words: a payment is of one dividend. */
function sharedPaymentProblems(dividends: readonly Pick<CompanyDividend, 'declaredOn' | 'transactionIds' | 'journalIds'>[]): string[] {
  const by = new Map<string, string[]>();
  for (const d of dividends) for (const id of new Set([...(d.transactionIds ?? []), ...(d.journalIds ?? [])])) by.set(id, [...(by.get(id) ?? []), d.declaredOn]);
  return [...by].filter(([, days]) => days.length > 1).map(([id, days]) => `${id} is named as paying ${days.length} dividends (declared on ${days.sort().map((x) => formatDate(x)).join(' and ')}): a payment is of one dividend, so name it on one.`);
}

/** Filings in a fixed order (by period end, start, id): what matches does not depend on the order they were recorded in. */
function sortFilings<T extends CompanyFiling>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd) || (a.periodStart ?? '').localeCompare(b.periodStart ?? '') || a.id.localeCompare(b.id));
}

/** The first review period's end and the made-up dates after it (CA 2006 s853A(5)–(6)). */
function nextReviewEnd(start: ISODate): ISODate {
  return lastDayOfMonths(start, 12);
}

const KIND_ORDER: Record<CompanyFilingKind, number> = { accounts: 0, confirmation: 1, ct600: 2, 'ct-payment': 3, vat: 4 };

/**
 * The status of a deadline on `today`. When `after` is given (the end of a period that cannot be
 * filed before it closes), it is not due soon until after that day.
 */
export function deadlineStatus(due: ISODate, today: ISODate, done: boolean, after?: ISODate): DeadlineStatus {
  if (done) return 'done';
  const days = diffDays(today, due);
  if (days < 0) return 'overdue';
  return days <= DEADLINE_LEAD_DAYS && (!after || today > after) ? 'due-soon' : 'upcoming';
}

/**
 * Every deadline of a company you keep the books of, as on `today` (FORMULAS.md §22, "Deadlines"): its
 * accounts and confirmation statements at Companies House, and its CT600s, Corporation Tax and VAT
 * returns at HMRC, from incorporation (or registration) up to the periods containing today, and the
 * next confirmation statement. Each is done when a filing recorded here matches it (its kind and
 * period); filed after its day, it is marked late. A filing matching none is listed too. Those due
 * before `deadlinesFrom` and not done are left out. Sorted by due day.
 */
export function companyDeadlines(company: Pick<Company, 'books'>, today: ISODate): CompanyDeadline[] {
  const books = company.books;
  if (!books) return [];
  const filings = sortFilings(books.filings);
  const used = new Set<string>();
  const out: CompanyDeadline[] = [];
  const take = (kind: CompanyFilingKind, test: (f: CompanyFiling) => boolean) => {
    const f = filings.find((x) => x.kind === kind && !used.has(x.id) && test(x));
    if (f) used.add(f.id);
    return f;
  };
  const push = (d: Omit<CompanyDeadline, 'id' | 'status' | 'days' | 'filedLate'> & { id?: string }) => {
    const done = Boolean(d.filing);
    out.push({
      ...d,
      id: d.id ?? `${d.kind}:${d.period.end}`,
      status: deadlineStatus(d.due, today, done, d.kind === 'confirmation' ? undefined : d.period.end),
      days: diffDays(today, d.due),
      // Late only against a day worked out for it: an unmatched filing's day is a guess.
      ...(d.filing && !d.nothingToPay && !d.unmatched && d.filing.filedOn > d.due ? { filedLate: true } : {}),
    });
  };

  // Accounts, to Companies House (CA 2006 s442).
  const periods = accountingPeriodsOf(books, today);
  for (const p of periods) {
    const filing = take('accounts', (f) => f.periodEnd === p.end);
    const first = p.start === books.incorporatedOn && longerThanMonths(p.start, p.end, 12);
    push({ kind: 'accounts', period: { start: p.start, end: p.end }, due: accountsFilingDeadline(p, books.incorporatedOn), title: `Accounts to ${formatDate(p.end)}`, to: 'Companies House', rule: first ? 'CA 2006 s442(3)' : 'CA 2006 s442(2)(a)', ...(filing ? { filing } : {}) });
  }

  // Corporation Tax: its return and its payment, for each accounting period (FA 1998 Sch 18 para 14; TMA 1970 s59D).
  for (const ap of ctPeriodsOf(books, today)) {
    const span = formatSpan(ap.start, ap.end);
    const ct600 = take('ct600', (f) => f.periodEnd === ap.end);
    push({ kind: 'ct600', period: { start: ap.start, end: ap.end }, due: ct600Due(ap, ap.periodOfAccount), title: `Corporation Tax return (CT600) for ${span}`, to: 'HMRC', rule: 'FA 1998 Sch 18 para 14', ...(ct600 ? { filing: ct600 } : {}) });
    const paid = take('ct-payment', (f) => f.periodEnd === ap.end);
    // Nothing to pay: a payment of £0 you recorded, or its CT600 saying so. Never late.
    const zero = paid?.kind === 'ct-payment' && paid.figures?.amount === 0;
    const nothing = !paid && ct600?.kind === 'ct600' && ct600.figures?.taxPayable === 0 ? ct600 : undefined;
    push({ kind: 'ct-payment', period: { start: ap.start, end: ap.end }, due: ctPaymentDue(ap.end), title: `Corporation Tax for ${span}`, to: 'HMRC', rule: 'TMA 1970 s59D', ...(paid ? { filing: paid, ...(zero ? { nothingToPay: true as const } : {}) } : nothing ? { filing: nothing, nothingToPay: true as const } : {}) });
  }

  // VAT returns (VAT Regulations 1995 regs 25, 25A(20) and 50).
  for (const v of vatPeriodsOf({ vat: books.vat, filings }, today)) {
    if (v.filing) used.add(v.filing.id);
    push({ kind: 'vat', period: { start: v.start, end: v.end }, due: vatReturnDue(v, v.stagger), title: `VAT return for ${formatSpan(v.start, v.end)}`, to: 'HMRC', rule: v.stagger === 'annual' ? 'VAT Regulations 1995 reg 50(2)(b)' : 'VAT Regulations 1995 regs 25(1), 25A(20)', ...(v.filing ? { filing: v.filing } : {}) });
  }

  // Confirmation statements (CA 2006 s853A): review periods from incorporation, or from the next
  // made-up date Companies House shows; each statement made up within its review period does it, and an
  // earlier made-up date starts the next review period the day after.
  const confirmations = filings.filter((f) => f.kind === 'confirmation');
  let reviewStart = books.incorporatedOn;
  let reviewEnd = nextReviewEnd(books.incorporatedOn);
  const anchor = books.confirmationStatement?.nextMadeUpTo;
  if (anchor && anchor > books.incorporatedOn) {
    reviewEnd = anchor;
    const start = addDays(monthsAfter(anchor, -12), 1);
    reviewStart = start > books.incorporatedOn ? start : books.incorporatedOn;
    // Statements made up before the review period Companies House shows next are settled: each its own,
    // due 14 days after the review period it falls in, those counted back a year at a time from it.
    for (const f of confirmations) {
      if (f.periodEnd >= reviewStart) break;
      let end = monthsAfter(anchor, -12);
      for (let k = 2; monthsAfter(anchor, -12 * k) >= f.periodEnd && k < MAX_PERIODS; k++) end = monthsAfter(anchor, -12 * k);
      used.add(f.id);
      push({ kind: 'confirmation', period: { end: f.periodEnd }, due: confirmationStatementDue(end), title: `Confirmation statement made up to ${formatDate(f.periodEnd)}`, to: 'Companies House', rule: 'CA 2006 s853A(1)', filing: f });
    }
  }
  for (let i = 0; i < MAX_PERIODS; i++) {
    const filing = confirmations.find((f) => !used.has(f.id) && f.periodEnd >= reviewStart && f.periodEnd <= reviewEnd);
    if (filing) used.add(filing.id);
    const madeUpTo = filing?.periodEnd ?? reviewEnd;
    // Due 14 days after the review period ends (s853A(1)), even for one made up early.
    const due = confirmationStatementDue(reviewEnd);
    push({ kind: 'confirmation', period: { start: reviewStart, end: madeUpTo }, due, title: `Confirmation statement made up to ${formatDate(madeUpTo)}`, to: 'Companies House', rule: 'CA 2006 s853A(1)', ...(filing ? { filing } : {}) });
    if (!filing && due >= today) break;
    reviewStart = addDays(madeUpTo, 1);
    reviewEnd = nextReviewEnd(reviewStart);
  }

  // What was filed but matches nothing worked out here (a period set otherwise, a date mistyped).
  for (const f of filings) {
    if (used.has(f.id)) continue;
    const period = { ...(f.periodStart ? { start: f.periodStart } : {}), end: f.periodEnd };
    const due =
      f.kind === 'accounts'
        ? monthsAfter(f.periodEnd, 9)
        : f.kind === 'ct600'
          ? monthsAfter(f.periodEnd, 12)
          : f.kind === 'ct-payment'
            ? ctPaymentDue(f.periodEnd)
            : f.kind === 'vat'
              ? vatReturnDue({ start: f.periodStart ?? f.periodEnd, end: f.periodEnd }, books.vat ? staggerOn(books.vat.schedule, f.periodStart ?? f.periodEnd) : 'quarterly-1')
              : confirmationStatementDue(f.periodEnd);
    push({ id: `${f.kind}:${f.periodEnd}:${f.id}`, kind: f.kind, period, due, title: `${FILING_KIND_LABELS[f.kind]} for ${f.periodStart ? formatSpan(f.periodStart, f.periodEnd) : `the period to ${formatDate(f.periodEnd)}`}`, to: f.kind === 'accounts' || f.kind === 'confirmation' ? 'Companies House' : 'HMRC', rule: 'Matches no period worked out here: check its dates, and the periods in the settings', filing: f, unmatched: true });
  }

  const from = books.deadlinesFrom;
  return out.filter((d) => !from || d.status === 'done' || d.due >= from).sort((a, b) => a.due.localeCompare(b.due) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.period.end.localeCompare(b.period.end));
}

/** How often VAT returns are made, in words. */
export const VAT_STAGGER_LABELS: Record<VatStagger, string> = {
  monthly: 'Monthly',
  'quarterly-1': 'Quarterly, to March, June, September and December (stagger 1)',
  'quarterly-2': 'Quarterly, to April, July, October and January (stagger 2)',
  'quarterly-3': 'Quarterly, to May, August, November and February (stagger 3)',
  annual: 'Yearly (annual accounting)',
};

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** An accounting reference date in words: "31 March"; the last day of February says so. */
export function formatMonthDay(md: string): string {
  const [m, d] = md.split('-').map(Number) as [number, number];
  return m === 2 && d >= 28 ? 'the last day of February' : `${d} ${MONTH_NAMES[m - 1] ?? '?'}`;
}

/** What each kind of filing is called. */
export const FILING_KIND_LABELS: Record<CompanyFilingKind, string> = {
  accounts: 'Accounts',
  ct600: 'Corporation Tax return (CT600)',
  'ct-payment': 'Corporation Tax paid',
  vat: 'VAT return',
  confirmation: 'Confirmation statement',
};

/**
 * The Overview's alerts for a company's deadlines: those due within 60 days or overdue, each a warning
 * from 14 days before its day (the thresholds Self Assessment's alerts use: shared/deadlines.ts), named
 * with the company.
 */
export function companyDeadlineAlerts(company: Pick<Company, 'id' | 'name'>, deadlines: readonly CompanyDeadline[]): Alert[] {
  return deadlines
    .filter((d) => d.status === 'due-soon' || d.status === 'overdue')
    .map((d) => ({
      id: `company-${company.id}-${d.id}`,
      level: d.days <= DEADLINE_WARN_DAYS ? ('warning' as const) : ('info' as const),
      title: `${company.name}: ${d.title} ${d.status === 'overdue' ? `was due on ${formatDate(d.due)}` : `due by ${formatDate(d.due)}`}`,
      detail: `${d.to}, ${d.rule}. Check the date with ${d.to}; once it is done, record it on the company’s page.`,
      action: { label: company.name, href: `/company/${company.id}` },
    }));
}

/** A company's books as they are checked: their setup, with what is kept beside it when it is there. */
type BooksToCheck = CompanyBooksSetup & { filings?: readonly CompanyFiling[] } & Partial<Pick<CompanyBooks, 'accountsNotes' | 'dividends'>>;

/**
 * What is wrong with a company's books, in words (none: they fit). The store refuses a write that adds
 * or changes books with any, and the company's page lists those a hand edit left.
 */
export function booksProblems(books: BooksToCheck): string[] {
  const out: string[] = [];
  const inc = books.incorporatedOn;
  const day = (d: ISODate) => formatDate(d);
  const periodsProblems = (list: readonly { start: ISODate; end: ISODate }[], what: string, maxMonths: number, why: string) => {
    const sorted = byStart(list);
    sorted.forEach((p, i) => {
      if (p.end < p.start) out.push(`${what} ${day(p.start)} – ${day(p.end)} ends before it starts.`);
      else if (longerThanMonths(p.start, p.end, maxMonths)) out.push(`${what} ${day(p.start)} – ${day(p.end)} is longer than ${maxMonths} months (${why}).`);
      if (p.start < inc) out.push(`${what} ${day(p.start)} – ${day(p.end)} starts before the company was incorporated (${day(inc)}).`);
      const prev = sorted[i - 1];
      if (prev && p.start <= prev.end) out.push(`${what}s ${day(prev.start)} – ${day(prev.end)} and ${day(p.start)} – ${day(p.end)} overlap.`);
    });
  };
  periodsProblems(books.periods, 'The accounting period', ACCOUNTING_PERIOD_RULES.maxMonths, 'CA 2006 s392(5)');
  periodsProblems(books.ctPeriods, 'The Corporation Tax period', CT_PERIOD_RULES.maxMonths, 'CTA 2009 s10(1)(a)');
  if (books.ledgerFrom && books.ledgerFrom < inc) out.push(`Its books start on ${day(books.ledgerFrom)}, before it was incorporated (${day(inc)}).`);
  if (books.tradeStartedOn && books.tradeStartedOn < inc) out.push(`Trade started on ${day(books.tradeStartedOn)}, before the company was incorporated (${day(inc)}).`);
  if (books.withinChargeFrom && books.withinChargeFrom < inc) out.push(`It came within the charge to Corporation Tax on ${day(books.withinChargeFrom)}, before it was incorporated (${day(inc)}).`);
  if (books.tradeStartedOn && books.withinChargeFrom && books.tradeStartedOn < books.withinChargeFrom) out.push(`Trade started on ${day(books.tradeStartedOn)}, before it came within the charge to Corporation Tax (${day(books.withinChargeFrom)}): trading brings a company within the charge (CTA 2009 s9(2)).`);
  if (books.tradeStartedOn && books.withinChargeFrom === null) out.push('It trades, so it is not dormant for Corporation Tax: give the day it came within the charge (CTA 2009 s9).');
  const policyKeys = (books.policies ?? []).map((p) => `${p.class}|${p.effectiveFrom ?? ''}`);
  for (const k of new Set(policyKeys.filter((k, i) => policyKeys.indexOf(k) !== i))) {
    const [c, from] = k.split('|') as [keyof typeof FIXED_ASSET_CLASS_META, string];
    out.push(`Two depreciation policies are for ${FIXED_ASSET_CLASS_META[c].name.toLowerCase()} ${from ? `from ${day(from)}` : 'from the start'}: give one life per class and day.`);
  }
  for (const p of books.policies ?? []) if (p.effectiveFrom && p.effectiveFrom < inc) out.push(`A depreciation policy takes effect on ${day(p.effectiveFrom)}, before the company was incorporated.`);
  if (books.lockedThrough && books.lockedThrough < inc) out.push(`Its books are locked through ${day(books.lockedThrough)}, before it was incorporated.`);
  // For Corporation Tax: one figure per CT period, and figures brought forward only for books that start mid-life.
  for (const [list, what] of [
    [books.associatedCompanies, 'associated companies'],
    [books.aiaAllocated, 'annual investment allowance allocated'],
  ] as const) {
    const ends = (list ?? []).map((x) => x.periodEnd);
    for (const e of new Set(ends.filter((x, i) => ends.indexOf(x) !== i))) out.push(`The ${what} for the Corporation Tax period to ${day(e)} is given twice: give one figure.`);
  }
  if (books.taxBroughtForward && !books.ledgerFrom) out.push('Tax figures brought forward are for books that start mid-life: give the day its books here start, or leave them out.');
  if (books.confirmationStatement && books.confirmationStatement.nextMadeUpTo <= inc) out.push(`The next confirmation statement's made-up date (${day(books.confirmationStatement.nextMadeUpTo)}) is not after incorporation.`);
  if (books.paye) {
    if (books.paye.from < inc) out.push(`The PAYE scheme starts on ${day(books.paye.from)}, before the company was incorporated.`);
    if (books.paye.closedOn && books.paye.closedOn < books.paye.from) out.push('The PAYE scheme closes before it starts.');
  }
  const vat = books.vat;
  if (vat) {
    if (vat.registeredFrom < inc) out.push(`VAT registration on ${day(vat.registeredFrom)} is before the company was incorporated.`);
    const froms = vat.schedule.map((e) => e.from);
    if (froms.some((f, i) => i > 0 && f <= froms[i - 1]!)) out.push('The VAT schedule’s changes must be in order of date, one a day.');
    if (froms[0]! > vat.registeredFrom) out.push('The first VAT schedule applies from registration (its date is on or before the registration date).');
    if (vat.firstPeriodEnd && vat.firstPeriodEnd < vat.registeredFrom) out.push('The first VAT period ends before registration.');
    if (vat.deregisteredOn && vat.deregisteredOn <= vat.registeredFrom) out.push('Deregistration is not after registration.');
    if (vat.deregisteredOn && froms.some((f) => f >= vat.deregisteredOn!)) out.push('A VAT schedule change is after the last day of registration.');
    out.push(...vatSchemeProblems(books));
  }
  for (const n of books.accountsNotes ?? []) if (n.approvalDate && n.approvalDate < n.periodEnd) out.push(`The accounts to ${day(n.periodEnd)} are to be approved on ${day(n.approvalDate)}, before the balance sheet date.`);
  out.push(...sharedPaymentProblems(books.dividends ?? []));
  const filings = books.filings ?? [];
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const f of filings) {
    const what = `The ${FILING_KIND_LABELS[f.kind].replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())} for ${f.periodStart ? formatSpan(f.periodStart, f.periodEnd) : day(f.periodEnd)}`;
    if (ids.has(f.id)) out.push(`Two filings have the id ${f.id}.`);
    ids.add(f.id);
    const key = `${f.kind}|${f.periodEnd}`;
    if (keys.has(key)) out.push(`${what} is recorded twice.`);
    keys.add(key);
    if (f.periodStart && f.periodStart > f.periodEnd) out.push(`${what} ends before it starts.`);
    if (f.periodEnd < inc) out.push(`${what} ends before the company was incorporated.`);
    if (f.kind !== 'ct-payment' && f.filedOn < f.periodEnd) out.push(`${what} is filed (${day(f.filedOn)}) before its period ends.`);
    if (f.kind === 'vat' && f.figures) {
      const b = f.figures;
      if (toMinor(b.totalVatDue) !== toMinor(b.vatDueSales) + toMinor(b.vatDueAcquisitions)) out.push(`${what}: box 3 is not boxes 1 and 2 together.`);
      if (toMinor(b.netVatDue) !== Math.abs(toMinor(b.totalVatDue) - toMinor(b.vatReclaimedCurrPeriod))) out.push(`${what}: box 5 is not the difference of boxes 3 and 4.`);
    }
    if (f.kind === 'accounts') {
      // Approved by the board on or after the balance sheet date, and before the accounts are filed (CA 2006 s414; WebFiling's help).
      if ((f.approvedOn === undefined) !== (f.approvedBy === undefined)) out.push(`${what}: give the day they were approved and the director who signed them together.`);
      if (f.approvedOn && f.approvedOn < f.periodEnd) out.push(`${what} are approved (${day(f.approvedOn)}) before the balance sheet date.`);
      if (f.approvedOn && f.approvedOn > f.filedOn) out.push(`${what} are approved (${day(f.approvedOn)}) after they were filed (${day(f.filedOn)}).`);
    }
    if (f.kind === 'vat') {
      const corrected = (f.corrections ?? []).map((c) => c.periodEnd);
      for (const c of f.corrections ?? []) if (c.periodEnd >= (f.periodStart ?? f.periodEnd)) out.push(`${what} corrects the period to ${day(c.periodEnd)}, which is not before it: an error is corrected on a later return.`);
      for (const d of new Set(corrected.filter((e, i) => corrected.indexOf(e) !== i))) out.push(`${what} corrects the period to ${day(d)} twice: give its net correction once.`);
      if (f.disclosed && f.disclosed.on < f.filedOn) out.push(`${what}: its errors are reported to HMRC (${day(f.disclosed.on)}) before it was filed.`);
    }
  }
  return out;
}

/**
 * The lock a filing leaves the books with (FORMULAS.md §22, "Locking"): accounts recorded as filed lock
 * the books through their period's end, never earlier than they were locked already; any other filing
 * leaves the lock as it is.
 */
export function lockAfterFiling(books: Pick<CompanyBooksSetup, 'lockedThrough'>, filing: Pick<CompanyFiling, 'kind' | 'periodEnd'>): { lockedThrough?: ISODate } {
  if (filing.kind !== 'accounts') return books.lockedThrough ? { lockedThrough: books.lockedThrough } : {};
  return { lockedThrough: books.lockedThrough && books.lockedThrough > filing.periodEnd ? books.lockedThrough : filing.periodEnd };
}

/**
 * What a company's books keep whoever sets them up (the owner's form, an applied proposal): its filings,
 * what you confirmed for each period's accounts (the average number employed, the notes), and the
 * dividends it declared.
 */
type Kept = Pick<CompanyBooks, 'filings' | 'employees' | 'accountsNotes' | 'dividends'>;
export function keptWithBooks(books: Kept | undefined): Kept {
  return { filings: books?.filings ?? [], ...(books?.employees ? { employees: books.employees } : {}), ...(books?.accountsNotes ? { accountsNotes: books.accountsNotes } : {}), ...(books?.dividends ? { dividends: books.dividends } : {}) };
}

/**
 * The setup a form gave, with the VAT schemes it does not know of kept: a form (or an agent's proposal)
 * that gives no `schemeHistory` says nothing about the schemes, so the ones recorded stay, the one from
 * registration too. One that gives a history (empty: none) is taken as it is.
 */
export function withVatSchemesKept(next: CompanyBooksSetup, was: Pick<CompanyBooksSetup, 'vat'> | undefined): CompanyBooksSetup {
  if (!next.vat || !was?.vat || next.vat.schemeHistory !== undefined) return next;
  return { ...next, vat: { ...next.vat, scheme: was.vat.scheme, ...(was.vat.schemeHistory ? { schemeHistory: was.vat.schemeHistory } : {}) } };
}

/**
 * The problems `after` has that `before` did not (`booksProblems`): what a write adds. A problem a hand
 * edit left is not the write's, so the app can fix one at a time.
 */
export function addedBooksProblems(before: BooksToCheck | undefined, after: BooksToCheck): string[] {
  const had = new Set(before ? booksProblems(before) : []);
  return booksProblems(after).filter((p) => !had.has(p));
}

/**
 * A VAT return's corrections with `amount` (pounds, signed as HMRC sees it) more recorded for the period
 * to `periodEnd`: added to what it records for that period already, so recording a second part never
 * replaces the first (one that comes to nothing is taken away). In period order.
 */
export function addVatCorrection(corrections: readonly VatCorrection[] | undefined, periodEnd: ISODate, amount: number): VatCorrection[] {
  const was = corrections?.find((c) => c.periodEnd === periodEnd)?.amount ?? 0;
  const next = addMoney(was, amount);
  return [...(corrections ?? []).filter((c) => c.periodEnd !== periodEnd), ...(next ? [{ periodEnd, amount: next }] : [])].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
}

/**
 * A VAT return's errors reported separately, with `amount` more reported on `on`: added to what was
 * reported already, dated by the latest report, with the latest reference given (else the one kept).
 * Undefined when it comes to nothing.
 */
export function addVatDisclosure(disclosed: VatDisclosure | undefined, on: ISODate, amount: number, reference?: string): VatDisclosure | undefined {
  const next = addMoney(disclosed?.amount ?? 0, amount);
  if (!next) return undefined;
  const keepLater = disclosed && disclosed.on > on;
  const supplied = reference?.trim();
  const ref = keepLater ? disclosed.reference || supplied : supplied || disclosed?.reference;
  return { on: keepLater ? disclosed.on : on, amount: next, ...(ref ? { reference: ref } : {}) };
}
