// A company's VAT returns, worked out from its general ledger (docs/FORMULAS.md §22, "VAT returns"):
// the nine boxes of each VAT period with the postings behind them, what stops a return being ready to
// file, each return filed against what the books give, the errors on filed returns and how they may be
// corrected (VAT Notice 700/45), HMRC's late submission penalty points as information, and taxable
// turnover against the registration thresholds. Pure but for the ledger it reads; nothing is stored, and
// nothing is sent to HMRC: the owner files through Making Tax Digital software.
//
// This is company data: one company's books at a time, served only from its own routes
// (routes/company-books.ts), never joining a figure of yours (ESLint's allowlist, eslint.config.js).

import type { CompanyVatResponse, FiledVatChange, FixedAsset, LedgerCheck, LedgerPosting, VatBoxKey, VatBoxLine, VatBoxView, VatCorrectionsView, VatErrorRow, VatFiledComparison, VatFlatRateSegment, VatFlatRateView, VatLeftOut, VatPenaltyView, VatPeriodRow, VatReturnCheck, VatReturnView, VatThresholdView } from '../../shared/api';
import { flatRateJoins, flatRateOn, suppliedOn, VAT_SCHEME_LABELS, vatBasis, vatCountedOn, vatLastDay, vatPeriodsOf, vatSchemeOn, type FlatRate, type VatPeriod } from '../../shared/company-books';
import { addDays, addMonths, diffDays, endOfMonth, formatDate, startOfMonth, type ISODate } from '../../shared/dates';
import { VAT_RETURN_DISCLAIMER } from '../../shared/disclaimers';
import { ledgerCode, takesVat } from '../../shared/ledger';
import { formatMoney, fromMinor, mulDivRound, poundsWithoutPence, toMinor } from '../../shared/money';
import type { Company, CompanyFiling, VatBoxes, VatSchemeChange } from '../../shared/schema';
import { lastDayOfMonths, ruleOn, VAT_CASH_ACCOUNTING_RULES, VAT_DEREGISTRATION_ASSETS_RULES, VAT_ERROR_CORRECTION_RULES, VAT_FLAT_RATE_RULES, VAT_LATE_PAYMENT_RULES, VAT_PENALTY_POINTS_FROM, VAT_PENALTY_RULES, vatCorrectionDeadline, vatCorrectionMethod, vatFrequencyOf, vatFrequencyOfPeriod, vatPointExpiry, vatReturnDue, vatThresholdsOn } from '../../shared/uk';
import { companyLedger, sameJournal, sourceWith, type Ledger, type LedgerSource } from './ledger';

/** The nine boxes in order: their key (HMRC's Making Tax Digital names) and what VAT Notice 700/12 calls them. */
export const VAT_BOX_META: readonly { box: number; key: VatBoxKey; label: string }[] = [
  { box: 1, key: 'vatDueSales', label: 'VAT due on sales and other outputs' },
  { box: 2, key: 'vatDueAcquisitions', label: 'VAT due on acquisitions of goods from the EU (Northern Ireland)' },
  { box: 3, key: 'totalVatDue', label: 'Total VAT due (boxes 1 and 2)' },
  { box: 4, key: 'vatReclaimedCurrPeriod', label: 'VAT reclaimed on purchases and other inputs' },
  { box: 5, key: 'netVatDue', label: 'Net VAT to pay or reclaim (the difference of boxes 3 and 4)' },
  { box: 6, key: 'totalValueSalesExVAT', label: 'Total value of sales and all other outputs, excluding VAT' },
  { box: 7, key: 'totalValuePurchasesExVAT', label: 'Total value of purchases and all other inputs, excluding VAT' },
  { box: 8, key: 'totalValueGoodsSuppliedExVAT', label: 'Total value of supplies of goods to the EU, excluding VAT (Northern Ireland)' },
  { box: 9, key: 'totalAcquisitionsExVAT', label: 'Total value of acquisitions of goods from the EU, excluding VAT (Northern Ireland)' },
];

/**
 * Codes whose postings are never a supply for boxes 6 and 7, whatever VAT treatment a coding gives them
 * (VAT Notice 700/12 paras 3.7–3.8: wages and salaries, PAYE and National Insurance; and expenditure
 * outside the scope because it is not consideration for a supply): pay, employer's National Insurance
 * and pension contributions, depreciation (no payment at all), the Corporation Tax charge, penalties
 * and fines, and donations.
 */
export const NOT_A_SUPPLY: ReadonlySet<string> = new Set(['directors-salaries', 'employer-ni', 'staff-pensions', 'depreciation', 'corporation-tax-charge', 'penalties', 'donations']);

/** The ledger checks that stop a return being ready when they are about something in its period. */
const BLOCKING: ReadonlySet<LedgerCheck['kind']> = new Set(['uncoded', 'coding-invalid', 'foreign-currency', 'transfer-unmatched', 'journal-invalid', 'bank-not-imported', 'vat-no-invoice', 'reverse-charge-rate', 'vat-unregistered', 'reg111']);

const sourceKey = (s: LedgerPosting['source']) => `${s.kind}:${s.id}`;
const lineKey = (s: LedgerPosting['source']) => `${s.kind}:${s.id}:${s.line ?? ''}`;
const signedNet = (b: { box3: number; box4: number }) => b.box3 - b.box4;

/** A period's boxes in pence (6 and 7 exact, before the pence are left out), and the working. */
interface Worked {
  box1: number;
  box4: number;
  box6: number;
  box7: number;
  lines: Record<number, VatBoxLine[]>;
  leftOut: VatLeftOut[];
  /** The sources whose VAT or values are in it (for checks about them). */
  sources: Set<string>;
  /** Reverse charges in it: their VAT (box 1 and 4 each) and value (6 and 7 each), pence. */
  reverseTax: number;
  reverseNet: number;
  /** Reverse charges paid with no period said for the service, and sales on `turnover` coded outside the scope (read as supplied abroad). */
  uncovered: number;
  outsideSales: number;
  /** Brought to account by a change of scheme before it was paid, and paid before the invoice its tax point is. */
  outstanding: number;
  /** Supplied before the company deregistered and paid after. */
  unpaidAtEnd: number;
  paidFirst: { sales: number; purchases: number };
  /** The VAT on VAT itself as the books post it, for what this return counts (pence: output less input). */
  posted: number;
  flat?: FlatWorked;
}

/** What the Flat Rate Scheme's part of a period is worked out from (Notice 733), pence. */
interface FlatWorked {
  /** By percentage and day it began: the postings in flat rate turnover, VAT included. */
  segments: Map<string, { rate: FlatRate | undefined; row: VatSchemeChange; start: ISODate; end: ISODate; items: VatBoxLine[] }>;
  outsideVat: number;
  outsideValue: number;
  capital: VatFlatRateView['capitalGoods'];
  notReclaimed: number;
  /** The gross cost of what could be relevant goods. */
  goods: number;
  /** Fixed assets sold with no asset on the register seen to leave then. */
  unmatchedDisposals: number;
  /** VAT on purchases invoiced under cash accounting and paid since joining: not reclaimed. */
  beforeJoining: number;
  abroad: number;
}

const emptyWorked = (): Worked => ({ box1: 0, box4: 0, box6: 0, box7: 0, lines: { 1: [], 4: [], 6: [], 7: [] }, leftOut: [], sources: new Set(), reverseTax: 0, reverseNet: 0, uncovered: 0, outsideSales: 0, outstanding: 0, unpaidAtEnd: 0, paidFirst: { sales: 0, purchases: 0 }, posted: 0 });
const emptyFlat = (): FlatWorked => ({ segments: new Map(), outsideVat: 0, outsideValue: 0, capital: [], notReclaimed: 0, goods: 0, unmatchedDisposals: 0, beforeJoining: 0, abroad: 0 });

/**
 * Codes whose purchases are capital expenditure goods under the Flat Rate Scheme (Notice 733 para 15.1:
 * goods bought to be used in the business and not used up in a year): a tangible fixed asset, and small
 * equipment (too small to capitalise in the accounts, but equipment all the same). An intangible asset
 * is a service.
 */
const isCapitalGoods = (code: string): boolean => {
  const asset = ledgerCode(code)?.asset;
  return (asset?.part === 'cost' && asset.class !== 'intangible') || code === 'small-equipment';
};
/**
 * The journals that take a flat rate's gain off the VAT owed (`flatRateView` suggests them), or put a cost
 * on: VAT against turnover, no VAT treatment on either. They move VAT already in what customers paid from
 * one code to the other, so they are no supply: not turnover of any test, nor a sale left out of box 6.
 */
function gainJournals(postings: readonly LedgerPosting[]): ReadonlySet<string> {
  const lines = new Map<string, LedgerPosting[]>();
  for (const p of postings) if (p.source.kind === 'journal') (lines.get(p.source.id) ?? lines.set(p.source.id, []).get(p.source.id)!).push(p);
  return new Set([...lines].filter(([, l]) => l.every((p) => !p.vat && (p.ledger === 'vat' || p.ledger === 'turnover')) && new Set(l.map((p) => p.ledger)).size === 2).map(([id]) => id));
}

