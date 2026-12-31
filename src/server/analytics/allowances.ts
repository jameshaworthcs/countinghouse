// UK tax-year allowances: ISA, LISA, the pension annual allowance with its taper and carry-forward,
// what interest can be tax-free and the dividend allowance. In pounds, whatever an account's currency.

import { movesDirectorLoan } from '../../shared/company';
import { ACCOUNT_TYPE_META, balanceModeOf } from '../../shared/accounts';
import { DIVIDEND_WORDING } from '../../shared/categorise';
import type { AllowanceLine, AllowancesResponse, ConfirmedNilView, MissingDaysView, TaxBandEstimate } from '../../shared/api';
import { settledThrough } from '../../shared/coverage';
import { addDays, diffDays, formatDate, formatSpan, maxDate, minDate, today, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import { notCountedText } from '../../shared/not-counted';
import { catalogInstitution } from '../../shared/institutions';
import { applyShareMinor, isJoint, withShareText } from '../../shared/ownership';
import { saFormsFor } from '../../shared/saforms';
import type { Account, Figure, ReturnEntry, Transaction } from '../../shared/schema';
import { figureTaxYear } from '../../shared/tax-figures';
import { isCgtAccount } from '../../shared/trades';
import {
  ageOn,
  cashIsaLimit,
  daysLeftInTaxYear,
  parseTaxYear,
  PENSION_CARRY_FORWARD_YEARS,
  pensionAnnualAllowance,
  pensionCarryForward,
  reliefAtSourceMinimum,
  RULE_NOTES,
  taxBandFor,
  taxFreeSavings,
  taxYear as makeTaxYear,
  taxYearOf,
  taxYearParams,
  taxYearsBetween,
  type BandIncome,
  type PensionLedgerResult,
  type TaxYear,
} from '../../shared/uk';
import type { Store } from '../store';
import { BalanceEngine } from './balances';
import { categoryLines } from './cashflow';
import { covers, coveredIntervals, missingDays } from './coverage';
import { figureAccount, figureGbp, figureMinor, fxBookOf, gbpMinor, gbpParts, hasRate as currencyHasRate, mySumFiguresGbp, mySumGbp, rowGbp, statesYourShare, sumFiguresGbp, sumGbp, unconverted } from './fx';
import { dividendBoxes, foreignDividends, given, grossOf, isinOfFigure } from './foreign-dividends';
import { DOCUMENT_TOLERANCE, jointOwnerOf, readJoint, type JointOwner, type JointReading } from './joint-documents';
import { fromEmployer, isPayslipFigure, pairPay, payerKey } from './pay';
import { figuresOnce, jobEntries, jobSlug, payByEmployer } from './sources';
import { contributoryPension, payrollPensions, type PayrollPensions } from './payroll-pensions';
import { providerOf, statementAccountOf } from './statement-account';
import { yearSoFar } from './payslips';
import { namesOf } from '../employments';

export { payByEmployer, statementAccountOf };

const inYear = (t: { date: string }, ty: TaxYear) => t.date >= ty.start && t.date <= ty.end;

/** Accounts whose interest counts against the Personal Savings Allowance: not ISAs, debts or valued accounts. */
export function interestAccounts(store: Pick<Store, 'accounts'>): Account[] {
  return store.accounts.filter((a) => !ACCOUNT_TYPE_META[a.type].taxFreeInterest && balanceModeOf(a) === 'ledger' && !ACCOUNT_TYPE_META[a.type].liability);
}

/** Accounts whose subscriptions count against the ISA allowance (the LISA among them). */
export function isaAccountsOf(store: Pick<Store, 'accounts'>): Account[] {
  return store.accounts.filter((a) => ACCOUNT_TYPE_META[a.type].isa);
}

/** Pension accounts whose contributions count against the annual allowance. */
export function pensionAccountsOf(store: Pick<Store, 'accounts'>): Account[] {
  return store.accounts.filter((a) => ACCOUNT_TYPE_META[a.type].pension && a.type !== 'state_pension' && a.type !== 'db_pension');
}

/** Accounts whose sales are taxed: taxable ones that hold investments (docs/FORMULAS.md §24), and crypto, whose sales count towards the limit on proceeds. */
export function gainsAccountsOf(store: Pick<Store, 'accounts'>): Account[] {
  return store.accounts.filter((a) => isCgtAccount(a) || (a.type === 'crypto' && !a.companyId));
}

/**
 * Every account a tax figure rests on (interest, subscriptions, contributions, gains): Settings → Data
 * health lists their missing days back to the oldest tax year still open (docs/FORMULAS.md §3).
 */
export function taxFigureAccounts(store: Pick<Store, 'accounts'>): Account[] {
  const ids = new Set([...interestAccounts(store), ...isaAccountsOf(store), ...pensionAccountsOf(store), ...gainsAccountsOf(store)].map((a) => a.id));
  return store.accounts.filter((a) => ids.has(a.id));
}

/** The day an account's figure for the year is known to without its records; none when it rests on them alone. */
type KnownTo = (account: Account) => ISODate | undefined;

/**
 * The days of a tax year a figure needs that the accounts' data does not cover, by the one rule
 * (`missingDays`, docs/FORMULAS.md §3): to the year's end or, for a year still settling, to the end
 * of the month before last (`settledThrough`), by when every statement for those days is out. Each
 * says what its balances show, so days that add up can be confirmed rather than imported.
 * `knownTo`: the day an account's figure is known to without them (a provider's own), so only the days after it are needed.
 */
export function yearMissing(store: Store, accounts: readonly Account[], ty: TaxYear, now: ISODate, engine: () => BalanceEngine = () => new BalanceEngine(store), knownTo: KnownTo = () => undefined): MissingDaysView[] {
  const to = minDate(ty.end, settledThrough(now))!;
  if (to < ty.start) return [];
  const out: MissingDaysView[] = [];
  let balances: BalanceEngine | undefined;
  for (const a of accounts) {
    const known = knownTo(a);
    const from = known && known >= ty.start ? addDays(known, 1) : ty.start;
    if (from > to) continue;
    // Open by the day its figure was seen, so the days from then to its first record are missing, however few.
    for (const g of missingDays(store, known && !a.openedOn ? { ...a, openedOn: known } : a, from, to)) {
      balances ??= engine();
      out.push({
        accountId: a.id,
        name: a.name,
        from: g.from,
        to: g.to,
        days: diffDays(g.from, g.to) + 1,
        ...(g.noData ? { noData: true } : {}),
        ...(g.openingUnknown ? { openingUnknown: true } : {}),
        evidence: balances.evidence(a.id, g.from, g.to).status,
      });
    }
  }
  return out;
}

/**
 * The days of the tax year you confirmed nothing is missing from with no balances to show it (an
 * account with no data, no balance after the days, or a valued account): covered, so the figure
 * counts them as nil, on your word alone. The tax pages list them with your note
 * (docs/FORMULAS.md §3, "Missing days"). A confirmation whose balances add up is not listed.
 */
export function yearConfirmedNil(store: Store, accounts: readonly Account[], ty: TaxYear, engine: () => BalanceEngine = () => new BalanceEngine(store), knownTo: KnownTo = () => undefined): ConfirmedNilView[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out: ConfirmedNilView[] = [];
  let balances: BalanceEngine | undefined;
  for (const c of store.coverageConfirmations) {
    const account = byId.get(c.accountId);
    if (!account) continue;
    const known = knownTo(account);
    const from = maxDate(maxDate(c.from, ty.start), known ? addDays(known, 1) : undefined)!;
    const to = minDate(c.to, ty.end)!;
    if (from > to) continue;
    balances ??= engine();
    if (balances.evidence(c.accountId, c.from, c.to).status === 'adds-up') continue;
    out.push({ accountId: c.accountId, name: store.account(c.accountId)?.name ?? c.accountId, from, to, days: diffDays(from, to) + 1, ...(c.note ? { note: c.note } : {}) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.from.localeCompare(b.from));
}

/** Stretches named for one account in a sentence; the rest are counted. */
const STRETCHES_NAMED = 3;

/**
 * A figure is a minimum: the sentence naming, account by account, the days no document covers, and
 * what settles them. Null when there are none.
 */
export function missingNote(what: string, missing: readonly MissingDaysView[]): string | null {
  if (!missing.length) return null;
  const byAccount = new Map<string, MissingDaysView[]>();
  for (const m of missing) (byAccount.get(m.accountId) ?? byAccount.set(m.accountId, []).get(m.accountId)!).push(m);
  const parts = [...byAccount.values()].map((list) => {
    const first = list[0]!;
    if (first.noData) return `${first.name} (no data at all), ${formatSpan(first.from, first.to)}`;
    const named = list.slice(0, STRETCHES_NAMED).map((m) => `${formatSpan(m.from, m.to)}${m.openingUnknown ? ' (before its data starts)' : ''}`);
    const more = list.length - named.length;
    return `${first.name}, ${named.join(', ')}${more ? ` and ${more} more stretch${more === 1 ? '' : 'es'}` : ''}`;
  });
  const settle = ['Import statements for those days'];
  if (missing.some((m) => m.evidence === 'adds-up')) settle.push('where the balances add up, confirm them in Settings → Data health');
  if (missing.some((m) => m.openingUnknown)) settle.push('if an account opened later, set its opening date');
  return `Not counted yet: ${what} on days no document covers: ${parts.join('; ')}. ${settle.join('; ')}.`;
}

const TRANSFER_OUT = new Set(['savings-transfer', 'investment-transfer', 'transfer']);

/** Rows to leave out (`skip`: counted another way), and only those after a day (`after`). */
interface RowFilter {
  skip?: ReadonlySet<string> | undefined;
  after?: ISODate | undefined;
}
const passes = (t: Transaction, f: RowFilter) => !f.skip?.has(t.id) && (!f.after || t.date > f.after);

/** Money into a wrapper account in the tax year that counts as a new subscription/contribution. `net`: under nothing when more was taken out of a flexible ISA than paid in. */
export function wrapperContributions(store: Store, account: Account, ty: TaxYear, filter: RowFilter = {}): { minor: number; net: number; lines: AllowanceLine[]; rows: ContributionRow[] } {
  let minor = 0;
  const ids: string[] = [];
  const rows: ContributionRow[] = [];
  const own = store.transactions(account.id).filter((t) => inYear(t, ty) && passes(t, filter));
  for (const t of own) {
    if (t.amount > 0 && t.category === 'contribution') {
      minor += rowGbp(store, t);
      ids.push(t.id);
      rows.push({ id: t.id, date: t.date, minor: rowGbp(store, t) });
    }
  }
  if (account.flexibleIsa) {
    for (const t of own) if (t.amount < 0 && t.category === 'withdrawal') minor += rowGbp(store, t);
  }
  // Payments recorded only in the paying account. Where the wrapper's own records cover the date
  // (allowing 10 days for the money to arrive), they are the record and the payment is not counted
  // again: its statements, or days you confirmed nothing is missing from (coveredIntervals).
  const span = coveredIntervals(store, account);
  const oneSided: Transaction[] = [];
  for (const other of store.accounts) {
    if (other.id === account.id || balanceModeOf(other) !== 'ledger') continue;
    for (const t of store.transactions(other.id)) {
      if (!inYear(t, ty) || !passes(t, filter) || t.amount >= 0 || t.transferGroup) continue;
      if (t.counterpartyAccountId !== account.id || !t.category || !TRANSFER_OUT.has(t.category)) continue;
      if (covers(span, t.date) || covers(span, addDays(t.date, 10))) continue;
      oneSided.push(t);
    }
  }
  for (const t of oneSided) {
    minor -= rowGbp(store, t);
    ids.push(t.id);
    rows.push({ id: t.id, date: t.date, minor: -rowGbp(store, t) });
  }
  const net = minor;
  if (account.flexibleIsa) minor = Math.max(0, minor);
  const lines: AllowanceLine[] = minor
    ? [{ accountId: account.id, label: account.name, amount: fromMinor(minor), source: 'transactions', transactionIds: ids }]
    : [];
  return { minor, net, lines, rows };
}

/** One payment counted as a subscription: its row (in the wrapper, or the paying account's) and amount in pence (pounds, whatever the account's currency). */
export interface ContributionRow {
  id: string;
  date: ISODate;
  minor: number;
}

/** A Lifetime ISA's bonus for one tax year's payments (docs/FORMULAS.md §11, "LISA bonus"), in pence. */
export interface LisaBonusYear {
  /** The bonus rate on each of the year's payments, within the year's allowance; null when the rows are not the year's whole figure. */
  earned: number | null;
  /** Bonuses matched to the year's payments, wherever they are dated, and those dated in it that no earlier payment earned. */
  received: number;
  /** What the year's payments earned that no bonus has paid yet. */
  owed: number;
  bonuses: { id: string; date: ISODate; minor: number }[];
}

/**
 * A Lifetime ISA's bonuses matched to the payments they are for (docs/FORMULAS.md §11, "LISA bonus").
 * HMRC pays a bonus weeks after the payment it is for, so one can fall in the next tax year. Each
 * payment earns the bonus rate on it (to the penny, within its year's allowance, oldest first); each
 * bonus pays the oldest earned amount dated on or before it. What no payment before it earned counts
 * for the year it is dated in.
 */
export function lisaBonusByYear(store: Store, account: Account, upTo: ISODate): Map<string, LisaBonusYear> {
  const rows = store.transactions(account.id);
  const out = new Map<string, LisaBonusYear>();
  const year = (label: string) => out.get(label) ?? out.set(label, { earned: 0, received: 0, owed: 0, bonuses: [] }).get(label)!;
  // From its first row, or the first payment to it another account records.
  const dates = [...rows.map((t) => t.date), ...store.transactions().filter((t) => t.counterpartyAccountId === account.id).map((t) => t.date)];
  if (!dates.length) return out;
  const items: { date: ISODate; year: string; owed: number }[] = [];
  const sorted = dates.sort();
  for (const ty of taxYearsBetween(sorted[0]!, sorted.at(-1)! > upTo ? sorted.at(-1)! : upTo)) {
    const params = taxYearParams(ty);
    const paid = wrapperContributions(store, account, ty).rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    let room = toMinor(params.lisaAllowance);
    let earned = 0;
    for (const r of paid) {
      const counted = Math.min(room, r.minor);
      room -= counted;
      const owed = Math.round(counted * params.lisaBonusRate);
      earned += owed;
      if (owed > 0) items.push({ date: r.date, year: ty.label, owed });
    }
    // A provider's "paid in this tax year", with what came after it, is the year's figure when it has
    // one; the rows earn the bonus only when they add up to what was counted.
    const counted = providerSubscriptions(store, account, ty)?.minor ?? null;
    const rowsMinor = paid.reduce((s, r) => s + r.minor, 0);
    if (paid.length || counted !== null) year(ty.label).earned = counted === null || counted === rowsMinor ? earned : null;
  }
  const bonuses = rows.filter((t) => t.category === 'government-bonus' && t.amount > 0).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  let next = 0;
  for (const b of bonuses) {
    let left = rowGbp(store, b);
    const share = new Map<string, number>();
    for (let i = next; left > 0 && i < items.length && items[i]!.date <= b.date; i++) {
      const it = items[i]!;
      const pay = Math.min(left, it.owed);
      it.owed -= pay;
      left -= pay;
      share.set(it.year, (share.get(it.year) ?? 0) + pay);
      if (it.owed === 0 && i === next) next++;
    }
    while (next < items.length && items[next]!.owed === 0) next++;
    if (left > 0) share.set(taxYearOf(b.date).label, (share.get(taxYearOf(b.date).label) ?? 0) + left);
    for (const [label, minor] of share) {
      const y = year(label);
      y.received += minor;
      y.bonuses.push({ id: b.id, date: b.date, minor });
    }
  }
  for (const it of items) if (it.owed) year(it.year).owed += it.owed;
  return out;
}

/**
 * An ISA's subscriptions by its provider's latest "paid in this tax year" (docs/FORMULAS.md §11, "ISA"): the
 * figure is the year's to the day it was seen (`asOf`), so what the records show after that day is added (a
 * flexible ISA's withdrawals taken off, never below nothing). Null when the provider gives none for the year.
 */
function providerSubscriptions(store: Store, account: Account, ty: TaxYear): { minor: number; asOf: ISODate; lines: AllowanceLine[] } | null {
  const latest = store.balances(account.id).filter((b) => b.taxYear === ty.label && b.taxYearContributions !== undefined).at(-1);
  if (!latest) return null;
  const figure = gbpMinor({ amount: latest.taxYearContributions!, date: latest.date }, account, store) ?? 0;
  const later = wrapperContributions(store, account, ty, { after: latest.date });
  const minor = account.flexibleIsa ? Math.max(0, figure + later.net) : figure + later.net;
  const lines: AllowanceLine[] = [
    ...(figure ? [{ accountId: account.id, label: `${account.name} (as reported by the provider)`, amount: fromMinor(figure), source: 'provider' as const }] : []),
    ...(minor !== figure ? [{ accountId: account.id, label: `${account.name} (since ${formatDate(latest.date, { year: true })})`, amount: fromMinor(minor - figure), source: 'transactions' as const, transactionIds: later.rows.map((r) => r.id) }] : []),
  ];
  return { minor, asOf: latest.date, lines };
}

function sumCategory(store: Store, accounts: Account[], ty: TaxYear, category: string, sign: 1 | -1 = 1, match?: RegExp, filter: RowFilter = {}) {
  let minor = 0;
  const lines: AllowanceLine[] = [];
  for (const a of accounts) {
    const hits = store.transactions(a.id).filter((t) => inYear(t, ty) && passes(t, filter) && t.category === category && Math.sign(t.amount) === sign && (!match || match.test(t.description)));
    const m = sumGbp(store, hits) * sign;
    if (m) {
      minor += m;
      lines.push({ accountId: a.id, label: a.name, amount: fromMinor(m), source: 'transactions', transactionIds: hits.map((t) => t.id) });
    }
  }
  return { minor, lines };
}

/** What a company calls itself, and what a fund's or a trust's own name ends in. */
const SECURITY = /\b(plc|ltd|limited|inc|corp|corporation|llc|etf|trust|fund|holdings|group)\b/i;
/** A document of all an account's income for tax, whatever other name its title has (a brand of the provider's, say). */
const CONSOLIDATED = /\bconsolidated tax\b/i;
/** So is one of these with the provider's or the account's name on it; without, it may be one company's. */
const TAX_CERTIFICATE = /\btax (certificate|pack|report|statement|summary)\b/i;
/** The words a statement of all an account's dividends is titled in. Any other may be a share's name. */
const STATEMENT_WORDS = new Set(
  [
    'a all amount amounts and any are as at between by each excluding for from in including is me my of on or other per sum the these this to total totals until value you your',
    'account accounts annual box boxes breakdown certificate consolidated date dates document figure figures form hmrc pack page report return sa schedule section self assessment statement subtotal sub summary tr',
    'cash credited deducted distributed earned gross net paid payment payments received reinvested taxable tax taxed untaxed withheld withholding',
    'companies company distribution distributions dividend dividends equities equity etfs foreign funds general gia income interest international investment investments isa non ordinary overseas portfolio property share shares stock stocks dealing platform trading trusts uk united kingdom us',
    'after before during end ended ending period since th st nd rd year years yearly ytd',
    'jan january feb february mar march apr april may jun june jul july aug august sep sept september oct october nov november dec december',
    'eur euro euros gbp pence pounds sterling usd dollars',
  ].flatMap((line) => line.split(' ')),
);
const wordsOf = (text: string | undefined): string[] => (text ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [];
/** A day, a year, a box's number, or one of those on its word ("5th", "TR3", "2025"). A longer number can be a company's name. */
const isNumbering = (w: string): boolean => /^(tr|sa|box|fy)?\d+(st|nd|rd|th)?$/.test(w) && (/^sa\d+$/.test(w) || ((n) => n <= 31 || (n >= 1990 && n < 2100))(Number(w.replace(/\D/g, ''))));
/**
 * What an undated dividend document's title says it is: a whole `statement`, one `share`'s, or neither for certain
 * (`undefined`: a word in it is not one a statement is titled in, so may be a share's name). `names`: the provider's
 * and the account's, which a statement's title may have in it.
 */
const titledAs = (label: string, names: readonly (string | undefined)[]): 'statement' | 'share' | undefined => {
  const known = new Set(names.flatMap(wordsOf).filter((w) => !/^\d+$/.test(w)));
  const ofAll = CONSOLIDATED.test(label) || (TAX_CERTIFICATE.test(label) && wordsOf(label).some((w) => known.has(w) && !STATEMENT_WORDS.has(w)));
  // The provider's own name can have "Limited" in it.
  if (ofAll && !SECURITY.test(names.reduce<string>((x, name) => (name ? x.replaceAll(name.toLowerCase(), ' ') : x), label.toLowerCase()))) return 'statement';
  const title = label
    .replace(/[£$€]\s*[\d,.]+/g, ' ')
    .replace(/\b(20)?(\d\d)\/(\d\d)\b(?!\/)/g, ' ')
    .replace(/\b(all|any|my|your|uk|foreign|overseas) holdings\b/gi, ' ');
  if (SECURITY.test(title)) return 'share';
  return wordsOf(title).every((w) => STATEMENT_WORDS.has(w) || known.has(w) || isNumbering(w)) ? 'statement' : undefined;
};
/** How near a document with a title that settles nothing is to its account's payments to be of the same money. */
const SAME_DIVIDENDS = 0.01;
/** How little of its account's own dividends a statement with no days can come to and still stand for them. */
const UNDATED_STATEMENT_SHARE = 0.75;
/** A figure for a span of days (a year's statement), not one payment. */
const forPeriod = (f: Pick<Figure, 'periodStart' | 'periodEnd'>) => Boolean(f.periodStart && f.periodEnd && f.periodStart < f.periodEnd);

/** Interest in a general investment account: income in it with the word interest (not "Pinterest"), not worded as a dividend. */
const giaInterest = (t: Transaction) => t.category === 'investment-income' && t.amount > 0 && /\bINTEREST\b/i.test(t.description) && !DIVIDEND_WORDING.test(t.description);

/** The rows and documents' figures a total rests on. */
export interface Records {
  rows: Transaction[];
  figures: Figure[];
}

/** A figure about an ISA or a pension: its interest and dividends are not taxed, so they are in no figure here. */
export const sheltered = (store: Pick<Store, 'account'>, f: Figure): boolean => {
  const meta = f.accountId ? ACCOUNT_TYPE_META[store.account(f.accountId)?.type ?? 'current'] : undefined;
  return Boolean(meta && (meta.isa || meta.pension || meta.taxFreeInterest));
};

/** A document that is in no total, and why: for you to check, since adding it could count money twice, or in the wrong year. */
export interface Unplaced {
  figure: Figure;
  why: string;
  /** In a currency with no exchange rate. */
  noRate?: boolean;
}

/** "£20.00 (Gross interest, Example Bank, 1 Feb 2026 – 30 Apr 2026) is not counted: …" */
export function unplacedText({ figure: f, why }: Unplaced): string {
  const day = f.periodEnd ?? f.date;
  const days = forPeriod(f) ? formatSpan(f.periodStart!, f.periodEnd!) : day ? formatDate(day, { year: true }) : `for ${f.taxYear}`;
  return `${formatMoney(f.amount, { currency: f.currency })} (${[f.label, f.payer, days].filter(Boolean).join(', ')}) is not counted: ${why}. Check it, and enter the year’s figure yourself if it is not in this one.`;
}

type YearKind = 'interest_paid' | 'dividends_paid';
type RowsOf = ReadonlyMap<string, readonly Transaction[]>;

/** Whose a document can be: the account it speaks for, else its provider, as far as either is known. */
interface Whose {
  account?: string | undefined;
  institution?: string | undefined;
  payer?: string | undefined;
}
function whoseIs(store: Store, f: Figure, kind: YearKind): Whose {
  const account = statementAccountOf(store, f);
  // A dividend's payer is the company, which says nothing of the account; interest's is the bank.
  return { account, institution: account ? store.account(account)?.institutionId : providerOf(store, f.payer), payer: (account && kind === 'dividends_paid') || !f.payer ? undefined : payerKey(f.payer) };
}
/** Whether two of them can be about one account: told apart only by what both of them say. */
function mayBeOne(a: Whose, b: Whose): boolean {
  if (a.account && b.account) return a.account === b.account;
  if (a.institution && b.institution) return a.institution === b.institution;
  return !(a.payer && b.payer) || a.payer === b.payer;
}

/**
 * The documents of one kind that name no tax year, but have days in it (FORMULAS.md §11, "Documents that name
 * no tax year"). Only one that cannot be anything else here is `sure`: its days are all in the year, and none
 * of them is another document's or has payments of an account it may be about, in whatever currency (a dollar
 * certificate may be for interest paid in pounds). A copy of another document, or
 * one that comes to exactly its account's payments, adds nothing and is not said. The rest are `unsure`, and
 * `left` those in a currency with no exchange rate that nothing else here stands for, and `copies` those of
 * another document here.
 *
 * `rowsOf`: each account's payments that no document naming the year replaces. `paidBy`: the credit that paid a
 * voucher, which says what its date does not, and whose account it is about.
 */
function datedDocuments(store: Store, ty: TaxYear, kind: YearKind, rowsOf: RowsOf, paidBy: (f: Figure) => Transaction | undefined = () => undefined): { sure: Figure[]; unsure: Unplaced[]; left: Figure[]; copies: Figure[] } {
  const every = store.figures.filter((f) => f.kind === kind && !sheltered(store, f));
  const endOf = (f: Figure) => f.periodEnd ?? f.date;
  /** The days it is for: one that names the year and no days (or only the day it was issued) is for all of it. */
  const daysOf = (f: Figure): { from: ISODate; to: ISODate } => {
    const day = f.taxYear && kind === 'interest_paid' ? undefined : endOf(f);
    return forPeriod(f) ? { from: f.periodStart!, to: f.periodEnd! } : { from: day ?? ty.start, to: day ?? ty.end };
  };
  const overlap = (a: { from: ISODate; to: ISODate }, b: { from: ISODate; to: ISODate }) => a.from <= b.to && b.from <= a.to;
  const named = every.filter((f) => f.taxYear === ty.label);
  const whose = new Map(every.map((f) => [f, whoseIs(store, f, kind)] as const));
  const isCopy = (f: Figure, o: Figure) => {
    const [a, b] = [whose.get(f)!, whose.get(o)!];
    // One company pays one amount on one day once, so a dividend voucher is known by its payer.
    const one = a.account || b.account ? a.account === b.account : kind === 'dividends_paid' && Boolean(f.payer && o.payer) && payerKey(f.payer) === payerKey(o.payer);
    const [x, y] = [daysOf(f), daysOf(o)];
    return one && f.currency === o.currency && toMinor(f.amount) === toMinor(o.amount) && x.to === y.to && (x.from === y.from || !forPeriod(f) || !forPeriod(o));
  };
  // The one that reaches furthest first: of a year so far given twice, it has the other in it.
  const dated: Figure[] = [];
  const copies: Figure[] = [];
  for (const f of every.filter((x) => !x.taxYear && endOf(x) && overlap(daysOf(x), { from: ty.start, to: ty.end })).sort((a, b) => daysOf(b).to.localeCompare(daysOf(a).to) || daysOf(a).from.localeCompare(daysOf(b).from))) {
    if ([...named, ...dated].some((o) => isCopy(f, o))) copies.push(f);
    else dated.push(f);
  }
  const paidOn = new Map([...named, ...dated].filter((f) => !(whose.get(f)!.account && forPeriod(f))).map((f) => [f, paidBy(f)?.accountId] as const));
  const who = (f: Figure): Whose => (paidOn.get(f) ? { account: paidOn.get(f) } : whose.get(f)!);
  const out = { sure: [] as Figure[], unsure: [] as Unplaced[], left: [] as Figure[], copies };
  for (const f of dated) {
    const mine = whose.get(f)!;
    const days = daysOf(f);
    const within = (t: Transaction) => !forPeriod(f) || (t.date >= days.from && t.date <= days.to);
    const spans = days.from < ty.start || days.to > ty.end;
    if (paidOn.get(f)) {
      out.sure.push(f);
      continue;
    }
    const own = mine.account ? (rowsOf.get(mine.account) ?? []).filter(within) : [];
    if (own.length && !spans && store.account(mine.account!)?.currency === f.currency && own.reduce((x, t) => x + toMinor(t.amount), 0) === toMinor(f.amount)) continue;
    const others = [...named, ...dated].filter((o) => o !== f && overlap(daysOf(o), days) && mayBeOne(who(o), mine));
    const other = others[0];
    const accounts = mine.account ? [] : store.accounts.filter((a) => (rowsOf.get(a.id) ?? []).some(within) && mayBeOne({ account: a.id, institution: a.institutionId }, { ...mine, payer: undefined }));
    const paid = mine.account
      ? own.length
        ? store.account(mine.account)
        : undefined
      : accounts.sort((a, b) => Number(b.currency === f.currency) - Number(a.currency === f.currency))[0];
    // With no rate it is counted nowhere, so it is said as the other currency it is, but once: not beside the same money.
    const repeated = Boolean(own.length) || paid?.currency === f.currency || others.some((o) => o.currency === f.currency && (named.includes(o) || out.left.includes(o)));
    const why = spans
      ? 'it names no tax year, and its days are in more than one'
      : !forPeriod(f)
        ? kind === 'interest_paid'
          ? 'it names no tax year, only a date, so it may be for the year before'
          : 'it names no tax year, only a date, and no payment of it is in your data'
        : other
          ? `it names no tax year, and its days are also in another document’s (${other.label}, ${formatMoney(other.amount, { currency: other.currency })})`
          : paid
            ? `it names no tax year${mine.account ? '' : ' and no account'}, and may be for payments on ${paid.name} that are in your data`
            : undefined;
    if (!why) out.sure.push(f);
    else if (currencyHasRate(store, f.currency)) out.unsure.push({ figure: f, why });
    else if (repeated) out.unsure.push({ figure: f, why, noRate: true });
    else out.left.push(f);
  }
  return out;
}

/** Why a statement in a currency with no rate is not the figure: its account's own payments are. */
const paidInstead = (store: Store, f: Figure, id: string): Unplaced => ({ figure: f, noRate: true, why: `${f.currency} has no exchange rate in Settings, so the payments on ${store.account(id)?.name ?? id} count instead` });

/**
 * Interest outside ISAs and pensions in the tax year, in pence, with where it came from (FORMULAS.md
 * §11). `needDays`: the accounts with no interest statement for the year, whose data must cover it.
 * `counted`: what it rests on. `left`: what is in none of it, for want of an exchange rate, each once: an
 * account's statement stands for its rows there too. `unsure`: documents in none of it for you to check, a
 * statement with no rate whose account's rows are counted among them. `doubts`: what is not settled about
 * documents that are counted (a joint account's: all of it, or your share). `copies`: documents that say again
 * what another does.
 */
export function interestOf(store: Store, ty: TaxYear): { minor: number; lines: AllowanceLine[]; needDays: Account[]; counted: Records; left: Records; unsure: Unplaced[]; copies: Figure[]; doubts: string[] } {
  const rowsOf = new Map<string, Transaction[]>();
  /** The accounts a certificate that names none could be for: interest on an ISA, a pension or a debt is on no such one. */
  const earning = store.accounts.filter((a) => {
    const meta = ACCOUNT_TYPE_META[a.type];
    return !meta.taxFreeInterest && !meta.liability && !meta.isa && !meta.pension;
  });
  for (const a of store.accounts) {
    if (ACCOUNT_TYPE_META[a.type].taxFreeInterest) continue;
    // Interest a general investment account pays on its cash (or for lending its shares) is savings
    // interest too, marked Interest or as the account's income worded as interest: it can have both.
    const rows = store.transactions(a.id).filter((t) => inYear(t, ty) && t.amount > 0 && (t.category === 'interest' || (a.type === 'gia' && giaInterest(t))));
    if (rows.length) rowsOf.set(a.id, rows);
  }
  const paid = new Map(rowsOf);
  const unsure: Unplaced[] = [];
  const doubts: string[] = [];
  const hasRate = (f: Figure) => currencyHasRate(store, f.currency);
  /** A document that names no account, from a provider where one of yours is joint: whose it is. */
  const owners = new Map<Figure, JointOwner | undefined>();
  const accountOf = (f: Figure): string | undefined => {
    const own = statementAccountOf(store, f);
    if (own) return own;
    if (!owners.has(f)) owners.set(f, jointOwnerOf(store, f, earning, (a) => (paid.has(a.id) ? [ownMinor(paid.get(a.id)!)] : [])));
    return owners.get(f)?.account;
  };
  /** One that may be for payments counted already is for you to check, not added to them. */
  const settled = (list: readonly Figure[]) =>
    list.filter((f) => {
      accountOf(f);
      const owner = owners.get(f);
      if (owner?.unsure) unsure.push({ figure: f, why: owner.unsure, ...(hasRate(f) ? {} : { noRate: true }) });
      else if (owner?.doubt && hasRate(f)) doubts.push(owner.doubt);
      return !owner?.unsure;
    });
  const named = settled(store.figures.filter((f) => f.taxYear === ty.label && f.kind === 'interest_paid' && !sheltered(store, f)));
  // An account's interest statements (one for its cash, one for lending its shares) together stand for its
  // interest rows in the year. One in a currency with no rate replaces nothing its account's rows count.
  const figures = named.filter(hasRate);
  for (const f of figures) rowsOf.delete(accountOf(f) ?? '');
  const dated = datedDocuments(store, ty, 'interest_paid', rowsOf);
  const sure = settled(dated.sure);
  figures.push(...sure.filter(hasRate));
  const lines: AllowanceLine[] = [];
  const counted: Records = { rows: [], figures };
  const left: Records = { rows: [], figures: [] };
  const rated = new Set<string>();
  for (const [id, rows] of rowsOf) {
    const account = store.account(id)!;
    if (!currencyHasRate(store, account.currency)) continue;
    // Your share of a joint account's, once added up: each owner is taxed on theirs. It may come to nothing
    // in pounds and pence; that is still counted, not left out for want of a rate.
    rated.add(id);
    counted.rows.push(...rows);
    const m = mySumGbp(store, rows);
    if (m) lines.push({ accountId: id, label: withShareText(account.name, account), amount: fromMinor(m), source: 'transactions', transactionIds: rows.map((t) => t.id) });
  }
  for (const f of named.filter((x) => !hasRate(x))) {
    const id = accountOf(f);
    if (id && rated.has(id)) {
      unsure.push(paidInstead(store, f, id));
      continue;
    }
    left.figures.push(f);
    if (id) rowsOf.delete(id);
  }
  left.figures.push(...sure.filter((f) => !hasRate(f)), ...dated.left);
  unsure.push(...dated.unsure);
  for (const [id, rows] of rowsOf) if (!rated.has(id)) left.rows.push(...rows);
  // What a joint account's documents give, held against its payments: all of it, or your share already.
  const readings = new Map<string, JointReading>();
  for (const id of new Set(figures.map(accountOf))) {
    const account = id ? store.account(id) : undefined;
    if (!account || !isJoint(account)) continue;
    const its = figures.filter((f) => accountOf(f) === id && !statesYourShare(f));
    const covered = (paid.get(account.id) ?? []).filter((t) => its.some((f) => !forPeriod(f) || (t.date >= f.periodStart! && t.date <= f.periodEnd!)));
    const reading = readJoint(account, its, covered.length && its.length === figures.filter((f) => accountOf(f) === id).length && its.every((f) => f.currency === account.currency) ? [ownMinor(covered)] : [], 'Interest');
    readings.set(account.id, reading);
    if (reading.doubt) doubts.push(reading.doubt);
  }
  for (const f of figures) {
    const id = accountOf(f);
    const account = id ? store.account(id) : undefined;
    const several = id ? figures.filter((x) => accountOf(x) === id).length > 1 : false;
    const whole = figureGbp(store, f);
    const amount = fromMinor(statesYourShare(f) || (id && readings.get(id)?.yours) ? whole : applyShareMinor(whole, account));
    lines.push(
      id
        ? { accountId: id, label: withShareText(`${account?.name ?? f.payer ?? 'Interest'} (interest statement${several ? `: ${f.label}` : ''})`, account), amount, source: 'figure' }
        : { label: `${f.payer ?? f.label} (interest statement)`, amount, source: 'figure' },
    );
  }
  const forYear = (f: Figure) => f.taxYear === ty.label || (f.periodStart === ty.start && f.periodEnd === ty.end);
  return { minor: lines.reduce((x, l) => x + toMinor(l.amount), 0), lines, needDays: interestAccounts(store).filter((a) => !figures.some((f) => accountOf(f) === a.id && forYear(f))), counted, left, unsure, copies: dated.copies, doubts };
}

/** Rows of one account added up in its own currency, whoever's they are. */
const ownMinor = (rows: readonly { amount: number }[]): number => rows.reduce((x, t) => x + toMinor(t.amount), 0);

/** Days either side of a dividend's payment date that the credit paying it may fall on. */
export const DIVIDEND_MATCH_DAYS = 10;
/**
 * How far a credit may be from a voucher in another currency, both in pounds: the bank's rate that day is
 * not the one in Settings, and tax may have been taken off abroad.
 */
export const DIVIDEND_CURRENCY_TOLERANCE = 0.25;

/**
 * The credit that paid a dividend voucher, of those not used yet: within 10 days of its day, and the same
 * amount to the penny when they are in one currency. A voucher in another currency than the account it was
 * paid into is matched by its worth in pounds, the nearest within 25% (by its day alone when its currency
 * has no rate), so a dollar dividend paid into a sterling account is one dividend, not two.
 */
export function creditOf(store: Store, f: Pick<Figure, 'amount' | 'currency' | 'periodEnd' | 'date'>, credits: readonly Transaction[]): Transaction | undefined {
  const day = f.periodEnd ?? f.date;
  if (!day) return undefined;
  const worth = figureMinor(store, f);
  /** How far off the credit is: 0 is the same amount; undefined is not this voucher's. */
  const miss = (t: Transaction): number | undefined => {
    const account = store.account(t.accountId);
    if (!account || Math.abs(diffDays(day, t.date)) > DIVIDEND_MATCH_DAYS) return undefined;
    if (account.currency === f.currency) return toMinor(t.amount) === toMinor(f.amount) ? 0 : undefined;
    const got = gbpMinor(t, account, store);
    if (worth === null || got === null) return DIVIDEND_CURRENCY_TOLERANCE;
    const off = Math.abs(got - worth) / Math.max(1, worth);
    return off <= DIVIDEND_CURRENCY_TOLERANCE ? off : undefined;
  };
  return credits
    .flatMap((t) => {
      const off = miss(t);
      return off === undefined ? [] : [{ t, off }];
    })
    .sort((a, b) => a.off - b.off || Math.abs(diffDays(day, a.t.date)) - Math.abs(diffDays(day, b.t.date)))[0]?.t;
}

/** What a voucher comes to in pence: at its currency's rate, else what the credit that paid it did. The shares are yours, whoever's account it was paid into. */
export const voucherGbp = (store: Store, f: Pick<Figure, 'amount' | 'currency' | 'date' | 'periodEnd' | 'taxYear'>, paid: Transaction | undefined): number => figureMinor(store, f) ?? (paid ? rowGbp(store, paid) : 0);

export interface Dividends {
  minor: number;
  lines: AllowanceLine[];
  counted: CountedDividends[];
  left: Records;
  unsure: Unplaced[];
  /** Documents that say again what another does, so are in nothing here. */
  copies: Figure[];
  held: ReadonlyMap<Figure, Transaction[]>;
  /** What is not settled about documents that are counted: a joint account's, whose it may be. */
  doubts: string[];
}

/** What one line of the year's dividends rests on, and the document it is from. */
export interface CountedDividends extends Records {
  document?: Figure;
  /** A statement its account's payments come to, each counted at the rate for its own day: `rows` are they. */
  byPayment?: boolean;
  /** The document gives your share of a joint account's already. */
  yours?: boolean;
  doubt?: string;
}

/**
 * Dividends outside ISAs and pensions in the tax year, each counted once (FORMULAS.md §12): a voucher
 * and the bank credit that paid it are one dividend. A credit is a voucher's when it is the same
 * amount, within 10 days of the payment date, and names the company (`creditOf`). That is the rule an
 * interest certificate follows for its account's interest. Credits no voucher accounts for count as
 * they are; so does a voucher whose payment is not in your data, when it names the year. `counted` (what each
 * line rests on, line by line, with the document it is from), `left` and `unsure` as for interest: a voucher
 * with no exchange rate that a credit in pounds paid is counted, at what was paid in. `held`: the credits each
 * document stands for.
 */
export function dividendsOf(store: Store, ty: TaxYear): Dividends {
  const ledger = store.accounts.filter((a) => !ACCOUNT_TYPE_META[a.type].taxFreeInterest && balanceModeOf(a) === 'ledger');
  const gias = store.accounts.filter((a) => a.type === 'gia' && !ledger.includes(a));
  const credits = [
    // A loan the company paid back is not a dividend, whatever its category (shared/company.ts).
    ...ledger.flatMap((a) => store.transactions(a.id).filter((t) => inYear(t, ty) && t.category === 'dividends' && t.amount > 0 && !movesDirectorLoan(t, store))),
    ...gias.flatMap((a) => store.transactions(a.id).filter((t) => inYear(t, ty) && t.category === 'investment-income' && t.amount > 0 && DIVIDEND_WORDING.test(t.description))),
  ];
  const used = new Set<string>();
  const lines: AllowanceLine[] = [];
  const counted: Dividends['counted'] = [];
  const left: Records = { rows: [], figures: [] };
  const unsure: Unplaced[] = [];
  const held = new Map<Figure, Transaction[]>();
  const doubts: string[] = [];
  const hasRate = (f: Figure) => currencyHasRate(store, f.currency);
  const rated = (t: Transaction) => currencyHasRate(store, store.account(t.accountId)?.currency ?? 'GBP');
  let minor = 0;
  /**
   * A document counts at its own rate, else by the credits it stands for, else not at all. `account`: the one
   * it is about, whose share of it is yours; a voucher in your name alone is all yours. `unclear`: what is
   * not settled about whose it is.
   */
  const count = (f: Figure, credited: Transaction[], account: Account | undefined, line: Omit<AllowanceLine, 'amount' | 'source'>, unclear?: string) => {
    for (const t of credited) used.add(t.id);
    if (credited.length) held.set(f, credited);
    if (!hasRate(f)) {
      const worth = account ? mySumGbp(store, credited) : sumGbp(store, credited);
      if (!credited.some(rated)) left.figures.push(f);
      else {
        if (unclear) doubts.push(unclear);
        add(f, worth, credited, line, { rows: credited, figures: [], document: f, ...(unclear ? { doubt: unclear } : {}) });
      }
      return;
    }
    // Held against its payments whole, in the account's own money: turned into pounds or shared first, each
    // would be rounded, or at another day's rate, and they would no longer come to it.
    const payments = account && credited.length && f.currency === account.currency ? credited.map((t) => grossOf(store, t, account)) : [];
    const gross = payments.reduce((x, g) => x + g.own, 0);
    const reading: JointReading = account ? readJoint(account, [f], payments.length ? [ownMinor(credited), gross] : [], 'Dividends') : { yours: false };
    const doubt = unclear ?? reading.doubt;
    if (doubt) doubts.push(doubt);
    const said = { document: f, ...(reading.yours ? { yours: true } : {}), ...(doubt ? { doubt } : {}) };
    const byPayment = payments.length > 0 && account!.currency !== 'GBP' && fxBookOf(store).span(account!.currency) !== undefined && Math.abs((reading.yours ? applyShareMinor(gross, account) : gross) - toMinor(f.amount)) <= DOCUMENT_TOLERANCE;
    if (byPayment) return add(f, applyShareMinor(payments.reduce((x, g) => x + g.pounds, 0), account), credited, line, { rows: credited, figures: [], byPayment: true, ...said });
    return add(f, reading.yours ? figureGbp(store, f) : applyShareMinor(figureGbp(store, f), account), credited, line, { rows: [], figures: [f], ...said });
  };
  const add = (f: Figure, worth: number, credited: Transaction[], line: Omit<AllowanceLine, 'amount' | 'source'>, of: CountedDividends) => {
    if (!worth) return;
    minor += worth;
    lines.push({ ...line, amount: fromMinor(worth), source: 'figure', ...(credited.length ? { transactionIds: credited.map((t) => t.id) } : {}) });
    counted.push(of);
  };
  const unused = () => credits.filter((t) => !used.has(t.id));
  /** What of an account's dividends in the year documents of it are held against: your share of a joint account's too, in its own money when they are in it, else in pounds. */
  const against = (documents: readonly Figure[], account: Account, rows: readonly Transaction[] = credits.filter((t) => t.accountId === account.id)) => {
    const inIts = documents.every((x) => x.currency === account.currency);
    const whole = inIts ? ownMinor(rows) : sumGbp(store, rows);
    return { stated: documents.reduce((x, f) => x + (inIts ? toMinor(f.amount) : (figureMinor(store, f) ?? 0)), 0), whole, yours: applyShareMinor(whole, account), currency: inIts ? account.currency : 'GBP' };
  };
  /** Gives the year and no days, and is not an adjustment to others. */
  const undated = (f: Figure) => f.kind === 'dividends_paid' && f.taxYear === ty.label && f.amount >= 0 && !f.periodStart && !f.periodEnd && !f.date;
  /** Whether an undated document's payer is its account's provider, or it gives none; and who that is. */
  const issuerOf = (f: Figure): { fits: boolean; issuer?: string | undefined } => {
    const provider = providerOf(store, f.payer);
    const issuer = f.accountId ? store.account(f.accountId)?.institutionId : provider;
    return { fits: !f.payer || Boolean(provider && provider === issuer), issuer };
  };
  /**
   * What an undated document is: a `statement` of all its account's dividends, or (undefined) one more of them. A
   * title that settles neither is a statement's when it comes to what the account's payments do: `byAmount`.
   */
  const undatedAs = (f: Figure): 'statement' | 'byAmount' | undefined => {
    const { fits, issuer } = issuerOf(f);
    if (!undated(f) || !fits || isinOfFigure(f)) return undefined;
    const account = store.accounts.find((a) => a.id === statementAccountOf(store, f));
    const titled = titledAs(f.label, [f.payer, store.institutions.find((i) => i.id === issuer)?.name, issuer ? catalogInstitution(issuer)?.name : undefined, account?.name]);
    if (titled || !account) return titled === 'statement' ? titled : undefined;
    const { stated, whole, yours } = against([f], account);
    return [whole, yours].some((x) => x > 0 && Math.abs(x - stated) <= Math.max(DOCUMENT_TOLERANCE, x * SAME_DIVIDENDS)) ? 'byAmount' : undefined;
  };
  /**
   * The days a statement of an account's dividends is for: its own, else all of the tax year it names
   * (`undatedAs`). One that takes some back is an adjustment, beside what it adjusts.
   */
  const spanOf = (f: Figure): { from: ISODate; to: ISODate } | undefined => (forPeriod(f) ? { from: f.periodStart!, to: f.periodEnd! } : undatedAs(f) ? { from: ty.start, to: ty.end } : undefined);
  /** What an account's payments come to beyond its undated statements, taken together. */
  const shortOf = (f: Figure, account: Account, rows: readonly Transaction[]): { rows: number; short: number; currency: string } | undefined => {
    if (forPeriod(f) || !rows.length) return undefined;
    const { stated, yours, currency } = against(store.figures.filter((x) => x === f || (undatedAs(x) && statementAccountOf(store, x) === account.id)), account, rows);
    return { rows: yours, short: yours - stated, currency };
  };
  /** What to check of an undated document counted beside an account's payments: that it, with others like it, is not a statement of them. */
  const besideRows = (f: Figure): string | undefined => {
    const at = (x: Figure): Account[] => {
      const { fits, issuer } = issuerOf(x);
      if (!undated(x) || !fits) return [];
      return x.accountId ? store.accounts.filter((a) => a.id === x.accountId) : gias.filter((a) => !issuer || a.institutionId === issuer);
    };
    const account = at(f).find((a) => {
      const { stated, yours } = against(store.figures.filter((x) => x === f || (at(x).includes(a) && !undatedAs(x))), a);
      return yours > 0 && stated >= yours * UNDATED_STATEMENT_SHARE;
    });
    return account && `${formatMoney(f.amount, { currency: f.currency })} (${f.label}) is counted beside the payments on ${account.name}, as a dividend that is not among them. If it is a statement of them, they are counted twice: check it, and enter the year’s figure yourself if so.`;
  };
  const paidBy = (f: Figure) => (f.payer ? creditOf(store, f, unused().filter((t) => fromEmployer(t, f.payer!))) : undefined);
  const place = (f: Figure, paid: Transaction | undefined) => {
    // A statement of an account's dividends for a period (a platform's annual tax pack) stands for
    // that account's dividend credits in it.
    const span = spanOf(f);
    let statementOf = span ? statementAccountOf(store, f) : undefined;
    let unclear: string | undefined;
    if (span && !statementOf) {
      const owner = jointOwnerOf(store, f, gias, (a) => {
        const its = unused().filter((t) => t.accountId === a.id && t.date >= span.from && t.date <= span.to);
        return its.length ? [ownMinor(its), its.reduce((x, t) => x + grossOf(store, t, a).own, 0)] : [];
      });
      if (owner?.unsure) {
        unsure.push({ figure: f, why: owner.unsure, ...(hasRate(f) ? {} : { noRate: true }) });
        return;
      }
      unclear = owner?.doubt;
      statementOf = owner?.account;
    }
    if (span && statementOf) {
      const inIt = unused().filter((t) => t.accountId === statementOf && t.date >= span.from && t.date <= span.to);
      // One whose currency has no rate stands for what its credits came to, and that is said.
      if (!hasRate(f) && sumGbp(store, inIt)) unsure.push(paidInstead(store, f, statementOf));
      const its = store.account(statementOf);
      const gap = its && hasRate(f) ? shortOf(f, its, inIt) : undefined;
      const money = (minor: number) => formatMoney(fromMinor(minor), { currency: gap!.currency });
      // One of far less than the payments is not the whole year's: one dividend, or part of a statement.
      if (its && gap && gap.short > gap.rows * (1 - UNDATED_STATEMENT_SHARE)) {
        unsure.push({ figure: f, why: `it gives no days, and the payments on ${its.name} come to far more (${money(gap.rows)}), so they count instead` });
        return;
      }
      if (undatedAs(f) === 'byAmount' && inIt.length) unclear ??= `${formatMoney(f.amount, { currency: f.currency })} (${f.label}) is what the payments on ${its?.name ?? 'its account'} come to, so it is taken as a statement of them and they count once. Check it, and enter the year’s figure yourself if it is another dividend.`;
      if (its && gap && gap.currency === its.currency && gap.short > DOCUMENT_TOLERANCE && !isJoint(its)) unclear ??= `The payments on ${its.name} come to ${money(gap.short)} more than its statement for ${ty.label}, which counts. Check it, and enter the year’s figure yourself if that is wrong.`;
      count(f, inIt, store.account(statementOf), { accountId: statementOf, label: withShareText(`${store.account(statementOf)?.name ?? f.payer ?? f.label} (statement, ${forPeriod(f) ? formatSpan(span.from, span.to) : ty.label})`, store.account(statementOf)), ...(f.periodEnd ? { date: f.periodEnd } : {}) }, unclear);
      return;
    }
    const day = f.periodEnd ?? f.date;
    const line = {
      label: withShareText(`${f.payer ?? f.label} (voucher${paid ? `, paid into ${store.account(paid.accountId)?.name ?? paid.accountId} on ${formatDate(paid.date)}` : ''})`, figureAccount(store, f)),
      ...(day ? { date: day } : {}),
      ...(paid ? { accountId: paid.accountId } : {}),
    };
    count(f, paid ? [paid] : [], figureAccount(store, f), line, unclear ?? (paid ? undefined : besideRows(f)));
  };
  const byDay = (a: Figure, b: Figure) => (a.periodEnd ?? a.date ?? '').localeCompare(b.periodEnd ?? b.date ?? '');
  for (const f of store.figures.filter((x) => x.taxYear === ty.label && x.kind === 'dividends_paid' && !sheltered(store, x)).sort(byDay)) place(f, paidBy(f));
  // Then those that name no tax year, against the credits the rest left.
  const rowsOf = new Map<string, Transaction[]>();
  for (const t of unused()) (rowsOf.get(t.accountId) ?? rowsOf.set(t.accountId, []).get(t.accountId)!).push(t);
  const paidFor = new Map<Figure, Transaction>();
  const dated = datedDocuments(store, ty, 'dividends_paid', rowsOf, (f) => {
    // The ones that name the year have theirs.
    const t = f.taxYear ? undefined : paidBy(f);
    if (!t) return held.get(f)?.[0];
    used.add(t.id);
    paidFor.set(f, t);
    return t;
  });
  for (const f of [...dated.sure].sort(byDay)) place(f, paidFor.get(f));
  left.figures.push(...dated.left);
  unsure.push(...dated.unsure);
  for (const a of [...ledger, ...gias]) {
    const rest = credits.filter((t) => t.accountId === a.id && !used.has(t.id));
    if (!rest.length) continue;
    if (!currencyHasRate(store, a.currency)) {
      left.rows.push(...rest);
      continue;
    }
    const m = mySumGbp(store, rest);
    if (!m) continue;
    minor += m;
    lines.push({ accountId: a.id, label: withShareText(a.name, a), amount: fromMinor(m), source: 'transactions', transactionIds: rest.map((t) => t.id) });
    counted.push({ rows: rest, figures: [] });
  }
  return { minor, lines, counted, left, unsure, copies: dated.copies, held, doubts };
}

/**
 * The year's dividends as they are taxed: before the foreign tax taken off them. A platform pays them in after it, so
 * its line has that tax added, by the split the return's boxes use (`foreignDividends`). A document's line is as it says.
 */
function dividendsBeforeTax(store: Store, ty: TaxYear, dividends: Dividends): Pick<Dividends, 'minor' | 'lines'> {
  const { split, rows } = foreignDividends(store, ty, dividends);
  /** Documents that name the share are a country's whole, as they are: the split gives them as its source. */
  const placed = new Set(rows.flatMap((r) => r.trace.flatMap((t) => (t.ref?.type === 'figure' ? [t.ref.id] : []))));
  let { minor } = dividends;
  const lines = dividends.lines.map((l, i) => {
    const { rows: paid, byPayment, document } = dividends.counted[i]!;
    const account = l.accountId ? store.account(l.accountId) : undefined;
    // A line that is not of payments, or whose payments are counted with their tax already, is as it is.
    if (!account || !split.has(l) || !paid.length || byPayment || (document && placed.has(document.id))) return l;
    const tax = applyShareMinor(paid.reduce((x, t) => x + grossOf(store, t, account).pounds, 0), account) - toMinor(l.amount);
    if (!tax) return l;
    minor += tax;
    return { ...l, label: `${l.label} (with ${formatMoney(fromMinor(tax))} of tax taken off them)`, amount: fromMinor(toMinor(l.amount) + tax) };
  });
  return { minor, lines };
}

/** A pension account whose contributions get basic-rate relief added by the provider. */
const reliefAtSourceAccount = (a: Account) => a.type === 'sipp' || a.type === 'personal_pension' || a.pension?.method === 'relief_at_source';

/** How contributions you marked as taken from pay before tax are made: those have had their relief, so none is claimed. */
const PRE_TAX: Partial<Record<string, string>> = { net_pay: 'net pay', salary_sacrifice: 'salary sacrifice' };
const preTaxOf = (a: Account | undefined): string | undefined => PRE_TAX[a?.pension?.method ?? ''];

/** The one pension account an import updated, when it updated exactly one: its statement's figures are that account's. */
function pensionAccountOfImport(store: Store, importId: string | undefined): string | undefined {
  if (!importId) return undefined;
  const ids = [...new Set(store.imports.find((i) => i.id === importId)?.sections.map((s) => s.accountId) ?? [])].filter((id) => {
    const a = store.account(id);
    return a && ACCOUNT_TYPE_META[a.type].pension && a.type !== 'state_pension' && a.type !== 'db_pension';
  });
  return ids.length === 1 ? ids[0] : undefined;
}

/** One pension scheme's contributions for a tax year, in pence. */
export interface SchemeYear {
  key: string;
  accountId?: string;
  label: string;
  /** What you paid in (for relief at source, before the provider's relief). */
  personal: number;
  /** What you paid in, gross: with the relief at source added. */
  personalGross: number;
  employer: number;
  relief: number;
  reliefAtSource: boolean;
  source: 'transactions' | 'figure';
  transactionIds: string[];
  figureIds: string[];
  /** Said about the figures: relief at source estimated when none was recorded. */
  note?: string;
  /** From a statement that names no account: the name of what it may be the money of, which counts already. */
  mayBe?: string;
  /** Its jobs' payslips give some of it: the money taken from pay and the employer's (payroll-pensions.ts). */
  payslips?: boolean;
}

/** Pence a provider's rounding can put its relief out by: never a reason to move money to another payment. */
const RELIEF_ROUNDING = 2;

/** What a payment earns in relief at source at the basic rate, in pence. */
const reliefEarned = (minor: number, rate: number): number => Math.round((minor * rate) / (1 - rate));

/** A payment to a relief-at-source pension. `stated`: only a statement shows it, so nothing is estimated on it. */
interface ReliefPayment {
  date: ISODate;
  year: string;
  minor: number;
  stated?: boolean;
}

/** Relief a provider added on a day: a `tax-relief` row. */
interface ReliefReceived {
  date: ISODate;
  minor: number;
  row: Transaction;
}

/** The relief a tax year's statement shows by its last day, beyond the rows dated in the year up to it. */
interface ReliefShown {
  date: ISODate;
  year: string;
  minor: number;
}

/** Part of some relief received, and the payment it is on: its day and tax year (the relief's own, when no payment before it earned it). */
interface ReliefPart {
  row?: Transaction;
  date: ISODate;
  paidOn: ISODate;
  year: string;
  minor: number;
}

/** A payment whose relief has not all arrived: what was paid, what of its relief is still to come, and whether some has arrived. */
interface ReliefAwaited {
  date: ISODate;
  year: string;
  paid: number;
  relief: number;
  partly: boolean;
}

/**
 * The relief at source added to a pension account, matched to the payments it is on (docs/FORMULAS.md §11,
 * "Relief at source"). A provider claims it from HMRC and adds it weeks later, so what a payment in March
 * earned can be dated in the next tax year. Each payment earns the basic rate of its gross amount; relief,
 * oldest first, pays the oldest earned amounts dated on or before it. `awaited`: the payments still owed
 * more than a rounding, with what they are owed. `shown`: relief only statements show. On its day it pays its
 * own year's payments, then what earlier ones are owed, before any later row can. A later row that no payment
 * is owed is that same money, seen on the day it arrived, and counts once.
 */
function reliefByPayment(payments: readonly ReliefPayment[], received: readonly ReliefReceived[], shown: readonly ReliefShown[]): { parts: ReliefPart[]; awaited: ReliefAwaited[] } {
  const items = [...payments]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((p) => {
      const relief = reliefEarned(p.minor, taxYearParams(taxYearOf(p.date)).reliefAtSourceRate);
      return { ...p, relief, owed: relief };
    });
  type Item = (typeof items)[number];
  const parts: ReliefPart[] = [];
  /** Relief on rows that no payment before them earned, by the tax year it is dated in. */
  const loose = new Map<string, number>();
  /** Relief statements showed on payments, which a later row can be. */
  const settled: { it: Item; minor: number; own: boolean }[] = [];
  let next = 0;
  const arrive = ({ date, minor: amount, row }: ReliefReceived) => {
    let left = amount;
    let last: ReliefPart | undefined;
    const put = (paidOn: ISODate, year: string, minor: number) => parts.push((last = { row, date, paidOn, year, minor }));
    while (left > 0 && next < items.length && items[next]!.date <= date) {
      const it = items[next]!;
      const minor = it.owed && Math.abs(left - it.owed) <= RELIEF_ROUNDING ? left : Math.min(left, it.owed);
      it.owed -= minor;
      left -= minor;
      if (minor > 0) put(it.date, it.year, minor);
      if (it.owed <= RELIEF_ROUNDING) next++;
    }
    if (left > 0 && last && left <= RELIEF_ROUNDING) {
      last.minor += left;
      return;
    }
    for (const s of settled) {
      const minor = Math.min(left, s.minor);
      if (!minor) continue;
      s.minor -= minor;
      left -= minor;
      // On an earlier year's payment it is counted already, from the statement.
      put(s.it.date, s.it.year, s.own ? minor : 0);
    }
    if (left > 0) {
      const { label } = taxYearOf(date);
      put(date, label, left);
      loose.set(label, (loose.get(label) ?? 0) + left);
    }
  };
  const show = ({ date, year, minor }: ReliefShown) => {
    // The year's rows with no payment of their own are on payments only the statement shows.
    let fromRows = loose.get(year) ?? 0;
    let left = minor;
    const own = items.filter((x) => x.year === year && x.date <= date);
    for (const it of own) {
      const byRows = Math.min(fromRows, it.owed);
      const byStatement = Math.min(left, it.owed - byRows);
      it.owed -= byRows + byStatement;
      fromRows -= byRows;
      left -= byStatement;
      if (byStatement) settled.push({ it, minor: byStatement, own: true });
    }
    // Rounding on each payment: the statement has all their relief.
    if (own.reduce((x, it) => x + it.owed, 0) <= RELIEF_ROUNDING * own.length) for (const it of own) it.owed = 0;
    for (const it of items) {
      const part = it.year < year ? Math.min(left, it.owed) : 0;
      if (!part) continue;
      it.owed -= part;
      left -= part;
      settled.push({ it, minor: part, own: false });
      parts.push({ date, paidOn: it.date, year: it.year, minor: part });
    }
  };
  const rows = [...received].sort((a, b) => a.date.localeCompare(b.date) || a.row.id.localeCompare(b.row.id));
  for (const s of [...shown].sort((a, b) => a.date.localeCompare(b.date))) {
    while (rows.length && rows[0]!.date <= s.date) arrive(rows.shift()!);
    show(s);
  }
  rows.forEach(arrive);
  const waiting = items.filter((x) => !x.stated && (x.owed > RELIEF_ROUNDING || (x.owed > 0 && x.owed === x.relief)));
  return { parts, awaited: waiting.map(({ date, year, minor, relief, owed }) => ({ date, year, paid: minor, relief: owed, partly: owed < relief })) };
}

const PENSION_FIGURES = ['pension_contribution_employee', 'pension_contribution_employer', 'pension_tax_relief'] as const;

/** A pension figure from a payslip: the job's payroll money, not a statement's. One typed with its days and no tax year, for no job, is a statement's. */
const pensionOnPayslip = (store: Store, f: Figure): boolean => isPayslipFigure(store, f) && Boolean(f.taxYear || f.employmentId || f.source.importId);

/** The pension accounts a job's pension goes into: the one it names, the one its money arrives in, or one that names it. */
function pensionAccountsOfJob(store: Store, payroll: PayrollPensions, employmentId: string | undefined): Account[] {
  const job = store.employment(employmentId);
  if (!job) return [];
  return store.accounts.filter((a) => contributoryPension(a) && (a.id === job.pensionAccountId || payroll.accountOf.get(job.id) === a.id || (a.pension?.employer && namesOf(job).some((n) => payerKey(n) === payerKey(a.pension!.employer)))));
}

/**
 * Of a year's pension figures of one kind, those with only their days that say again what another does, as Settings →
 * Tax documents tells them: the same account's or payer's, for the same amount to the same day or for days in another's.
 */
function pensionCopies(figures: readonly Figure[], ty: TaxYear, accountOf: (f: Figure) => string | undefined): Set<Figure> {
  const last = (f: Figure) => f.periodEnd ?? f.date;
  const daysOf = (f: Figure) => ({ from: last(f) ? (f.periodStart ?? last(f)!) : ty.start, to: last(f) ?? ty.end });
  const spans = (f: Figure) => !last(f) || forPeriod(f);
  const sameWho = (a: Figure, b: Figure) => (accountOf(a) && accountOf(b) ? accountOf(a) === accountOf(b) : Boolean(payerKey(a.payer)) && payerKey(a.payer) === payerKey(b.payer));
  const again = (f: Figure, o: Figure) => {
    const [x, y] = [daysOf(f), daysOf(o)];
    const copy = f.currency === o.currency && f.amount === o.amount && (!last(o) || x.to === y.to) && (x.from === y.from || !spans(f) || !spans(o));
    return copy || (spans(f) && spans(o) && x.from <= y.to && y.from <= x.to);
  };
  const out = new Set<Figure>();
  const kept = figures.filter((f) => f.taxYear);
  // The one that reaches furthest first: of a year so far given twice, it has the other in it.
  for (const f of figures.filter((x) => !x.taxYear).sort((a, b) => daysOf(b).to.localeCompare(daysOf(a).to) || daysOf(a).from.localeCompare(daysOf(b).from))) {
    if (kept.some((o) => sameWho(f, o) && again(f, o))) out.add(f);
    else kept.push(f);
  }
  return out;
}

/**
 * The year's pension figures from documents (FORMULAS.md §11, "Pension documents that name no tax year"): those that
 * name it, and those with only their days, by the year the last one is in, as Settings → Tax documents lists them.
 * A dated one that says again what another does is left out. `unsure`: those that may be money counted already,
 * or another year's, or that would take the place of payments they do not have: not `counted`, and said.
 */
function pensionDocuments(store: Store, ty: TaxYear, known?: PayrollPensions): { counted: Figure[]; unsure: Unplaced[] } {
  const all = store.figures.filter((f) => (PENSION_FIGURES as readonly string[]).includes(f.kind) && figureTaxYear(f) === ty.label);
  const unsure: Unplaced[] = [];
  if (all.every((f) => f.taxYear)) return { counted: all, unsure };
  const accountOf = (f: Figure) => f.accountId ?? pensionAccountOfImport(store, f.source.importId);
  // A job's own payslips are each their own, as its line on Tax documents has them.
  const ofJob = (f: Figure) => Boolean(f.employmentId) && isPayslipFigure(store, f);
  /** Whether one can count at all, by its own days and currency: one that cannot never keeps another out. */
  const placed = (f: Figure) => Boolean(f.taxYear || (forPeriod(f) && f.periodStart! >= ty.start && currencyHasRate(store, f.currency)));
  const repeated = new Set<Figure>();
  for (const kind of PENSION_FIGURES) {
    const its = all.filter((f) => f.kind === kind && !ofJob(f));
    for (const f of pensionCopies(its.filter(placed), ty, accountOf)) repeated.add(f);
    for (const f of pensionCopies(its.filter((x) => !repeated.has(x)), ty, accountOf)) if (!placed(f)) repeated.add(f);
  }
  // One in a currency with no exchange rate is in no total, and is said as every amount in it is (`rateNotes`).
  const kept = all.filter((f) => !repeated.has(f) && (f.taxYear || currencyHasRate(store, f.currency)));
  const statements = kept.filter((f) => !pensionOnPayslip(store, f));
  const payroll = known ?? payrollPensions(store);
  const skip = new Set(payroll.paired.keys());
  const sideOf = (f: Figure) => (f.kind === 'pension_contribution_employer' ? 'employer' : 'yours');
  /** Payslips' pension money known only from figures or a year to date, by its job's accounts. */
  const slips = [
    ...kept.filter((f) => pensionOnPayslip(store, f)).map((f) => ({ accounts: pensionAccountsOfJob(store, payroll, f.employmentId), side: sideOf(f), date: f.date ?? f.periodEnd ?? ty.start })),
    ...store.payslips.filter((p) => p.taxYear === ty.label && p.employmentId && (p.yearToDate.pension || p.yearToDate.pensionEmployer)).map((p) => ({ accounts: pensionAccountsOfJob(store, payroll, p.employmentId), side: undefined, date: p.payDate })),
  ];
  /** The days an account's own records have money in the year, yours (with its relief) or the employer's. */
  const daysPaid = (a: Account, side: 'yours' | 'employer'): ISODate[] => [
    ...(side === 'yours' ? wrapperContributions(store, a, ty, { skip }).rows.map((r) => r.date) : []),
    ...store.transactions(a.id).filter((t) => inYear(t, ty) && !skip.has(t.id) && t.amount > 0 && t.category === (side === 'yours' ? 'tax-relief' : 'employer-contribution')).map((t) => t.date),
    ...payroll.slips.filter((s) => payroll.accountOf.get(s.employmentId) === a.id && s.payslip.taxYear === ty.label && (side === 'yours' ? s.employee : s.employer) > 0).map((s) => s.payslip.payDate),
    ...slips.filter((s) => s.side === side && s.accounts.some((x) => x.id === a.id)).map((s) => s.date),
  ];
  const documentOf = (f: Figure) => accountOf(f) ?? (f.source.importId ? `document:${f.source.importId}` : `payer:${payerKey(f.payer)}`);
  const whyNot = (f: Figure): string | undefined => {
    if (!forPeriod(f)) return 'it names no tax year, only a date, so it may be a total since the pension was opened';
    if (f.periodStart! < ty.start) return 'it names no tax year, and its days are in more than one';
    const its = statements.filter((o) => documentOf(o) === documentOf(f));
    // The statements of one account stand for its records up to their last day, so those must be on their days.
    const end = its.every((o) => o.periodEnd) ? maxDate(...its.map((o) => o.periodEnd))! : ty.end;
    const given = its.filter((o) => sideOf(o) === sideOf(f));
    const has = (d: ISODate) => d > end || given.some((o) => d >= (o.periodStart && !o.taxYear ? o.periodStart : ty.start) && d <= (o.periodEnd ?? ty.end));
    const id = accountOf(f);
    const account = id ? store.account(id) : undefined;
    if (account) {
      if (daysPaid(account, sideOf(f)).some((d) => !has(d))) return `it names no tax year, and is for only some of the days with payments on ${account.name} in your data, which count instead`;
      return !reliefAtSourceAccount(account) && slips.some((s) => !s.accounts.length) ? 'it names no tax year, and may be for the pension on your payslips' : undefined;
    }
    const relief = its.some((o) => o.kind === 'pension_tax_relief');
    if (!relief && slips.length) return 'it names no tax year and no account, and may be for the pension on your payslips';
    const provider = providerOf(store, f.payer);
    const paid = store.accounts.find((a) => contributoryPension(a) && provider && a.institutionId === provider && daysPaid(a, sideOf(f)).some((d) => (relief ? !has(d) : d >= f.periodStart! && d <= f.periodEnd!)));
    return paid && `it names no tax year and no account, and may be for payments on ${paid.name} that are in your data`;
  };
  for (const f of statements) {
    const why = f.taxYear ? undefined : whyNot(f);
    if (why) unsure.push({ figure: f, why });
  }
  const out = new Set(unsure.map((u) => u.figure));
  return { counted: kept.filter((f) => !out.has(f)), unsure };
}

/**
 * The year's pension contributions, scheme by scheme (FORMULAS.md §14):
 * - each pension account from its own rows;
 * - a pension statement's figures for the year replace its account's rows, kind by kind, as an
 *   interest certificate does (the account it names, else the one pension account the same statement
 *   updated, else the one its relief at source is known to be on: `placeUnlinked`);
 * - payslip deductions are their employer's scheme, and that statement's money when they add up to
 *   its figure to the penny;
 * - anything else from documents is a scheme of its own.
 * Schemes add up: a SIPP's and a workplace scheme's contributions are both counted.
 */
export function pensionTotals(store: Store, ty: TaxYear) {
  const pensionAccounts = store.accounts.filter(contributoryPension);
  const rate = taxYearParams(ty).reliefAtSourceRate;
  const schemes = new Map<string, SchemeYear>();
  // Rows that are a payslip's pension money count with the payslip, in its tax year, split as it splits
  // them (payroll-pensions.ts); the rest by their own dates.
  const payroll = payrollPensions(store);
  const skip = new Set(payroll.paired.keys());
  const of = (list: Figure[], kind: (typeof PENSION_FIGURES)[number]) => list.filter((f) => f.kind === kind);
  const minorOf = (list: Figure[]) => sumFiguresGbp(store, list);
  /** The last day a statement's figures run to, when they all say. */
  const endOf = (list: Figure[]): ISODate | undefined => {
    const ends = list.map((f) => f.periodEnd);
    return ends.every(Boolean) ? ends.sort().at(-1) : undefined;
  };
  /**
   * Whose the statements are that show relief at source and name no account (FORMULAS.md §14), added to the
   * year's others (`by`). One is an account's when it gives what that account's rows or own statement do, or its
   * provider has one relief at source account and it gives no less than the rows. A second copy adds nothing. One
   * that may be money counted already, and is not known to be, is in `doubts`, by the name of what counts it.
   */
  const placeUnlinked = (label: string, by: Map<string, Figure[]>, unlinked: ReadonlyMap<string, Figure[]>): Map<string, string> => {
    const doubts = new Map<string, string>();
    const year = makeTaxYear(Number(label.slice(0, 4)));
    const near = (x: number, y: number) => Math.abs(x - y) <= RELIEF_ROUNDING;
    const read = (list: Figure[]) => {
      const starts = list.map((f) => f.periodStart);
      const payer = list.find((f) => f.payer)?.payer;
      return { paid: minorOf(of(list, 'pension_contribution_employee')), relief: minorOf(of(list, 'pension_tax_relief')), from: starts.every(Boolean) ? starts.sort()[0]! : year.start, to: endOf(list) ?? year.end, payer: payerKey(payer), provider: providerOf(store, payer) };
    };
    type Read = ReturnType<typeof read>;
    const overlap = (x: Read, y: Read) => x.from <= y.to && y.from <= x.to;
    const isCopy = (x: Read, y: Read) => overlap(x, y) && near(x.paid, y.paid) && near(x.relief, y.relief);
    for (const [key, list] of unlinked) {
      const its = read(list);
      if (its.relief <= 0) {
        by.set(key, list);
        continue;
      }
      const accounts = pensionAccounts
        .filter((a) => !(its.provider && a.institutionId && its.provider !== a.institutionId))
        .map((a) => {
          const linked = by.has(a.id) ? read(by.get(a.id)!) : undefined;
          const rows =
            wrapperContributions(store, a, year, { skip }).rows.filter((r) => r.date <= its.to).reduce((x, r) => x + r.minor, 0) +
            payroll.slips.filter((s) => payroll.accountOf.get(s.employmentId) === a.id && s.payslip.taxYear === label && s.payslip.payDate <= its.to).reduce((x, s) => x + s.employee, 0);
          return { a, linked, rows, same: linked ? isCopy(its, linked) : its.paid > 0 && near(its.paid, rows), here: Boolean(its.provider) && a.institutionId === its.provider, claimed: reliefAtSourceAccount(a) ? rows > 0 || Boolean(linked) : Boolean(linked?.relief) };
        });
      const same = accounts.filter((x) => x.same);
      const there = accounts.filter((x) => x.here && reliefAtSourceAccount(x.a) && !preTaxOf(x.a));
      const enough = there.length === 1 && (there[0]!.linked ? !overlap(its, there[0]!.linked) : !of(list, 'pension_contribution_employee').length || its.paid >= there[0]!.rows);
      const home = same.length === 1 ? same[0] : !same.length && enough ? there[0] : undefined;
      if (home) {
        if (!home.linked) by.set(home.a.id, list);
        else if (!home.same) by.set(home.a.id, [...by.get(home.a.id)!, ...list]);
        continue;
      }
      const counted = accounts.find((x) => x.same || x.claimed || (x.here && preTaxOf(x.a)));
      const others = [...by].filter(([k]) => unlinked.has(k)).map(([, l]) => read(l)).filter((o) => o.relief > 0 && overlap(its, o) && (!its.payer || !o.payer || its.payer === o.payer || (its.provider && its.provider === o.provider)));
      if (!counted && others.some((o) => isCopy(its, o))) continue;
      by.set(key, list);
      if (counted || others.length) doubts.set(key, counted?.a.name ?? 'another statement');
    }
    return doubts;
  };
  const documents = new Map<string, ReturnType<typeof pensionDocuments>>();
  const documentsIn = (label: string) => documents.get(label) ?? documents.set(label, pensionDocuments(store, makeTaxYear(Number(label.slice(0, 4))), payroll)).get(label)!;
  const years = new Map<string, { by: Map<string, Figure[]>; doubts: Map<string, string> }>();
  /** Pension statements' figures of a tax year: by the scheme they are about, and which may be another's. */
  const statementsIn = (label: string) => {
    const known = years.get(label);
    if (known) return known;
    const by = new Map<string, Figure[]>();
    const unlinked = new Map<string, Figure[]>();
    for (const f of documentsIn(label).counted) {
      if (pensionOnPayslip(store, f)) continue;
      const account = f.accountId ?? pensionAccountOfImport(store, f.source.importId);
      const key = account ?? (f.source.importId ? `document:${f.source.importId}` : `payer:${payerKey(f.payer)}`);
      const into = account ? by : unlinked;
      (into.get(key) ?? into.set(key, []).get(key)!).push(f);
    }
    const found = { by, doubts: placeUnlinked(label, by, unlinked) };
    years.set(label, found);
    return found;
  };
  const statementsOf = (label: string) => statementsIn(label).by;
  const matched = new Map<string, ReturnType<typeof reliefByPayment>>();
  /**
   * A relief-at-source account's relief, by the payment it is on: every payment to it, whatever the year. A
   * statement that gives the relief it had adds what the rows do not have: payments, and relief received.
   */
  const reliefOf = (a: Account) => {
    const known = matched.get(a.id);
    if (known) return known;
    const always = { ...ty, start: '0000-01-01', end: '9999-12-31' };
    const payments: ReliefPayment[] = [
      ...wrapperContributions(store, a, always, { skip }).rows.map((r) => ({ date: r.date, year: taxYearOf(r.date).label, minor: r.minor })),
      ...payroll.slips.filter((s) => payroll.accountOf.get(s.employmentId) === a.id && s.employee > 0).map((s) => ({ date: s.payslip.payDate, year: s.payslip.taxYear, minor: s.employee })),
    ];
    const received: ReliefReceived[] = store
      .transactions(a.id)
      .filter((t) => t.category === 'tax-relief' && t.amount > 0)
      .map((row) => ({ date: row.date, minor: rowGbp(store, row), row }));
    const recorded = [...payments];
    const shown: ReliefShown[] = [];
    const sum = (list: readonly { minor: number }[]) => list.reduce((x, p) => x + p.minor, 0);
    for (const label of new Set(store.figures.flatMap((f) => (f.kind === 'pension_tax_relief' ? (figureTaxYear(f) ?? []) : [])))) {
      const list = statementsOf(label).get(a.id) ?? [];
      const relief = of(list, 'pension_tax_relief');
      if (!relief.length) continue;
      const year = makeTaxYear(Number(label.slice(0, 4)));
      const upTo = endOf(list) ?? year.end;
      const paid = minorOf(of(list, 'pension_contribution_employee')) - sum(recorded.filter((p) => p.year === label && p.date <= upTo));
      const had = minorOf(relief) - sum(received.filter((r) => r.date >= year.start && r.date <= upTo));
      if (paid > 0) payments.push({ date: upTo < year.end ? upTo : year.end, year: label, minor: paid, stated: true });
      shown.push({ date: upTo, year: label, minor: Math.max(0, had) });
    }
    const found = reliefByPayment(payments, received, shown);
    matched.set(a.id, found);
    return found;
  };
  /**
   * An account's own money in the year (after a day, when given): its rows, and its jobs' payslips. Relief at
   * source goes with the payment it is on, whenever it arrived.
   */
  const ownYear = (a: Account, after?: ISODate) => {
    const filter = { skip, after };
    const contrib = wrapperContributions(store, a, ty, filter);
    const emp = sumCategory(store, [a], ty, 'employer-contribution', 1, undefined, filter);
    const atSource = reliefAtSourceAccount(a) ? reliefOf(a) : undefined;
    const parts = atSource?.parts.filter((p) => p.year === ty.label && (!after || p.paidOn > after));
    const awaited = atSource?.awaited.filter((p) => p.year === ty.label && (!after || p.date > after)) ?? [];
    const byDate = parts ? undefined : sumCategory(store, [a], ty, 'tax-relief', 1, undefined, filter);
    const reliefIds = parts ? [...new Set(parts.flatMap((p) => (p.row ? [p.row.id] : [])))] : (byDate?.lines[0]?.transactionIds ?? []);
    const slips = payroll.slips.filter((s) => payroll.accountOf.get(s.employmentId) === a.id && s.payslip.taxYear === ty.label && (!after || s.payslip.payDate > after));
    const arrived = [...payroll.paired].filter(([, s]) => slips.includes(s)).map(([id]) => id);
    return {
      personal: contrib.minor + slips.reduce((x, s) => x + s.employee, 0),
      employer: emp.minor + slips.reduce((x, s) => x + s.employer, 0),
      relief: parts ? parts.reduce((x, p) => x + p.minor, 0) : byDate!.minor,
      awaited: { paid: awaited.reduce((x, p) => x + p.paid, 0), relief: awaited.reduce((x, p) => x + p.relief, 0), partly: awaited.some((p) => p.partly) },
      payslips: slips.length,
      transactionIds: [...(contrib.lines[0]?.transactionIds ?? []), ...(emp.lines[0]?.transactionIds ?? []), ...reliefIds, ...arrived],
    };
  };
  /** Your contributions gross: with relief at source added (what has not arrived yet is estimated). */
  const grossOf = (a: Account, own: Pick<ReturnType<typeof ownYear>, 'personal' | 'relief' | 'awaited'>) => {
    if (!reliefAtSourceAccount(a)) return { gross: own.personal };
    if (own.relief) {
      const { paid, relief, partly } = own.awaited;
      const gross = own.personal + own.relief + relief;
      if (!relief) return { gross };
      const missing = partly ? `the tax relief recorded on ${formatMoney(fromMinor(paid))} of what you paid in is not all of it yet, so the rest of its` : `no tax relief is recorded yet on ${formatMoney(fromMinor(paid))} of what you paid in, so`;
      return { gross, note: `${a.name}: ${missing} basic-rate relief at source${partly ? '' : ' on it'} (${Math.round(rate * 100)}% of the gross) is estimated.` };
    }
    if (!own.personal) return { gross: 0 };
    return { gross: Math.round(own.personal / (1 - rate)), note: `${a.name}: no tax-relief payments recorded yet, so basic-rate relief at source (${Math.round(rate * 100)}% of the gross) is estimated.` };
  };
  /**
   * The relief at source on what a statement to a day says was paid, from the relief it shows (`stated`). Not
   * what is on an earlier year's payments, which counts there: that is only taken off where the statement shows
   * more than its own payments earn. And with what arrived after the day on its payments, up to what they earn.
   */
  const statedRelief = (a: Account, stated: number, paid: number, upTo: ISODate): number => {
    const { parts } = reliefOf(a);
    const sum = (pick: (p: ReliefPart) => boolean) => parts.filter(pick).reduce((x, p) => x + p.minor, 0);
    const earned = reliefEarned(paid, rate);
    const earlier = sum((p) => p.year < ty.label && p.date >= ty.start && p.date <= upTo);
    const its = stated - Math.min(earlier, Math.max(0, stated - earned));
    const late = sum((p) => p.year === ty.label && p.paidOn <= upTo && p.date > upTo);
    const room = Math.max(0, earned - its);
    return its + (late <= room + RELIEF_ROUNDING ? late : room);
  };
  /**
   * What a statement to a day that gives one total and no relief has in it: your payments (`net`), and the
   * relief at source on them, given what its account's rows have of each up to that day. The rows say which
   * total it is: of the payments, or with the relief received by then, or with all of theirs. With no payments,
   * it can be that relief alone, on an earlier year's, which counts there. Failing that, it is of the payments
   * when the relief is what they earn, else it is gross, with the relief in it.
   */
  const loneTotal = (a: Account, paid: number, rows: { net: number; relief: number }, upTo: ISODate): { net: number; relief: number } => {
    const received = reliefOf(a).parts.filter((p) => p.row && p.date >= ty.start && p.date <= upTo).reduce((x, p) => x + p.minor, 0);
    const near = (x: number, y: number) => Math.abs(x - y) <= RELIEF_ROUNDING;
    const inIt = (rows.net ? [0, received, rows.relief] : received ? [received] : []).find((r) => near(paid, rows.net + r));
    if (inIt !== undefined) return { net: paid - inIt, relief: rows.relief };
    if (near(reliefEarned(paid, rate), rows.relief)) return { net: paid, relief: rows.relief };
    const relief = Math.min(paid, rows.relief);
    return { net: paid - relief, relief };
  };
  for (const a of pensionAccounts) {
    const own = ownYear(a);
    if (!own.personal && !own.employer && !own.relief) continue;
    const { gross, note } = grossOf(a, own);
    schemes.set(a.id, {
      key: a.id,
      accountId: a.id,
      label: a.name,
      personal: own.personal,
      personalGross: gross,
      employer: own.employer,
      relief: own.relief,
      reliefAtSource: reliefAtSourceAccount(a),
      source: 'transactions',
      transactionIds: own.transactionIds,
      figureIds: [],
      ...(own.payslips ? { payslips: true } : {}),
      ...(note ? { note } : {}),
    });
  }

  const { counted: figs, unsure } = documentsIn(ty.label);
  // Pension statements.
  const { by: statements, doubts: mayBe } = statementsIn(ty.label);
  for (const [key, list] of statements) {
    const account = store.account(key);
    const before = schemes.get(key);
    const [employee, employer, relief] = [of(list, 'pension_contribution_employee'), of(list, 'pension_contribution_employer'), of(list, 'pension_tax_relief')];
    // Relief the statement shows is relief at source, whatever the account.
    const ras = account ? reliefAtSourceAccount(account) || relief.length > 0 : relief.length > 0;
    // Each kind the statement gives replaces the account's rows up to its last day (a summary of the year so
    // far), and what came after counts too. A kind it does not give is the rows' for the whole year.
    const upTo = endOf(list);
    const later = account && upTo && upTo < ty.end ? ownYear(account, upTo) : undefined;
    const rowsByThen = { net: (before?.personal ?? 0) - (later?.personal ?? 0), relief: (before?.relief ?? 0) - (later?.relief ?? 0) };
    const lone = employee.length && !relief.length && account && reliefAtSourceAccount(account) ? loneTotal(account, minorOf(employee), rowsByThen, upTo ?? ty.end) : undefined;
    const paidByThen = lone?.net ?? (employee.length ? minorOf(employee) : rowsByThen.net);
    const personal = paidByThen + (later?.personal ?? 0);
    const shown = minorOf(relief);
    const reliefMinor = relief.length ? (account && reliefAtSourceAccount(account) ? statedRelief(account, shown, paidByThen, upTo ?? ty.end) : shown) + (later?.relief ?? 0) : lone ? lone.relief + (later?.relief ?? 0) : (before?.relief ?? 0);
    // A statement's own relief figure makes its payments gross; without one, the rows say whether what it
    // gives is net or gross already (`loneTotal`).
    const personalGross = employee.length || relief.length ? personal + (ras ? reliefMinor + (later?.awaited.relief ?? 0) : 0) : (before?.personalGross ?? 0);
    const note = !employee.length && !relief.length ? before?.note : account && later && grossOf(account, later).note;
    schemes.set(key, {
      key,
      ...(account ? { accountId: account.id } : {}),
      label: account?.name ?? list.find((f) => f.payer)?.payer ?? 'A pension statement',
      personal,
      personalGross,
      employer: employer.length ? minorOf(employer) + (later?.employer ?? 0) : (before?.employer ?? 0),
      relief: reliefMinor,
      reliefAtSource: ras,
      source: 'figure',
      transactionIds: before?.transactionIds ?? [],
      figureIds: list.map((f) => f.id),
      ...(mayBe.has(key) ? { mayBe: mayBe.get(key)! } : {}),
      // The statement's own payments replace the estimate made from the rows, up to its last day.
      ...(note ? { note } : {}),
    });
  }
  // Payslip deductions: by job (else employer). A job whose payslips were read in full counts the year
  // to date they print (analytics/payslips.ts), which has the employer's contributions too. The same
  // money as a statement's when they add up to it to the penny.
  const payslips = new Map<string, Figure[]>();
  for (const f of figs.filter((x) => pensionOnPayslip(store, x))) {
    const key = f.employmentId ? `job:${f.employmentId}` : payerKey(f.payer);
    (payslips.get(key) ?? payslips.set(key, []).get(key)!).push(f);
  }
  for (const p of store.payslips) if (p.taxYear === ty.label && p.employmentId && (p.yearToDate.pension || p.yearToDate.pensionEmployer) && !payslips.has(`job:${p.employmentId}`)) payslips.set(`job:${p.employmentId}`, []);
  for (const [key, list] of payslips) {
    const job = key.startsWith('job:') ? key.slice(4) : undefined;
    // A job whose pension goes into an account that has its own records this year (its rows or its
    // statement) is counted there: the job says which (`pensionAccountId`), or the account names it.
    const linked = pensionAccountsOfJob(store, payroll, job);
    if (linked.some((a) => schemes.has(a.id))) continue;
    const soFar = (kind: 'pension_contribution_employee' | 'pension_contribution_employer') => (job ? yearSoFar(store, job, ty, kind, list) : undefined);
    const employee = soFar('pension_contribution_employee') ? toMinor(soFar('pension_contribution_employee')!.amount) : minorOf(of(list, 'pension_contribution_employee'));
    const employer = soFar('pension_contribution_employer') ? toMinor(soFar('pension_contribution_employer')!.amount) : minorOf(of(list, 'pension_contribution_employer'));
    const statementOf = [...statements.keys()].map((k) => schemes.get(k)!).find((s) => (employee && s.personal === employee) || (!employee && employer && s.employer === employer));
    if (statementOf) continue;
    if (!employee && !employer) continue;
    schemes.set(`payslips:${key}`, {
      key: `payslips:${key}`,
      label: `${store.employment(job)?.employer ?? list.find((f) => f.payer)?.payer ?? 'Your employer'} (payslips)`,
      personal: employee,
      personalGross: employee,
      employer,
      relief: 0,
      reliefAtSource: false,
      source: 'figure',
      transactionIds: [],
      figureIds: list.map((f) => f.id),
    });
  }

  const all = [...schemes.values()];
  const total = (pick: (s: SchemeYear) => number) => all.reduce((x, s) => x + pick(s), 0);
  const personal = total((s) => s.personal);
  const personalGross = total((s) => s.personalGross);
  const employer = total((s) => s.employer);
  const relief = total((s) => s.relief);
  const lines: AllowanceLine[] = all.map((s) => ({
    ...(s.accountId ? { accountId: s.accountId } : {}),
    label: `${s.label}: you ${fromMinor(s.personal).toFixed(2)}${s.relief ? `, relief ${fromMinor(s.relief).toFixed(2)}` : ''}${s.employer ? `, employer ${fromMinor(s.employer).toFixed(2)}` : ''}${s.source === 'figure' && !s.key.startsWith('payslips:') ? ' (its statement)' : s.payslips ? ' (with its payslips)' : ''}`,
    amount: fromMinor(s.personalGross + s.employer),
    source: s.source,
    ...(s.transactionIds.length ? { transactionIds: s.transactionIds } : {}),
  }));
  const notes = [...all.flatMap((s) => (s.note ? [s.note] : [])), ...unsure.map(unplacedText)];
  /**
   * What of it was paid in after a day, gross. An account's own rows and payslips say when; a year's
   * total from a statement does not, so all of that counts (`exact` false).
   */
  const paidAfter = (day: ISODate): { minor: number; exact: boolean } => {
    let minor = 0;
    let exact = true;
    for (const s of all) {
      const account = s.accountId && s.source === 'transactions' ? store.account(s.accountId) : undefined;
      if (account) {
        const own = ownYear(account, day);
        minor += grossOf(account, own).gross + own.employer;
      } else {
        minor += s.personalGross + s.employer;
        exact = false;
      }
    }
    return { minor, exact };
  };
  return { personal, personalGross, employer, relief, total: personalGross + employer, lines, notes, hasAccounts: pensionAccounts.length > 0, schemes: all, unsure, paidAfter };
}

/**
 * Relief-at-source pensions and your gross contributions to them in the year: SIPPs and personal pensions, and any
 * other whose statement shows relief a provider added. `documents`: those known only from a statement, with no account.
 * `doubts`: what is left out, and why: contributions to an account you marked as paid before tax, and a
 * statement that may be of money counted already.
 */
export function reliefAtSource(store: Store, ty: TaxYear, pen: ReturnType<typeof pensionTotals> = pensionTotals(store, ty)) {
  const methodOf = (s: SchemeYear) => (s.accountId ? preTaxOf(store.account(s.accountId)) : undefined);
  const own = new Set(store.accounts.filter((a) => reliefAtSourceAccount(a) && !preTaxOf(a)).map((a) => a.id));
  // A statement can print relief of nil on contributions taken from pay before tax: those had theirs already.
  const found = pen.schemes.filter((s) => s.reliefAtSource && ((s.accountId && own.has(s.accountId)) || s.relief > 0 || methodOf(s)));
  const schemes = found.filter((s) => !s.mayBe && !methodOf(s));
  const accounts = store.accounts.filter((a) => own.has(a.id) || schemes.some((s) => s.accountId === a.id));
  const doubts = found.flatMap((s) => {
    if (schemes.includes(s) || !s.personalGross) return [];
    const amount = formatMoney(fromMinor(s.personalGross));
    const method = methodOf(s);
    if (method) return [`${amount} on ${s.label} is not in this figure: you marked it as ${method}, which has its tax relief already${s.relief > 0 ? ', but its records show relief a provider added' : ''}. Check how its relief is given in the account’s settings.`];
    return [`${amount} on a statement from ${s.label} is not in this figure: it names no account, and may be the same money as ${s.mayBe}, which counts already. If it is not, enter the year’s total yourself.`];
  });
  // One that may have relief at source in it: it shows some, or its account is one of these.
  const shows = (f: Figure) => f.kind === 'pension_tax_relief' || (f.kind === 'pension_contribution_employee' && own.has(f.accountId ?? pensionAccountOfImport(store, f.source.importId) ?? ''));
  doubts.push(...pen.unsure.filter((u) => shows(u.figure)).map(unplacedText));
  return { accounts, documents: schemes.filter((s) => !s.accountId), personalGross: fromMinor(schemes.reduce((x, s) => x + s.personalGross, 0)), doubts };
}

/** Charity payments in the year, the ones tagged "gift-aid", Gift Aid figures from documents, and what was paid under Gift Aid. */
export function giftAid(store: Store, ty: TaxYear) {
  const charity = store.transactions().flatMap((t) => {
    if (!inYear(t, ty) || t.amount >= 0 || movesDirectorLoan(t, store)) return [];
    const lines = categoryLines(t, store);
    if (!lines.some((l) => l.category === 'charity')) return [];
    // Keep one source per payment. Only its charity lines count, at the same penny rounding as spending.
    const parts = gbpParts(lines, store.account(t.accountId), store);
    let amount = 0;
    let giftPence = 0;
    for (const [i, line] of lines.entries()) {
      if (line.category !== 'charity') continue;
      amount += toMinor(line.amount);
      giftPence -= parts?.[i] ?? 0;
    }
    return [{ ...t, amount: fromMinor(amount), giftPence }];
  });
  const aided = charity.filter((t) => t.tags?.some((tag) => tag.toLowerCase() === 'gift-aid'));
  const figures = figuresOnce(store, ty, 'gift_aid_donation');
  const paid = fromMinor(aided.reduce((sum, t) => sum + t.giftPence, 0) + sumFiguresGbp(store, figures));
  return { charity, aided, figures, paid };
}

/** Salary received in the year from employers the figures do not cover (after tax: a floor); or bonuses, by the same rule. */
export function unexplainedSalary(store: Store, ty: TaxYear, employers: { payer: string; names?: string[] }[], category: 'salary' | 'bonus' = 'salary'): Transaction[] {
  // Figures that name no employer cannot be told apart: take them to cover the salary received.
  if (employers.some((e) => !payerKey(e.payer))) return [];
  // Any name an employer's figures give it (its P60's, its payslips', HMRC's).
  const keys = [...new Set(employers.flatMap((e) => [e.payer, ...(e.names ?? [])]).map((n) => payerKey(n).slice(0, 8)))].filter((k) => k.length >= 4);
  // Pay the Pay tab pairs with a payslip, or puts under an employer with payslips, is that employer's.
  const { periods, others } = pairPay(store, ty);
  const explained = new Set([...periods.flatMap((p) => [...(p.credit ? [p.credit.id] : []), ...(p.advances ?? []).map((a) => a.t.id)]), ...others.flatMap((o) => (o.employer ? [o.t.id] : []))]);
  return store.transactions().filter((t) => inYear(t, ty) && t.category === category && t.amount > 0 && !movesDirectorLoan(t, store) && !explained.has(t.id) && !keys.some((k) => payerKey(`${t.description} ${t.payee ?? ''}`).includes(k)));
}

const figuresFor = (store: Store, ty: TaxYear, kind: Figure['kind']) => store.figures.filter((f) => f.kind === kind && ofYear(f, ty));

/** The return's questions that say there is income, and what gives its amount (none: nothing here does). */
const INCOME_QUESTIONS: { key: string; what: string }[] = [
  { key: 'q:pensions-benefits', what: 'pensions or taxable benefits' },
  { key: 'q:other-income', what: 'other income' },
  { key: 'q:property', what: 'income from property' },
  { key: 'q:self-employment', what: 'work for yourself' },
  { key: 'q:partnership', what: 'a partnership' },
  { key: 'q:trusts', what: 'a trust or estate' },
  { key: 'q:foreign-other', what: 'income from abroad' },
];

/** Income there was that is in no figure here. `atMost`: the most of it there could be, in pence, when that is known. */
export interface UnknownIncome {
  what: string;
  atMost?: number;
}

/**
 * The year's records of income that is not savings or dividends, each once: a job's pay from the one source
 * that counts, take-home pay and bonuses no document covers, side income, rent, other income, and benefits.
 */
export function incomeRecords(store: Store, ty: TaxYear) {
  const paidIn = store.transactions().filter((t) => inYear(t, ty) && t.amount > 0 && !t.transferGroup && !movesDirectorLoan(t, store));
  const of = (category: string) => paidIn.filter((t) => t.category === category);
  const jobs = payByEmployer(store, ty);
  return {
    jobs,
    takeHome: unexplainedSalary(store, ty, jobs),
    bonuses: unexplainedSalary(store, ty, jobs, 'bonus'),
    benefitsInKind: figuresOnce(store, ty, 'benefit_in_kind'),
    side: { rows: of('side-income'), figures: figuresOnce(store, ty, 'self_employment_income') },
    rent: figuresOnce(store, ty, 'rental_income'),
    other: { rows: of('other-income'), figures: figuresFor(store, ty, 'other_income') },
    // Some are taxed (a State Pension) and some are not, and a row does not say which; Child Benefit has its own charge.
    benefits: of('benefits').filter((t) => !/CHILD BENEFIT/i.test(t.description)),
  };
}

/**
 * A year's income that is not pay, side income, savings or dividends (FORMULAS.md §11, "Tax band"): rent,
 * pensions and taxable benefits you receive, and other income. HMRC's "income not from savings or
 * dividends" has all of it: it uses up the starting rate for savings, and counts towards the taper.
 *
 * `unknown`: income you or your records say there was, that this cannot count: with no amount, in a
 * currency with no exchange rate, or paid in without saying if it is taxed. What low pay leaves tax-free
 * is not worked out then, and a pension allowance it could taper is not certain. `left`: the records in a
 * currency with no rate that your return does not settle, by giving them in pounds or saying there was none.
 */
export function otherIncomeOf(store: Store, ty: TaxYear): { lines: { label: string; amount: number }[]; unknown: UnknownIncome[]; left: Records } {
  const records = incomeRecords(store, ty);
  const p = taxYearParams(ty);
  const entries = store.taxReturn(ty.label)?.entries ?? {};
  const yes = (key: string) => entries[key]?.value === true;
  const boxes = (keys: string[]) => keys.map((k) => entries[`TR3:${k}`]?.value).filter((v) => typeof v === 'number');
  const pounds = (values: number[]) => fromMinor(values.reduce((s, v) => s + toMinor(v), 0));
  const lines: { label: string; amount: number }[] = [];
  const known = new Set<string>();
  const add = (key: string, label: string, amount: number) => {
    known.add(key);
    if (amount > 0) lines.push({ label, amount });
  };
  // Pensions and taxable benefits: the return's boxes (State Pension, other pensions, benefits).
  const pensions = boxes(['8', '11', '13', '15', '16']);
  if (yes('q:pensions-benefits') && pensions.length) add('q:pensions-benefits', 'Pensions and taxable benefits (from your return)', pounds(pensions));
  // Other income: your figure on the return, less its expenses, over the documents'.
  const others = records.other.figures;
  const box17 = boxes(['17']);
  if (yes('q:other-income') && box17.length) add('q:other-income', 'Other income (from your return)', Math.max(0, fromMinor(toMinor(pounds(box17)) - toMinor(pounds(boxes(['18']))))));
  else if (others.length) add('q:other-income', 'Other income', fromMinor(sumFiguresGbp(store, others)));
  // Rent, in full: a document may give the profit already. Up to the property allowance it is not taxed.
  const rents = records.rent;
  const rent = sumFiguresGbp(store, rents);
  if (rents.length) add('q:property', 'Rent', rent > toMinor(p.propertyAllowance) ? fromMinor(rent) : 0);
  if (records.side.figures.length || records.side.rows.length) known.add('q:self-employment');

  const unknown: UnknownIncome[] = INCOME_QUESTIONS.filter((q) => yes(q.key) && !known.has(q.key)).map((q) => ({ what: q.what }));
  // Paid into your accounts, and taxed or not: your answer on the return, or its box, settles it.
  const open = (key: string) => !known.has(key) && entries[key]?.value !== false;
  const inPounds = (rows: Transaction[]) => rows.filter((t) => rowGbp(store, t) > 0);
  const benefits = inPounds(records.benefits);
  if (benefits.length && open('q:pensions-benefits') && !yes('q:pensions-benefits')) unknown.push({ what: 'benefits paid into your accounts, which may be taxed', atMost: sumGbp(store, benefits) });
  const paid = inPounds(records.other.rows);
  if (paid.length && open('q:other-income') && !yes('q:other-income')) unknown.push({ what: `${formatMoney(fromMinor(sumGbp(store, paid)))} paid into your accounts as Other income, which may be taxed`, atMost: sumGbp(store, paid) });
  // Income in a currency with no exchange rate, but where your return gives it in pounds or says there was none.
  const none = (key: string) => entries[key]?.value === false;
  const unless = <T>(settled: boolean, list: T[]): T[] => (settled ? [] : list);
  const otherGiven = none('q:other-income') || (yes('q:other-income') && box17.length > 0);
  // All your jobs are listed: what was paid in is part of their pay.
  const paidByJobs = yes('q:all-jobs') || none('q:employment');
  const left: Records = {
    rows: [
      ...unless(paidByJobs, [...records.takeHome, ...records.bonuses]),
      ...unless(none('q:self-employment'), records.side.rows),
      ...unless(otherGiven, records.other.rows),
      ...unless(!open('q:pensions-benefits'), records.benefits),
    ],
    figures: [
      ...records.jobs.filter((e) => payOnReturn(store, ty, e) === undefined).flatMap((e) => e.figures),
      ...unless(none('q:benefits-expenses'), records.benefitsInKind),
      ...unless(none('q:self-employment'), records.side.figures),
      ...unless(none('q:property'), records.rent),
      ...unless(otherGiven, records.other.figures),
    ],
  };
  for (const n of unconverted(store, left.rows, left.figures)) unknown.push({ what: `income in ${n.currency}, which has no exchange rate` });
  return { lines, unknown, left };
}

type PayOfYear = ReturnType<typeof payByEmployer>[number];

/** A job's pay as you gave it in pounds on the year's return (SA102 box 1), when its documents are in a currency with no exchange rate. */
function payOnReturn(store: Store, ty: TaxYear, e: Pick<PayOfYear, 'key' | 'figures'>): number | undefined {
  if (!unconverted(store, [], e.figures).length) return undefined;
  const value = jobEntries(store, ty, store.taxReturn(ty.label)?.entries ?? {}).entries[`SA102:${jobSlug(e.key)}:1`]?.value;
  return typeof value === 'number' ? value : undefined;
}

/** Each employer's pay in pounds: from the one source that counts, else yours on the return, which is the year's once it is over. */
function payInPounds(store: Store, ty: TaxYear, now: ISODate): { pay: PayOfYear; from: string }[] {
  return payByEmployer(store, ty).map((e) => {
    const yours = payOnReturn(store, ty, e);
    return yours === undefined ? { pay: e, from: e.source.label } : { pay: { ...e, amount: yours, final: e.final || ty.end < now }, from: 'from your return' };
  });
}

/**
 * TR 3 box 2, and whether what is in it settles the year's interest. Interest with no exchange rate takes a
 * figure: "None" says it all goes elsewhere, so only once box 1 or 3 has one.
 */
export function interestBox(interest: Pick<ReturnType<typeof interestOf>, 'left' | 'unsure'>, entries: Record<string, ReturnEntry>): { noneRefused: boolean; settled: boolean } {
  const noRate = interest.left.rows.length > 0 || interest.left.figures.length > 0 || interest.unsure.some((u) => u.noRate);
  const noneRefused = noRate && !['TR3:1', 'TR3:3'].some((k) => (given(entries, k) ?? 0) > 0);
  return { noneRefused, settled: noneRefused ? given(entries, 'TR3:2') !== undefined : entries['TR3:2'] !== undefined };
}

/** A year's interest and dividends for its band, and what there is of them that is in neither. */
export interface InvestmentIncome {
  interest: { amount: number; yours?: boolean };
  dividends: { amount: number; yours?: boolean };
  unknown: UnknownIncome[];
}

/**
 * Interest and dividends as they are counted. Where the records have some with no exchange rate, or a document
 * to check, your return's boxes say what the year came to once each has your figure; until then it is not
 * known: at most what the document comes to in pounds, or with no rate any amount.
 */
function investmentIncome(store: Store, ty: TaxYear, interest: ReturnType<typeof interestOf>, dividends: Dividends): InvestmentIncome {
  const entries = store.taxReturn(ty.label)?.entries ?? {};
  const box = (key: string) => given(entries, key) ?? 0;
  const out: InvestmentIncome = { interest: { amount: fromMinor(interest.minor) }, dividends: { amount: fromMinor(dividendsBeforeTax(store, ty, dividends).minor) }, unknown: [] };
  const say = (what: string, left: Records, unsure: readonly Unplaced[]) => {
    const noRate = unsure.filter((u) => u.noRate).map((u) => u.figure);
    for (const n of unconverted(store, left.rows, [...left.figures, ...noRate])) {
      const text = `${what} in ${n.currency}, which has no exchange rate`;
      if (!out.unknown.some((u) => u.what === text)) out.unknown.push({ what: text });
    }
    const rated = unsure.filter((u) => !u.noRate).map((u) => u.figure);
    if (rated.length) out.unknown.push({ what: `${what} on ${rated.length === 1 ? 'a document' : 'documents'} to check`, atMost: mySumFiguresGbp(store, rated) });
  };
  const any = (left: Records, unsure: readonly Unplaced[]) => left.rows.length + left.figures.length + unsure.length > 0;
  if (any(interest.left, interest.unsure)) {
    // Box 1 is after 20% was taken off it.
    if (interestBox(interest, entries).settled) out.interest = { amount: fromMinor(Math.round((toMinor(box('TR3:1')) * 100) / 80) + toMinor(box('TR3:2')) + toMinor(box('TR3:3'))), yours: true };
    else say('interest', interest.left, interest.unsure);
  }
  if (any(dividends.left, dividends.unsure)) {
    const foreign = foreignDividends(store, ty, dividends);
    const boxes = dividendBoxes(foreign, entries);
    const parts = [
      { settled: boxes.uk.settled, value: boxes.uk.value, left: foreign.box4.left, unsure: foreign.box4.unsure },
      ...boxes.countries.map((c) => ({ settled: c.settled, value: c.value, left: c.row.left, unsure: c.row.unsure })),
    ];
    out.dividends = { amount: fromMinor(parts.reduce((x, p) => x + toMinor(p.value), toMinor(box('TR3:5')))), yours: parts.some((p) => p.settled) };
    for (const p of parts) if (!p.settled) say('dividends', p.left, p.unsure);
  }
  return out;
}

/** The income behind a band, by the kinds the tax treats apart. */
function bandIncome(lines: TaxBandEstimate['lines']): BandIncome {
  // A line's kind is "self-employment" for every other income that is not pay, savings or dividends: rent, pensions received, other.
  const of = (...kinds: TaxBandEstimate['lines'][number]['kind'][]) => fromMinor(lines.filter((l) => kinds.includes(l.kind)).reduce((s, l) => s + toMinor(l.amount), 0));
  return { nonSavings: of('pay', 'self-employment'), savings: of('interest'), dividends: of('dividends'), bandExtension: of('extension') };
}

/** Is a figure of this tax year: by the year it names, else by the days it covers. */
const ofYear = (f: Figure, ty: TaxYear) => f.taxYear === ty.label || (!f.taxYear && inYear({ date: f.periodEnd ?? f.date ?? '' }, ty));

/** The year's rows on these accounts, and its figures of these kinds, in a currency Settings has no rate for: said, since they are in no figure here. */
function rateNotes(store: Store, accounts: readonly Account[], ty: TaxYear, kinds: readonly Figure['kind'][] = []): string[] {
  const rows = accounts.flatMap((a) => store.transactions(a.id).filter((t) => inYear(t, ty)));
  return unconverted(store, rows, store.figures.filter((f) => kinds.includes(f.kind) && ofYear(f, ty))).map(notCountedText);
}

/**
 * The tax band the year's income reaches, from your data: pay (P60 and payslip figures, else your
 * salary in Settings or last year's P60 for the year in progress, else net pay received as a
 * minimum), side income over the trading allowance, rent, pensions received and other income
 * (`otherIncomeOf`), and the interest and dividends counted for the allowances. Relief-at-source pension
 * contributions and Gift Aid widen the bands. FORMULAS.md §11.
 */
export function taxBandEstimate(store: Store, ty: TaxYear, now: ISODate, found: InvestmentIncome): TaxBandEstimate {
  return bandOf(store, ty, now, found).estimate;
}

/** Days a source's figure to a date stands for, of the year's: 1 for one that covers it all. */
const shareOfYear = (ty: TaxYear, asOf: ISODate) => Math.min(1, Math.max(1, diffDays(ty.start, asOf) + 1) / (diffDays(ty.start, ty.end) + 1));

/**
 * The band, and the most the year's income could come to when its pay is known only in part (`atMost`):
 * pay to a date carried on at that pace for the year, and pay known only after tax grossed up as if all
 * of it was taxed at the top rates of tax and NI, and what was paid in that may be taxed. The same as the
 * total when all of it is known. `earnings`: the pay and profits in each, which relief at source is limited by.
 * `missing`: income there is no knowing the most of; `maybe`: income there is.
 */
function bandOf(store: Store, ty: TaxYear, now: ISODate, found: InvestmentIncome): { estimate: TaxBandEstimate; earnings: number; atMost: { total: number; earnings: number }; missing: string[]; maybe: string[] } {
  const params = taxYearParams(ty);
  const lines: TaxBandEstimate['lines'] = [];
  const notes: string[] = [];
  const sum = (list: Figure[]) => fromMinor(sumFiguresGbp(store, list));
  let more = 0;
  let basis: TaxBandEstimate['basis'];
  const inProgress = ty.end >= now;
  // Each employer's pay, from the one source that counts (sources.ts): its P60 or another figure for
  // the whole year, else the latest of its documents to date and its payslips so far. Salary received
  // from an employer with none of them counts too, after tax, as a floor.
  const paid = payInPounds(store, ty, now);
  const employers = paid.map((x) => x.pay);
  const [salary, bonuses] = [unexplainedSalary(store, ty, employers), unexplainedSalary(store, ty, employers, 'bonus')];
  const net = [...salary, ...bonuses];
  const netTotal = fromMinor(sumGbp(store, net));
  const documented = fromMinor(employers.reduce((s, e) => s + toMinor(e.amount), 0) + toMinor(netTotal));
  const lastYearP60 = payInPounds(store, makeTaxYear(ty.startYear - 1), now).map((x) => x.pay).filter((e) => e.final);
  // For the year in progress a full-year estimate wins over pay to date when it is larger.
  // Pay on a document is what is left after pension contributions taken before tax; the salary in Settings is before them.
  const salaryIn = store.profile.grossSalary;
  const taken = inProgress && salaryIn ? takenFromPay(store, pensionTotals(store, ty).schemes) : undefined;
  const beforeTax = taken ? Math.min(toMinor(salaryIn!), taken.netPay + taken.givenUp) : 0;
  const fullYear = inProgress ? fromMinor(salaryIn === undefined ? lastYearP60.reduce((s, e) => s + toMinor(e.amount), 0) : toMinor(salaryIn) - beforeTax) : 0;
  if (fullYear > 0 && fullYear > documented) {
    basis = 'estimate';
    lines.push(
      salaryIn
        ? { label: `Pay (your salary in Settings${beforeTax ? ', less what went into your pension before tax' : ''})`, amount: fullYear, kind: 'pay' }
        : { label: `Pay (last year’s, ${makeTaxYear(ty.startYear - 1).label})`, amount: fullYear, kind: 'pay' },
    );
    if (taken?.unsplit) notes.push('The band may be lower: your pension statement shows what you give up by salary sacrifice as your employer’s money. It does not say how much of that is your pay, so none of it is taken off your salary here.');
  } else {
    for (const { pay: e, from } of paid) {
      lines.push({ label: `Pay from ${e.payer || 'your employer'} (${from})`, amount: e.amount, kind: 'pay' });
    }
    if (net.length) lines.push({ label: `Other pay (at least: ${[[salary.length, 'salary payment', 's'], [bonuses.length, 'bonus', 'es']].flatMap(([count, one, more]) => (count ? [`${count} ${one}${count === 1 ? '' : more}`] : [])).join(' and ')} received, after tax)`, amount: netTotal, kind: 'pay' });
    basis = employers.length && employers.every((e) => e.final) && !net.length ? 'documents' : 'minimum';
    if (basis === 'minimum') {
      const keep = 1 - params.incomeTaxRates.additional - (params.employeeNi?.upperRate ?? 0);
      more = employers.reduce((s, e) => s + (e.final ? 0 : toMinor(e.amount) * (1 / shareOfYear(ty, e.source.asOf) - 1)), 0) + toMinor(netTotal) * (1 / keep - 1);
      notes.push(
        employers.length
          ? `Pay for ${ty.label} is known only so far${net.length ? ', and some of it only after tax' : ''}, so the band may be higher. Each employer’s P60 settles it.`
          : `No gross pay is known for ${ty.label}, so only the income found counts and the band may be higher. Import your P60${inProgress ? ` or your payslips${salaryIn ? '' : ', or add your salary in Settings'}` : ''}.`,
      );
    }
  }
  const benefits = figuresOnce(store, ty, 'benefit_in_kind');
  if (benefits.length) lines.push({ label: 'Benefits in kind (P11D)', amount: sum(benefits), kind: 'pay' });
  const side = store.transactions().filter((t) => inYear(t, ty) && t.category === 'side-income' && t.amount > 0 && !movesDirectorLoan(t, store));
  const turnover = fromMinor(sumGbp(store, side) + sumFiguresGbp(store, figuresOnce(store, ty, 'self_employment_income')));
  if (turnover > params.tradingAllowance) {
    lines.push({ label: 'Side income over the trading allowance', amount: fromMinor(toMinor(turnover) - toMinor(params.tradingAllowance)), kind: 'self-employment' });
    notes.push('Side income counts as turnover less the trading allowance; your expenses may make the profit lower.');
  }
  // Rent, pensions received and other income are not earnings.
  const earnings = lines.reduce((s, l) => s + toMinor(l.amount), 0);
  const other = otherIncomeOf(store, ty);
  for (const l of other.lines) lines.push({ ...l, kind: 'self-employment' });
  if (other.lines.some((l) => l.label === 'Rent')) notes.push('Rent counts as your records give it; your costs, or the property allowance, may make the profit lower.');
  const unknown = [...other.unknown, ...found.unknown];
  if (unknown.length) notes.push(`The band may be higher: there was more income than is counted here: ${unknown.map((u) => u.what).join('; ')}.`);
  if (found.interest.amount > 0) lines.push({ label: `Interest outside ISAs${found.interest.yours ? ' (from your return)' : ''}`, amount: found.interest.amount, kind: 'interest' });
  if (found.dividends.amount > 0) lines.push({ label: `Dividends outside ISAs${found.dividends.yours ? ' (from your return)' : ''}`, amount: found.dividends.amount, kind: 'dividends' });
  const ras = reliefAtSource(store, ty).personalGross;
  const gift = giftAid(store, ty).paid;
  const giftGross = fromMinor(Math.round(toMinor(gift) / (1 - params.reliefAtSourceRate)));
  if (ras > 0) lines.push({ label: 'Pension contributions with relief at source (gross): widen the bands', amount: ras, kind: 'extension' });
  if (giftGross > 0) lines.push({ label: 'Gift Aid donations (gross): widen the bands', amount: giftGross, kind: 'extension' });
  const r = taxBandFor(ty, bandIncome(lines));
  if (store.profile.taxRegion === 'scotland') notes.push('This is the UK band, the one savings and dividends use everywhere. Your pay is taxed at the Scottish rates, which this band does not show.');
  return {
    estimate: { band: r.band, basis, lines, total: r.total, personalAllowance: r.personalAllowance, taxable: r.taxable, higherFrom: r.higherFrom, additionalFrom: r.additionalFrom, notes },
    earnings: fromMinor(earnings),
    atMost: { total: fromMinor(toMinor(r.total) + Math.round(more) + unknown.reduce((x, u) => x + (u.atMost ?? 0), 0)), earnings: fromMinor(earnings + Math.round(more)) },
    missing: unknown.filter((u) => u.atMost === undefined).map((u) => u.what),
    maybe: unknown.filter((u) => u.atMost !== undefined).map((u) => u.what),
  };
}

/**
 * What of a year's contributions came out of pay before tax, in pence: by net pay, and given up by salary
 * sacrifice. `unsplit`: a statement shows a salary-sacrifice scheme's money as the employer's alone, so what of
 * it was your pay is not known.
 */
function takenFromPay(store: Pick<Store, 'account'>, schemes: readonly SchemeYear[]): { netPay: number; givenUp: number; unsplit: boolean } {
  const sacrificed = (s: SchemeYear) => s.accountId !== undefined && store.account(s.accountId)?.pension?.method === 'salary_sacrifice';
  const own = schemes.filter((s) => !s.reliefAtSource);
  const sum = (list: SchemeYear[]) => list.reduce((x, s) => x + s.personal, 0);
  return { netPay: sum(own.filter((s) => !sacrificed(s))), givenUp: sum(own.filter(sacrificed)), unsplit: own.some((s) => sacrificed(s) && s.personal === 0 && s.employer > 0) };
}

/** A tax year's pension annual allowance with the taper its income makes, in pounds, and that income. */
interface YearAllowance {
  allowance: number;
  threshold: number;
  adjusted: number;
  tapered: boolean;
  /** Employer contributions to a salary-sacrifice scheme, some of which may be pay given up (in pounds). */
  sacrificeMaybe: number;
  basis: TaxBandEstimate['basis'];
  /**
   * The income found, and the least the allowance could be: lower than `allowance` when what is not known
   * could bring a (further) taper. `missing`: income of no known amount, which always could; `maybe`: income
   * of a known amount, which may not be any of the year's.
   */
  income: number;
  least: number;
  missing: string[];
  maybe: string[];
}

/**
 * The income the annual allowance tapers by (FORMULAS.md §11, "Taper"; HMRC, "Work out your tapered
 * annual allowance"), from the year's income and what went into pensions:
 *   threshold = income − relief-at-source contributions that have relief (gross) + pay given up by salary sacrifice;
 *   adjusted  = income + contributions taken from pay before tax + the employer's.
 * The income is after what was taken before tax, wherever its pay is from (`bandOf`). `earnings`: the pay and
 * profits in it.
 */
export function pensionTaperIncome(store: Pick<Store, 'account'>, band: Pick<TaxBandEstimate, 'total'> & { earnings: number }, pen: Pick<ReturnType<typeof pensionTotals>, 'schemes' | 'employer'>): { threshold: number; adjusted: number; sacrificeMaybe: number } {
  const methodOf = (s: SchemeYear) => (s.accountId ? store.account(s.accountId)?.pension?.method : undefined);
  const sum = (list: SchemeYear[], pick: (s: SchemeYear) => number) => list.reduce((x, s) => x + pick(s), 0);
  const atSource = sum(pen.schemes.filter((s) => s.reliefAtSource), (s) => s.personalGross);
  const sacrifice = pen.schemes.filter((s) => !s.reliefAtSource && methodOf(s) === 'salary_sacrifice');
  const { netPay, givenUp } = takenFromPay(store, pen.schemes);
  const income = toMinor(band.total);
  // Only what has relief at source comes off threshold income (FA 2004 s228ZA(5)), and relief stops at the
  // higher of £3,600 and earnings (s190), as in the Planning Lab (shared/planning-lab/tax.ts).
  const relieved = Math.min(atSource, Math.max(toMinor(reliefAtSourceMinimum), toMinor(band.earnings)));
  const threshold = income - relieved + givenUp;
  const adjusted = income + pen.employer + netPay + givenUp;
  return { threshold: fromMinor(Math.max(0, threshold)), adjusted: fromMinor(Math.max(0, adjusted)), sacrificeMaybe: fromMinor(sum(sacrifice, (s) => s.employer)) };
}

function yearAllowance(store: Store, ty: TaxYear, now: ISODate, pen: ReturnType<typeof pensionTotals>): YearAllowance {
  const { estimate: band, earnings, atMost, missing, maybe } = bandOf(store, ty, now, investmentIncome(store, ty, interestOf(store, ty), dividendsOf(store, ty)));
  const income = pensionTaperIncome(store, { ...band, earnings }, pen);
  const allowance = pensionAnnualAllowance(ty, income);
  const least = missing.length ? taxYearParams(ty).pensionTaperMinimum : pensionAnnualAllowance(ty, pensionTaperIncome(store, atMost, pen));
  return { ...income, allowance, tapered: allowance < taxYearParams(ty).pensionAnnualAllowance, basis: band.basis, income: band.total, least: Math.min(least, allowance), missing, maybe };
}

/** Why a year's allowance is not certain: what is known of its income, and what would settle it. */
function incomeGap(own: YearAllowance, whose: 'its' | 'your'): string {
  const known = `at least ${formatMoney(own.income, { decimals: 0 })}`;
  const pay = own.basis === 'minimum';
  const rest = [...own.missing, ...own.maybe];
  const give = own.missing.length ? 'the rest in pounds on its return, or add its exchange rate,' : 'the rest in pounds on its return';
  const settle = [...(pay ? [`${whose === 'its' ? 'Import its' : 'Import your'} P60`] : []), ...(rest.length ? [`${pay ? 'give' : 'Give'} ${give}`] : [])].join(' and ');
  return rest.length ? `${whose} income is not all known (${known}, without ${rest.join('; ')}). ${settle} to settle it.` : `${whose} income is known only in part (${known}). ${settle} to settle it.`;
}

/** An earlier tax year for the carry-forward ledger: its allowance, and what was paid in (pence; null when not known, `basis` saying why). */
interface EarlierPensionYear {
  ty: TaxYear;
  /** The allowance the ledger uses: the least it could be, when `uncertain`. */
  allowance: number;
  tapered: boolean;
  used: number | null;
  basis: string;
  /** Its pay is known only in part, and could bring a taper: what it left is not said. */
  uncertain?: boolean;
  /** Its income is not all known, but what is known could not bring a taper. */
  partIncome?: boolean;
}

/** Whether documents give a year's contributions: a statement that names the year, or whose own days are all of it. */
const statedForYear = (store: Store, ty: TaxYear): boolean =>
  pensionDocuments(store, ty).counted.some((f) => f.kind !== 'pension_tax_relief' && (f.taxYear || (f.periodStart === ty.start && f.periodEnd === ty.end)));

/**
 * The tax years before `ty` the carry-forward rests on, oldest first: the three it can use, and the
 * three before those, which an earlier year's own excess draws on first.
 */
function earlierPensionYears(store: Store, ty: TaxYear, now: ISODate, pensionAccounts: readonly Account[]): EarlierPensionYear[] {
  const out: EarlierPensionYear[] = [];
  for (let back = 2 * PENSION_CARRY_FORWARD_YEARS; back >= 1; back--) {
    const prev = makeTaxYear(ty.startYear - back);
    const unknown = (basis: string) => out.push({ ty: prev, allowance: taxYearParams(prev).pensionAnnualAllowance, tapered: false, used: null, basis });
    const existed = pensionAccounts.filter((a) => store.transactions(a.id).some((t) => t.date <= prev.end) || store.balances(a.id).some((b) => b.date <= prev.end) || (a.openedOn !== undefined && a.openedOn <= prev.end));
    const figures = statedForYear(store, prev);
    // A statement for only part of the year is of a pension, and leaves the rest of the year unknown.
    const some = store.figures.some((f) => f.kind !== 'pension_tax_relief' && (PENSION_FIGURES as readonly string[]).includes(f.kind) && figureTaxYear(f) === prev.label);
    if (!existed.length && !some) {
      unknown('No pension data for this year. If you were in a pension scheme, import its statement to count what you left unused.');
      continue;
    }
    // Known when no day of the year is missing for any of them (docs/FORMULAS.md §3, "Missing days").
    if (!figures && !(existed.length && existed.every((a) => !missingDays(store, a, prev.start, minDate(prev.end, settledThrough(now))!).length))) {
      unknown('Contributions for this year are not fully known: import statements covering the whole year.');
      continue;
    }
    const pen = pensionTotals(store, prev);
    const own = yearAllowance(store, prev, now, pen);
    const basis = figures ? 'From pension statement totals' : 'From statements covering the whole year';
    // With pay known only in part, the allowance itself may be lower. The ledger takes the least it could
    // be, so what a later year drew from the years before is never understated, and what is left is not said.
    if (own.least < own.allowance) out.push({ ty: prev, allowance: own.least, tapered: true, used: pen.total, uncertain: true, basis: `The allowance for this year may have been tapered: ${incomeGap(own, 'its')}` });
    else out.push({ ty: prev, allowance: own.allowance, tapered: own.tapered, used: pen.total, basis, ...(own.basis === 'minimum' ? { partIncome: true } : {}) });
  }
  return out;
}

/** What the page says about the year's pension allowance: its taper, the money purchase allowance, and who used what was carried forward. */
function pensionAllowanceNotes(
  ty: TaxYear,
  own: YearAllowance,
  x: { pen: ReturnType<typeof pensionTotals>; ledger: PensionLedgerResult[]; earlier: EarlierPensionYear[]; aa: number; flexible: ISODate | undefined; planned: ISODate | undefined; paidAfter: { minor: number; exact: boolean } | undefined; noCarry: boolean },
): string[] {
  const p = taxYearParams(ty);
  const out: string[] = [];
  const whole = (n: number) => formatMoney(n, { decimals: 0 });
  const label = (startYear: number) => makeTaxYear(startYear).label;
  const and = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : (list[0] ?? ''));
  const how = own.basis === 'documents' ? '' : own.basis === 'estimate' ? ', estimated' : ', from the income found so far';
  if (own.tapered) {
    out.push(`Your annual allowance is tapered from ${whole(p.pensionAnnualAllowance)} to ${whole(own.allowance)}: your adjusted income (with your employer’s contributions) is about ${whole(own.adjusted)}, over ${whole(p.pensionTaperAdjustedIncome)}, and your threshold income about ${whole(own.threshold)}, over ${whole(p.pensionTaperThresholdIncome)}${how}.`);
  } else if (own.sacrificeMaybe > 0 && own.threshold <= p.pensionTaperThresholdIncome && own.threshold + own.sacrificeMaybe > p.pensionTaperThresholdIncome && own.adjusted > p.pensionTaperAdjustedIncome) {
    out.push(`The tapered annual allowance may apply (down to ${whole(p.pensionTaperMinimum)}): pay you gave up by salary sacrifice counts towards the ${whole(p.pensionTaperThresholdIncome)} threshold, and your statements show it with your employer’s contributions, so how much of them it is is not known here.`);
  }
  // Income known only in part: a taper it could bring is said, not worked out.
  if (own.least < own.allowance) out.push(`${own.tapered ? 'It may be lower still' : 'The tapered annual allowance may apply'} (down to ${whole(p.pensionTaperMinimum)}) if the rest of your income takes you over the ${whole(p.pensionTaperThresholdIncome)} threshold: ${incomeGap(own, 'your')}`);
  if (x.flexible === ty.end) {
    out.push(`You took flexible income from a pension on ${formatDate(x.flexible, { year: true })}, the last day of ${ty.label}. What was paid in earlier in the year came before it, so the year’s own allowance applies to it. From ${makeTaxYear(ty.startYear + 1).label}, only ${whole(taxYearParams(makeTaxYear(ty.startYear + 1)).moneyPurchaseAnnualAllowance)} a year can go into money purchase pensions, with nothing carried forward.`);
  } else if (x.flexible === undefined && x.planned !== undefined) {
    out.push(`Your profile says you will take flexible income from a pension on ${formatDate(x.planned, { year: true })}. Nothing changes until then; from the day after, only ${whole(p.moneyPurchaseAnnualAllowance)} a year can go into money purchase pensions, with nothing carried forward.`);
  } else if (x.flexible === undefined) {
    out.push(`If you have ever taken flexible income from a pension, only ${whole(p.moneyPurchaseAnnualAllowance)} a year can go into money purchase pensions after it (the money purchase annual allowance), with nothing carried forward. That is not known here, so it is not in these figures.`);
  } else {
    out.push(`You took flexible income from a pension on ${formatDate(x.flexible, { year: true })}, so what is paid into money purchase pensions after it is limited to ${whole(p.moneyPurchaseAnnualAllowance)} a year, and unused allowance from earlier years cannot cover more.`);
    if (x.paidAfter && !x.paidAfter.exact) out.push('A statement gives one total for the year, so all of it is counted as paid in after that day.');
  }
  if (x.noCarry) return out;
  const unknownIn = (startYear: number) => x.earlier.filter((y) => (y.used === null || y.uncertain) && y.ty.startYear < startYear && y.ty.startYear >= startYear - PENSION_CARRY_FORWARD_YEARS).map((y) => y.ty.label);
  const recent = x.ledger.filter((r) => r.startYear >= ty.startYear - PENSION_CARRY_FORWARD_YEARS);
  const uncertain = new Set(x.earlier.filter((y) => y.uncertain).map((y) => y.ty.startYear));
  // An earlier year over its own allowance has used some of what the years before it left.
  for (const r of recent) {
    const drew = r.drew.filter((d) => d.startYear >= ty.startYear - PENSION_CARRY_FORWARD_YEARS);
    if (!drew.length) continue;
    const gaps = unknownIn(r.startYear);
    out.push(`${label(r.startYear)} ${uncertain.has(r.startYear) ? 'may have gone over its own allowance and used up to' : 'went over its own allowance and used'} ${and(drew.map((d) => `${formatMoney(fromMinor(d.amount))} of ${label(d.startYear)}’s`))}${gaps.length ? `. ${and(gaps)} would be used first, but what ${gaps.length === 1 ? 'it' : 'they'} left is not known, so none is counted` : ''}.`);
  }
  // A later year that is not known may have used some of an earlier one's.
  const offered = (r: PensionLedgerResult) => (uncertain.has(r.startYear) ? 0 : (r.unused ?? 0));
  const part = x.earlier.filter((y) => y.partIncome && recent.some((r) => r.startYear === y.ty.startYear && offered(r) > 0));
  if (part.length) out.push(`Your income for ${and(part.map((y) => y.ty.label))} is not all known, so ${part.length === 1 ? 'its allowance is' : 'their allowances are'} taken as not tapered: a high income (over ${whole(p.pensionTaperThresholdIncome)}) would leave less to carry forward. ${part.length === 1 ? 'Its P60 settles' : 'Their P60s settle'} it.`);
  const unsure = recent.filter((r) => r.unused === null && recent.some((e) => e.startYear < r.startYear && offered(e) > 0));
  if (unsure.length) out.push(`If ${and(unsure.map((r) => label(r.startYear)))} went over ${unsure.length === 1 ? 'its' : 'their'} own allowance, some of what earlier years left is already used.`);
  // This year over its allowance: what the years before cover, the earliest first.
  if ((x.flexible === undefined || x.flexible === ty.end) && x.pen.total > toMinor(own.allowance)) {
    const mine = pensionCarryForward([...x.earlier.map((y) => ({ startYear: y.ty.startYear, allowance: toMinor(y.allowance), used: y.used })), { startYear: ty.startYear, allowance: toMinor(own.allowance), used: x.pen.total }]).at(-1)!;
    const covered = and(mine.drew.map((d) => `${formatMoney(fromMinor(d.amount))} of ${label(d.startYear)}’s`));
    const gaps = unknownIn(ty.startYear);
    out.push(
      `What was paid in is ${formatMoney(fromMinor(x.pen.total - toMinor(own.allowance)))} over the year’s allowance: ${covered ? `unused allowance covers ${covered}` : 'no unused allowance is known to cover it'}${mine.uncovered > 0 ? `${covered ? `, and ${formatMoney(fromMinor(mine.uncovered))} is not covered` : ''}${gaps.length ? `; what ${and(gaps)} left is not known` : ''}. A tax charge may be due on what is not covered` : ''}.`,
    );
  }
  return out;
}

/** What you told the app that no document gives, for the figures here (each optional: a figure without it is as before). */
export interface AllowanceInputs {
  /** The day you first took flexible income from a money purchase pension: from then, the money purchase annual allowance. Your profile's (`pensionFlexiblyAccessedOn`) when not given. */
  flexiblyAccessedOn?: ISODate | undefined;
}

/**
 * The year's allowances (docs/FORMULAS.md §11). `engine` (the app's, when it has one) says what the
 * balances show about the days a figure is missing; one is built when needed.
 */
export function allowances(store: Store, label?: string, now: ISODate = today(), engine?: BalanceEngine, inputs: AllowanceInputs = {}): AllowancesResponse {
  const ty = (label ? parseTaxYear(label) : null) ?? taxYearOf(now);
  const params = taxYearParams(ty);
  const dob = store.profile.dateOfBirth;
  const current = now >= ty.start && now <= ty.end;
  // Built only when some day is missing, to say what the balances show about it.
  let balances = engine;
  const missingIn = (accounts: readonly Account[], knownTo?: KnownTo) => yearMissing(store, accounts, ty, now, () => (balances ??= new BalanceEngine(store)), knownTo);
  const confirmedIn = (accounts: readonly Account[], knownTo?: KnownTo) => yearConfirmedNil(store, accounts, ty, () => (balances ??= new BalanceEngine(store)), knownTo);

  // ISA.
  const isaAccounts = isaAccountsOf(store);
  let isaUsed = 0;
  let cashUsed = 0;
  let lisaUsed = 0;
  const isaLines: AllowanceLine[] = [];
  const lisaLines: AllowanceLine[] = [];
  const isaNotes: string[] = [];
  /** The day each provider's figure was seen: complete to then, whatever the records cover. */
  const seenOn = new Map<string, ISODate>();
  for (const a of isaAccounts) {
    const provider = providerSubscriptions(store, a, ty);
    if (provider) seenOn.set(a.id, provider.asOf);
    const { minor, lines } = provider ?? wrapperContributions(store, a, ty);
    if (!minor) continue;
    isaUsed += minor;
    isaLines.push(...lines);
    const kind = ACCOUNT_TYPE_META[a.type].isa;
    if (kind === 'cash') cashUsed += minor;
    if (kind === 'lisa') {
      lisaUsed += minor;
      lisaLines.push(...lines);
    }
  }
  if (isaAccounts.length && !isaLines.length) isaNotes.push('No ISA subscriptions found for this tax year. Import ISA statements or the transfers from your current account.');
  // A provider's "paid in this tax year" figure is complete to the day it was seen; the account's data
  // must cover the rest of the year (docs/FORMULAS.md §3, "Missing days").
  const isaKnownTo: KnownTo = (a) => seenOn.get(a.id);
  const isaMissing = missingIn(isaAccounts, isaKnownTo);
  const lisaMissing = isaMissing.filter((m) => store.account(m.accountId)?.type === 'lisa');
  const isaConfirmed = confirmedIn(isaAccounts, isaKnownTo);
  const lisaConfirmed = isaConfirmed.filter((c) => store.account(c.accountId)?.type === 'lisa');
  isaNotes.push('Transfers between ISAs do not use allowance; they are excluded when recorded as transfers.', ...rateNotes(store, isaAccounts, ty));

  const cashLimit = cashIsaLimit(ty, dob);
  if (params.cashIsaLimitUnder65 !== null) {
    isaNotes.push(
      dob && ageOn(dob, ty.end) >= 65
        ? 'You reach 65 in or before this tax year, so the full £20,000 can go into cash ISAs.'
        : `From 2027/28, at most £${cashLimit.toLocaleString('en-GB')} of your ISA allowance can go into cash ISAs while you are under 65.`,
    );
  }

  // LISA.
  const lisaAccounts = isaAccounts.filter((a) => a.type === 'lisa');
  let lisa: AllowancesResponse['lisa'] = null;
  if (lisaAccounts.length) {
    // The bonus is the year's payments', wherever it is dated (FORMULAS.md §11, "LISA bonus").
    type Part = { date: ISODate; minor: number };
    const money = (parts: Part[]) => formatMoney(fromMinor(parts.reduce((s, b) => s + b.minor, 0)));
    const dates = (parts: Part[]) => parts.map((b) => formatDate(b.date, { year: true })).join(', ');
    let received = 0;
    let earnedRows: number | null = 0;
    let owed = 0;
    const bonusLines: AllowanceLine[] = [];
    const notes: string[] = [];
    for (const a of lisaAccounts) {
      const years = lisaBonusByYear(store, a, now);
      const y = years.get(ty.label);
      if (!y) {
        // No rows for the year: the rate on its figure, if any.
        earnedRows = null;
        continue;
      }
      received += y.received;
      owed += y.owed;
      earnedRows = earnedRows === null || y.earned === null ? null : earnedRows + y.earned;
      if (y.received) bonusLines.push({ accountId: a.id, label: `${a.name}: bonus received`, amount: fromMinor(y.received), source: 'transactions', transactionIds: [...new Set(y.bonuses.map((b) => b.id))] });
      const later = y.bonuses.filter((b) => b.date > ty.end);
      if (later.length) notes.push(`${money(later)} of the bonus on this year's payments arrived after 5 April (${dates(later)}).`);
      // Bonuses dated in this year that were for another year's payments.
      for (const [label, other] of years) {
        if (label === ty.label) continue;
        const here = other.bonuses.filter((b) => inYear(b, ty));
        if (here.length) notes.push(`${money(here)} of bonus received this year (${dates(here)}) is for ${label}'s payments.`);
      }
    }
    if (dob) {
      const age = ageOn(dob, ty.start);
      if (age >= 50) notes.push('You are 50 or over, so LISA contributions and bonuses have stopped.');
    } else notes.push('Add your date of birth in Settings to check LISA age limits.');
    notes.push(`The ${Math.round(params.lisaBonusRate * 100)}% bonus is paid monthly by HMRC on contributions up to £${params.lisaAllowance.toLocaleString('en-GB')} a year, some weeks after each payment.`);
    const allowance = toMinor(params.lisaAllowance);
    const cap = Math.round(allowance * params.lisaBonusRate);
    // Each payment's bonus to the penny when the rows are the year's figure; else the rate on the figure.
    const earned = Math.min(cap, earnedRows ?? Math.round(Math.min(lisaUsed, allowance) * params.lisaBonusRate));
    lisa = {
      allowance: params.lisaAllowance,
      contributed: fromMinor(lisaUsed),
      remaining: fromMinor(Math.max(0, allowance - lisaUsed)),
      bonusEarned: fromMinor(earned),
      bonusReceived: fromMinor(received),
      // What the payments earned that no bonus paid, when the rows are the year's figure.
      bonusStillDue: fromMinor(earnedRows !== null ? Math.min(owed, earned) : Math.max(0, earned - received)),
      lines: [...lisaLines, ...bonusLines],
      notes,
      incomplete: missingNote('contributions', lisaMissing),
      missing: lisaMissing,
      confirmedNil: lisaConfirmed,
    };
  }

  // Pensions: the year's allowance, tapered by its income, with what the years before left unused. A
  // year counts only when its contributions are known: every pension account's statements cover the
  // whole year, or pension statements gave the year's totals. Otherwise it is unknown, never assumed.
  const pen = pensionTotals(store, ty);
  const own = yearAllowance(store, ty, now, pen);
  const pensionAccounts = pensionAccountsOf(store);
  const earlier = earlierPensionYears(store, ty, now, pensionAccounts);
  const ledger = pensionCarryForward(earlier.map((y) => ({ startYear: y.ty.startYear, allowance: toMinor(y.allowance), used: y.used })));
  const access = inputs.flexiblyAccessedOn ?? store.profile.pensionFlexiblyAccessedOn;
  // A day still to come changes nothing yet: you have not taken it.
  const flexible = access !== undefined && access <= ty.end && access <= now ? access : undefined;
  // Taken on the year's last day, nothing in the year came after it: what was paid in before it has the
  // year's own allowance (Finance Act 2004 s.227F(3) counts from the day after it), whatever a yearly total can say.
  const lastDay = flexible === ty.end;
  // After a flexible withdrawal, what is paid in counts against the money purchase annual allowance,
  // which no earlier year's unused allowance adds to.
  const paidAfter = flexible === undefined || lastDay ? undefined : flexible < ty.start ? { minor: pen.total, exact: true } : pen.paidAfter(flexible);
  const aa = paidAfter ? Math.min(own.allowance, fromMinor(pen.total - paidAfter.minor + toMinor(params.moneyPurchaseAnnualAllowance))) : own.allowance;
  const noCarry = flexible !== undefined && flexible < ty.start;
  const labelOf = (startYear: number) => makeTaxYear(startYear).label;
  const carryForward: AllowancesResponse['pension']['carryForward'] = earlier.slice(-PENSION_CARRY_FORWARD_YEARS).map((y) => {
    const left = ledger.find((r) => r.startYear === y.ty.startYear)!;
    if (left.unused === null || y.uncertain) return { taxYear: y.ty.label, unused: null, basis: y.basis };
    if (noCarry) return { taxYear: y.ty.label, unused: 0, basis: 'Not usable for a money purchase pension once you have taken flexible income from one' };
    const maybe = (startYear: number) => earlier.some((e) => e.ty.startYear === startYear && e.uncertain);
    const drawn = left.drawnBy.map((d) => (maybe(d.startYear) ? `up to ${formatMoney(fromMinor(d.amount))} of it may have been used by ${labelOf(d.startYear)}` : `${formatMoney(fromMinor(d.amount))} of it used by ${labelOf(d.startYear)}`));
    return { taxYear: y.ty.label, unused: fromMinor(left.unused), basis: [y.basis, ...(y.tapered ? [`its allowance tapered to ${formatMoney(y.allowance, { decimals: 0 })}`] : []), ...(y.partIncome ? ['its income is not all known, and a high income would make it less'] : []), ...drawn].join('; ') };
  });
  const pensionFigures = statedForYear(store, ty);
  const pensionMissing = pensionFigures ? [] : missingIn(pensionAccounts);
  const pensionConfirmed = pensionFigures ? [] : confirmedIn(pensionAccounts);
  const pensionNotes = [...pen.notes, ...pensionAllowanceNotes(ty, own, { pen, ledger, earlier, aa, flexible, planned: access !== undefined && access > now ? access : undefined, paidAfter, noCarry }), ...rateNotes(store, pensionAccounts, ty, PENSION_FIGURES)];
  pensionNotes.push('Salary-sacrifice contributions usually appear as employer contributions on pension statements.');

  // Savings interest vs what can be tax-free (interest outside ISAs and pensions). Interest statements
  // for the year are complete; otherwise the accounts' data must cover it.
  const interest = interestOf(store, ty);
  const interestMissing = missingIn(interest.needDays);
  const interestConfirmed = confirmedIn(interest.needDays);
  // Dividends outside ISAs and pensions, each counted once: a voucher and the credit that paid it are one.
  const dividends = dividendsOf(store, ty);
  const { minor: dividendsMinor, lines: dividendLines } = dividendsBeforeTax(store, ty, dividends);

  // The band, and with it the Personal Savings Allowance, follows from the year's income.
  const taxBand = taxBandEstimate(store, ty, now, investmentIncome(store, ty, interest, dividends));
  const band = taxBand.band;
  // Low pay leaves more than the Personal Savings Allowance: some of the personal allowance, and the
  // starting rate for savings. Counted only when the year's other income is known: a finished year whose
  // pay is all documented, or the salary you gave in Settings for one still running. Pay found so far, or
  // last year's P60 (which may be for part of a year), may yet use them up; so may income with no
  // amount. Then they are said, and not counted.
  const income = bandIncome(taxBand.lines);
  const free = taxFreeSavings(ty, income);
  const { unknown: unknownIncome, left: incomeLeft } = otherIncomeOf(store, ty);
  const payKnown = taxBand.basis === 'documents' ? ty.end < now : taxBand.basis === 'estimate' && store.profile.grossSalary !== undefined;
  const lowPayCounts = payKnown && !unknownIncome.length;
  const taxFree = lowPayCounts ? free.total : free.savingsAllowance;
  const savingsNotes: string[] = [];
  if (taxBand.basis !== 'documents') {
    savingsNotes.push(
      taxBand.basis === 'estimate'
        ? `Your ${band === 'none' ? 'band' : `${band}-rate band`} is estimated from ${taxBand.lines.find((l) => l.kind === 'pay')?.label.replace(/^Pay \((.*)\)$/, '$1') ?? 'your income'}; your P60 settles it.`
        : `Your band is worked out from the income found so far, so it may be higher. Import your P60 to settle it.`,
    );
  }
  const lowPay = fromMinor(toMinor(free.personalAllowance) + toMinor(free.startingRate));
  const wholePounds = (n: number) => formatMoney(n, { decimals: Number.isInteger(n) ? 0 : 2 });
  if (lowPay > 0 && lowPayCounts) {
    const parts = [
      ...(free.personalAllowance > 0 ? [`${wholePounds(free.personalAllowance)} of your personal allowance that your pay and profits leave`] : []),
      `${wholePounds(free.startingRate)} at the 0% starting rate for savings`,
      ...(free.savingsAllowance > 0 ? [`the ${wholePounds(free.savingsAllowance)} Personal Savings Allowance`] : []),
    ];
    savingsNotes.push(`${wholePounds(taxFree)} of interest can be tax-free: ${parts.slice(0, -1).join(', ')}${parts.length > 1 ? ' and ' : ''}${parts.at(-1)}. A pension you receive, rent or other income not in your band below would use the first of it up.`);
  } else if (lowPay > 0 && interest.minor > toMinor(free.savingsAllowance)) {
    savingsNotes.push(`If your pay, pensions and profits for the year come to under ${wholePounds(params.personalAllowance + params.startingRateForSavings)}, more of this interest is tax-free: up to ${wholePounds(params.startingRateForSavings)} at the 0% starting rate for savings, and what they leave of your personal allowance.${unknownIncome.length ? ` Not worked out, since not all of your income is settled: ${unknownIncome.map((u) => u.what).join('; ')}.${saFormsFor(ty.label) ? ' Its questions on Self Assessment prep settle it.' : ''}` : ''}`);
  }
  savingsNotes.push('Premium Bond prizes and ISA interest are tax-free and not counted.');
  // What is in none of these, for want of an exchange rate: each payment or document once, and none that is counted another way.
  for (const u of [...interest.unsure, ...dividends.unsure]) savingsNotes.push(unplacedText(u));
  savingsNotes.push(...interest.doubts, ...dividends.doubts);
  const notCounted = [interest.left, dividends.left, incomeLeft];
  savingsNotes.push(...unconverted(store, notCounted.flatMap((x) => x.rows), notCounted.flatMap((x) => x.figures)).map(notCountedText));

  const ruleNotes = RULE_NOTES.filter((n) => n.from > addYearsISO(ty.start, -1) && n.from <= addYearsISO(ty.end, 2)).map((n) => `${n.from}: ${n.text}`);

  return {
    taxYear: { label: ty.label, start: ty.start, end: ty.end, daysLeft: current ? daysLeftInTaxYear(now) : null, current },
    isa: {
      allowance: params.isaAllowance,
      used: fromMinor(isaUsed),
      remaining: fromMinor(Math.max(0, toMinor(params.isaAllowance) - isaUsed)),
      cashLimit,
      cashUsed: fromMinor(cashUsed),
      lines: isaLines,
      notes: isaNotes,
      incomplete: missingNote('subscriptions', isaMissing),
      missing: isaMissing,
      confirmedNil: isaConfirmed,
    },
    lisa,
    pension: {
      annualAllowance: aa,
      personal: fromMinor(pen.personal),
      personalGross: fromMinor(pen.personalGross),
      employer: fromMinor(pen.employer),
      relief: fromMinor(pen.relief),
      total: fromMinor(pen.total),
      remaining: fromMinor(Math.max(0, toMinor(aa) - pen.total)),
      carryForward,
      lines: pen.lines,
      notes: pensionNotes,
      incomplete: missingNote('contributions', pensionMissing),
      missing: pensionMissing,
      confirmedNil: pensionConfirmed,
    },
    savings: { interest: fromMinor(interest.minor), allowance: taxFree, band, bandBasis: taxBand.basis, remaining: fromMinor(Math.max(0, toMinor(taxFree) - interest.minor)), lines: interest.lines, notes: savingsNotes, incomplete: missingNote('interest', interestMissing), missing: interestMissing, confirmedNil: interestConfirmed },
    dividends: {
      amount: fromMinor(dividendsMinor),
      allowance: params.dividendAllowance,
      remaining: fromMinor(Math.max(0, toMinor(params.dividendAllowance) - dividendsMinor)),
      lines: dividendLines,
    },
    taxBand,
    ruleNotes,
  };
}

function addYearsISO(date: string, years: number): string {
  return `${Number(date.slice(0, 4)) + years}${date.slice(4)}`;
}
