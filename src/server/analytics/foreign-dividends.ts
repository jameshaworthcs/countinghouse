// The year's dividends by where a return puts them (docs/FORMULAS.md §20, "Foreign dividends on a platform"):
// UK ones in TR 3 box 4, and foreign ones by the country of the company that paid them, on the Foreign page or
// in TR 3 boxes 6 and 7. The country is the ISIN's, on a payment or on its document. Those in a currency with
// no exchange rate are split the same way, so each has a box of its own to give it in pounds. Read by the
// return for its boxes, by what it says of other currencies, and by the band.

import type { AllowanceLine, ReturnTrace } from '../../shared/api';
import { formatDate } from '../../shared/dates';
import { isinsIn } from '../../shared/isin';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor, withShareText } from '../../shared/ownership';
import type { Account, Figure, ReturnEntry, Transaction } from '../../shared/schema';
import { taxWithheld } from '../../shared/trades';
import { TREATY_DIVIDEND_RATE, TREATY_DIVIDEND_RATES, type TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import type { Dividends, Records, Unplaced } from './allowances';
import { figureGbp, fxBookOf, gbpMinor, hasRate, mySumGbp, rowGbp, type FigureAmount } from './fx';
import { DOCUMENT_TOLERANCE } from './joint-documents';

const inYear = (d: string | undefined, ty: TaxYear) => Boolean(d && d >= ty.start && d <= ty.end);

/** ISIN country prefixes and the three-letter codes the Foreign pages use, which are also their rows' keys. */
const COUNTRY: Record<string, string> = { US: 'USA', CA: 'CAN', IE: 'IRL', CH: 'CHE', NL: 'NLD', DE: 'DEU', FR: 'FRA', JP: 'JPN', AU: 'AUS', LU: 'LUX', KY: 'CYM', BM: 'BMU', JE: 'JEY', GG: 'GGY', IM: 'IMN', AN: 'CUW', DK: 'DNK', SE: 'SWE', NO: 'NOR', ES: 'ESP', IT: 'ITA', BE: 'BEL', FI: 'FIN', HK: 'HKG', SG: 'SGP', TW: 'TWN', KR: 'KOR', CN: 'CHN', IN: 'IND', BR: 'BRA', IL: 'ISR', MX: 'MEX', ZA: 'ZAF' };

/** The rest of the countries HMRC lists (SA106 notes, "Country or territory list"). */
const OTHER_COUNTRY: Record<string, string> = {
  AD: 'AND', AE: 'ARE', AF: 'AFG', AG: 'ATG', AI: 'AIA', AL: 'ALB', AM: 'ARM', AO: 'AGO', AR: 'ARG', AS: 'ASM', AT: 'AUT', AW: 'ABW', AZ: 'AZE',
  BA: 'BIH', BB: 'BRB', BD: 'BGD', BF: 'BFA', BG: 'BGR', BH: 'BHR', BI: 'BDI', BJ: 'BEN', BN: 'BRN', BO: 'BOL', BQ: 'BES', BS: 'BHS', BT: 'BTN',
  BW: 'BWA', BY: 'BLR', BZ: 'BLZ', CC: 'CCK', CD: 'COD', CF: 'CAF', CG: 'COG', CI: 'CIV', CK: 'COK', CL: 'CHL', CM: 'CMR', CO: 'COL', CR: 'CRI',
  CU: 'CUB', CV: 'CPV', CW: 'CUW', CX: 'CXR', CY: 'CYP', CZ: 'CZE', DJ: 'DJI', DM: 'DMA', DO: 'DOM', DZ: 'DZA', EC: 'ECU', EE: 'EST', EG: 'EGY',
  ER: 'ERI', ET: 'ETH', FJ: 'FJI', FK: 'FLK', FM: 'FSM', FO: 'FRO', GA: 'GAB', GD: 'GRD', GE: 'GEO', GF: 'GUF', GH: 'GHA', GI: 'GIB', GL: 'GRL',
  GM: 'GMB', GN: 'GIN', GP: 'GLP', GQ: 'GNQ', GR: 'GRC', GT: 'GTM', GU: 'GUM', GW: 'GNB', GY: 'GUY', HN: 'HND', HR: 'HRV', HT: 'HTI', HU: 'HUN',
  ID: 'IDN', IQ: 'IRQ', IR: 'IRN', IS: 'ISL', JM: 'JAM', JO: 'JOR', KE: 'KEN', KG: 'KGZ', KH: 'KHM', KI: 'KIR', KM: 'COM', KN: 'KNA', KP: 'PRK',
  KW: 'KWT', KZ: 'KAZ', LA: 'LAO', LB: 'LBN', LC: 'LCA', LI: 'LIE', LK: 'LKA', LR: 'LBR', LS: 'LSO', LT: 'LTU', LV: 'LVA', LY: 'LBY', MA: 'MAR',
  MC: 'MCO', MD: 'MDA', ME: 'MNE', MG: 'MDG', MH: 'MHL', MK: 'MKD', ML: 'MLI', MM: 'MMR', MN: 'MNG', MO: 'MAC', MP: 'MNP', MQ: 'MTQ', MR: 'MRT',
  MS: 'MSR', MT: 'MLT', MU: 'MUS', MV: 'MDV', MW: 'MWI', MY: 'MYS', MZ: 'MOZ', NA: 'NAM', NC: 'NCL', NE: 'NER', NF: 'NFK', NG: 'NGA', NI: 'NIC',
  NP: 'NPL', NR: 'NRU', NU: 'NIU', NZ: 'NZL', OM: 'OMN', PA: 'PAN', PE: 'PER', PF: 'PYF', PG: 'PNG', PH: 'PHL', PK: 'PAK', PL: 'POL', PM: 'SPM',
  PN: 'PCN', PR: 'PRI', PT: 'PRT', PW: 'PLW', PY: 'PRY', QA: 'QAT', RE: 'REU', RO: 'ROU', RS: 'SRB', RU: 'RUS', RW: 'RWA', SA: 'SAU', SB: 'SLB',
  SC: 'SYC', SD: 'SDN', SH: 'SHN', SI: 'SVN', SJ: 'SJM', SK: 'SVK', SL: 'SLE', SM: 'SMR', SN: 'SEN', SO: 'SOM', SR: 'SUR', SS: 'SSD', ST: 'STP',
  SV: 'SLV', SX: 'SXM', SY: 'SYR', SZ: 'SWZ', TC: 'TCA', TD: 'TCD', TG: 'TGO', TH: 'THA', TJ: 'TJK', TK: 'TKL', TL: 'TLS', TM: 'TKM', TN: 'TUN',
  TO: 'TON', TR: 'TUR', TT: 'TTO', TV: 'TUV', TZ: 'TZA', UA: 'UKR', UG: 'UGA', UY: 'URY', UZ: 'UZB', VA: 'VAT', VC: 'VCT', VE: 'VEN', VG: 'VGB',
  VI: 'VIR', VN: 'VNM', VU: 'VUT', WF: 'WLF', WS: 'WSM', XK: 'XKX', YE: 'YEM', YT: 'MYT', ZM: 'ZMB', ZW: 'ZWE',
};
/**
 * The three-letter code of a row's country, for the Foreign page; undefined when HMRC lists none (an ISIN that begins
 * XS is no country's). A row outside `COUNTRY` keeps the ISIN's two letters as its key, which your figures for it are
 * saved under.
 */
export const countryCode = (country: string): string | undefined => (country.length === 3 ? country : OTHER_COUNTRY[country]);

/** The country a row on the Foreign page is of, as its column A has it: your own code, else the row's. Its boxes and its rate stay under the row's key. */
export const countryShown = (entries: Entries, country: string): string => {
  const yours = entries[`SA106:${country}:A`]?.value;
  return typeof yours === 'string' ? yours : (countryCode(country) ?? country);
};

const isinOfRow = (t: Transaction): string | undefined => (typeof t.raw?.['ISIN'] === 'string' ? t.raw['ISIN'] : undefined);
/** The ISIN of a document: the one it gives as that, else the only one printed on it. */
export function isinOfFigure(f: Figure): string | undefined {
  const attributes = Object.entries(f.attributes ?? {});
  const [own] = isinsIn(attributes.filter(([k]) => /^isin$/i.test(k)).map(([, v]) => v).join(' '));
  const printed = isinsIn([f.label, f.payer, f.payerReference, ...attributes.map(([, v]) => v)].join(' '));
  return own ?? (printed.length === 1 ? printed[0] : undefined);
}
/** The code of a foreign country; undefined for the UK, or with no ISIN to say. */
function foreignCountry(isin: string | undefined): string | undefined {
  const cc = isin?.slice(0, 2).toUpperCase();
  return !cc || cc === 'GB' ? undefined : (COUNTRY[cc] ?? cc);
}

/** Tax taken off a payment, in the currency it was turned into pounds from (or would be), on the day it was paid. */
export type TaxTaken = FigureAmount & { label: string; accountId: string };
const taxOf = (t: Transaction, account: Account, tax: { amount: number; currency: string }): TaxTaken => ({ ...tax, date: t.date, label: account.name, accountId: account.id });
/** Tax in none of the figures, for want of an exchange rate. */
const taxLeftText = (t: TaxTaken) => `${formatMoney(t.amount, { currency: t.currency })} of tax was taken off the dividend paid on ${formatDate(t.date!, { year: true })}, and is in none of these figures: ${t.currency} has no exchange rate in Settings. Add one, or enter the dividends with the tax, and the tax, in pounds.`;

/** The tax taken off a payment: in its account's currency at the payment's own rate; else, when it gives none, as it is printed. */
function taxTaken(t: Transaction, account: Account): { amount: number; currency: string } {
  const tax = taxWithheld({ ...t, currency: account.currency });
  if (!tax) return { amount: 0, currency: account.currency };
  return tax.rate ? { amount: tax.amount * tax.rate, currency: account.currency } : tax;
}

/**
 * A payment with the tax taken off it, all of it whoever's account it is: in its account's own currency, and
 * in pounds at the rate for the day it was paid. `taxFrom`: the tax those pounds came from, when it was not in
 * pounds already. `taxLeft`: tax in neither, as its currency has no exchange rate.
 */
export function grossOf(store: Store, t: Transaction, account: Account): { own: number; pounds: number; taxPounds: number; taxFrom?: TaxTaken; taxLeft?: { amount: number; currency: string } } {
  const tax = taxTaken(t, account);
  const inPounds = gbpMinor({ amount: tax.amount, date: t.date }, tax, store);
  const taxPounds = inPounds ?? 0;
  const rate = fxBookOf(store).rateOn(account.currency, t.date)?.rate;
  const ownTax = tax.currency === account.currency ? toMinor(tax.amount) : rate ? Math.round(taxPounds / rate) : 0;
  return { own: toMinor(t.amount) + ownTax, pounds: rowGbp(store, t) + taxPounds, taxPounds, ...(taxPounds && tax.currency !== 'GBP' ? { taxFrom: taxOf(t, account, tax) } : {}), ...(inPounds === null && tax.currency !== account.currency ? { taxLeft: tax } : {}) };
}

export interface ForeignRow {
  country: string;
  isins: string[];
  /** In pounds: the dividends with the tax taken off them, and that tax. */
  grossMinor: number;
  taxMinor: number;
  /** That tax payment by payment, with the dividend it was taken off; null when that is in no pounds. */
  payments: { grossMinor: number | null; taxMinor: number }[];
  trace: ReturnTrace[];
  /** What the pounds rest on, and the tax in them that was turned into pounds, in the currency it was turned from. */
  counted: Records;
  taxed: TaxTaken[];
  /** In a currency with no exchange rate, so in none of it: the dividends with their tax, and the tax, each in its own currency. */
  left: Records;
  leftTax: TaxTaken[];
  /** Payments in such a currency that a statement in pounds stands for: they are counted, in TR 3 box 4 with the rest of it, but not by country. */
  stated: { rows: Transaction[]; by: string[] };
  /** Documents for you to check, in none of it. */
  unsure: Unplaced[];
  /** What is not settled about documents that are in it (a joint account's). */
  doubts: string[];
}

/** Whether some of a country's dividends, or of the tax taken off them, are not in pounds here: how much they come to is not known. */
const partKnown = (r: ForeignRow) => Boolean(r.left.rows.length || r.left.figures.length || r.leftTax.length || r.stated.rows.length || r.unsure.length);

/**
 * Dividends paid on a trading platform, by the ISIN each payment carries: GB ones are UK dividends,
 * the rest foreign, by country, with the withholding tax taken off them (in pounds at the payment's
 * exchange rate). The platform's credit is after that tax, so the dividend is the credit plus the
 * tax. Used only when the payments add up, within 5p, to the platform's statement for the year.
 *
 * With no exchange rate, every payment with a foreign ISIN is its country's, whatever statement it is in:
 * what it comes to is yours to give there. `box4`: what is left for TR 3 box 4, the same way.
 */
export function foreignDividends(store: Store, ty: TaxYear, dividends: Dividends) {
  const { lines } = dividends;
  /** The share a document is about; none for a period statement whose payments carry an ISIN of their own, or any document over several ISIN-bearing payments: they say. */
  const isinOf = (f: Figure) => ((dividends.held.get(f) ?? []).filter(isinOfRow).length > (f.accountId && f.periodStart && f.periodEnd && f.periodStart < f.periodEnd ? 0 : 1) ? undefined : isinOfFigure(f));
  /** The lines split by country: the UK part of each. */
  const split = new Map<AllowanceLine, { ukMinor: number; uk: Transaction[] }>();
  const rows = new Map<string, ForeignRow>();
  const rowOf = (country: string) => rows.get(country) ?? rows.set(country, { country, isins: [], grossMinor: 0, taxMinor: 0, payments: [], trace: [], counted: { rows: [], figures: [] }, taxed: [], left: { rows: [], figures: [] }, leftTax: [], stated: { rows: [], by: [] }, unsure: [], doubts: [] }).get(country)!;
  const named = (row: ForeignRow, isin: string) => {
    if (!row.isins.includes(isin)) row.isins.push(isin);
  };
  let note: string | undefined;
  /** Platform dividends that could not be split by country, so stay in TR 3 box 4: each said, never hidden. */
  const unsplit: string[] = [];
  const seen = new Set<string>();
  /** Tax taken off UK companies' dividends, in box 4 with them: turned into pounds, and with no rate to be. */
  const ukTax: { taxed: TaxTaken[]; left: TaxTaken[] } = { taxed: [], left: [] };
  /** Documents whose whole line is a country's, by the ISIN they print. */
  const placed = new Set<Figure>();
  for (const [i, l] of lines.entries()) {
    // A document that names the share is that company's country's.
    const document = dividends.counted[i]!.document;
    const isin = document && isinOf(document);
    const of = foreignCountry(isin);
    if (of) {
      const row = rowOf(of);
      named(row, isin!);
      row.grossMinor += toMinor(l.amount);
      row.counted.rows.push(...dividends.counted[i]!.rows);
      row.counted.figures.push(...dividends.counted[i]!.figures);
      row.trace.push({ label: l.label, amount: l.amount, ...(l.date ? { date: l.date } : {}), ref: { type: 'figure', id: document!.id } });
      if (dividends.counted[i]!.doubt) row.doubts.push(dividends.counted[i]!.doubt);
      split.set(l, { ukMinor: 0, uk: [] });
      placed.add(document!);
      continue;
    }
    const account = l.accountId ? store.account(l.accountId) : undefined;
    if (!account || seen.has(account.id)) continue;
    seen.add(account.id);
    // Each line of the account once: a statement stands for its payments, else the payments are the line.
    const c = dividends.counted[i]!;
    const ofAccount = lines.filter((x) => x.accountId === account.id);
    const lineTotal = ofAccount.reduce((a, x) => a + toMinor(x.amount), 0);
    const credits = store.transactions(account.id).filter((t) => inYear(t.date, ty) && t.amount > 0 && /^dividend/i.test(String(t.raw?.['Action'] ?? t.description)));
    const paid = credits.filter(isinOfRow);
    if (account.type !== 'gia' && !paid.length) continue;
    // A statement with no exchange rate counts by its payments, so they are the line.
    const statement = ofAccount.some((x) => x.source === 'figure') && (!c.rows.length || c.byPayment === true);
    if (paid.length && !hasRate(store, account.currency)) {
      unsplit.push(`${formatMoney(fromMinor(lineTotal))} of dividends in ${account.name} could not be split by country, as its payments are in ${account.currency}, which has no exchange rate in Settings`);
      continue;
    }
    if (!paid.length || ofAccount.length > 1 || (!statement && (paid.length !== credits.length || mySumGbp(store, paid) !== lineTotal))) {
      unsplit.push(`${formatMoney(fromMinor(lineTotal))} of dividends in ${account.name} could not be split by the country of the company that paid them`);
      continue;
    }
    const payments = paid.map((t) => ({ t, country: foreignCountry(isinOfRow(t)), ...grossOf(store, t, account) }));
    if (statement) {
      // Only when the payments are the statement's dividends: else leave the line as it is. Whole, and in the
      // account's own money when the statement is: in pounds each would be rounded, or at its own day's rate.
      const f = c.document!;
      const own = f.currency === account.currency;
      const whole = payments.reduce((x, p) => x + (own ? p.own : p.pounds), 0);
      const total = c.yours ? applyShareMinor(whole, account) : whole;
      const stated = own ? toMinor(f.amount) : figureGbp(store, f);
      const money = (minor: number) => formatMoney(fromMinor(minor), own ? { currency: f.currency } : {});
      if (Math.abs(total - stated) > DOCUMENT_TOLERANCE) {
        unsplit.push(`${account.name}: its payments add up to ${money(total)} with the tax taken off them, not the statement’s ${money(stated)}, so its dividends are not split by country`);
        continue;
      }
      if (total !== stated) note = `${account.name}: its payments add up to ${money(total)} with the tax taken off them, the statement says ${money(stated)}; the difference is rounding`;
    }
    // Then your share of each on a joint account, on the running total, country by country: so they add up to
    // your share of it all, and none is out by more than a penny.
    const order = [...new Set([undefined, ...payments.map((p) => p.country)])];
    const running = { gross: 0, tax: 0 };
    const next = (key: 'gross' | 'tax', minor: number) => {
      const before = applyShareMinor(running[key], account);
      running[key] += minor;
      return applyShareMinor(running[key], account) - before;
    };
    let ukMinor = 0;
    for (const p of order.flatMap((country) => payments.filter((x) => x.country === country))) {
      const [gross, taxMinor] = [next('gross', p.pounds), next('tax', p.taxPounds)];
      const taxLeft = p.taxLeft && taxOf(p.t, account, p.taxLeft);
      if (!p.country) {
        ukMinor += gross;
        if (p.taxFrom) ukTax.taxed.push(p.taxFrom);
        if (taxLeft) ukTax.left.push(taxLeft);
        continue;
      }
      const { t } = p;
      const row = rowOf(p.country);
      named(row, isinOfRow(t)!);
      row.grossMinor += gross;
      row.taxMinor += taxMinor;
      if (taxMinor) row.payments.push({ grossMinor: gross, taxMinor });
      row.counted.rows.push(t);
      if (p.taxFrom) row.taxed.push(p.taxFrom);
      if (c.doubt && !row.doubts.includes(c.doubt)) row.doubts.push(c.doubt);
      if (taxLeft) {
        row.leftTax.push(taxLeft);
        row.doubts.push(taxLeftText(taxLeft));
      }
      row.trace.push({ label: withShareText(`${t.description.replace(/^Dividend[^·]*·\s*/, '')}: ${formatMoney(fromMinor(gross - taxMinor))} paid in${taxMinor ? ` + ${formatMoney(fromMinor(taxMinor))} tax` : ''}`, account), amount: fromMinor(gross), date: t.date, ref: { type: 'transaction', id: t.id, accountId: t.accountId } });
    }
    split.set(l, { ukMinor, uk: payments.flatMap((p) => (p.country ? [] : [p.t])) });
  }

  // ── In a currency with no exchange rate.
  const box4: { left: Records; taxed: TaxTaken[]; leftTax: TaxTaken[]; unsure: Unplaced[]; doubts: string[] } = { left: { rows: [], figures: [] }, taxed: ukTax.taxed, leftTax: ukTax.left, unsure: [], doubts: [...lines.flatMap((l, i) => (dividends.counted[i]!.doubt && (split.get(l)?.ukMinor ?? 1) ? [dividends.counted[i]!.doubt] : [])), ...ukTax.left.map(taxLeftText)] };
  const alone = new Set(dividends.left.rows);
  /** The documents payments are in, but for those that are their country's already. */
  const inDocuments = [...dividends.held].flatMap(([f, held]) => (placed.has(f) ? [] : held.map((t) => [t, f] as const)));
  /** A payment with the tax taken off it, in its account's currency; tax in another is not in that, but in pounds by itself when it has a rate. */
  const withTax = (t: Transaction) => {
    const account = store.account(t.accountId)!;
    const tax = taxTaken(t, account);
    const own = tax.currency === account.currency;
    const taxPounds = own ? null : gbpMinor({ amount: tax.amount, date: t.date }, tax, store);
    return {
      gross: own ? { ...t, amount: fromMinor(toMinor(t.amount) + toMinor(tax.amount)) } : t,
      taxMinor: applyShareMinor(taxPounds ?? 0, account),
      taxed: taxPounds && tax.currency !== 'GBP' ? taxOf(t, account, tax) : undefined,
      left: tax.amount && taxPounds === null ? taxOf(t, account, tax) : undefined,
      ownTax: own,
    };
  };
  for (const [t, document] of [...[...alone].map((x) => [x, undefined] as const), ...inDocuments]) {
    const account = store.account(t.accountId);
    if (!account || hasRate(store, account.currency)) continue;
    const country = foreignCountry(isinOfRow(t));
    if (!country) {
      if (alone.has(t)) box4.left.rows.push(t);
      continue;
    }
    const row = rowOf(country);
    named(row, isinOfRow(t)!);
    const { gross, taxMinor, taxed, left, ownTax } = withTax(t);
    if (document && !dividends.left.figures.includes(document)) {
      row.stated.rows.push(gross);
      const by = `${document.label}, ${formatMoney(document.amount, { currency: document.currency })}`;
      if (!row.stated.by.includes(by)) row.stated.by.push(by);
    } else row.left.rows.push(gross);
    if (taxed) row.taxed.push(taxed);
    if (left) row.leftTax.push(left);
    // Column B gives the dividends with tax in their own currency; any other is not in that amount.
    if (left && !ownTax) row.doubts.push(taxLeftText(left));
    row.taxMinor += taxMinor;
    if (taxMinor) row.payments.push({ grossMinor: null, taxMinor });
  }
  for (const f of dividends.left.figures) {
    const isin = isinOf(f);
    const country = foreignCountry(isin);
    const held = dividends.held.get(f) ?? [];
    const sum = (list: Transaction[]) => list.reduce((x, t) => x + toMinor(t.amount), 0);
    if (held.length && held.every((t) => isinOfRow(t) && store.account(t.accountId)?.currency === f.currency) && [sum(held), sum(held.map((t) => withTax(t).gross))].some((x) => Math.abs(x - toMinor(f.amount)) <= 5)) {
      // Its payments say whose it all is: the foreign ones are their countries' already.
      box4.left.rows.push(...held.filter((t) => !foreignCountry(isinOfRow(t))));
    } else if (country) {
      const row = rowOf(country);
      named(row, isin!);
      row.left.figures.push(f);
    } else box4.left.figures.push(f);
  }
  for (const u of dividends.unsure) {
    // One passed over for its payments is beside each box they are in; if placed as a whole (or with no payments), where its own ISIN says.
    const held = dividends.held.get(u.figure) ?? [];
    const isins = placed.has(u.figure) || !held.length ? [isinOf(u.figure)] : held.map(isinOfRow);
    if (isins.some((x) => !foreignCountry(x))) box4.unsure.push(u);
    for (const isin of isins) {
      const country = foreignCountry(isin);
      if (!country) continue;
      const row = rowOf(country);
      named(row, isin!);
      if (!row.unsure.includes(u)) row.unsure.push(u);
    }
  }

  const sorted = [...rows.values()].sort((a, b) => b.grossMinor - a.grossMinor || a.country.localeCompare(b.country));
  const sumOf = (pick: (r: ForeignRow) => number) => sorted.reduce((x, r) => x + pick(r), 0);
  const ukMinor = lines.reduce((x, l) => x + (split.get(l)?.ukMinor ?? toMinor(l.amount)), 0);
  /** Whether something in a currency with no exchange rate does not say if it is from the UK. */
  const countryUnknown = box4.left.rows.some((t) => !isinOfRow(t)) || box4.left.figures.some((f) => !isinOf(f));
  return { countryUnknown, split, rows: sorted, grossMinor: sumOf((r) => r.grossMinor), taxMinor: sumOf((r) => r.taxMinor), ukMinor, trace: sorted.flatMap((r) => r.trace), taxTrace: sorted.map((r) => ({ label: `${r.country}: tax taken off`, amount: fromMinor(r.taxMinor) })), note, unsplit, box4 };
}
export type ForeignDividends = ReturnType<typeof foreignDividends>;

/** TR 3 box 6 takes foreign dividends only up to £500, with total dividends within £500 (SA150). */
const SMALL_LIMIT = 500;

type Entries = Record<string, ReturnEntry>;
/** Your figure in a box, in pounds; undefined with none (a nil is none). */
export const given = (entries: Entries, key: string): number | undefined => (typeof entries[key]?.value === 'number' ? entries[key].value : undefined);
/** A box's value: yours, a nil you confirmed (0), else the records'. */
const valueOf = (entries: Entries, key: string, records: number): number => (entries[key] === undefined ? records : (given(entries, key) ?? 0));

/** The question a country's treaty rate is your answer to: the row's, as its boxes are, whatever country you put in its column A. */
export const treatyRateKey = (country: string) => `q:treaty-rate:${country}`;
/** The answer that all of the tax counts: no treaty limits it. */
const NO_LIMIT = 'all';
export const TREATY_RATE_CHOICES = [...TREATY_DIVIDEND_RATES.map((r) => ({ value: String(r), label: `${r}%` })), { value: NO_LIMIT, label: 'No limit: all the tax taken off' }];

/** The most of a dividend from a country that a return credits, in per cent (null: no limit): your answer, else the rate most treaties give. */
export function treatyRate(entries: Entries, country: string): { rate: number | null; assumed: boolean } {
  const yours = entries[treatyRateKey(country)]?.value;
  if (!TREATY_RATE_CHOICES.some((c) => c.value === yours)) return { rate: TREATY_DIVIDEND_RATE, assumed: true };
  return { rate: yours === NO_LIMIT ? null : Number(yours), assumed: false };
}

/** A rate's share of an amount, in pence. */
export const treatyShare = (minor: number, rate: number) => Math.round((minor * rate) / 100);

/**
 * The tax taken off a country's dividends that a return may credit: of each payment's, no more than the rate
 * (HS263 works the relief out dividend by dividend, so one with no tax makes no room for another's). Each
 * payment's tax was rounded before it got here, so a penny over is not over. `yours`: column B when it is your
 * figure, in pence. `known`: false while some of the dividends, or of their tax, are in none of it.
 */
export function treatyLimit(row: ForeignRow, rate: number | null, yours?: number): { allowedMinor: number; known: boolean } {
  // At no limit all of the tax counts, and at 0% none: what the dividends come to makes no difference.
  const anyDividend = rate === null || rate === 0;
  const known = !row.leftTax.length && (yours !== undefined || (anyDividend ? !row.left.figures.length && !row.unsure.length : !partKnown(row)));
  if (rate === null) return { allowedMinor: row.taxMinor, known };
  if (rate === 0) return { allowedMinor: 0, known };
  /** Tax held to the rate on what it was taken off, give or take the pennies its payments were rounded by. */
  const held = (taxMinor: number, grossMinor: number, payments: number) => {
    const most = treatyShare(grossMinor, rate);
    return grossMinor > 0 && taxMinor <= most + payments ? taxMinor : Math.min(taxMinor, most);
  };
  const inPounds = row.payments.reduce((x, p) => x + (p.grossMinor === null ? 0 : held(p.taxMinor, p.grossMinor, 1)), 0);
  const others = row.payments.filter((p) => p.grossMinor === null);
  const othersTax = others.reduce((x, p) => x + p.taxMinor, 0);
  // Dividends in no pounds are what your column B has over the rest; without one they are not known, so nor is their limit.
  const all = inPounds + (yours === undefined ? othersTax : held(othersTax, Math.max(0, yours - row.grossMinor), others.length));
  // Nor more than the rate on column B, where it is your smaller figure or lacks some of them.
  const b = yours ?? row.grossMinor;
  const short = yours === undefined ? others.length > 0 && b > 0 : yours < row.grossMinor;
  return { allowedMinor: short ? held(all, b, row.payments.length) : all, known };
}

/**
 * The boxes a year's dividends go in, and whether yours settle what is in them. A box with something in a
 * currency with no exchange rate, or a document to check, takes a figure: "None" is no answer to it, but in
 * box 4 once box 5 has one.
 */
export function dividendBoxes(foreign: ForeignDividends, entries: Entries) {
  const others = (given(entries, 'TR3:5') ?? 0) > 0;
  const uk = valueOf(entries, 'TR3:4', fromMinor(foreign.ukMinor));
  const box4Open = foreign.box4.left.rows.length > 0 || foreign.box4.left.figures.length > 0 || foreign.box4.unsure.some((u) => u.noRate);
  // The limit is on all of them in pounds, so it is not known to be met with any that have no rate. The Foreign
  // page takes them whatever they come to, and stays when you have given yours, so none of yours is left behind.
  const limitUnknown = box4Open || foreign.box4.leftTax.length > 0 || foreign.rows.some(partKnown);
  const onIncomePage = foreign.grossMinor > 0 && !limitUnknown && [uk, valueOf(entries, 'TR3:5', 0)].reduce((x, v) => x + toMinor(v), foreign.grossMinor) <= toMinor(SMALL_LIMIT);
  return {
    onIncomePage,
    limitUnknown,
    uk: { value: uk, noneRefused: box4Open && !others, settled: box4Open && !others ? given(entries, 'TR3:4') !== undefined : entries['TR3:4'] !== undefined },
    countries: foreign.rows.map((row) => {
      const [gross, tax] = onIncomePage ? ['TR3:6', 'TR3:7'] : [`SA106:${row.country}:B`, `SA106:${row.country}:C`];
      return {
        row,
        value: valueOf(entries, gross, fromMinor(row.grossMinor)),
        settled: onIncomePage ? entries[gross] !== undefined : given(entries, gross) !== undefined,
        taxNoneRefused: row.leftTax.length > 0,
        taxSettled: row.leftTax.length > 0 ? given(entries, tax) !== undefined : entries[tax] !== undefined,
      };
    }),
  };
}