/** Codes whose purchases could be relevant goods for the limited cost test (para 4.6): materials, and stationery and the like; never services, capital goods, food, or vehicle costs. */
const MAYBE_RELEVANT_GOODS: ReadonlySet<string> = new Set(['cost-of-sales', 'office-costs', 'stock']);

/**
 * A reverse charge's tax point (VAT Regulations 1995 reg 82; HMRC's VATTOS9450; Notice 700 para 15.12):
 * a service received from abroad is supplied when performed, or when paid if earlier (reg 82(2),
 * (5)(a)); one supplied over a period, at the end of each period it is paid or invoiced for, or when paid
 * if earlier (reg 82(4), (5)(b)). So a payment (`paid`) for the period it covers (`covers`) is at the
 * earlier of payment and that period's end; with no period said, the day paid. With no payment (a
 * journal), the period's end when it was invoiced (`invoicedOn`), else a continuous supply's forced tax
 * point, the end of the calendar year (Notice 700 para 15.12), the whole line at the first one in its
 * period (a line over more than one year is split by the owner). A journal with no period: its day.
 */
export function reverseChargeTaxPoint(day: ISODate, paid: boolean, covers?: { from: ISODate; to: ISODate }, invoicedOn?: ISODate): ISODate {
  if (!covers) return day;
  if (paid) return covers.to < day ? covers.to : day;
  if (invoicedOn) return covers.to;
  const yearEnd = `${covers.from.slice(0, 4)}-12-31`;
  return yearEnd < covers.to ? yearEnd : covers.to;
}

export interface VatInput {
  src: LedgerSource;
  company: Company;
  today: ISODate;
  /** The return to show, by its last day; absent: the next to file. */
  period?: ISODate | undefined;
  ledger?: Ledger;
}

/**
 * Where each posting's VAT and value belong: the VAT period of the day its rule gives (FORMULAS.md §22,
 * "VAT returns"). By the scheme in force (`vatCountedOn`): under cash accounting the posting's own day,
 * its payment's (VAT Regulations 1995 reg 57; VAT Notice 731 paras 4.4–4.5), but the company's last
 * registered day for what was supplied by then and paid later (reg 63(1)); under standard accounting
 * its tax point, the earlier of the day the coding says it was invoiced and its own (VATA 1994 s6(4)); under
 * the Flat Rate Scheme one or the other, by how its turnover is counted. A row of yours paid for the
 * company falls on its day, when you paid the supplier as the company's agent (a judgment: FORMULAS.md
 * §22 gives the cautious alternative of the day the company repays you); a claim under reg 111 in the
 * first return, whatever its day (reg 111(3); Notice 731 para 3.2); a reverse charge on its tax point
 * (`reverseChargeTaxPoint`), whatever the scheme. An opening journal is the balances brought in, never a
 * supply. What the Flat Rate Scheme covers is gathered apart (`flat`) and charged by `chargeFlatRate`.
 */
function workOut(postings: readonly LedgerPosting[], periods: readonly VatPeriod[], opening: ReadonlySet<string>, vat: NonNullable<NonNullable<Company['books']>['vat']> | undefined, assets: readonly FixedAsset[], incorporatedOn: ISODate): Worked[] {
  const out = periods.map(emptyWorked);
  if (!periods.length || !vat) return out;
  const periodOf = (d: ISODate) => periods.findIndex((p) => p.start <= d && p.end >= d);
  // A reverse charge's period and invoice, from its net posting: a coding's VAT postings share its line;
  // a journal's VAT lines are lines of their own, so a journal is one reverse charge (its first net line's).
  const rcKey = (s: LedgerPosting['source']) => (s.kind === 'journal' ? sourceKey(s) : lineKey(s));
  const reverse = new Map<string, Pick<LedgerPosting, 'covers' | 'invoicedOn'>>();
  for (const p of postings) if (p.vat?.treatment === 'reverse-charge' && p.vat.part === 'net' && !reverse.has(rcKey(p.source))) reverse.set(rcKey(p.source), { ...(p.covers ? { covers: p.covers } : {}), ...(p.invoicedOn ? { invoicedOn: p.invoicedOn } : {}) });
  const own = (p: LedgerPosting) => p.source.kind === 'row' || p.source.kind === 'personal' || (p.source.kind === 'journal' && !opening.has(p.source.id));
  // The ledger a VAT line's supply is on: its own line's net posting, or a journal's first of its side.
  const supplies = new Map<string, LedgerPosting>();
  for (const p of postings) {
    if (p.vat?.part !== 'net') continue;
    const key = `${rcKey(p.source)}|${p.vat.side}`;
    if (!supplies.has(key)) supplies.set(key, p);
  }
  const supplyOf = (p: LedgerPosting) => (p.vat?.part === 'tax' ? supplies.get(`${rcKey(p.source)}|${p.vat.side}`) : p);

  // For the Flat Rate Scheme: each single purchase of capital goods (all of one source's), VAT included.
  const purchases = new Map<string, { gross: number; vat: number; first: LedgerPosting }>();
  for (const p of postings) {
    if (!own(p) || p.vat?.side !== 'input' || p.vat.treatment === 'reverse-charge') continue;
    const supply = supplyOf(p);
    if (!supply || !isCapitalGoods(supply.ledger) || supply.reduces) continue;
    const e = purchases.get(sourceKey(p.source)) ?? purchases.set(sourceKey(p.source), { gross: 0, vat: 0, first: supply }).get(sourceKey(p.source))!;
    e.gross += p.amount;
    if (p.vat.part === 'tax') e.vat += p.amount;
  }
  // Invoiced before incorporation is taken in on it, as the ledger takes in what was paid before.
  const invoiced = (p: LedgerPosting) => (p.invoicedOn && p.invoicedOn < incorporatedOn ? incorporatedOn : p.invoicedOn);
  const countedOn = (p: LedgerPosting) => vatCountedOn(vat, invoiced(p) ?? p.date, p.date);
  const reclaimable = (key: string, day: ISODate) => (purchases.get(key)?.gross ?? 0) >= toMinor(ruleOn(VAT_FLAT_RATE_RULES, day).capitalGoodsFrom);
  /** Whether the VAT on an asset was reclaimed when it was bought: under the normal rules, or as a flat rate purchase of £2,000 or more. */
  const wasReclaimed = (sourceId: string): boolean => {
    const bought = purchases.get(sourceId);
    if (!bought || bought.vat <= 0) return false;
    if (bought.first.vat?.claim === 'reg111') return true;
    if (suppliedOn(bought.first.date, invoiced(bought.first)) < vat.registeredFrom) return false;
    const at = countedOn(bought.first);
    return at.scheme.scheme !== 'flat-rate' || reclaimable(sourceId, at.day);
  };
  const assetSource = (id: string) => id.split(':').slice(0, 2).join(':');
  const gains = gainJournals(postings);
  const joinedFromCash = flatRateJoins(vat).filter((j) => j.from === 'cash').map((j) => j.on);

  for (const p of postings) {
    if (!own(p) || (p.source.kind === 'journal' && gains.has(p.source.id))) continue;
    const entry = ledgerCode(p.ledger);
    let day = p.date;
    let counted: VatBoxLine['counted'];
    let scheme: VatSchemeChange | undefined;
    let outstanding = false;
    if (p.vat?.claim === 'reg111') {
      day = periods[0]!.start;
      counted = 'reg111';
    } else if (p.vat?.treatment === 'reverse-charge') {
      const meta = reverse.get(rcKey(p.source));
      const point = reverseChargeTaxPoint(p.date, p.source.kind !== 'journal', meta?.covers, meta?.invoicedOn);
      if (point !== p.date) {
        day = point;
        counted = 'tax-point';
      }
    } else {
      const at = countedOn(p);
      scheme = at.scheme;
      outstanding = Boolean(at.outstanding);
      if (at.day !== p.date) {
        day = at.day;
        counted = 'tax-point';
      }
    }
    const i = periodOf(day);
    if (i < 0) continue;
    const w = out[i]!;
    if (p.vat?.part === 'net' && outstanding) w[day === vatLastDay(vat) ? 'unpaidAtEnd' : 'outstanding']++;
    // Paid before it was invoiced: here on its payment, its tax point, though its invoice is in a later period.
    if (p.vat?.part === 'net' && scheme && vatBasis(scheme) === 'tax-point' && p.invoicedOn && p.invoicedOn > p.date && periodOf(p.invoicedOn) !== i) w.paidFirst[p.vat.side === 'output' ? 'sales' : 'purchases']++;
    if (p.vat?.treatment === 'reverse-charge' && p.vat.part === 'net' && p.source.kind !== 'journal' && !reverse.get(rcKey(p.source))?.covers) w.uncovered++;
    const line = (amount: number): VatBoxLine => ({ postingId: p.id, source: p.source, date: p.date, ...(counted && periodOf(p.date) !== i ? { counted } : {}), ledger: p.ledger, ...(p.vat ? { treatment: p.vat.treatment } : {}), amount, memo: p.memo });
    const add = (box: 1 | 4 | 6 | 7, amount: number) => {
      if (!amount) return;
      w.lines[box]!.push(line(amount));
      w.sources.add(sourceKey(p.source));
      if (box === 1) w.box1 += amount;
      else if (box === 4) w.box4 += amount;
      else if (box === 6) w.box6 += amount;
      else w.box7 += amount;
    };
    const leave = (reason: VatLeftOut['reason'], side: VatLeftOut['side'], amount: number) => {
      if (amount) w.leftOut.push({ ...line(amount), reason, side });
    };
    if (p.vat?.part === 'tax') w.posted -= p.amount;
    if (!p.vat) {
      // No VAT treatment said: a sale or purchase code's value is left out of boxes 6 and 7 (listed),
      // never guessed at. Codes that are never a supply are left out by their nature.
      if (!entry || !takesVat(p.ledger)) continue;
      const side = entry.kind === 'income' ? 'sales' : 'purchases';
      const amount = side === 'sales' ? -p.amount : p.amount;
      leave(NOT_A_SUPPLY.has(p.ledger) ? 'not-a-supply' : 'untreated', side, amount);
      if (scheme?.scheme === 'flat-rate' && MAYBE_RELEVANT_GOODS.has(p.ledger)) (w.flat ??= emptyFlat()).goods += p.amount;
      continue;
    }
    if (scheme?.scheme === 'flat-rate') {
      const flat = (w.flat ??= emptyFlat());
      const supply = supplyOf(p) ?? p;
      if (p.vat.side === 'output') {
        const amount = -p.amount;
        const abroad = p.vat.treatment === 'abroad' || (p.vat.treatment === 'outside' && supply.ledger === 'turnover');
        // Bank interest, and what is not a supply at all, is in no flat rate turnover (para 6.3).
        if (NOT_A_SUPPLY.has(supply.ledger) || supply.ledger === 'interest-receivable') leave('not-a-supply', 'sales', amount);
        else if (p.vat.treatment === 'outside' && !abroad) leave('outside', 'sales', amount);
        else if (abroad) {
          // Outside the scope of UK VAT: no flat rate on it (para 6.3), but its value is in box 6 as ever (Notice 700/12 para 3.7).
          flat.abroad++;
          add(6, amount);
        } else {
          // Capital goods sold: at the normal rate, outside the scheme, when the VAT on them was reclaimed (para 15.9).
          const gone = supply.ledger === 'disposals' ? assets.filter((a) => a.disposedOn && periodOf(a.disposedOn) === periodOf(p.date) && a.class !== 'intangible') : [];
          const outside = supply.ledger === 'disposals' && (p.vat.treatment === 'standard' || p.vat.treatment === 'reduced') && (!gone.length || gone.some((a) => wasReclaimed(assetSource(a.id))));
          if (outside) {
            if (!gone.length && p.vat.part === 'net') flat.unmatchedDisposals++;
            if (p.vat.part === 'tax') {
              flat.outsideVat += amount;
              add(1, amount);
            } else {
              flat.outsideValue += amount;
              add(6, amount);
            }
          } else {
            // A supply made before a change of rate keeps the rate of its own scheme row, on the day it is counted.
            const rate = flatRateOn(scheme, vat.registeredFrom, day < scheme.effectiveFrom ? scheme.effectiveFrom : day);
            const key = `${scheme.effectiveFrom}|${rate?.hundredths ?? ''}`;
            const s = flat.segments.get(key) ?? flat.segments.set(key, { rate, row: scheme, start: day, end: day, items: [] }).get(key)!;
            if (day < s.start) s.start = day;
            if (day > s.end) s.end = day;
            s.items.push(line(amount));
            add(6, amount);
          }
        }
        continue;
      }
      // Purchases: only capital goods of £2,000 or more, VAT included, are outside the scheme (paras 15.1–15.2);
      // the flat rate allows for the VAT on everything else.
      if (MAYBE_RELEVANT_GOODS.has(supply.ledger)) flat.goods += p.amount;
      const key = supply.reduces ? assetSource(supply.reduces) : sourceKey(p.source);
      if (isCapitalGoods(supply.ledger) && (supply.reduces ? wasReclaimed(key) : reclaimable(key, day))) {
        add(p.vat.part === 'tax' ? 4 : 7, p.amount);
        if (p.vat.part === 'net' && !supply.reduces && purchases.get(key)?.first.id === p.id) flat.capital.push({ source: p.source, memo: p.memo, gross: purchases.get(key)!.gross, vat: purchases.get(key)!.vat, reclaimed: true });
      } else {
        if (p.vat.part === 'tax') {
          flat.notReclaimed += p.amount;
          if (p.invoicedOn && joinedFromCash.some((on) => p.invoicedOn! < on && p.date >= on)) flat.beforeJoining += p.amount;
        }
        if (p.vat.part === 'net' && isCapitalGoods(supply.ledger) && purchases.get(key)?.first.id === p.id) flat.capital.push({ source: p.source, memo: p.memo, gross: purchases.get(key)!.gross, vat: purchases.get(key)!.vat, reclaimed: false });
      }
      continue;
    }
    if (p.vat.part === 'tax') {
      // Box 1: output tax, a credit to VAT; box 4: input tax, a debit (a refund takes it away).
      if (p.vat.side === 'output') add(1, -p.amount);
      else add(4, p.amount);
      if (p.vat.treatment === 'reverse-charge' && p.vat.side === 'output') w.reverseTax -= p.amount;
      continue;
    }
    // The net amount: a reverse charge's value is in both boxes 6 and 7 (Notice 741A para 5.2).
    if (p.vat.treatment === 'reverse-charge') {
      add(6, p.amount);
      add(7, p.amount);
      w.reverseNet += p.amount;
      continue;
    }
    if (p.vat.side === 'output') {
      const amount = -p.amount;
      if (NOT_A_SUPPLY.has(p.ledger)) leave('not-a-supply', 'sales', amount);
      // Supplied outside the UK (Notice 741A) is in box 6 (Notice 700/12 para 3.7). A sale on `turnover`
      // coded outside the scope before `abroad` existed is read as one (and the return says so);
      // anything else outside the scope is not a supply.
      else if (p.vat.treatment === 'outside' && p.ledger !== 'turnover') leave('outside', 'sales', amount);
      else {
        if (p.vat.treatment === 'outside') w.outsideSales++;
        add(6, amount);
      }
      continue;
    }
    // Purchases: supplied outside the UK (a hotel abroad) is in box 7; outside the scope as not a supply
    // (no consideration) is not (Notice 700/12 para 3.8). A reg 111 claim's purchase is in box 7 of the
    // first return beside its VAT in box 4, the VAT being treated as that return's input tax.
    if (NOT_A_SUPPLY.has(p.ledger)) leave('not-a-supply', 'purchases', p.amount);
    else if (p.vat.treatment === 'outside') leave('outside', 'purchases', p.amount);
    else add(7, p.amount);
  }
  for (const w of out) if (w.flat) chargeFlatRate(w, w.flat);
  return out;
}

/** The VAT on flat rate turnover: gross × the percentage, to the penny (Notice 733 para 7.4), pence and hundredths of a per cent. */
const flatVat = (gross: number, hundredths: number): number => mulDivRound(gross, hundredths, 10_000);

/**
 * Box 1's flat rate VAT: each stretch's turnover, VAT included, at its percentage, worked out on the
 * whole and rounded once; shown against the postings that make it up by running total, so they add up.
 */
function chargeFlatRate(w: Worked, flat: FlatWorked): void {
  for (const s of flat.segments.values()) {
    if (!s.rate) continue;
    let gross = 0;
    let before = 0;
    for (const item of s.items) {
      gross += item.amount;
      const upTo = flatVat(gross, s.rate.hundredths);
      if (upTo !== before) w.lines[1]!.push({ ...item, amount: upTo - before });
      before = upTo;
    }
    w.box1 += before;
  }
}

/**
 * The first day of the 12 months ending on a day. The day after the same date a year before, but to
 * 28 February after a leap year, 1 March: 29 February is in the year before it.
 */
function yearTo(end: ISODate): ISODate {
  const [after, back] = [addDays(addMonths(end, -12), 1), addMonths(addDays(end, 1), -12)];
  return after > back ? after : back;
}

/** The period's share of the limited cost test's £1,000 a year (Notice 733 paras 4.4–4.5): by whole months (£250 a quarter, £83 a month), else by days; pence. */
function limitedCostShare(yearly: number, p: { start: ISODate; end: ISODate }): number {
  for (let m = 1; m <= 12; m++) if (lastDayOfMonths(p.start, m) === p.end) return Math.floor((yearly * m) / 12) * 100;
  return Math.floor((toMinor(yearly) * Math.min(365, diffDays(p.start, p.end) + 1)) / 365);
}

/** The Flat Rate Scheme's working for a period, with what to look at (Notice 733). */
function flatRateView(w: Worked, flat: FlatWorked, p: VatPeriod, vat: NonNullable<NonNullable<Company['books']>['vat']>, income: number, joins: readonly FlatRateJoin[]): VatFlatRateView {
  const rules = ruleOn(VAT_FLAT_RATE_RULES, p.end);
  const percent = (h: number) => h / 100;
  const segments: VatFlatRateSegment[] = [...flat.segments.values()]
    .filter((s) => s.rate)
    .sort((a, b) => a.start.localeCompare(b.start))
    .map((s) => {
      const turnover = s.items.reduce((x, l) => x + l.amount, 0);
      return { start: s.start, end: s.end, percent: percent(s.rate!.hundredths), basePercent: percent(s.rate!.base), discount: percent(s.rate!.discount), from: s.rate!.from, ...(s.rate!.sector ? { sector: s.rate!.sector.label } : {}), turnover, vat: flatVat(turnover, s.rate!.hundredths) };
    });
  const turnover = segments.reduce((x, s) => x + s.turnover, 0);
  const row = vatSchemeOn(vat, p.end).scheme === 'flat-rate' ? vatSchemeOn(vat, p.end) : [...flat.segments.values()].at(-1)?.row;
  const flagged = Boolean(row?.limitedCostTrader);
  const share = limitedCostShare(rules.limitedCostYearly, p);
  const two = mulDivRound(Math.max(0, turnover), Math.round(rules.limitedCostTurnoverPercent * 100), 10_000);
  const below = turnover > 0 && (flat.goods < two || flat.goods < share);
  const money = (minor: number) => formatMoney(fromMinor(minor));
  const pounds = (n: number) => `£${n.toLocaleString('en-GB')}`;
  const over = income > toMinor(rules.leave);
  const warnings: string[] = joins.filter((j) => j.over && j.on >= p.start && j.on <= p.end).map(joinWarning);
  if (over) warnings.push(`Total income in the 12 months to ${formatDate(p.end)} is ${money(income)}, VAT included: over ${pounds(rules.leave)} at the anniversary of joining, the company must leave the Flat Rate Scheme (VAT Notice 733 para 12.2).`);
  if (below && !flagged) warnings.push(`It may be a limited cost business, which pays ${rules.limitedCostPercent}% whatever its sector: at most ${money(flat.goods)} of what the books show it bought could be relevant goods, under ${flat.goods < two ? `${rules.limitedCostTurnoverPercent}% of its flat rate turnover (${money(two)})` : `this period’s share of ${pounds(rules.limitedCostYearly)} a year (${money(share)})`} (VAT Notice 733 para 4.4). Services, capital goods, food and vehicle costs do not count.`);
  if (!below && flagged && turnover > 0) warnings.push(`It is set as a limited cost business, but up to ${money(flat.goods)} of what it bought could be relevant goods, enough to pass the test this period (VAT Notice 733 para 4.4): check what they were.`);
  if (flat.unmatchedDisposals) warnings.push('A fixed asset sold with VAT is taken as one whose VAT was reclaimed, so the VAT on the sale is accounted for in full outside the scheme (VAT Notice 733 para 15.9): no asset on the register is marked as leaving then. If its VAT was never reclaimed, mark the asset it was, and the sale goes in the flat rate turnover.');
  if (flat.capital.some((c) => c.reclaimed)) warnings.push(`VAT is reclaimed on capital goods bought for ${pounds(rules.capitalGoodsFrom)} or more in one purchase, VAT included. Goods to resell, hire out or use up within a year do not count, nor do services (VAT Notice 733 paras 15.1–15.2).`);
  if (flat.beforeJoining) warnings.push(`VAT of ${money(flat.beforeJoining)} on purchases invoiced under cash accounting, before the company joined the Flat Rate Scheme, and paid since is not reclaimed: it was not reclaimed before, as they were not paid, and under the scheme the flat rate allows for the VAT on purchases (VAT Notice 733 paras 9.3 and 15.2). Sales made before and paid since bear the flat rate, as the Notice says.`);
  if (flat.abroad) warnings.push('Sales supplied outside the UK are left out of the flat rate turnover (VAT Notice 733 para 6.3), their value before VAT in box 6.');
  const problems = [...flat.segments.values()].some((s) => !s.rate) ? ['The Flat Rate Scheme has no percentage: give its sector, its percentage, or that it is a limited cost business, in the VAT settings.'] : [];
  // What the books hold on VAT for these supplies, less what the return declares: the scheme's gain.
  const difference = w.posted - (w.box1 - w.box4);
  return {
    turnoverMethod: row?.turnoverMethod ?? 'cash',
    segments,
    turnover,
    vat: segments.reduce((x, s) => x + s.vat, 0),
    outside: { vat: flat.outsideVat, value: flat.outsideValue },
    capitalGoods: flat.capital,
    notReclaimed: flat.notReclaimed,
    joined: joins.filter((j) => j.on >= p.start && j.on <= p.end).map(({ on, turnover: t, limit, over: o }) => ({ on, turnover: t, limit, over: o })),
    limitedCost: { goods: flat.goods, percentOfTurnover: two, share, below, flagged },
    exit: { income, limit: rules.leave, over },
    difference,
    ...(difference && !problems.length ? { journal: { date: p.end, memo: `Flat Rate Scheme: VAT charged and paid against VAT declared, ${p.start} to ${p.end}`, lines: [{ ledger: 'vat', amount: fromMinor(difference) }, { ledger: 'turnover', amount: fromMinor(-difference) }] } } : {}),
    warnings,
    problems,
  };
}

/** Total income in a range, VAT included, sales of capital assets left out (Notice 733 para 12.2(a)): by payment, or by tax point under the basic method. */
function flatRateIncome(postings: readonly LedgerPosting[], opening: ReadonlySet<string>, basis: 'payment' | 'tax-point', from: ISODate, to: ISODate): number {
  let total = 0;
  const gains = gainJournals(postings);
  const onDisposals = new Set(postings.filter((p) => p.ledger === 'disposals').map((p) => lineKey(p.source)));
  for (const p of postings) {
    if (!(p.source.kind === 'row' || p.source.kind === 'personal' || (p.source.kind === 'journal' && !opening.has(p.source.id)))) continue;
    // Sales with no VAT treatment said count too: they are income, whatever their VAT.
    if (!(p.vat ? p.vat.side === 'output' && p.vat.treatment !== 'reverse-charge' && p.vat.treatment !== 'outside' : p.ledger === 'turnover') || p.ledger === 'interest-receivable' || onDisposals.has(lineKey(p.source)) || (p.source.kind === 'journal' && gains.has(p.source.id))) continue;
    const day = basis === 'tax-point' && p.invoicedOn && p.invoicedOn < p.date ? p.invoicedOn : p.date;
    if (day >= from && day <= to) total -= p.amount;
  }
  return total;
}

/** Joining the Flat Rate Scheme, against its limit: taxable turnover, VAT left out, in the 12 months before (pence). */
export interface FlatRateJoin {
  on: ISODate;
  turnover: number;
  /** Pounds. */
  limit: number;
  over: boolean;
}
/**
 * Each time a company joined the Flat Rate Scheme, with its taxable turnover in the 12 months before, VAT
 * and capital assets left out, against the limit for joining (Notice 733 paras 2.5 and 3.1). The test is of
 * the year ahead, so the year behind is a sign of it, never the answer.
 */
function flatRateJoiners(postings: readonly LedgerPosting[], opening: ReadonlySet<string>, vat: NonNullable<NonNullable<Company['books']>['vat']>): FlatRateJoin[] {
  return flatRateJoins(vat).map(({ on }) => {
    const t = taxableTurnover(postings, opening, addMonths(on, -12), addDays(on, -1));
    const limit = ruleOn(VAT_FLAT_RATE_RULES, on).join;
    return { on, turnover: t.sales + t.untreated, limit, over: t.sales + t.untreated > toMinor(limit) };
  });
}
const joinWarning = (j: FlatRateJoin): string =>
  `Taxable turnover in the 12 months before the company joined the Flat Rate Scheme on ${formatDate(j.on)} was ${formatMoney(fromMinor(j.turnover))}, VAT left out: a business may join only when it expects £${j.limit.toLocaleString('en-GB')} or less in the next year (VAT Notice 733 paras 2.5 and 3.1). Check that it could.`;

/** What to look at in a company's VAT schemes as they are set: joining the Flat Rate Scheme with more turnover than it allows. */
export function flatRateJoinWarnings(src: LedgerSource, company: Company, today: ISODate): string[] {
  const vat = company.books?.vat;
  if (!vat) return [];
  const opening = new Set(src.companyJournals(company.id).filter((j) => j.opening).map((j) => j.id));
  return flatRateJoiners(companyLedger(src, company.id, { until: today }).postings, opening, vat).filter((j) => j.over).map(joinWarning);
}

/** A return's nine boxes from its worked figures (boxes 1–5 pence, 6–9 whole pounds with the pence left out). */
function boxesOf(w: Worked): VatBoxView[] {
  const box3 = w.box1;
  const values: Record<VatBoxKey, { value: number; exact?: number; lines: VatBoxLine[]; unsupported?: true }> = {
    vatDueSales: { value: w.box1, lines: w.lines[1]! },
    vatDueAcquisitions: { value: 0, lines: [], unsupported: true },
    totalVatDue: { value: box3, lines: [] },
    vatReclaimedCurrPeriod: { value: w.box4, lines: w.lines[4]! },
    netVatDue: { value: Math.abs(box3 - w.box4), lines: [] },
    totalValueSalesExVAT: { value: poundsWithoutPence(w.box6), exact: w.box6, lines: w.lines[6]! },
    totalValuePurchasesExVAT: { value: poundsWithoutPence(w.box7), exact: w.box7, lines: w.lines[7]! },
    totalValueGoodsSuppliedExVAT: { value: 0, exact: 0, lines: [], unsupported: true },
    totalAcquisitionsExVAT: { value: 0, exact: 0, lines: [], unsupported: true },
  };
  return VAT_BOX_META.map((m) => ({ ...m, ...values[m.key] }));
}

const boxValue = (boxes: readonly VatBoxView[], key: VatBoxKey) => boxes.find((b) => b.key === key)!.value;

/** The nine boxes as a filing records them (pounds, boxes 6–9 whole): what the demo files, and what a CSV gives. */
export function vatFigures(boxes: readonly VatBoxView[]): VatBoxes {
  const pounds = (k: VatBoxKey) => (k === 'totalValueSalesExVAT' || k === 'totalValuePurchasesExVAT' || k === 'totalValueGoodsSuppliedExVAT' || k === 'totalAcquisitionsExVAT' ? boxValue(boxes, k) : fromMinor(boxValue(boxes, k)));
  return Object.fromEntries(VAT_BOX_META.map((m) => [m.key, pounds(m.key)])) as unknown as VatBoxes;
}

/** A filing's boxes in the units the comparison works in: 1–5 pence, 6–9 whole pounds. */
const filedUnits = (f: VatBoxes): Record<VatBoxKey, number> =>
  Object.fromEntries(VAT_BOX_META.map((m) => [m.key, m.box <= 5 ? toMinor(f[m.key]) : f[m.key]])) as Record<VatBoxKey, number>;

/** The date a ledger check is about, and the source it names, if any. */
function checkWhere(c: LedgerCheck): { date?: ISODate; source?: string } {
  const date = 'date' in c ? c.date : undefined;
  if ('source' in c) return { ...(date ? { date } : {}), source: sourceKey(c.source) };
  if (c.kind === 'vat-no-invoice') return { date: c.date, source: `personal:${c.transactionId}` };
  return date ? { date } : {};
}

/** Every VAT return of a company, worked out once each, oldest first, with what they were worked out from. */
function returnsOf({ src, company, today, ledger: given }: Omit<VatInput, 'period'>) {
  const books = company.books;
  if (!books) return undefined;
  const ledger = given ?? companyLedger(src, company.id, { until: today });
  const vat = books.vat;
  const periods = vatPeriodsOf(books, today);
  const opening = new Set(src.companyJournals(company.id).filter((j) => j.opening).map((j) => j.id));
  const worked = workOut(ledger.postings, periods, opening, vat, ledger.assets, books.incorporatedOn);
  const joins = vat ? flatRateJoiners(ledger.postings, opening, vat) : [];
  const first = books.ledgerFrom ?? books.incorporatedOn;
  const vatFilings = books.filings.filter((f): f is Extract<CompanyFiling, { kind: 'vat' }> => f.kind === 'vat');

  // The ledger checks that belong to each period: by the source its VAT is in, else by date; VAT on a
  // day the company was not registered belongs to the first return (or, after deregistration, the last).
  const checksOf = (i: number): LedgerCheck[] => {
    const p = periods[i]!;
    return ledger.checks.filter((c) => {
      if (!BLOCKING.has(c.kind)) return false;
      const where = checkWhere(c);
      if (c.kind === 'reg111') return i === 0;
      if (c.kind === 'vat-unregistered' && vat) return where.date! < vat.registeredFrom ? i === 0 : i === periods.length - 1 && Boolean(vat.deregisteredOn);
      if (where.source && worked.some((w) => w.sources.has(where.source!))) return worked[i]!.sources.has(where.source);
      return where.date !== undefined && where.date >= p.start && where.date <= p.end;
    });
  };

  // The cash accounting scheme ends with the first period whose 12 months reach its limit for leaving.
  let cashLimit: Extract<VatReturnCheck, { kind: 'cash-limit' }> | undefined;
  const views: VatReturnView[] = periods.map((p, i) => {
    const w = worked[i]!;
    const due = vatReturnDue(p, p.stagger);
    const inBooks = first <= p.end;
    const ended = p.end < today;
    const checks: VatReturnCheck[] = [];
    if (!ended) checks.push({ kind: 'not-ended', end: p.end });
    if (first > p.start) checks.push({ kind: 'not-in-books', ledgerFrom: first });
    if (inBooks) {
      for (const c of checksOf(i)) checks.push({ kind: 'ledger', check: c });
      const suspense = ledger.postings.filter((x) => x.ledger === 'suspense' && x.date >= p.start && x.date <= p.end).reduce((s, x) => s + x.amount, 0);
      if (suspense) checks.push({ kind: 'suspense', amount: suspense });
      // The cash accounting scheme's own limit: only while it is the scheme.
      if (vat && vatSchemeOn(vat, p.end).scheme === 'cash') {
        if (!cashLimit) {
          const leave = ruleOn(VAT_CASH_ACCOUNTING_RULES, p.end).leave;
          const turnover = cashTurnover(ledger.postings, opening, yearTo(p.end), p.end);
          if (turnover >= toMinor(leave)) cashLimit = { kind: 'cash-limit', periodEnd: p.end, turnover, limit: leave };
        }
        if (cashLimit) checks.push(cashLimit);
      }
    }
    const scheme = vat ? vatSchemeOn(vat, p.end) : undefined;
    const flat = inBooks && vat && (w.flat ?? (scheme?.scheme === 'flat-rate' ? emptyFlat() : undefined));
    const flatRate = flat && vat ? flatRateView(w, flat, p, vat, flatRateIncome(ledger.postings, opening, vatBasis(scheme!), yearTo(p.end), p.end), joins) : undefined;
    if (flatRate?.journal && sameJournal(src, company.id, flatRate.journal)) flatRate.journalPosted = true;
    const boxes = inBooks ? boxesOf(w) : boxesOf(emptyWorked());
    const box3 = boxValue(boxes, 'totalVatDue');
    const box4 = boxValue(boxes, 'vatReclaimedCurrPeriod');
    const filing = p.filing?.kind === 'vat' ? p.filing : undefined;
    const included = (filing?.corrections ?? []).reduce((s, c) => s + toMinor(c.amount), 0);
    const late = Boolean(filing && filing.filedOn > due);
    const ready = ended && inBooks && checks.length === 0 && !flatRate?.problems.length;
    const isFirst = i === 0;
    const isFinal = Boolean(vat?.deregisteredOn && p.end >= vatLastDay(vat)!);
    const row: VatPeriodRow = {
      start: p.start,
      end: p.end,
      due,
      stagger: p.stagger,
      status: filing ? (late ? 'filed-late' : 'filed') : !inBooks ? 'before-books' : !ended ? 'open' : ready ? 'ready' : 'not-ready',
      overdue: !filing && due < today && !(books.deadlinesFrom && due < books.deadlinesFrom),
      first: isFirst,
      final: isFinal,
      computed: inBooks ? signedNet({ box3, box4 }) : null,
      filed: filing?.figures ? toMinor(filing.figures.totalVatDue) - toMinor(filing.figures.vatReclaimedCurrPeriod) - included : null,
      ...(included ? { correctionsIncluded: included } : {}),
      ...(filing ? { filedOn: filing.filedOn, ...(filing.reference ? { reference: filing.reference } : {}), filingId: filing.id } : {}),
    };
    const notes: string[] = [];
    if (isFirst && w.lines[4]!.some((l) => l.counted === 'reg111' || l.date < p.start)) notes.push('It includes VAT claimed on goods and services bought before registration: treated as input tax of the first return (VAT Regulations 1995 reg 111(3); VAT Notice 731 para 3.2).');
    if (isFinal) notes.push(`The final return after deregistration also accounts for VAT on the stock and assets held then, when VAT on them was or could have been reclaimed and the VAT due on them is over £${ruleOn(VAT_DEREGISTRATION_ASSETS_RULES, p.end).limit.toLocaleString('en-GB')} (VAT Notice 700/11): not worked out here.`);
    if (w.lines[1]!.some((l) => l.counted === 'tax-point' && l.treatment === 'reverse-charge')) notes.push('A reverse charge dated outside the period is in it on its tax point: the end of the period of service it covers when that came before payment, or a year’s end for a continuous supply neither paid nor invoiced (VAT Regulations 1995 reg 82; Notice 700 para 15.12).');
    if (w.uncovered) notes.push(`${w.uncovered === 1 ? 'A reverse charge is' : `${w.uncovered} reverse charges are`} taken on the day paid, with no period said for the service: if the service ended before it was paid, its tax point was then (reg 82), perhaps in an earlier return. Say the period it covers on the coding.`);
    if (w.outsideSales) notes.push(`${w.outsideSales === 1 ? 'A sale' : `${w.outsideSales} sales`} on Sales coded outside the scope ${w.outsideSales === 1 ? 'is' : 'are'} counted in box 6 as supplied outside the UK, as the books read that before the treatment existed: code ${w.outsideSales === 1 ? 'it' : 'them'} “Supplied outside the UK”, or, if not a supply at all, move ${w.outsideSales === 1 ? 'it' : 'them'} off Sales.`);
    if (isFirst && w.lines[7]!.some((l) => l.counted === 'reg111')) notes.push('The amounts of those purchases are in box 7 beside their VAT in box 4: the VAT is treated as this return’s input tax.');
    if (inBooks && scheme && vatBasis(scheme) === 'tax-point') notes.push(`${scheme.scheme === 'standard' ? 'Under standard accounting' : 'With turnover by tax point'}, a sale${scheme.scheme === 'standard' ? ' or a purchase' : ''} counts on its tax point: the day it was invoiced, or paid if that came first (VATA 1994 s6(4); VAT Notice 700 section 14). One not paid yet is here only once the books have it: a journal on its invoice’s day against trade debtors or creditors, or its payment with the day it was invoiced.`);
    if (w.outstanding) notes.push(`${w.outstanding === 1 ? 'A supply' : `${w.outstanding} supplies`} not paid when the company stopped counting VAT by payments ${w.outstanding === 1 ? 'is' : 'are'} accounted for here, on the last day before the change (VAT Notice 731 para 6.4; 733 para 9.6). The further 6 months Notice 731 allows is not worked out.`);
    if (w.unpaidAtEnd) notes.push(`${w.unpaidAtEnd === 1 ? 'A supply' : `${w.unpaidAtEnd} supplies`} made before the company deregistered and paid after ${w.unpaidAtEnd === 1 ? 'is' : 'are'} accounted for here: the final return takes all outstanding VAT, paid or not (VAT Regulations 1995 reg 63(1); VAT Notice 731 para 6.12). One still unpaid is here only once the books have it.`);
    const { sales: early, purchases: earlyPaid } = w.paidFirst;
    if (early) notes.push(`${early === 1 ? 'A payment received' : `${early} payments received`} before the invoice, which is in a later period, ${early === 1 ? 'is' : 'are'} in this return: being paid first is the tax point, for the amount paid (VATA 1994 s6(4)).`);
    if (earlyPaid) notes.push(`${earlyPaid === 1 ? 'A purchase' : `${earlyPaid} purchases`} paid for before the invoice, which is in a later period, ${earlyPaid === 1 ? 'is' : 'are'} in this return, on the day paid (VATA 1994 s6(4)). Reclaim the VAT here only if the company holds the VAT invoice when it makes the return (VAT Regulations 1995 reg 29(2)); else in the return for the period it has it.`);
    if (flatRate) notes.push(...flatRate.problems, ...flatRate.warnings);
    let filed: VatFiledComparison | undefined;
    // Only a period the books cover whole is compared: part of one would differ by what is not in them.
    if (filing?.figures && first <= p.start) filed = compare(filing, boxes, w, due);
    if (filed && !filed.matches) row.differs = true;
    const latePayment = box3 > box4 && p.start >= VAT_PENALTY_POINTS_FROM ? latePaymentOf(due, box3 - box4) : undefined;
    return { period: row, boxes, direction: box3 > box4 ? 'pay' : box3 < box4 ? 'reclaim' : 'nil', inBooks, checks, ready, leftOut: inBooks ? w.leftOut : [], notes, scheme: scheme?.scheme ?? 'cash', ...(flatRate ? { flatRate } : {}), ...(filed ? { filed } : {}), ...(latePayment ? { latePayment } : {}) };
  });

  return { books, ledger, vat, periods, opening, vatFilings, views };
}

/**
 * A company's VAT returns from its books (FORMULAS.md §22, "VAT returns"): its VAT periods with their
 * state, the return asked for (or the next to file) with its boxes and working, the errors on returns
 * filed, penalty points information and taxable turnover against the thresholds. Undefined when its
 * books are not kept here.
 */
export function companyVat({ period: wanted, ...input }: VatInput): CompanyVatResponse | undefined {
  const worked = returnsOf(input);
  if (!worked) return undefined;
  const { company, today } = input;
  const { books, ledger, vat, periods, opening, vatFilings, views } = worked;

  // The return to file next: the earliest ended and not filed (that the books reach, and not settled
  // before they were kept here), else the one running.
  const from = books.deadlinesFrom;
  const next = views.find((v) => !v.period.filedOn && v.period.end < today && v.inBooks && !(from && v.period.due < from)) ?? views.find((v) => v.period.start <= today && v.period.end >= today);
  // A company deregistered with everything filed has no next return: its last is shown.
  const shown = wanted ? views.find((v) => v.period.end === wanted) : (next ?? views.at(-1));
  if (wanted && !shown) return undefined;

  const running = views.find((v) => v.period.start <= today && v.period.end >= today) ?? views.at(-1);
  return {
    company: { id: company.id, name: company.name },
    registration: vat ? { registeredFrom: vat.registeredFrom, scheme: vatSchemeOn(vat, today).scheme, schemes: [...(vat.schemeHistory?.[0]?.effectiveFrom === vat.registeredFrom ? [] : [{ from: vat.registeredFrom, scheme: vat.scheme }]), ...(vat.schemeHistory ?? []).map((r) => ({ from: r.effectiveFrom, scheme: r.scheme }))], ...(vat.deregisteredOn ? { deregisteredOn: vat.deregisteredOn } : {}), stagger: periods.at(-1)?.stagger ?? vat.schedule[0]!.stagger } : null,
    periods: views.map((v) => v.period),
    ...(next ? { next: next.period.end } : {}),
    ret: shown ?? null,
    corrections: corrections(views, vatFilings, running, today),
    penalties: vat ? penalties(views, vat.schedule, today, books.deadlinesFrom) : null,
    threshold: threshold(ledger.postings, opening, books, today),
    disclaimer: VAT_RETURN_DISCLAIMER,
  };
}

/**
 * A return filed against what the books give for its period: the filing's boxes 1 and 4 include the
 * corrections of earlier errors it says it made (positive in box 1, negative in box 4: VAT Notice
 * 700/12 para 6.6), so the books' boxes with those are what it should show. Never "corrected" here.
 */
function compare(filing: Extract<CompanyFiling, { kind: 'vat' }>, boxes: readonly VatBoxView[], w: Worked, due: ISODate): VatFiledComparison {
  const f = filedUnits(filing.figures!);
  const corrections = (filing.corrections ?? []).map((c) => ({ periodEnd: c.periodEnd, amount: toMinor(c.amount) }));
  const plus = corrections.reduce((s, c) => s + Math.max(0, c.amount), 0);
  const minus = corrections.reduce((s, c) => s - Math.min(0, c.amount), 0);
  const computed = Object.fromEntries(boxes.map((b) => [b.key, b.value])) as Record<VatBoxKey, number>;
  const expected = { ...computed };
  expected.vatDueSales += plus;
  expected.totalVatDue = expected.vatDueSales + expected.vatDueAcquisitions;
  expected.vatReclaimedCurrPeriod += minus;
  expected.netVatDue = Math.abs(expected.totalVatDue - expected.vatReclaimedCurrPeriod);
  const rows = VAT_BOX_META.map((m) => ({ box: m.box, key: m.key, filed: f[m.key], computed: computed[m.key], expected: expected[m.key], difference: f[m.key] - expected[m.key] }));
  const d = (box: number) => rows[box - 1]!.difference;
  const causes: string[] = [];
  const money = (minor: number) => formatMoney(fromMinor(Math.abs(minor)));
  const rcNet = Math.abs(w.reverseNet);
  // Boxes 6 and 7 are whole pounds: short by the reverse charge's value to within a pound.
  const shortBy = (box: number) => Math.abs(toMinor(d(box)) + rcNet) <= toMinor(1);
  if (w.reverseTax && d(1) === -w.reverseTax && d(4) === -w.reverseTax) {
    const values = shortBy(6) && shortBy(7);
    causes.push(`The reverse charge looks left out of the filing: boxes 1 and 4 are each ${money(w.reverseTax)} short, which nets to nothing (box 5 is the same)${values ? `, and boxes 6 and 7 about ${money(rcNet)} short` : ''}. A reverse charge goes in boxes 1, 4, 6 and 7 (VAT Notice 741A para 5.2).`);
  } else if (d(1) && d(1) === d(4)) causes.push(`Boxes 1 and 4 differ by the same ${money(d(1))}, so the net VAT is the same: VAT accounted both ways (a reverse charge, say) is in one and not the other.`);
  else {
    if (d(1) && !d(4)) causes.push('Only box 1 differs: sales VAT counted differently (a sale in another period, or a credit note), or a correction of an earlier return the filing included and this does not know of (record it below).');
    if (d(4) && !d(1)) causes.push('Only box 4 differs: input VAT counted differently (a purchase in another period, a claim without a VAT invoice), or a correction of an earlier return the filing included and this does not know of (record it below).');
  }
  if (!d(1) && !d(4) && (d(6) || d(7))) {
    if (Math.abs(d(6)) <= 1 && Math.abs(d(7)) <= 1) causes.push('Boxes 6 and 7 differ by a pound at most: the pence were rounded in the filing, not left out.');
    else causes.push('The VAT is the same; only the values before VAT differ: exempt, zero-rated or outside-the-scope items, or a reverse charge’s value, counted differently.');
  }
  if (d(3) !== d(1) + d(2)) causes.push('The filing’s box 3 is not its boxes 1 and 2 together.');
  const expectedNet = expected.totalVatDue - expected.vatReclaimedCurrPeriod;
  const filedNet = f.totalVatDue - f.vatReclaimedCurrPeriod;
  if (Math.sign(expectedNet) * Math.sign(filedNet) < 0) causes.push('Box 5 goes the other way: the books have VAT to ' + (expectedNet > 0 ? 'pay' : 'reclaim') + ', the filing to ' + (filedNet > 0 ? 'pay' : 'reclaim') + '.');
  return { filedOn: filing.filedOn, ...(filing.reference ? { reference: filing.reference } : {}), late: filing.filedOn > due, corrections, boxes: rows, matches: rows.every((r) => r.difference === 0), causes };
}

/**
 * The errors on returns filed, as the books find them, and how they may be corrected (VAT Notice
 * 700/45): for each filed return the books cover whole, the net VAT the books give (box 3 less box 4)
 * less what it declared for its own period (its boxes less the corrections of earlier returns it
 * included), its parts (output tax, input tax), what was corrected since (on later returns, or reported
 * separately), and what is left. The errors that count (in time, and from books with nothing to clear
 * for the period) add up to a net, which may go on the current return when it is within the limits.
 */
function corrections(views: readonly VatReturnView[], filings: readonly Extract<CompanyFiling, { kind: 'vat' }>[], running: VatReturnView | undefined, today: ISODate): VatCorrectionsView {
  const rules = ruleOn(VAT_ERROR_CORRECTION_RULES, today);
  const errors: VatErrorRow[] = [];
  let total = 0;
  for (const v of views) {
    const f = v.filed;
    if (!f || v.checks.some((c) => c.kind === 'not-in-books')) continue;
    const filing = filings.find((x) => x.periodEnd === v.period.end)!;
    const by = (k: VatBoxKey) => f.boxes.find((b) => b.key === k)!;
    const plus = f.corrections.reduce((s, c) => s + Math.max(0, c.amount), 0);
    const minus = f.corrections.reduce((s, c) => s - Math.min(0, c.amount), 0);
    // Output tax declared too little is due to HMRC; input tax claimed too much is too.
    const output = by('vatDueSales').computed - (by('vatDueSales').filed - plus);
    const input = by('vatReclaimedCurrPeriod').filed - minus - by('vatReclaimedCurrPeriod').computed;
    const error = output + input;
    if (!error) continue;
    const correctedBy: VatErrorRow['correctedBy'] = [
      ...filings.flatMap((x) => (x.corrections ?? []).filter((c) => c.periodEnd === v.period.end).map((c) => ({ kind: 'return' as const, periodEnd: x.periodEnd, amount: toMinor(c.amount) }))),
      ...(filing.disclosed ? [{ kind: 'separately' as const, on: filing.disclosed.on, amount: toMinor(filing.disclosed.amount), ...(filing.disclosed.reference ? { reference: filing.disclosed.reference } : {}) }] : []),
    ];
    const corrected = correctedBy.reduce((s, c) => s + c.amount, 0);
    const uncorrected = error - corrected;
    // Each part has its own 4 years (para 4.7): output tax, and input tax claimed too much, from the
    // period's end; input tax under-claimed (input < 0) from the return's due day.
    const outputUntil = vatCorrectionDeadline(v.period.end, v.period.due, false);
    const inputUntil = vatCorrectionDeadline(v.period.end, v.period.due, input < 0);
    const outputInTime = !output || today <= outputUntil;
    const inputInTime = !input || today <= inputUntil;
    const outOfTime = !(output && outputInTime) && !(input && inputInTime);
    const unsettled = v.checks.length > 0;
    // What counts: the parts in time, less what was corrected (never past nothing, either way).
    const inTime = (output && outputInTime ? output : 0) + (input && inputInTime ? input : 0);
    // A net correction settles both parts together. Once output expires, a payment
    // towards it cannot increase the amount of input tax still to claim.
    const left = !uncorrected ? 0 : inTime - (outputInTime ? corrected : Math.min(0, corrected));
    const counted = unsettled || outOfTime || Math.sign(left) !== Math.sign(inTime) ? 0 : left;
    total += counted;
    errors.push({ start: v.period.start, end: v.period.end, due: v.period.due, error, output, input, correctedBy, uncorrected, counted, runningTotal: total, outputUntil, inputUntil, outOfTime, unsettled });
  }
  // The final return can still be shown after deregistration. Once filed it cannot take a correction.
  const on = running && !running.period.filedOn ? { start: running.period.start, end: running.period.end, box6: boxValue(running.boxes, 'totalValueSalesExVAT'), provisional: !running.ready } : undefined;
  const chosen = total && on ? vatCorrectionMethod(total, on.box6, today) : undefined;
  return { errors, net: total, ...(on ? { on } : {}), method: chosen?.method ?? (total ? 'separately' : 'none'), limit: chosen?.limit ?? null, maxMinor: chosen?.maxMinor ?? (on ? toMinor(rules.limit) : 0), rules: { from: rules.from, limit: rules.limit, upperLimit: rules.upperLimit, box6Percent: rules.box6Percent, years: rules.years } };
}

/**
 * HMRC's late submission penalty points, as information (FORMULAS.md §22, "VAT returns"): every return
 * filed after its due day, or not filed with its day passed, under the regime of its period (points from
 * periods starting on 1 January 2023, the default surcharge before; the first and final returns never
 * take a point); when each point would expire below the threshold; how many would still count today if
 * the threshold was never reached; and each change of frequency with HMRC's adjustment. Not HMRC's count.
 */
function penalties(views: readonly VatReturnView[], schedule: NonNullable<NonNullable<Company['books']>['vat']>['schedule'], today: ISODate, settledBefore: ISODate | undefined): VatPenaltyView {
  const r = ruleOn(VAT_PENALTY_RULES, today);
  const now = views.find((v) => v.period.start <= today && v.period.end >= today) ?? views.at(-1);
  // The column of Sch 24 para 2's table goes by the period's length.
  const frequency = now ? vatFrequencyOfPeriod(now.period) : vatFrequencyOf(schedule.at(-1)!.stagger);
  const late: VatPenaltyView['late'] = [];
  for (const v of views) {
    const p = v.period;
    // Not filed and due before the books were kept here (`deadlinesFrom`): settled then, as the deadlines take it.
    const isLate = p.filedOn ? p.filedOn > p.due : p.due < today && !(settledBefore && p.due < settledBefore);
    if (!isLate) continue;
    const excluded = p.first ? ('first' as const) : p.final ? ('final' as const) : undefined;
    const regime = p.start < VAT_PENALTY_POINTS_FROM ? ('surcharge' as const) : excluded ? ('excluded' as const) : ('points' as const);
    late.push({ start: p.start, end: p.end, due: p.due, filedOn: p.filedOn ?? null, days: diffDays(p.due, p.filedOn ?? today), expires: vatPointExpiry(p.due), regime, ...(excluded ? { excluded } : {}) });
  }
  const sorted = [...schedule].sort((a, b) => a.from.localeCompare(b.from));
  const changes: VatPenaltyView['changes'] = [];
  for (let i = 1; i < sorted.length; i++) {
    const was = vatFrequencyOf(sorted[i - 1]!.stagger);
    const to = vatFrequencyOf(sorted[i]!.stagger);
    if (was !== to && sorted[i]!.from >= VAT_PENALTY_POINTS_FROM) changes.push({ from: sorted[i]!.from, was, to, adjustment: r.frequencyChange[was][to] });
  }
  return {
    from: VAT_PENALTY_POINTS_FROM,
    frequency,
    rules: { thresholds: r.thresholds, penalty: r.penalty, expiryMonths: r.expiryMonths, complianceMonths: r.complianceMonths, outstandingMonths: r.outstandingMonths, frequencyChange: r.frequencyChange },
    late,
    live: late.filter((l) => l.regime === 'points' && l.expires >= today).length,
    changes,
  };
}

/**
 * Taxable turnover in the 12 months to a day, from the books (VATA 1994 Sch 1 para 1; GOV.UK, "When to
 * register"): sales at the standard, reduced or zero rate, and sales coded with no VAT treatment (counted
 * as taxable, since nothing says they are exempt or outside the scope), but not those exempt or outside
 * the scope, nor supplies of the company's capital assets (`disposals`, Sch 1 para 1(7)); and the value
 * of services received from abroad under the reverse charge (VAT Notice 741A para 5.7). Sales use the
 * posting date. Reverse charges use the same tax point as the return (VAT Regulations 1995 reg 82).
 */
export function taxableTurnover(postings: readonly LedgerPosting[], opening: ReadonlySet<string>, from: ISODate, to: ISODate): VatThresholdView['parts'] & { capital: number } {
  const parts = { sales: 0, untreated: 0, reverseCharge: 0, capital: 0 };
  const gains = gainJournals(postings);
  for (const p of postings) {
    if (!(p.source.kind === 'row' || p.source.kind === 'personal' || (p.source.kind === 'journal' && !opening.has(p.source.id) && !gains.has(p.source.id)))) continue;
    if (p.vat?.treatment === 'reverse-charge') {
      if (p.vat.part !== 'net') continue;
      const point = reverseChargeTaxPoint(p.date, p.source.kind !== 'journal', p.covers, p.invoicedOn);
      if (point >= from && point <= to) parts.reverseCharge += p.amount;
      continue;
    }
    if (p.date < from || p.date > to) continue;
    const entry = ledgerCode(p.ledger);
    // Interest is exempt whatever a coding says, so never taxable turnover.
    if (entry?.kind !== 'income' || p.ledger === 'interest-receivable') continue;
    const taxable = !p.vat || (p.vat.part === 'net' && (p.vat.treatment === 'standard' || p.vat.treatment === 'reduced' || p.vat.treatment === 'zero'));
    if (!taxable) continue;
    if (p.ledger === 'disposals') parts.capital -= p.amount;
    else if (!p.vat) parts.untreated -= p.amount;
    else parts.sales -= p.amount;
  }
  return parts;
}

/** Taxable supplies for the cash accounting scheme's limit (Notice 731 para 2.5): sales, the disposal of stock and capital assets included; not services received. */
function cashTurnover(postings: readonly LedgerPosting[], opening: ReadonlySet<string>, from: ISODate, to: ISODate): number {
  const t = taxableTurnover(postings, opening, from, to);
  return t.sales + t.untreated + t.capital;
}

/** The late payment penalties on `minor` unpaid from `due` (VAT_LATE_PAYMENT_RULES), or null rates before the first row. */
function latePaymentOf(due: ISODate, minor: number): NonNullable<VatReturnView['latePayment']> {
  const r = due >= VAT_LATE_PAYMENT_RULES[0]!.from ? ruleOn(VAT_LATE_PAYMENT_RULES, due) : undefined;
  if (!r) return { due, rates: null, atFirst: 0, atSecond: 0 };
  const { from: _from, ...rates } = r;
  const atFirst = mulDivRound(minor, r.firstPercent, 100);
  return { due, rates, atFirst, atSecond: atFirst + mulDivRound(minor, r.secondPercent, 100) };
}

function threshold(postings: readonly LedgerPosting[], opening: ReadonlySet<string>, books: NonNullable<Company['books']>, today: ISODate): VatThresholdView {
  const to = today;
  const from = yearTo(to);
  const { capital: _capital, ...parts } = taxableTurnover(postings, opening, from, to);
  const t = vatThresholdsOn(to);
  const c = ruleOn(VAT_CASH_ACCOUNTING_RULES, to);
  const cash = cashTurnover(postings, opening, from, to);
  const months: VatThresholdView['months'] = [];
  for (let k = 12; k >= 1; k--) {
    const end = endOfMonth(addMonths(startOfMonth(today), -k));
    const m = taxableTurnover(postings, opening, startOfMonth(addMonths(end, -11)), end);
    const tm = vatThresholdsOn(end);
    months.push({ end, taxable: m.sales + m.untreated + m.reverseCharge, registration: tm.registration, deregistration: tm.deregistration });
  }
  const vat = books.vat;
  return {
    from,
    to,
    taxable: parts.sales + parts.untreated + parts.reverseCharge,
    parts,
    registration: t.registration,
    deregistration: t.deregistration,
    thresholdsFrom: t.from,
    months,
    partial: (books.ledgerFrom ?? books.incorporatedOn) > from,
    registered: Boolean(vat && vat.registeredFrom <= to && !(vat.deregisteredOn && vat.deregisteredOn <= to)),
    cash: { turnover: cash, join: c.join, leave: c.leave, over: cash >= toMinor(c.leave) },
  };
}

/** A VAT return as CSV: its period, the nine boxes as they are filed, and the disclaimer last. */
export function vatReturnCsv(company: Pick<Company, 'name'>, ret: VatReturnView, cell: (v: string | number) => string): string {
  const lines = ['box,description,value'];
  for (const b of ret.boxes) lines.push([String(b.box), b.label, b.box <= 5 ? fromMinor(b.value).toFixed(2) : String(b.value)].map(cell).join(','));
  lines.push('', ['company', company.name].map(cell).join(','), ['period', `${ret.period.start} to ${ret.period.end}`].map(cell).join(','), ['due', ret.period.due].map(cell).join(','));
  lines.push(['box 5 is', ret.direction === 'pay' ? 'to pay' : ret.direction === 'reclaim' ? 'to reclaim' : 'nil'].map(cell).join(','));
  lines.push(['state', ret.period.status].map(cell).join(','));
  lines.push(['scheme', VAT_SCHEME_LABELS[ret.scheme]].map(cell).join(','));
  for (const s of ret.flatRate?.segments ?? []) lines.push(['flat rate', `${s.percent}% of ${fromMinor(s.turnover).toFixed(2)} turnover, VAT included`].map(cell).join(','));
  const checks = `${ret.checks.length} check${ret.checks.length === 1 ? '' : 's'} to clear (see the VAT tab)`;
  if (!ret.ready) lines.push(cell(ret.period.filedOn ? `Filed; the books have ${checks}.` : `Not ready to file: ${checks}.`));
  lines.push(cell('Boxes 1 to 5 are in pounds and pence; boxes 6 to 9 in whole pounds, the pence left out. Boxes 2, 8 and 9 (goods between Northern Ireland and the EU) are not supported here.'));
  lines.push('', cell(VAT_RETURN_DISCLAIMER));
  return lines.join('\n') + '\n';
}

// ─── Returns filed, when a company's books change ─────────────────────────────────────────────────────

/**
 * The VAT returns filed that a change to a company's books would move: each whose period would be worked
 * out by another scheme, whose boxes would come out differently, or whose period would no longer be one of
 * the company's. A return filed is a record: what it was worked out by never changes under it unsaid, or
 * the difference would be offered as an error to correct on the next (FORMULAS.md §22, "Schemes").
 */
export function filedVatChanges(src: LedgerSource, before: Company, after: Company, today: ISODate): FiledVatChange[] {
  const filed = (before.books?.filings ?? []).filter((f) => f.kind === 'vat');
  if (!filed.length) return [];
  const of = (company: Company) => {
    const views = returnsOf({ src: sourceWith(src, { company }), company, today })?.views ?? [];
    return new Map(views.map((v) => [v.period.end, { start: v.period.start, scheme: v.scheme, boxes: v.boxes }]));
  };
  const [was, now] = [of(before), of(after)];
  return filed.flatMap((f): FiledVatChange[] => {
    const [a, b] = [was.get(f.periodEnd), now.get(f.periodEnd)];
    if (!a) return [];
    if (!b || a.start !== b.start) return [{ periodEnd: f.periodEnd, gone: true }];
    const boxes = a.boxes.flatMap((x, i) => (x.value === b.boxes[i]!.value ? [] : [{ box: x.box, before: x.value, after: b.boxes[i]!.value }]));
    if (a.scheme === b.scheme && !boxes.length) return [];
    return [{ periodEnd: f.periodEnd, ...(a.scheme === b.scheme ? {} : { scheme: { before: a.scheme, after: b.scheme } }), ...(boxes.length ? { boxes } : {}) }];
  });
}

/** Those changes in words, for a refusal. */
export function filedVatChangeText(name: string, changes: readonly FiledVatChange[]): string {
  const each = changes.map((c) => {
    if (c.gone) return `the return to ${formatDate(c.periodEnd)} would no longer be for one of its VAT periods`;
    const said = [...(c.scheme ? [`${VAT_SCHEME_LABELS[c.scheme.before].split(':')[0]} would become ${VAT_SCHEME_LABELS[c.scheme.after].split(':')[0]}`] : []), ...(c.boxes ?? []).filter((b) => b.box === 1 || b.box === 4).map((b) => `box ${b.box} ${formatMoney(fromMinor(b.before))} would become ${formatMoney(fromMinor(b.after))}`)];
    return `the return to ${formatDate(c.periodEnd)}${said.length ? `: ${said.join(', ')}` : ' (boxes 6 to 9)'}`;
  });
  return `This would change what ${name}’s VAT returns already filed are worked out from: ${each.join('; ')}. What was filed was right under the scheme it was filed by, so a change of scheme starts after the last return filed.`;
}
