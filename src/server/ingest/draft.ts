// Build the reviewable draft from an extraction: match each extracted account to one of yours (or
// propose a new one), categorise, flag duplicates and transfers, resolve the balance date.

import { ACCOUNT_TYPE_META, balanceModeOf, sideOf } from '../../shared/accounts';
import { catalogInstitution, findInstitution } from '../../shared/institutions';
import { fallbackPayeeOf, isWrapperAccount, transferLegCategory, type Categoriser, type CategoriseResult } from '../../shared/categorise';
import { AGREEMENT_RECEIPT_DAYS } from '../../shared/agreements';
import { addDays, dateOf, diffDays, formatDate, today } from '../../shared/dates';
import { formatMoney, fromMinor, toMinor } from '../../shared/money';
import { reconcile } from '../../shared/reconcile';
import { differentGiftDays, giftAidReceiptDay } from '../../shared/tax-figures';
import { spaceMove } from '../../shared/spaces';
import { termsOfReading } from '../../shared/terms';
import { parseTaxYear } from '../../shared/uk';
import { categoriserFor } from '../categoriser';
import { addsAnything, detailToAdd, fillIn, seenInEntry } from '../../shared/detail';
import { companyTransferReader, rederive, transferEvidence, transferReader, type TransferSide } from '../enrich';
import type {
  Account,
  AccountType,
  DateSource,
  DocumentRef,
  Draft,
  DraftFigure,
  DraftSection,
  DraftTransaction,
  ExtractedAccount,
  ExtractedSchedule,
  Extraction,
  Holding,
  Transaction,
} from '../../shared/schema';
import { isNiNumber, withoutNiNumbers } from '../../shared/privacy';
import { DraftSchema, WorkDetailSchema, type DetailField, type DraftJob, type Employment, type WorkDetail } from '../../shared/schema';
import { isPayslipFigure, payeReference, payerKey } from '../analytics/sources';
import { STATEMENT_CYCLE_DAYS } from '../analytics/coverage';
import { periodFromRows, sectionSpan } from '../../shared/coverage';
import { isApiOrder, isPartFilled } from '../../shared/feeds';
import { jobOfFigure, jobOfHmrc, matchEmployment, newEmploymentId, type JobIdentity } from '../employments';
import { hmrcId, payslipId } from '../ids';
import { earnedReplaced, inferPayroll } from '../analytics/earned';
import type { Store } from '../store';
import { doubtNote, hasNumberInDoubt, printsEnding, withPrintedNumbers, type OtherReadings } from './account-number';
import { isTotalsOnly, summaryAgainstRecorded, summaryWords } from './annual-summary';
import { classifyDuplicates, overlappingRows, sameClockImports, storedTwice, tradePartOf } from './dedup';
import { EMPTY_LIST_PROVIDER, readsNothing, type EmptyList } from './empty-list';
import { saysNothing } from '../../shared/merchants';
import { isCancelled, isReinvested } from '../../shared/review';
import { dateFromFileName, dateRangeFromFileName, readInParts } from './images';
import { inUkTime } from './uk-time';
import { isEmptySection, mayBeAnOffer } from './verify';
import { fitsAccount, identifies, matchAccount, onlyKind, proposeAccount, providerBeside, providerShown, recordedElsewhere, rowsRecorded, sameHolding, type AccountMatch, type Detected, type RecordedEvidence } from './match';
import { Grounder, missingNote, type TextIndex } from './pdf-grounding';
import { asAgreement, draftAgreements, isStudentFinance, paymentLabel, STUDENT_FINANCE, studentLoanAccount } from './schedules';

export { fitsAccount } from './match';

export interface DraftContext {
  store: Store;
  document: DocumentRef;
  hintAccountId?: string | undefined;
  uploadedOn: string;
  warnings?: string[];
  /** The account a screenshot taken and uploaded with this one shows (ImportService.batchEvidence). */
  batch?: BatchEvidence | undefined;
  /** What its own text says when it is a page listing no transactions (empty-list.ts). */
  emptyList?: EmptyList | undefined;
  /** A PDF's own text, when it has some: account numbers it does not print are not used (account-number.ts). */
  pageText?: string | undefined;
  /**
   * A PDF's own text, to look what was read up in (./pdf-grounding.ts). `doubt`: a model read it, so
   * what the text does not print is marked; else only the page each figure is on is kept.
   */
  grounding?: { index: TextIndex; doubt: boolean } | undefined;
  /** What other readings of the document gave: a number not printed is in doubt whichever gave it. */
  otherReadings?: OtherReadings | undefined;
  /**
   * The import being drafted, when an attempt to commit it stopped part way: rows recorded from it
   * are its own, not another's to match.
   */
  resuming?: string | undefined;
  /** The account you chose for one of its sections, in place of the one it would be matched to. */
  chosen?: ChosenAccount | undefined;
}

/** An account chosen on the review page for the section `key`, with its rows as you have changed them. */
export interface ChosenAccount {
  key: string;
  target: Exclude<DraftSection['target'], { mode: 'skip' }>;
  rows: readonly Pick<DraftTransaction, 'key' | 'date' | 'amount' | 'description'>[];
}

/** Another import of the same moment or upload session that shows which account this screen is of. */
export interface BatchEvidence {
  accountId: string;
  importId: string;
  fileName: string;
  /** Whole minutes from that import to this one: negative when this one came first. */
  minutes: number;
  /**
   * How it was linked:
   * - `phone` (default): screenshots taken and uploaded together on the same phone;
   * - `session`: a statement or export uploaded in the same session, of the same kind and dates;
   * - `batch-rows`: rows pooled across screenshots taken together match recorded rows of this account.
   */
  via?: 'phone' | 'session' | 'batch-rows' | undefined;
  /** For `batch-rows`: how many rows across the batch matched this account. */
  matchedRows?: number | undefined;
}

function batchReason(b: BatchEvidence, account: Account): string {
  if (b.via === 'session') {
    const when = b.minutes === 0 ? 'beside' : `${Math.abs(b.minutes)} minute${Math.abs(b.minutes) === 1 ? '' : 's'} ${b.minutes > 0 ? 'after' : 'before'}`;
    return `Nothing on this screen names the account. It was uploaded ${when} ${b.fileName}, which shows ${account.name}, and continues its dates`;
  }
  if (b.via === 'batch-rows') {
    const n = b.matchedRows ?? 2;
    return `Nothing on this screen names the account. ${n} rows across the screenshots taken with this one are already recorded in ${account.name}`;
  }
  const when = b.minutes === 0 ? 'within a minute of' : `${Math.abs(b.minutes)} minute${Math.abs(b.minutes) === 1 ? '' : 's'} ${b.minutes > 0 ? 'after' : 'before'}`;
  return `Nothing on this screen names the account. It was taken ${when} ${b.fileName}, which shows ${account.name}, on the same phone, and uploaded with it`;
}

/** A SEDOL: 7 characters, no vowels, a digit among the first six, a check digit. */
const isSedol = (s: string) => /^[0-9BCDFGHJKLMNPQRSTVWXYZ]{6}\d$/.test(s.toUpperCase()) && /\d/.test(s.slice(0, 6));

/** A row only a Lifetime ISA has. */
const LISA_ROW = /\blifetime\s*isa\b.*\bbonus\b|\bgovernment\s+bonus\b/i;
/** Rows that buy or sell investments: evidence that a running balance is cash beside holdings. */
const TRADE_ROW = /\b(purchase|bought|buy|sale|sold|sell|redemption|switch)\b/i;

/**
 * A screen of an app as it was when captured, not a picture of a dated document: its headline
 * figures are as at the moment it was taken. A photo or screenshot of a statement is a statement.
 */
export function isLiveView(documentType: Extraction['documentType'], mediaType: string): boolean {
  return documentType.endsWith('_screenshot') || (documentType === 'other' && mediaType.startsWith('image/'));
}

/**
 * When an export with no date in it is from: an export is made as it is downloaded, so the date in
 * its file name, else the day the file was saved, never after the upload. (Not a PDF's saved day: a
 * statement downloaded today can be last year's.)
 */
export function exportDate(document: DocumentRef, uploadedOn: string): { date: string; source: DateSource } | undefined {
  const named = dateFromFileName(document.fileName);
  if (named && named <= uploadedOn) return { date: named, source: 'filename' };
  const saved = document.lastModified ? dateOf(document.lastModified) : undefined;
  return saved && saved <= uploadedOn ? { date: saved, source: 'file-modified' } : undefined;
}

const DATE_SOURCE_WORDS: Record<DateSource, string> = {
  document: 'from the document',
  exif: 'from its metadata',
  filename: 'from its file name',
  'file-modified': 'from the file’s date',
  upload: 'the upload day',
  manual: 'as you set it',
  feed: 'when the live feed read it',
};

/** Pension contributions and relief, as a provider's document states them. */
const PENSION_KINDS = new Set<string>(['pension_contribution_employee', 'pension_contribution_employer', 'pension_tax_relief']);
/** Documents a pension provider makes, whose figures are about the account they come from (not a payslip or P60). */
const PROVIDER_DOCUMENTS = new Set<Extraction['documentType']>(['pension_statement', 'csv_export']);

/** Documents whose list of holdings is the account's whole holdings: an export, a statement. */
const WHOLE_HOLDINGS = new Set<Extraction['documentType']>(['csv_export', 'investment_statement', 'pension_statement']);
const TRANSFER_CATEGORIES = new Set(['transfer', 'credit-card-payment', 'savings-transfer', 'investment-transfer', 'contribution', 'withdrawal']);

/** Documents that list each payment: none of their rows restates others. */
/** Statements: a period's full account of what moved, with its printed totals. */
const STATEMENTS = new Set<Extraction['documentType']>(['bank_statement', 'credit_card_statement', 'savings_statement']);

/**
 * A card can print the amount owed throughout. Try the settled rows both ways before
 * interpreting a positive close as debt: it could be a genuine overpayment. A tie
 * (including a lone balance) leaves the usual liability check to the caller.
 */
function cardShowsOwed(acc: ExtractedAccount): boolean | undefined {
  if (![acc.openingBalance, acc.closingBalance].some((b) => b !== null && b > 0) && !acc.transactions.some((t) => t.balanceAfter !== null && t.balanceAfter > 0)) return undefined;
  const settled = acc.transactions.filter((t) => !t.pending && !isReinvested(t));
  const fits = (sign: 1 | -1) => reconcile({
    openingBalance: acc.openingBalance ?? undefined,
    closingBalance: acc.closingBalance ?? undefined,
    transactions: settled.map((t) => ({ date: t.date, amount: sign * t.amount, balanceAfter: t.balanceAfter ?? undefined })),
  }).status === 'ok';
  const signed = fits(1);
  const owed = fits(-1);
  return signed === owed ? undefined : owed;
}

/**
 * The balance a statement opens on, when its "opening" line is the balance at the end of its first
 * day (some banks print "Balance on 01 October" after that day's rows). Only when the printed figure
 * does not add up, the figure before the first day's rows does, and a running balance at the end of
 * that day shows the printed figure: the two together say what it is. Formulas: docs/FORMULAS.md §13.
 */
export function openingBeforeFirstDay(acc: Pick<ExtractedAccount, 'openingBalance' | 'periodStart' | 'transactions'>, closing: number | undefined): number | undefined {
  if (acc.openingBalance === null || closing === undefined || !acc.periodStart) return undefined;
  const settled = acc.transactions.filter((t) => !t.pending && !isReinvested(t));
  const sum = settled.reduce((m, t) => m + toMinor(t.amount), 0);
  const opening = toMinor(acc.openingBalance);
  if (opening + sum === toMinor(closing)) return undefined;
  const firstDay = settled.filter((t) => t.date === acc.periodStart);
  const dayNet = firstDay.reduce((m, t) => m + toMinor(t.amount), 0);
  if (!firstDay.length || dayNet === 0 || opening - dayNet + sum !== toMinor(closing)) return undefined;
  // Oldest first, the day ends on its last row; newest first, on its first.
  const ends = [firstDay[0]!, firstDay[firstDay.length - 1]!];
  if (!ends.some((t) => t.balanceAfter !== null && toMinor(t.balanceAfter) === opening)) return undefined;
  return fromMinor(opening - dayNet);
}

/**
 * The period of a statement that accounts for every payment in it: a statement (not a picture of
 * one) with a printed period, whose settled rows take its opening balance to its closing one and
 * come to its printed money in and money out.
 */
function completeStatement(extraction: Pick<Extraction, 'documentType'>, mediaType: string, acc: Pick<ExtractedAccount, 'periodStart' | 'periodEnd' | 'transactions' | 'statedMoneyIn' | 'statedMoneyOut'>, opening: number | undefined, closing: number | undefined): { from: string; to: string } | undefined {
  if (!STATEMENTS.has(extraction.documentType) || mediaType.startsWith('image/') || !acc.periodStart || !acc.periodEnd || opening === undefined || closing === undefined) return undefined;
  if (acc.statedMoneyIn === null || acc.statedMoneyOut === null) return undefined;
  const settled = acc.transactions.filter((t) => !t.pending && !isReinvested(t));
  const moneyIn = settled.reduce((m, t) => m + Math.max(0, toMinor(t.amount)), 0);
  const moneyOut = settled.reduce((m, t) => m + Math.max(0, -toMinor(t.amount)), 0);
  if (toMinor(opening) + moneyIn - moneyOut !== toMinor(closing)) return undefined;
  if (moneyIn !== toMinor(Math.abs(acc.statedMoneyIn)) || moneyOut !== toMinor(Math.abs(acc.statedMoneyOut))) return undefined;
  return { from: acc.periodStart, to: acc.periodEnd };
}

const TRANSACTION_LISTS = new Set<Extraction['documentType']>(['bank_statement', 'credit_card_statement', 'savings_statement', 'investment_statement', 'pension_statement', 'account_overview_screenshot', 'transactions_screenshot', 'csv_export']);

/**
 * The other leg of a transfer already stored: the opposite amount, within ±4 days, in another of
 * your accounts, that the two descriptions say is the same money (transferEvidence, as when an
 * import is linked at commit). The best evidence wins, then the closest date.
 */
function findTransferMatch(row: TransferSide & { date: string; amount: number; currency: string }, others: Transaction[], taken: Set<string>, reader: ReturnType<typeof transferReader>): Transaction | undefined {
  let best: { t: Transaction; score: number; days: number } | undefined;
  const want = -toMinor(row.amount);
  for (const t of others) {
    if (t.accountId === row.accountId || t.transferGroup || t.company || t.companyLink?.rows.length || t.books?.setBy === 'user' || taken.has(t.id)) continue;
    if (toMinor(t.amount) !== want || t.currency !== row.currency) continue;
    const days = Math.abs(diffDays(t.date, row.date));
    if (days > 4) continue;
    const [out, into] = row.amount < 0 ? [row, t] : [t, row];
    const score = transferEvidence(out, into, reader.named, reader.ownName);
    if (score === null) continue;
    if (!best || score > best.score || (score === best.score && days < best.days)) best = { t, score, days };
  }
  return best?.t;
}

/**
 * The provider a reading names for an account, unless all it names is a fund's manager: a fund's own
 * page in an app ("Fidelity Index World Fund P Acc" in a Moneybox LISA) names the fund, not where the
 * account is held, and a reader can take the fund's first word for the provider. When the provider's
 * name only begins a holding's name, and the account shows no payments, the screen says nothing of
 * its provider: the screenshots taken with it, or the funds each account holds, decide.
 */
export function providerOf(acc: Pick<ExtractedAccount, 'institutionName' | 'holdings' | 'transactions'>, extraction: Pick<Extraction, 'institutionName'>): string | undefined {
  const named = acc.institutionName ?? extraction.institutionName ?? undefined;
  if (!named || acc.transactions.length || !acc.holdings.length) return named;
  const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
  const name = words(named);
  const fundsByIt = acc.holdings.filter((h) => words(h.name).slice(0, name.length).join(' ') === name.join(' '));
  return fundsByIt.length === acc.holdings.length ? undefined : named;
}

/**
 * The days a document that prints no period covers beyond its first and last rows (docs/FORMULAS.md
 * §3; docs/INGESTION.md, "Coverage"), with why, shown on the review page:
 * - an export whose file name gives the range exported: that range, to the day before it was saved
 *   when it runs to that day (a day not over when the file was made);
 * - a screenshot whose list shows its newest end: to the day before it was taken (or the end of the
 *   period its list is limited to, when that is earlier); and from the start of that period when its
 *   oldest end is in view too.
 * Never narrower than its rows, and nothing when a row falls outside what it would cover.
 */
export function coverageBeyondRows(
  extraction: Pick<Extraction, 'documentType'>,
  acc: Pick<ExtractedAccount, 'periodStart' | 'periodEnd' | 'listShows'> & { transactions: readonly { date: string }[] },
  document: Pick<DocumentRef, 'fileName' | 'mediaType' | 'lastModified' | 'capturedOn' | 'capturedOnSource'>,
  uploadedOn: string,
): Pick<DraftSection, 'coversFrom' | 'coversTo' | 'coversWhy'> {
  const dates = acc.transactions.map((t) => t.date).sort();
  const [first, last] = [dates[0], dates.at(-1)];
  if (!first || !last) return {};
  const out = (from: string | undefined, to: string | undefined, why: (kept: { from: boolean; to: boolean }) => string): Pick<DraftSection, 'coversFrom' | 'coversTo' | 'coversWhy'> => {
    const kept = { from: Boolean(from && from < first), to: Boolean(to && to > last) };
    if (!kept.from && !kept.to) return {};
    return { ...(kept.from ? { coversFrom: from } : {}), ...(kept.to ? { coversTo: to } : {}), coversWhy: why(kept) };
  };
  const image = document.mediaType.startsWith('image/');
  if (!image && (periodFromRows(extraction.documentType) || (!acc.periodStart && !acc.periodEnd))) {
    const range = dateRangeFromFileName(document.fileName);
    if (!range || first < range.from || last > range.to) return {};
    const saved = document.lastModified ? dateOf(document.lastModified) : undefined;
    const madeOn = saved && saved <= uploadedOn ? saved : uploadedOn;
    const to = range.to >= madeOn ? addDays(madeOn, -1) : range.to;
    return out(range.from, to, (kept) => `The file name gives the range exported, ${formatDate(range.from)} to ${formatDate(range.to)}${kept.to && to !== range.to ? `; the file was made on ${formatDate(madeOn)}, a day not over then, so it covers to ${formatDate(to)}` : ''}.`);
  }
  // A screen that prints its period is covered by it.
  const list = acc.listShows;
  if (!isLiveView(extraction.documentType, document.mediaType) || !list || acc.periodStart || acc.periodEnd) return {};
  if ((list.from && first < list.from) || (list.to && last > list.to)) return {};
  // When it was taken, by the image itself or its name: a file's saved day can be later (a copy).
  const taken = document.capturedOn && (document.capturedOnSource === 'exif' || document.capturedOnSource === 'filename') ? document.capturedOn : undefined;
  const period = list.from && list.to ? ` (${formatDate(list.from)} to ${formatDate(list.to)})` : '';
  const dayBefore = taken ? addDays(taken, -1) : undefined;
  const periodEnds = Boolean(dayBefore && list.to && list.to < dayBefore);
  const to = list.newestEnd && dayBefore ? (periodEnds ? list.to! : dayBefore) : undefined;
  const from = list.oldestEnd && list.from && (!taken || list.from <= taken) ? list.from : undefined;
  return out(from, to, (kept) =>
    [
      kept.to ? (periodEnds ? `Its list${period} shows its newest end, so nothing moved after its latest row in that period.` : `It shows the newest end of its list, taken on ${formatDate(taken!)}: nothing moved after its latest row until then, so it covers to ${formatDate(to!)}.`) : '',
      kept.from ? `Its list${period} ends in view, so it covers from ${formatDate(from!)}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
  );
}

/**
 * What each of your accounts has recorded already of an extracted account (docs/INGESTION.md, "Which
 * account"): its settled rows on the same day for the same amount, those with the same balance after,
 * and whether the account's balance just before the document's first day is the one it opens on.
 * Each is evidence for one account only: rows go to the account with the most of them (none on a
 * tie), and an opening balance to the one account that held it.
 */
export function recordedEvidence(store: Store, acc: Pick<ExtractedAccount, 'transactions' | 'openingBalance' | 'periodStart'>, byAmount: Map<number, Transaction[]>): Map<string, RecordedEvidence> {
  const settled = acc.transactions.filter((t) => !t.pending);
  const counts = new Map<string, { rows: number; balances: number }>();
  const used = new Set<string>();
  for (const t of settled) {
    const minor = toMinor(t.amount);
    // One stored row per account for each of the document's rows.
    const seenIn = new Set<string>();
    for (const x of byAmount.get(Math.abs(minor)) ?? []) {
      if (x.date !== t.date || toMinor(x.amount) !== minor || used.has(x.id) || seenIn.has(x.accountId)) continue;
      seenIn.add(x.accountId);
      used.add(x.id);
      const c = counts.get(x.accountId) ?? { rows: 0, balances: 0 };
      c.rows++;
      if (t.balanceAfter !== null && x.balanceAfter !== undefined && toMinor(t.balanceAfter) === toMinor(x.balanceAfter)) c.balances++;
      counts.set(x.accountId, c);
    }
  }
  const out = new Map<string, RecordedEvidence>();
  const ranked = [...counts.entries()].sort((a, b) => b[1].balances - a[1].balances || b[1].rows - a[1].rows);
  const [best, next] = ranked;
  if (best && !(next && next[1].balances === best[1].balances && next[1].rows === best[1].rows)) out.set(best[0], { of: settled.length, ...best[1] });
  const o = openedOn(store, acc);
  if (o) out.set(o.accountId, { ...(out.get(o.accountId) ?? { of: settled.length, rows: 0, balances: 0 }), opening: { amount: o.amount, date: o.date } });
  return out;
}

/** The one account whose last balance before the document's first day is the balance it opens on. */
function openedOn(store: Store, acc: Pick<ExtractedAccount, 'openingBalance' | 'periodStart'> & { transactions: readonly { date: string; pending: boolean }[] }): { accountId: string; date: string; amount: number } | undefined {
  // The balance it opens on, as a balance an account has on its latest day with one, within a cycle before its first day.
  const first = acc.periodStart ?? acc.transactions.filter((t) => !t.pending).map((t) => t.date).sort()[0];
  if (acc.openingBalance !== null && toMinor(acc.openingBalance) !== 0 && first) {
    const since = addDays(first, -STATEMENT_CYCLE_DAYS);
    // Any account's, a company's too: which account a document is of is for it to say.
    const opens = store.allAccounts.flatMap((a) => {
      const anchors = [
        ...store.balances(a.id).filter((b) => !b.approximate).map((b) => ({ date: b.date, amount: b.balance })),
        ...store.transactions(a.id).flatMap((t) => (t.balanceAfter !== undefined ? [{ date: t.date, amount: t.balanceAfter }] : [])),
      ].filter((b) => b.date < first && b.date >= since);
      // Any balance of its latest day: which one ends the day is not known from the order kept.
      const day = anchors.reduce<string | undefined>((m, b) => (!m || b.date > m ? b.date : m), undefined);
      const held = anchors.find((b) => b.date === day && toMinor(b.amount) === toMinor(acc.openingBalance!));
      return held ? [{ accountId: a.id, date: held.date, amount: held.amount }] : [];
    });
    if (opens.length === 1) return opens[0];
  }
  return undefined;
}

/**
 * What every account has recorded of a draft's section, to check the account it is going to
 * (match.ts, `recordedElsewhere`): as `recordedEvidence`, but each account's rows are counted, and a
 * row that says it is another payment (another balance after it, or another id from the bank) is not:
 * two accounts can be paid the same amounts on the same days.
 */
function recordedByAccount(store: Store, section: Pick<DraftSection, 'transactions' | 'openingBalance' | 'periodStart'>, byAmount: ReadonlyMap<number, Transaction[]>): Map<string, RecordedEvidence> {
  const settled = section.transactions.filter((t) => !t.pending);
  const out = new Map<string, RecordedEvidence>();
  const used = new Set<string>();
  const differ = <T>(a: T | undefined, b: T | undefined) => a !== undefined && b !== undefined && a !== b;
  const pence = (n: number | undefined) => (n === undefined ? undefined : toMinor(n));
  for (const t of settled) {
    const seenIn = new Set<string>();
    for (const x of byAmount.get(Math.abs(toMinor(t.amount))) ?? []) {
      if (x.date !== t.date || toMinor(x.amount) !== toMinor(t.amount) || used.has(x.id) || seenIn.has(x.accountId)) continue;
      if (differ(pence(t.balanceAfter), pence(x.balanceAfter)) || differ(t.detail?.sourceId, x.sourceId)) continue;
      seenIn.add(x.accountId);
      used.add(x.id);
      const c = out.get(x.accountId) ?? { of: settled.length, rows: 0, balances: 0 };
      out.set(x.accountId, { ...c, rows: c.rows + 1, balances: c.balances + (t.balanceAfter !== undefined && x.balanceAfter !== undefined ? 1 : 0) });
    }
  }
  const o = openedOn(store, { transactions: settled.map((t) => ({ date: t.date, pending: false })), openingBalance: section.openingBalance ?? null, periodStart: section.periodStart ?? null });
  if (o) out.set(o.accountId, { ...(out.get(o.accountId) ?? { of: settled.length, rows: 0, balances: 0 }), opening: { amount: o.amount, date: o.date } });
  return out;
}

/** Every recorded row by amount, for `otherAccountOf`: each import waiting asks, so kept while the data is the same. */
const rowsByAmount = new WeakMap<Store, { version: number; rows: Map<number, Transaction[]> }>();

/**
 * Another account of yours that has recorded more of a section than the one it is going to. None for
 * a document that prints that account's own number (`pageText`, when the number read is in doubt).
 */
export function otherAccountOf(store: Store, section: DraftSection, pageText?: string): DraftSection['otherAccount'] {
  const chosen = section.target.mode === 'existing' ? store.account(section.target.accountId) : undefined;
  if (chosen?.last4 && (section.detected.last4 === chosen.last4 || (section.numberNotPrinted && printsEnding(pageText ?? '', chosen.last4)))) return undefined;
  let known = rowsByAmount.get(store);
  if (known?.version !== store.version) {
    const rows = new Map<number, Transaction[]>();
    for (const t of store.allTransactions()) {
      const k = Math.abs(toMinor(t.amount));
      (rows.get(k) ?? rows.set(k, []).get(k)!).push(t);
    }
    known = { version: store.version, rows };
    rowsByAmount.set(store, known);
  }
  return recordedElsewhere(recordedByAccount(store, section, known.rows), store.allAccounts, { currency: section.currency, last4: section.detected.last4, chosen });
}

/**
 * The section an empty list gives: the days it covers for one account of yours, and nothing to
 * record. Only when the reading found nothing too, so the two agree.
 * - The account is the one with the page's own number, kind and currency, at the provider whose
 *   layout it is; one recorded with no provider must name it ("ii Example"). Never a new account,
 *   a choice between two, or another than the one it was uploaded to.
 * - It covers to the day before it was viewed, a day not over then.
 * - Payments recorded on those days say the list is wrong (saved before it had loaded): the note
 *   says so, and its days cannot be recorded.
 */
function emptyListSection(store: Store, extraction: Extraction, page: EmptyList | undefined, ctx: Pick<DraftContext, 'uploadedOn' | 'hintAccountId'>): { section?: DraftSection; note?: string } {
  if (!page || !readsNothing(extraction, page) || page.viewedOn > ctx.uploadedOn) return {};
  const provider = catalogInstitution(EMPTY_LIST_PROVIDER)!;
  const detected = { institutionName: provider.name, accountName: page.name, accountType: page.type, last4: page.last4, currency: page.currency };
  const fits = (a: Account) => a.last4 === page.last4 && a.currency === page.currency && fitsAccount({ ...detected, accountName: undefined }, a, store.allInstitutions) && (a.institutionId === provider.id || [a.name, ...a.aliases].some((n) => /^\s*ii\b|\binteractive\s*investor\b/i.test(n)));
  const [account, another] = store.allAccounts.filter(fits);
  if (!account || another || (ctx.hintAccountId && ctx.hintAccountId !== account.id)) return {};
  const to = page.to >= page.viewedOn ? addDays(page.viewedOn, -1) : page.to;
  if (page.from > to) return {};
  const range = `${formatDate(page.from)} to ${formatDate(page.to)}`;
  const recorded = store.transactions(account.id).filter((t) => t.date >= page.from && t.date <= to).length;
  const note = recorded
    ? `The page lists no transactions for ${range}, but ${account.name} has ${recorded === 1 ? '1 payment' : `${recorded} payments`} recorded on those days. It may have been saved before its list had loaded, so those days are not counted as covered.`
    : undefined;
  return {
    ...(note ? { note } : {}),
    section: {
      key: 's0',
      detected,
      target: { mode: 'existing', accountId: account.id },
      matchReason: `Matched by the number ending ${page.last4} in the page’s own text`,
      currency: page.currency,
      recordBalance: false,
      recordHoldings: false,
      transactions: [],
      holdings: [],
      coversFrom: page.from,
      coversTo: to,
      coversWhy: `The page lists no transactions for ${range}${to !== page.to ? `; it was viewed on ${formatDate(page.viewedOn)}, a day not over then, so it covers to ${formatDate(to)}` : ''}.`,
    },
  };
}

/**
 * What committing a draft of an empty list records, or why it cannot be: made again from what the
 * page shows, as you can change the account and the dates, and another import can have recorded
 * payments since. The draft can only narrow or clear its dates, or leave it out; nothing else on it
 * is recorded. Any other draft is as it is, unless it has days with no rows and no such page.
 */
export function emptyListDraft(store: Store, draft: Draft, extraction: Extraction | undefined, page: EmptyList | undefined, ctx: Pick<DraftContext, 'uploadedOn' | 'hintAccountId'>): { draft: Draft } | { problem: string } {
  const asked = draft.sections.filter((s) => s.target.mode !== 'skip');
  const unproven = 'The page’s own text does not show an empty list for one of your accounts, so its days cannot be recorded: clear a date, or leave it out.';
  if (!page || !extraction) {
    return asked.some((s) => !s.transactions.length && (s.coversFrom !== undefined || s.coversTo !== undefined) && sectionSpan(s, draft.documentType)) ? { problem: unproven } : { draft };
  }
  const { jobs: _jobs, hmrc: _hmrc, payslips: _payslips, agreements: _agreements, ...rest } = draft;
  const only = (sections: DraftSection[]) => ({ draft: { ...rest, figures: [], sections } });
  if (!asked.length) return only(draft.sections);
  const { section, note } = emptyListSection(store, extraction, page, ctx);
  if (!section || section.target.mode !== 'existing') return { problem: 'The page’s own text does not show which one of your accounts it is of now: leave it out.' };
  const [s, another] = asked;
  const { accountId } = section.target;
  if (another || s!.target.mode !== 'existing' || s!.target.accountId !== accountId) return { problem: `The page is of ${store.account(accountId)?.name ?? accountId}: import it into that account, or leave it out.` };
  const { coversFrom, coversTo, ...verified } = section;
  // With either date empty it records no days, so there are none to check.
  const recordsDays = s!.coversFrom !== undefined && s!.coversTo !== undefined;
  if (recordsDays && note) return { problem: `${note} Clear a date to record none, or leave it out.` };
  if (recordsDays && (s!.coversFrom! < coversFrom! || s!.coversTo! > coversTo!)) {
    return { problem: `The page shows no transactions only from ${formatDate(coversFrom!)} to ${formatDate(coversTo!)}: its dates can be narrowed, not widened.` };
  }
  return only([{ ...verified, ...(s!.coversFrom ? { coversFrom: s!.coversFrom } : {}), ...(s!.coversTo ? { coversTo: s!.coversTo } : {}) }]);
}

/** Could `detected` belong to `account`, using all institutions (personal and company)? */
export function fitsStoreAccount(store: Store, detected: Detected, account: Account): boolean {
  return fitsAccount(detected, account, store.allInstitutions);
}

/**
 * Pool settled rows from screenshots taken together and check whether they match a single open
 * account in `store` (`recordedEvidence`). Returns the winning account and matched row count, or
 * undefined if ambiguous or fewer than 2 rows (and no running-balance match).
 */
export function matchBatchRows(store: Store, detected: Detected, pooled: readonly Pick<ExtractedAccount['transactions'][number], 'date' | 'amount' | 'balanceAfter' | 'pending'>[]): { accountId: string; rows: number } | undefined {
  if (pooled.length < 2) return undefined;
  const byAmount = new Map<number, Transaction[]>();
  for (const t of store.allTransactions()) {
    const k = Math.abs(toMinor(t.amount));
    (byAmount.get(k) ?? byAmount.set(k, []).get(k)!).push(t);
  }
  const ev = recordedEvidence(store, { transactions: pooled as ExtractedAccount['transactions'], openingBalance: null, periodStart: null }, byAmount);
  const matching = [...ev.entries()].flatMap(([accountId, e]) => {
    const account = store.account(accountId);
    if (!account || account.status === 'closed' || !fitsAccount(detected, account, store.allInstitutions)) return [];
    return e.balances > 0 || e.rows >= 2 ? [{ accountId, rows: e.rows }] : [];
  });
  return matching.length === 1 ? matching[0] : undefined;
}

export function buildDraft(read: Extraction, ctx: DraftContext): Draft {
  const { store } = ctx;
  const { extraction, notPrinted, inDoubt } = withPrintedNumbers(read, ctx.pageText, ctx.otherReadings);
  // Schedules (extract-15): the agreements they are, which the categoriser reads beside yours. Student
  // finance's lend and pay through your student loan, or one proposed for it.
  const statusAsOf = extraction.documentDate ?? ctx.document.capturedOn ?? ctx.uploadedOn;
  const studentFinance = extraction.schedules.filter(isStudentFinance);
  const loan = studentFinance.length ? studentLoanAccount(store) : undefined;
  const newLoan = studentFinance.length && !loan ? proposeAccount({ institutionName: 'Student Loans Company', accountType: 'student_loan', accountName: 'Student loan' }, store.allAccounts, 'student_loan') : undefined;
  const loanAccountId = loan?.id ?? newLoan?.id;
  const agreements = draftAgreements(store, extraction.schedules, { loanAccountId, statusAsOf });
  const replaced = new Set(agreements.flatMap((d) => (d.target.mode === 'existing' ? [d.target.agreementId] : [])));
  const categoriser = categoriserFor(store, { agreements: [...store.agreements.filter((a) => !replaced.has(a.id)), ...agreements.map((d) => asAgreement(d.record))] });
  const reader = transferReader(store, categoriser);
  // Every account's rows, a company's too: they say which account a document is of (recordedEvidence).
  // A row is only ever matched as a transfer's other leg on its own side (`sideRows` below).
  const others = <T extends { source: { importId?: string | undefined } }>(list: readonly T[]): T[] => list.filter((x) => !ctx.resuming || x.source.importId !== ctx.resuming);
  const allTx = others(store.allTransactions());
  const txByAmount = new Map<number, Transaction[]>();
  for (const t of allTx) {
    const k = Math.abs(toMinor(t.amount));
    (txByAmount.get(k) ?? txByAmount.set(k, []).get(k)!).push(t);
  }
  const takenTransfers = new Set<string>();
  const grounder = ctx.grounding ? new Grounder(ctx.grounding.index, ctx.grounding.doubt && ctx.grounding.index.searchable) : undefined;
  // A National Insurance number the reader copied into its remarks is not kept (shared/privacy.ts).
  const notes = [...extraction.notes.map(withoutNiNumbers), ...(ctx.warnings ?? [])];
  const liveView = isLiveView(extraction.documentType, ctx.document.mediaType);
  let batchMatch: Draft['batchMatch'];
  // Each account's latest holdings: a fund's own page names no account, but the account holding it.
  const held = new Map(store.allAccounts.map((a) => [a.id, store.holdings(a.id).at(-1)?.holdings ?? []]));

  // A statement that runs across the day one of your accounts carries on from another is two: the
  // rows before for the older account, the rest for the newer (docs/INGESTION.md, "Linked accounts").
  // What your accounts have recorded of each account it shows: worked out once for each.
  const evidence = new Map<ExtractedAccount, Map<string, RecordedEvidence>>();
  const recordedOf = (acc: ExtractedAccount) => evidence.get(acc) ?? evidence.set(acc, recordedEvidence(store, acc, txByAmount)).get(acc)!;
  // A page whose own text shows it lists no transactions gives the days it covers, and nothing else.
  const { section: emptySection, note: emptyNote } = emptyListSection(store, extraction, ctx.emptyList, ctx);
  const empty = emptyNote ? undefined : emptySection;
  if (emptyNote) notes.push(emptyNote);
  // The account it was uploaded to: the document's one account's, or, of an export split by currency
  // (./csv.ts), the part in that account's own currency.
  const hintedCurrency = ctx.hintAccountId ? store.account(ctx.hintAccountId)?.currency : undefined;
  const perCurrency = extraction.documentType === 'csv_export' && new Set(extraction.accounts.map((a) => a.currency)).size === extraction.accounts.length;
  const hintFor = (acc: ExtractedAccount) => (extraction.accounts.length === 1 || (perCurrency && acc.currency === hintedCurrency) ? ctx.hintAccountId : undefined);
  const matchEntry = (acc: ExtractedAccount) => matchAccount({ institutionName: providerOf(acc, extraction), accountName: acc.accountName ?? undefined, accountType: acc.accountType ?? undefined, last4: acc.last4 ?? undefined, currency: acc.currency ?? undefined, recorded: recordedOf(acc) }, store.allAccounts, store.allInstitutions, hintFor(acc), held);
  // Linked accounts share a number, so one that may be misread splits nothing.
  const entries = (empty ? [] : extraction.accounts).flatMap((acc): ReturnType<typeof splitAtLinks> => (notPrinted.has(acc) ? [{ acc }] : splitAtLinks(store, [acc], matchEntry)));
  for (const e of entries) if (e.note) notes.push(e.note);
  // A long screenshot is read in parts that overlap: a row on both sides of the seam can be read twice.
  // One its balance proves is the same row is left out, and said; any other is marked for you to check.
  if (ctx.document.image && readInParts(ctx.document.image)) {
    entries.forEach((e, si) => {
      const again = new Map(overlappingRows(e.acc.transactions).map((x) => [x.at, x.proven]));
      if (!again.size) return;
      const out = e.acc.transactions.filter((_, i) => again.get(i) === true);
      if (out.length) notes.push(`${out.length === 1 ? 'A row was' : `${out.length} rows were`} read twice where two parts of this long screenshot overlap, with the same balance after each, and left out the second time: ${out.map((t) => `${formatDate(t.date)} ${t.description} ${formatMoney(t.amount, { currency: e.acc.currency ?? 'GBP' })}`).join('; ')}.`);
      const seam = 'The same as a row just before it, where two parts of this long screenshot may overlap: one payment read twice, or two';
      entries[si] = { ...e, acc: { ...e.acc, transactions: e.acc.transactions.flatMap((t, i) => (again.get(i) === true ? [] : again.has(i) ? [{ ...t, uncertain: [t.uncertain, seam].filter(Boolean).join('; ') }] : [t])) } };
    });
  }
  const chosenFor = (si: number) => (ctx.chosen?.key === `s${si}` ? ctx.chosen : undefined);
  // The rows of the section you chose an account for are as you have changed them.
  entries.forEach((e, si) => {
    const yours = new Map(chosenFor(si)?.rows.map((t) => [t.key, t]));
    if (yours.size) entries[si] = { ...e, acc: { ...e.acc, transactions: e.acc.transactions.map((t, ti) => ({ ...t, ...rowAsChanged(yours.get(`s${si}-t${ti}`)) })) } };
  });

  // Each account as the document shows it, and the account of yours it matches by what it shows.
  const seen = entries.map(({ acc, force, reason, split }, si) => {
    // A screen about one holding: its value, gain and amount invested are the holding's, not the
    // account's, and the name at the top is the fund's (or the app's nickname for it).
    const holdingDetail =
      acc.holdings.length === 1 &&
      acc.transactions.length === 0 &&
      (extraction.documentType === 'holding_detail_screenshot' || (acc.accountName !== null && sameHolding({ name: acc.accountName }, { name: acc.holdings[0]!.name })));
    // Scrolled app screens hide the account's name; a row only one kind of account has still says it.
    const typeFromRows: AccountType | undefined = !acc.accountType && acc.transactions.some((t) => LISA_ROW.test(t.description)) ? 'lisa' : undefined;
    const named = acc.institutionName ?? extraction.institutionName ?? undefined;
    const provider0 = providerOf(acc, extraction);
    const appProvider = !provider0 && liveView && extraction.appProvider ? extraction.appProvider : undefined;
    const detected: Detected = {
      institutionName: provider0,
      ...(appProvider ? { appProvider } : {}),
      accountName: holdingDetail ? undefined : (acc.accountName ?? undefined),
      accountType: acc.accountType ?? typeFromRows,
      last4: acc.last4 ?? undefined,
      currency: acc.currency ?? undefined,
    };
    const hint = hintFor(acc);
    const recorded = recordedOf(acc);
    const matchAs = (d: Detected, among: Account[] = store.allAccounts) => matchAccount({ ...d, holdings: acc.holdings.map((h) => h.name), holdingsComplete: !holdingDetail && WHOLE_HOLDINGS.has(extraction.documentType), recorded }, among, store.allInstitutions, hint, held);
    const yours = chosenFor(si)?.target;
    const matched: AccountMatch = yours ? { score: 100, reason: 'Chosen by you', ...(yours.mode === 'existing' ? { accountId: yours.accountId } : {}) } : force ? { accountId: force, score: 100, reason: reason ?? 'Matched by the account it carries on from' } : matchAs(detected);
    // A number the PDF's text does not print was left out of the match, so it could be another account
    // at the same provider. It must be the one the document was uploaded to, the one with the number
    // read, or one whose own number is printed and that has its rows: a number alone can be printed as
    // a nominated account's. Else you choose, none is set up by it, and it says nothing of the
    // accounts beside it.
    const doubtful = notPrinted.get(acc);
    const own = matched.accountId ? store.account(matched.accountId) : undefined;
    const printsOwn = Boolean(doubtful && own?.last4 && own.last4 !== doubtful && printsEnding(ctx.pageText ?? '', own.last4));
    const vouched = Boolean(yours) || !doubtful || (own !== undefined && (own.id === hint || own.last4 === doubtful || (printsOwn && rowsRecorded(recorded.get(own.id)))));
    const match: AccountMatch = vouched ? matched : { score: 0, reason: matched.reason };
    // Something to record: an account it only mentions (a certificate's nominated account) says nothing of the screen.
    const carries = acc.closingBalance !== null || acc.transactions.length > 0 || acc.holdings.length > 0 || [acc.contributionsToDate, acc.governmentBonusToDate, acc.taxYearContributions, acc.taxYearInterest, acc.cashBalance, acc.annualIncome].some((v) => v !== null);
    return { acc, holdingDetail, typeFromRows, named, provider0, detected, shown: providerShown(detected), carries, hint, matchAs, match, split, doubtful, printsOwn };
  });
  // One bank's screen of its accounts seldom prints the bank's name: the accounts beside one that
  // names no provider say it (providerBeside).
  const confident = (x: (typeof seen)[number]) => (x.match.score >= 50 && !x.match.tied ? x.match.accountId : undefined);
  const beside = providerBeside({ account: (id) => store.account(id), institutions: store.allInstitutions }, seen.filter((x) => x.carries).map((x) => ({ provider: x.shown, accountId: confident(x) })));

  const sections: DraftSection[] = seen.map(({ acc, holdingDetail, typeFromRows, named, provider0, detected, shown, hint, matchAs, match: own, split, doubtful, printsOwn }, si) => {
    const yours = chosenFor(si)?.target;
    if (named && !provider0) notes.push(`The only provider it names, ${named}, is the manager of a fund it shows, which does not say where the account is held.`);
    if (typeFromRows) notes.push('The screen does not name the account, but its Lifetime ISA bonus rows say it is a Lifetime ISA.');
    // Matched and named as it would be had the screen printed the provider of the accounts beside it:
    // only an account that says something of itself, and never as an account another of them is.
    const byBeside = !yours && beside && !doubtful && !shown && own.score < 50 && !own.tied && identifies(detected) ? beside : undefined;
    const seenAs: Detected = byBeside ? { ...detected, institutionName: byBeside.name } : detected;
    const taken = new Set(seen.flatMap((x, j) => (j !== si && confident(x) ? [confident(x)!] : [])));
    const match = byBeside ? matchAs(seenAs, store.allAccounts.filter((a) => !taken.has(a.id))) : own;
    if (byBeside) {
      const yours = byBeside.accounts;
      const them = yours.length
        ? `your ${yours.length === 1 ? yours[0] : `${yours.slice(0, -1).join(', ')} and ${yours.at(-1)}`} beside it ${yours.length === 1 ? 'is' : 'are'} there`
        : byBeside.count === 1
          ? 'the account beside it names it'
          : 'the accounts beside it name it';
      notes.push(`${detected.accountName ?? 'An account'} does not name its provider, but ${them}: it is taken to be at ${byBeside.name} too.`);
    }
    let existing: Account | undefined = match.accountId && match.score >= 50 ? store.account(match.accountId) : undefined;
    // A scrolled screen seldom names its account; one taken beside it on the same phone and uploaded
    // with it usually does. Only when this screen has no confident match of its own, shows one
    // account, and says nothing that contradicts that account.
    const batchAccount = ctx.batch && !yours && !existing && !hint && extraction.accounts.length === 1 ? store.account(ctx.batch.accountId) : undefined;
    const byBatch = Boolean(batchAccount && fitsAccount(detected, batchAccount, store.allInstitutions));
    if (byBatch) {
      existing = batchAccount;
      batchMatch = { accountId: batchAccount!.id, importId: ctx.batch!.importId };
    }
    const provider = findInstitution(seenAs.institutionName) ?? (byBeside ? store.institution(byBeside.id) : undefined);
    const investing = provider?.kind === 'investment_platform' || provider?.kind === 'pension_provider';
    const fallbackType: AccountType = acc.holdings.length || investing ? 'stocks_isa' : 'current';
    // With nothing on the screen saying which account it is, a new account would be a guess: ask.
    // Funds can point at an account that holds them, but a list of funds alone does not say which
    // account (or kind of account) a new one would be.
    const anonymous = !existing && !hint && !identifies(detected);
    // Two of your accounts that match it equally well (both hold the fund it shows): ask which.
    const tied = Boolean(!existing && !hint && match.tied?.length);
    // A screen that says only the kind of account (a scrolled list of a LISA's rows) is one of your
    // accounts of that kind, not a new one: ask which, and suggest it when you have only one.
    const sameKind = !existing && !hint && !anonymous && onlyKind(detected) ? store.allAccounts.filter((a) => a.status !== 'closed' && fitsAccount(seenAs, a, store.allInstitutions)) : [];
    const target: DraftSection['target'] = yours
      ? yours
      : existing
      ? { mode: 'existing', accountId: existing.id }
      : anonymous || tied || sameKind.length || doubtful
        ? { mode: 'skip' }
        : { mode: 'new', account: proposeAccount(seenAs, store.allAccounts, fallbackType, store.allInstitutions) };
    const targetType: AccountType = existing?.type ?? (target.mode === 'new' ? target.account.type : detected.accountType ?? fallbackType);
    const targetId = existing?.id ?? (target.mode === 'new' ? target.account.id : '');
    const currency = acc.currency ?? existing?.currency ?? 'GBP';

    // Balance date: a printed date, else the statement's end, else (an app screen) when it was
    // taken, else (a statement) its latest row or its own date.
    let balanceDate = acc.balanceDate ?? undefined;
    let balanceDateSource: DateSource | undefined = balanceDate ? 'document' : undefined;
    // A statement's closing balance is at the end of its period, whatever date the statement was
    // produced ("Statement date: 03 Mar" for a period ending 2 Mar); dating it later would count
    // the next period's first rows twice.
    if (balanceDate && acc.periodEnd && balanceDate > acc.periodEnd && acc.transactions.length && !acc.transactions.some((t) => t.date > acc.periodEnd!)) {
      notes.push(`The balance was dated ${balanceDate}, after the statement period ends (${acc.periodEnd}); it is dated at the period's end.`);
      balanceDate = acc.periodEnd;
    }
    if (!balanceDate && acc.periodEnd) {
      balanceDate = acc.periodEnd;
      balanceDateSource = 'document';
    }
    // An app screen shows its figures as they were when it was taken, so with no date printed beside
    // them that is their date: a holding seen on 29 Sep is not the holding on 2 Sep, the day of the
    // last row it lists. Only a statement's balance is the balance after its latest row.
    const latestSettled = acc.transactions.filter((t) => !t.pending).reduce<string | undefined>((m, t) => (!m || t.date > m ? t.date : m), undefined);
    if (!balanceDate && liveView) {
      const { capturedOn, capturedOnSource } = ctx.document;
      if (capturedOn && capturedOnSource && capturedOnSource !== 'upload') {
        balanceDate = capturedOn;
        balanceDateSource = capturedOnSource;
        // A settled row cannot be later than the screen showing it: the row's date is the doubtful
        // one (misread, or a payment the app lists ahead of time). The review check marks it.
        if (latestSettled && latestSettled > capturedOn) notes.push(`This screenshot was taken on ${capturedOn} (${DATE_SOURCE_WORDS[capturedOnSource]}), but it lists a row dated ${latestSettled}. Check that row's date against the screenshot.`);
      } else if (latestSettled && !extraction.documentDate) {
        notes.push(`Nothing says when this screenshot was taken, so its balance is dated on the upload day. It was taken on or after ${latestSettled}, its latest row: set the day it was taken.`);
      }
    }
    if (!balanceDate && !liveView && acc.transactions.length && acc.closingBalance !== null) {
      balanceDate = acc.transactions.reduce((m, t) => (t.date > m ? t.date : m), acc.transactions[0]!.date);
      balanceDateSource = 'document';
    }
    if (!balanceDate && extraction.documentDate) {
      balanceDate = extraction.documentDate;
      balanceDateSource = 'document';
    }
    const exported = !balanceDate && extraction.documentType === 'csv_export' ? exportDate(ctx.document, ctx.uploadedOn) : undefined;
    if (exported) {
      balanceDate = exported.date;
      balanceDateSource = exported.source;
    }
    if (!balanceDate) {
      balanceDate = ctx.document.capturedOn ?? ctx.uploadedOn;
      balanceDateSource = ctx.document.capturedOnSource ?? 'upload';
    }

    let balance = acc.closingBalance ?? undefined;
    let cash = acc.cashBalance ?? undefined;
    // An investment account's activity list: its running balance is the uninvested cash, not the
    // account's value, however the reader labelled it. Recording it as the value would make a
    // whole account look like a few pounds.
    const market = balanceModeOf(existing ?? { type: targetType }) === 'market';
    const investmentEvidence =
      investing ||
      acc.holdings.length > 0 ||
      acc.transactions.some((t) => TRADE_ROW.test(t.description)) ||
      Boolean(existing && store.holdings(existing.id).length) ||
      Boolean(existing && ['investment_platform', 'pension_provider'].includes(store.institution(existing.institutionId)?.kind ?? ''));
    const closingIsRunning = balance !== undefined && acc.transactions.some((t) => t.balanceAfter !== null && toMinor(t.balanceAfter) === toMinor(balance!));
    const cashLedger = market && acc.transactions.length > 0 && (acc.runningBalanceOf === 'cash' || (closingIsRunning && investmentEvidence));
    if (cashLedger) {
      if (closingIsRunning || acc.runningBalanceOf === 'cash') {
        if (balance !== undefined && (closingIsRunning || cash === undefined)) cash = balance;
        if (closingIsRunning) balance = undefined;
      }
      notes.push('The running balances on this screen are the uninvested cash, not the account’s value, so no value is recorded from it.');
    }
    if (holdingDetail) {
      balance = undefined;
      cash = undefined;
      notes.push(`This screen shows one holding (${acc.holdings[0]!.name}); its value is not the account’s, so only the holding is recorded, beside the others of that day.`);
    }
    const cardOwed = targetType === 'credit_card' ? cardShowsOwed(acc) : undefined;
    const readAsOwed = cardOwed ?? (balance !== undefined && ACCOUNT_TYPE_META[targetType].liability && balance > 0 && !acc.transactions.some((t) => t.balanceAfter !== null));
    if (readAsOwed) {
      // Keep the extraction and payment signs intact. All balance anchors in the draft
      // must agree, even when the last payment takes the amount owed to zero.
      const reverse = (value: number) => (value === 0 ? 0 : -value);
      if (balance !== undefined) balance = reverse(balance);
      if (cardOwed) {
        acc = {
          ...acc,
          openingBalance: acc.openingBalance === null ? null : reverse(acc.openingBalance),
          transactions: acc.transactions.map((t) => (t.balanceAfter === null ? t : { ...t, balanceAfter: reverse(t.balanceAfter) })),
        };
      }
      notes.push(`${detected.accountName ?? 'Account'}: the document shows amounts owed as positive. The draft shows debt as negative. Check any balance in credit.`);
    }

    // Transactions.
    const existingForAccount = existing ? others(store.transactions(existing.id)) : [];
    const recordedById = new Map(existingForAccount.map((t) => [t.id, t]));
    // An extraction saved before a stamp was put in the UK's time is compared as one read now. Its rows keep what was read.
    const ukTimeOf = (t: Extraction['accounts'][number]['transactions'][number]) => {
      const { date, time } = inUkTime({ date: t.date, time: t.time && /^\d{2}:\d{2}(:\d{2})?$/.test(t.time) ? t.time : undefined, raw: t.raw }).row;
      return { date, time };
    };
    const candidates = acc.transactions.map((t) => ({
      ...ukTimeOf(t),
      amount: t.amount,
      description: t.description,
      sourceId: t.sourceId ?? undefined,
      balanceAfter: t.balanceAfter ?? undefined,
      transactionDate: t.transactionDate && t.transactionDate !== t.date ? t.transactionDate : undefined,
      reference: t.reference ?? undefined,
      apiOrder: isApiOrder(t.attributes),
      trade: tradePartOf({ date: t.date, amount: t.amount, description: t.description, time: t.time, sourceId: t.sourceId, currency: t.currency ?? currency, raw: t.raw, attributes: t.attributes }),
    }));
    const sameClock = sameClockImports(store.imports, extraction.documentType);
    const ownDups = classifyDuplicates(
      candidates,
      existingForAccount,
      3,
      // A letter or confirmation may restate payments recorded one by one (dedup.ts, step 5).
      { sums: !TRANSACTION_LISTS.has(extraction.documentType), sameClock },
    );
    // Rows another of your accounts under the same number and provider has recorded already (the
    // older or newer product, when the two are not linked): left out, to check.
    const twins = existing?.last4 ? store.accountsBeside(existing.id).filter((a) => a.id !== existing.id && a.last4 === existing.last4 && a.institutionId === existing.institutionId) : [];
    const twinDups = twins.length ? classifyDuplicates(candidates, twins.flatMap((a) => others(store.transactions(a.id))), 3) : [];
    const dups = ownDups.map((d, i) => {
      const twin = d.status === 'new' ? twinDups[i] : undefined;
      return twin && twin.status !== 'new' && twin.duplicateOf ? { status: 'possible_duplicate' as const, duplicateOf: twin.duplicateOf } : d;
    });
    const onTwin = dups.filter((d, i) => d !== ownDups[i]).length;
    // An order and its trade in other parts: which were matched, since the rows alone do not look alike.
    notes.push(...new Set(dups.flatMap((d) => ('parts' in d && d.parts && d.reason ? [d.reason] : []))));
    if (onTwin) notes.push(`${onTwin === 1 ? 'A row is' : `${onTwin} rows are`} recorded already on ${twins.map((a) => a.name).join(' or ')}, under the same account number: left out, to check. If one account carries on from the other, link them on its account page, and the statement is split between them.`);
    // The account's Spaces, and those this document's own rows show by type: a row cut off above
    // its type still names the Space.
    const shownSpaces = existing ? acc.transactions.flatMap((t) => (t.type ? (spaceMove({ ...existing, spaces: [] }, t) ?? []) : [])) : [];
    const spacesOf = existing ? { ...existing, spaces: [...new Set([...(existing.spaces ?? []), ...shownSpaces])] } : undefined;
    // A company's account: its rows get no category of yours, and its transfers' other legs are its
    // company's rows, by its company's accounts' names (enrich.ts, "Company accounts").
    const companyId = existing?.companyId;
    const sideReader = companyId ? companyTransferReader(store, store.companyAccounts(companyId)) : reader;
    const onSide = (t: Transaction) => sideOf(store.account(t.accountId)) === (companyId ?? '');
    const transactions: DraftTransaction[] = acc.transactions.map((t, ti) => {
      const input = {
        accountId: targetId,
        description: t.description,
        amount: t.amount,
        date: t.date,
        type: t.type ?? undefined,
        payee: t.payee ?? undefined,
        bankCategory: t.bankCategory ?? undefined,
        aiCategory: t.category ?? undefined,
        aiPayee: t.payee ?? undefined,
      };
      const cat: CategoriseResult = companyId ? { payee: fallbackPayeeOf(input) } : categoriser.categorise(input);
      const dup = dups[ti]!;
      const space = spaceMove(spacesOf, t);
      let category = cat.category;
      let categorisedBy = cat.categorisedBy;
      let counterpartyAccountId = cat.counterpartyAccountId;
      let transferMatch: string | undefined;
      if (dup.status === 'new' && !space && (!category || TRANSFER_CATEGORIES.has(category))) {
        const candidates = (txByAmount.get(Math.abs(toMinor(t.amount))) ?? []).filter(onSide);
        const row = { id: `draft:${si}:${ti}`, accountId: targetId, date: t.date, amount: t.amount, currency, description: t.description, ...(t.type ? { type: t.type } : {}), ...(category ? { category } : {}), ...(counterpartyAccountId ? { counterpartyAccountId } : {}) };
        const other = findTransferMatch(row, counterpartyAccountId ? candidates.filter((c) => c.accountId === counterpartyAccountId) : candidates, takenTransfers, sideReader);
        const otherAccount = other ? store.account(other.accountId) : undefined;
        if (other && otherAccount) {
          takenTransfers.add(other.id);
          transferMatch = other.id;
          counterpartyAccountId = other.accountId;
          category = transferLegCategory(targetType, otherAccount.type, t.amount);
          categorisedBy = 'transfer';
        }
      }
      const printed = grounder?.row(t, currency);
      const uncertain = [t.uncertain, printed?.missing.length ? missingNote(printed.missing) : null].filter(Boolean).join('; ');
      const merchant = { ...(t.merchant ?? {}), ...(t.merchantLocation ? { city: t.merchantLocation } : {}) };
      const detail: NonNullable<DraftTransaction['detail']> = {
        ...(t.sourceId ? { sourceId: t.sourceId } : {}),
        ...(t.transactionDate && t.transactionDate !== t.date ? { transactionDate: t.transactionDate } : {}),
        ...(t.time && /^\d{2}:\d{2}(:\d{2})?$/.test(t.time) ? { time: t.time } : {}),
        ...(t.type ? { type: t.type } : {}),
        ...(t.reference ? { reference: t.reference } : {}),
        ...(t.counterpartyName ? { counterpartyName: t.counterpartyName } : {}),
        ...(Object.keys(merchant).length ? { merchant } : {}),
        ...(t.bankCategory ? { bankCategory: t.bankCategory } : {}),
        ...(t.cardLast4 && /^\d{4}$/.test(t.cardLast4) ? { cardLast4: t.cardLast4 } : {}),
        ...(t.exchangeRate ? { exchangeRate: t.exchangeRate } : {}),
        ...(t.fee ? { fee: t.fee } : {}),
        ...(t.raw ? { raw: t.raw } : {}),
        ...(t.attributes ? { attributes: t.attributes } : {}),
      };
      const row: DraftTransaction = {
        key: `s${si}-t${ti}`,
        // Pending rows are shown but not recorded: the settled row arrives with the next statement.
        // Nor a cancelled one, which never moved money. A move to or from one of the account's
        // Spaces is not money in or out, nor income a fund keeps (shared/review.ts, isReinvested).
        include: dup.status === 'new' && !t.pending && !space && !isCancelled(t) && !isReinvested(t) && !isPartFilled(t.attributes),
        status: dup.status,
        date: t.date,
        amount: t.amount,
        description: t.description,
        payee: cat.payee,
        ...(dup.duplicateOf ? { duplicateOf: dup.duplicateOf } : {}),
        ...(category ? { category } : {}),
        ...(categorisedBy ? { categorisedBy } : {}),
        ...(cat.ruleId ? { ruleId: cat.ruleId } : {}),
        ...(t.balanceAfter !== null ? { balanceAfter: t.balanceAfter } : {}),
        // A foreign amount goes the same way as the sterling one; documents often print it unsigned.
        ...(t.originalAmount !== null && t.originalCurrency ? { original: { amount: t.amount < 0 ? -Math.abs(t.originalAmount) : Math.abs(t.originalAmount), currency: t.originalCurrency.toUpperCase() } } : {}),
        ...(t.pending ? { pending: true } : {}),
        ...(uncertain ? { uncertain: uncertain.slice(0, 300) } : {}),
        ...(printed?.sourcePage !== undefined ? { sourcePage: printed.sourcePage } : {}),
        ...(space ? { insideAccount: space.slice(0, 80) } : {}),
        ...(counterpartyAccountId ? { counterpartyAccountId } : {}),
        ...(transferMatch ? { transferMatch } : {}),
        ...(t.row !== null ? { row: t.row } : { row: ti }),
        ...(Object.keys(detail).length ? { detail } : {}),
      };
      // Matched to a recorded payment (never one of several a letter adds up): what this document
      // knows about it that the record does not. Filled in on commit when ticked: by itself only
      // when the match is certain.
      const recorded = dup.duplicateOf && !dup.sum ? recordedById.get(dup.duplicateOf) : undefined;
      if (recorded) {
        const found = detailToAdd(row, recorded);
        if (addsAnything(found)) {
          // What this document calls it counts too, as on commit (it is kept as seen in).
          const named = found.differs.some((d) => d.field === 'description');
          const seenIn = named ? [...(recorded.seenIn ?? []), seenInEntry({}, Object.keys(found.fields) as DetailField[], found.differs, '')] : recorded.seenIn;
          // A company's row is not categorised: what the document fills in changes nothing else of it.
          const change = companyId ? {} : rederive(categoriser, { ...recorded, ...fillIn(recorded, found.fields).patch, ...(seenIn ? { seenIn } : {}) }, [...Object.keys(found.fields), ...(named ? ['seenIn'] : [])]);
          // Ticked by itself when the match is certain; when the record names no one ("Outgoing
          // transaction"), as this document's name for it is all gain; and when the match is on
          // like words and nothing it says conflicts (only the posting day or the wording differ).
          // Only what the record lacks is filled in, and a row you record as a payment of its own
          // adds nothing to the other.
          const conflicts = found.differs.some((x) => x.field !== 'date' && x.field !== 'description');
          row.adds = {
            include: dup.status === 'duplicate' || saysNothing(recorded.description) || (dup.similar === true && !conflicts),
            fields: found.fields,
            differs: found.differs,
            ...('category' in change ? { category: { ...(recorded.category ? { from: recorded.category } : {}), ...(change.category ? { to: change.category } : {}) } } : {}),
          };
        }
      }
      return row;
    });

    const holdings: Holding[] = acc.holdings.map((h) => ({
      name: h.name,
      value: h.value,
      currency: h.currency ?? currency,
      ...(h.isin ? { isin: h.isin } : {}),
      // A SEDOL read into the ticker field (UK platforms print both under "Symbol") is a SEDOL.
      ...(h.ticker && !isSedol(h.ticker) ? { ticker: h.ticker } : {}),
      ...((h.sedol && isSedol(h.sedol)) || (h.ticker && isSedol(h.ticker)) ? { sedol: (h.sedol && isSedol(h.sedol) ? h.sedol : h.ticker!).toUpperCase() } : {}),
      ...(h.units !== null ? { units: h.units } : {}),
      ...(h.price !== null ? { price: h.price } : {}),
      ...(h.costBasis !== null ? { costBasis: h.costBasis } : {}),
      ...(h.gain !== null ? { gain: h.gain } : {}),
      ...(h.assetClass ? { assetClass: h.assetClass } : {}),
    }));
    // Holdings that do not reach the value shown (a list cut off by the screen), or with no value to
    // check against, are part of the account's holdings: they join the others recorded that day.
    const heldMinor = holdings.reduce((sum, h) => sum + toMinor(h.value), 0) + toMinor(cash ?? 0);
    const holdingsPartial = holdings.length > 0 && (holdingDetail || balance === undefined || heldMinor < toMinor(balance) - Math.max(100, Math.round(Math.abs(toMinor(balance)) * 0.001)));

    // A value that is its holdings alone, with no cash shown: the app adds the cash it knows that day
    // (docs/FORMULAS.md §9, "Investments alone"), so it is recorded as read.
    if (market && balance !== undefined && cash === undefined && holdings.length && !holdingDetail && Math.abs(holdings.reduce((sum, h) => sum + toMinor(h.value), 0) - toMinor(balance)) <= 100)
      notes.push('The value shown is the holdings alone, with no cash. It is recorded as shown; the account’s value that day adds the cash the app knows from its other documents.');

    const opening = openingBeforeFirstDay(acc, balance);
    if (opening !== undefined) notes.push(`${detected.accountName ?? 'Account'}: the statement's opening balance (${formatMoney(acc.openingBalance!)}) is the balance at the end of ${formatDate(acc.periodStart!)}, after that day's rows. It opened on ${formatMoney(opening)}, which adds up to the closing balance.`);
    // Payments recorded twice that this document shows once: offered to be taken away on commit. A
    // statement that accounts for every payment in its period (dedup.ts, `storedTwice`) finds copies
    // a few days apart too.
    const complete = completeStatement(extraction, ctx.document.mediaType, acc, opening ?? acc.openingBalance ?? undefined, balance);
    const extraCopies = existing
      ? storedTwice(transactions, existingForAccount, {
          withReceipts: new Set(store.receipts.map((r) => r.transactionId)),
          fileOf: (t) => store.imports.find((i) => i.id === t.source.importId)?.fileName,
          ...(complete ? { statement: complete } : {}),
        })
      : [];
    // Screenshots of wrapper accounts rarely show a list of flows; statements do.
    const isScreenshot = /screenshot/.test(extraction.documentType) || ctx.document.mediaType.startsWith('image/');
    // A period counts as covered (FORMULAS.md §3), so it must come with what happened in it: rows, or
    // an opening balance for a statement with none. A page with neither (a loan's balance with a
    // "since 6 April" summary) only gives a balance, and its dates say nothing is missing.
    // A statement with no rows whose printed totals are nothing in and nothing out shows what
    // happened in its period too: nothing. Not a screenshot, which may show only part of a list.
    const nothingMoved = acc.transactions.length === 0 && acc.statedMoneyIn === 0 && acc.statedMoneyOut === 0 && STATEMENTS.has(extraction.documentType) && !ctx.document.mediaType.startsWith('image/');
    const periodShown = acc.transactions.length > 0 || acc.openingBalance !== null || nothingMoved;
    if (nothingMoved && acc.periodStart && acc.periodEnd) notes.push(`${detected.accountName ?? 'An account'}: no payments in or out from ${formatDate(acc.periodStart)} to ${formatDate(acc.periodEnd)}, as the statement's totals show. Those days are counted as covered; no balance is printed, so none is recorded.`);
    if (!periodShown && acc.periodStart && acc.periodEnd) notes.push(`${detected.accountName ?? 'An account'}: no rows or opening balance for ${formatDate(acc.periodStart)} to ${formatDate(acc.periodEnd)}, so those days are not counted as covered.`);
    const printed = grounder?.account(acc, currency);
    const page = printed?.sourcePage ?? transactions.find((t) => t.sourcePage !== undefined)?.sourcePage;
    // A market account's trades/orders tab lists only buys, sells and reinvested distributions (never
    // fees, bonuses or deposits), so it must not claim full cash-ledger coverage over its date range.
    const tradesOnly =
      Boolean(acc.tradesOnly) ||
      Boolean(
        liveView &&
          !cashLedger &&
          ACCOUNT_TYPE_META[targetType].balanceMode === 'market' &&
          transactions.length > 0 &&
          transactions.every((t) => t.category === 'trade' || isReinvested(t)) &&
          (transactions.some(isReinvested) || existingForAccount.some((t) => t.balanceAfter !== undefined || (t.category !== undefined && t.category !== 'trade'))),
      );
    const section: DraftSection = {
      key: `s${si}`,
      detected: Object.fromEntries(Object.entries(detected).filter(([, v]) => v !== undefined)),
      target,
      matchReason: byBatch
        ? batchReason(ctx.batch!, existing!)
        : existing
          ? doubtful
            ? `${match.reason}. The number read, ending ${doubtful}, isn’t in the PDF’s text, so it was not used${printsOwn ? `; this account’s number, ending ${existing.last4}, is` : ''}`
            : match.reason
          : yours
          ? 'A new account, chosen by you'
          : doubtful
          ? `The number read, ending ${doubtful}, isn’t in the PDF’s text, so it was not used: choose the account`
          : anonymous
            ? 'Nothing on this screen says which account it is: choose it'
            : tied
              ? match.reason
            : sameKind.length === 1
              ? `Nothing on this screen names the account, only that it is ${ACCOUNT_TYPE_META[sameKind[0]!.type].label}. It looks like your ${sameKind[0]!.name}: choose it`
              : sameKind.length
                ? `Nothing on this screen names the account, only that it is ${ACCOUNT_TYPE_META[sameKind[0]!.type].label}, and you have ${sameKind.length}: choose it`
                : match.accountId
                  ? `${match.reason}`
                  : byBeside
                    ? `New account at ${byBeside.name}, like the ${byBeside.count === 1 ? 'account' : 'accounts'} beside it`
                    : 'New account',
      ...(doubtful ? { numberNotPrinted: doubtful } : {}),
      ...(page !== undefined ? { sourcePage: page } : {}),
      ...(printed?.missing.length ? { notInText: printed.missing.map((m) => m.slice(0, 120)) } : {}),
      ...(!yours && sameKind.length === 1 && !doubtful ? { suggestedAccountId: sameKind[0]!.id } : {}),
      currency,
      recordBalance: balance !== undefined,
      balanceDate,
      recordHoldings: holdings.length > 0,
      transactions,
      holdings,
      ...(tradesOnly ? { tradesOnly: true } : {}),
      ...(cashLedger ? { cashLedger: true } : {}),
      ...(holdingsPartial ? { holdingsPartial: true } : {}),
      ...(extraCopies.length ? { extraCopies } : {}),
      ...(balanceDateSource ? { balanceDateSource } : {}),
      ...(balance !== undefined ? { balance } : {}),
      readBalance: balance ?? null,
      ...(readAsOwed ? { readAsOwed } : {}),
      ...(acc.periodStart && periodShown ? { periodStart: acc.periodStart } : {}),
      ...(acc.periodEnd && periodShown ? { periodEnd: acc.periodEnd } : {}),
      // A statement split between two linked accounts covers each part's own rows.
      ...(split || tradesOnly ? {} : coverageBeyondRows(extraction, acc, ctx.document, ctx.uploadedOn)),
      ...(opening !== undefined ? { openingBalance: opening } : acc.openingBalance !== null ? { openingBalance: acc.openingBalance } : {}),
      ...(acc.availableBalance !== null ? { availableBalance: acc.availableBalance } : {}),
      ...(acc.creditLimit !== null ? { creditLimit: acc.creditLimit } : {}),
      ...(acc.terms ? { terms: acc.terms } : {}),
      ...(acc.contributionsToDate !== null && !holdingDetail ? { contributions: acc.contributionsToDate } : {}),
      ...(acc.gainLoss !== null && !holdingDetail ? { gain: acc.gainLoss } : {}),
      ...(cash !== undefined ? { cash } : {}),
      ...(acc.governmentBonusToDate !== null ? { bonusToDate: acc.governmentBonusToDate } : {}),
      ...(acc.taxYearContributions !== null ? { taxYearContributions: acc.taxYearContributions } : {}),
      ...(acc.taxYearInterest !== null ? { taxYearInterest: acc.taxYearInterest } : {}),
      ...(acc.annualIncome !== null ? { annualIncome: acc.annualIncome } : {}),
      ...(acc.interestRate !== null ? { interestRate: acc.interestRate } : {}),
      ...(acc.statedMoneyIn !== null || acc.statedMoneyOut !== null
        ? { statedTotals: { ...(acc.statedMoneyIn !== null ? { moneyIn: Math.abs(acc.statedMoneyIn) } : {}), ...(acc.statedMoneyOut !== null ? { moneyOut: Math.abs(acc.statedMoneyOut) } : {}) } }
        : {}),
    };
    if (isScreenshot && isWrapperAccount(targetType) && transactions.length === 0 && balance === undefined && !holdingDetail && !holdings.length) {
      notes.push(`${detected.accountName ?? 'An account'}: no value found on this screenshot.`);
    }
    return section;
  });

  // Figures, matched to accounts by last 4 digits and checked against what is already stored.
  // A timesheet's earned pay is linked to the payroll that pays it (FORMULAS.md §17, "Earned pay").
  const workOf = (w: (typeof extraction.figures)[number]['work']): WorkDetail | undefined => {
    if (!w) return undefined;
    const out = Object.fromEntries(Object.entries({ role: w.role?.trim() || null, daysWorked: w.daysWorked, holidayDays: w.holidayDays, hoursWorked: w.hoursWorked, rate: w.rate, ratePer: w.ratePer }).filter(([, v]) => v !== null && v !== undefined));
    const parsed = WorkDetailSchema.safeParse(out);
    return parsed.success && Object.keys(parsed.data).length ? parsed.data : undefined;
  };
  const payrolls = inferPayroll(store, extraction.figures.map((f) => ({ kind: f.kind, payer: f.payer ?? undefined, periodEnd: f.periodEnd ?? undefined, amount: f.amount, work: workOf(f.work) })));
  // The jobs the document's pay figures and HMRC records are about, each matched to a job of yours
  // or set up as a new one (server/employments.ts).
  const identities: { ref: string; who: JobIdentity }[] = [];
  extraction.figures.forEach((f, fi) => {
    const ref = f.payerReference && !isNiNumber(f.payerReference) ? f.payerReference : undefined;
    const who = jobOfFigure({ kind: f.kind, payer: f.payer ?? undefined, payerReference: ref, paidBy: f.kind === 'earned_pay' ? payrolls.get(f.payer ?? '') : undefined }, extraction.documentType);
    if (who) identities.push({ ref: `f${fi}`, who });
  });
  extraction.hmrc.forEach((r, hi) => {
    const who = jobOfHmrc(r);
    if (who) identities.push({ ref: `h${hi}`, who });
  });
  // A payslip in full: its job by the payroll number it prints, else its employer's name.
  extraction.payslips.forEach((p, si) => identities.push({ ref: `s${si}`, who: { employer: p.employer, ...(p.payeReference ? { payeReference: p.payeReference } : {}), ...(p.payrollNumber ? { payrollNumber: p.payrollNumber } : {}) } }));
  const { jobs, jobKeyOf } = documentJobs(store, identities, extraction.figures);
  const employmentOf = (ref: string) => {
    const job = jobs.find((j) => j.key === jobKeyOf.get(ref));
    return job?.target.mode === 'existing' ? job.target.employmentId : undefined;
  };
  // A pension provider's own document, uploaded to one of your pension accounts and naming no other
  // account: its contribution figures are that account's.
  const hinted = ctx.hintAccountId ? store.account(ctx.hintAccountId) : undefined;
  const pensionHint = hinted && ACCOUNT_TYPE_META[hinted.type].pension && PROVIDER_DOCUMENTS.has(extraction.documentType) && extraction.accounts.length <= 1 ? hinted : undefined;
  // A stored gift is one gift: a receipt for two equal ones has another.
  const takenGifts = new Set<string>();
  const figures: DraftFigure[] = extraction.figures.map((f, fi) => {
    // Matched by last 4 digits only when exactly one account has them.
    const byLast4 = f.accountLast4 ? store.accounts.filter((a) => a.last4 === f.accountLast4) : [];
    // Else the one account of the document's own with those digits, a new one included: an annual
    // statement that sets its account up gives that account's figures.
    const inDocument = f.accountLast4 && byLast4.length !== 1 ? sections.filter((x) => x.detected.last4 === f.accountLast4) : [];
    const ownTarget = inDocument.length === 1 ? inDocument[0]!.target : undefined;
    const ownId = ownTarget?.mode === 'existing' ? ownTarget.accountId : ownTarget?.mode === 'new' ? ownTarget.account.id : undefined;
    const account = byLast4.length === 1 ? byLast4[0] : ownId ? { id: ownId } : !f.accountLast4 && !notPrinted.has(f) && PENSION_KINDS.has(f.kind) ? pensionHint : undefined;
    const receiptDay = giftAidReceiptDay(f, extraction.documentDate);
    const dup = others(store.figures).find(
      (x) =>
        x.kind === f.kind &&
        !takenGifts.has(x.id) &&
        toMinor(x.amount) === toMinor(f.amount) &&
        x.currency === (f.currency ?? 'GBP') &&
        // The same interest on two of your accounts is two figures.
        !(x.accountId && account && x.accountId !== account.id) &&
        // The same tax year and, for a payslip, the same pay period: two months' equal pay are two figures.
        (x.taxYear ?? x.periodEnd ?? '') === ((f.kind === 'earned_pay' ? null : f.taxYear) ?? f.periodEnd ?? '') &&
        (x.periodEnd ?? '') === (f.periodEnd ?? '') &&
        // Equal gifts can recur. Without a stated period, the receipt date tells them apart.
        !differentGiftDays(giftAidReceiptDay(x, x.date), receiptDay) &&
        // The same payer, by name or by the job both are about…
        ((x.payer ?? '').toLowerCase() === (f.payer ?? '').toLowerCase() || (Boolean(x.employmentId) && x.employmentId === employmentOf(`f${fi}`))) &&
        // …from the same kind of document: a P60 and HMRC's page that agree are two sources, both
        // kept (one counts: analytics/sources.ts); the same P60 read twice is one. A figure with no
        // import is a payslip's when it covers a pay period, else yours.
        (store.imports.find((i) => i.id === x.source.importId)?.documentType ?? (isPayslipFigure(store, x) ? 'payslip' : 'yours')) === extraction.documentType,
    );
    if (dup?.kind === 'gift_aid_donation') takenGifts.add(dup.id);
    const earned = f.kind === 'earned_pay';
    const work = earned ? workOf(f.work) : undefined;
    const paidBy = earned ? payrolls.get(f.payer ?? '') : undefined;
    const replaced = earned && !dup ? earnedReplaced(store, { kind: f.kind, payer: f.payer ?? undefined, work, periodStart: f.periodStart ?? undefined, periodEnd: f.periodEnd ?? undefined, amount: f.amount }) : undefined;
    // A payslip's figures are its lines added up, which its own arithmetic checks.
    const printed = extraction.payslips.length ? undefined : grounder?.figure(f, f.currency ?? 'GBP');
    const taxCode = f.taxCode?.trim().toUpperCase().slice(0, 20);
    return {
      key: `f${fi}`,
      include: !dup,
      ...(jobKeyOf.has(`f${fi}`) ? { jobKey: jobKeyOf.get(`f${fi}`)! } : {}),
      kind: f.kind,
      label: f.label,
      amount: f.amount,
      currency: f.currency ?? 'GBP',
      ...(f.periodStart ? { periodStart: f.periodStart } : {}),
      ...(f.periodEnd ? { periodEnd: f.periodEnd } : {}),
      // Earned pay belongs to no tax year until it is paid.
      // A year misread as one that cannot be ("2025/27") is left out, as one in another form is.
      ...(!earned && f.taxYear && parseTaxYear(f.taxYear)?.label === f.taxYear ? { taxYear: f.taxYear } : {}),
      ...(f.payer ? { payer: f.payer } : {}),
      // A "reference" that is your National Insurance number is not the payer's: it is left out.
      ...(f.payerReference && !isNiNumber(f.payerReference) ? { payerReference: f.payerReference } : {}),
      ...(notPrinted.has(f) ? { numberNotPrinted: notPrinted.get(f)! } : {}),
      ...(account ? { accountId: account.id } : {}),
      ...(printed?.sourcePage !== undefined ? { sourcePage: printed.sourcePage } : {}),
      ...(printed?.missing.length ? { notInText: true } : {}),
      ...(taxCode && !earned ? { taxCode } : {}),
      ...(paidBy && paidBy !== f.payer ? { paidBy } : {}),
      ...(work ? { work } : {}),
      ...(dup ? { duplicateOf: dup.id } : {}),
      ...(replaced ? { replaces: { id: replaced.id, amount: replaced.amount } } : {}),
    };
  });

  // Student finance's paid instalments, as its student loan's own movements: on the loan's section
  // when the document gives one, else on a section of their own.
  const loanRows = studentLoanRows(store, studentFinance, { categoriser, loanAccountId, taken: takenTransfers, keyPrefix: `s${sections.length}`, others });
  if (loanRows.length && loanAccountId) {
    const own = sections.find((x) => (x.target.mode === 'existing' && x.target.accountId === loanAccountId) || (x.target.mode === 'new' && x.target.account.id === loanAccountId));
    if (own) own.transactions.push(...loanRows.map((r, i) => ({ ...r, key: `${own.key}-l${i}` })));
    else
      sections.push({
        key: `s${sections.length}`,
        detected: { institutionName: studentFinance[0]!.provider, accountType: 'student_loan', accountName: 'Student loan', currency: 'GBP' },
        target: loan ? { mode: 'existing', accountId: loan.id } : { mode: 'new', account: newLoan! },
        matchReason: 'Student finance pays out of your student loan: each instalment it paid is money the loan lent you, or paid for you',
        fromSchedule: true,
        currency: 'GBP',
        recordBalance: false,
        balanceDate: statusAsOf,
        recordHoldings: false,
        transactions: loanRows,
        holdings: [],
        readBalance: null,
      });
  }

  // An account the document only mentions (the account on an interest certificate, say) has
  // nothing to import: leave it out rather than offer to create it. One of yours whose rates or limit
  // it gives has those to record, with a balance or without (a letter about a new rate).
  // A statement period in which nothing moved is kept: it covers those days.
  const importable = empty ? [empty] : sections.filter(
    (s) =>
      s.transactions.length ||
      s.holdings.length ||
      s.balance !== undefined ||
      [s.contributions, s.bonusToDate, s.taxYearContributions, s.taxYearInterest, s.cash, s.annualIncome].some((v) => v !== undefined) ||
      (s.target.mode === 'existing' && termsOfReading(s, store.account(s.target.accountId)?.type ?? 'current') !== undefined) ||
      (STATEMENTS.has(extraction.documentType) && !s.transactions.length && s.periodStart !== undefined && s.periodEnd !== undefined && s.statedTotals?.moneyIn === 0 && s.statedTotals?.moneyOut === 0),
  );
  for (const s of importable) {
    const account = s.target.mode === 'existing' ? store.account(s.target.accountId) : undefined;
    const uploadedTo = extraction.accounts.length === 1 ? ctx.hintAccountId : undefined;
    if (account && ctx.chosen?.key !== s.key && mayBeAnOffer(s, account, uploadedTo)) notes.push(`${s.detected.accountName ?? 'The page'}: only rates or a limit, with no account number, so it may be an offer of another account and not your ${account.name}’s terms. Check before you record them.`);
  }
  // HMRC's records, each ticked unless the same record is stored already.
  const hmrc = extraction.hmrc.map((record, hi) => {
    const id = hmrcId(record);
    const dup = others(store.hmrc).find((x) => x.id === id);
    return { key: `h${hi}`, include: !dup, ...(jobKeyOf.has(`h${hi}`) ? { jobKey: jobKeyOf.get(`h${hi}`)! } : {}), ...(dup ? { duplicateOf: dup.id } : {}), record };
  });
  // Payslips in full, each ticked unless the same payslip is stored already.
  const payslips = extraction.payslips.map((record, si) => {
    const dup = others(store.payslips).find((x) => x.id === payslipId(record));
    return { key: `s${si}`, include: !dup, ...(jobKeyOf.has(`s${si}`) ? { jobKey: jobKeyOf.get(`s${si}`)! } : {}), ...(dup ? { duplicateOf: dup.id } : {}), record };
  });
  // Whichever part it is of, when there is anything to record. An empty list's account is its page's own.
  const doubted = !empty && (importable.length || figures.length) ? inDoubt : [];
  if (doubted.length) notes.push(doubtNote(doubted));
  const unprinted = figures.filter((f) => f.notInText);
  if (unprinted.length) notes.push(missingNote(unprinted.map((f) => `${f.label} (${formatMoney(f.amount, { currency: f.currency })})`)));
  // A year in review has nothing to record: it is said to be one, whether or not the reader said so.
  const summary = isTotalsOnly(extraction);
  const nothingToRecord = extraction.nothingToRecord?.trim() || (summary && !importable.length ? summaryWords(extraction) : '');
  if (summary) {
    const id = seen.map(confident).find((x) => x !== undefined) ?? ctx.hintAccountId;
    const account = id ? store.account(id) : undefined;
    const against = account ? summaryAgainstRecorded(extraction, account, store.transactions(account.id)) : undefined;
    if (against) notes.push(against);
  }
  const nothing = !ctx.emptyList && !importable.length && !figures.length && !hmrc.length && !payslips.length && !agreements.length && !nothingToRecord;
  const byHand = nothing ? sectionsToFillIn(sections, ctx, { date: extraction.documentDate ?? ctx.document.capturedOn ?? ctx.uploadedOn, source: extraction.documentDate ? 'document' : (ctx.document.capturedOnSource ?? 'upload') }) : [];
  return DraftSchema.parse({
    ...(doubted.length ? { numbersInDoubt: doubted } : {}),
    documentType: extraction.documentType,
    sections: nothing ? byHand : importable,
    figures,
    ...(jobs.length ? { jobs } : {}),
    ...(hmrc.length ? { hmrc } : {}),
    ...(payslips.length ? { payslips } : {}),
    ...(agreements.length ? { agreements } : {}),
    notes,
    ...(nothingToRecord ? { nothingToRecord: nothingToRecord.slice(0, 300) } : {}),
    ...(batchMatch && importable.some((s) => s.target.mode === 'existing' && s.target.accountId === batchMatch!.accountId) ? { batchMatch } : {}),
    confidence: extraction.confidence,
    ...(grounder?.checked && ctx.grounding!.doubt && ctx.grounding!.index.searchable ? { textLayer: { checked: grounder.checked, found: grounder.found } } : {}),
    ...(extraction.institutionName ? { institutionName: extraction.institutionName } : {}),
    ...(extraction.documentDate ? { documentDate: extraction.documentDate } : {}),
  });
}

/**
 * The sections of a draft nothing was read for, and nothing says what it is: an account to choose, or
 * the one the document names or was uploaded to, for you to enter what it shows (docs/INGESTION.md,
 * "Nothing read"). None is set up by it: a new account is yours to choose.
 */
function sectionsToFillIn(drafted: readonly DraftSection[], ctx: DraftContext, asAt: { date: string; source: DateSource }): DraftSection[] {
  const hint = ctx.chosen?.key === 's0' ? ctx.chosen.target : ctx.hintAccountId && ctx.store.account(ctx.hintAccountId) ? { mode: 'existing' as const, accountId: ctx.hintAccountId } : undefined;
  const blank = (key: string, target: DraftSection['target'], from?: DraftSection): DraftSection => ({
    key,
    detected: from?.detected ?? {},
    target,
    matchReason: from && target.mode === 'existing' ? from.matchReason : target.mode === 'existing' ? 'You uploaded it to this account' : 'Nothing was read from it: choose the account, then enter the balance it shows',
    currency: from?.currency ?? (target.mode === 'existing' ? (ctx.store.account(target.accountId)?.currency ?? 'GBP') : 'GBP'),
    recordBalance: true,
    readBalance: null,
    balanceDate: from?.balanceDate ?? asAt.date,
    balanceDateSource: from?.balanceDateSource ?? asAt.source,
    recordHoldings: false,
    transactions: [],
    holdings: [],
    nothingRead: true,
  });
  if (!drafted.length) return [blank('s0', hint ?? { mode: 'skip' })];
  return drafted.map((s) => blank(s.key, s.target.mode === 'existing' || ctx.chosen?.key === s.key ? s.target : { mode: 'skip' }, s));
}

/**
 * Extracted accounts as entries to draft: one that runs across the day one of your accounts carries
 * on from another (`Account.continues`: a product change under one account number) is split there,
 * the rows before for the older account and the rest for the newer, each with the balance it
 * starts or ends with as its running balances give them; one wholly on one side goes to that side's
 * account. `matchOf` is how the account would be matched without the link.
 *
 * What the statement gives as at its end (its closing balance, its rates and limit, what was paid
 * in, the holdings) is the newer account's: the older one closed before that day. The older part
 * keeps only its rows, and ends on its last day (the day before the link) with the balance its
 * running balances reach.
 */
export function splitAtLinks(store: Store, accounts: readonly ExtractedAccount[], matchOf: (acc: ExtractedAccount) => { accountId?: string | undefined; score: number }): { acc: ExtractedAccount; force?: string; reason?: string; note?: string; split?: true }[] {
  // Links are only ever between two accounts on one side (store.ts, checkCompanyAccounts).
  const links = store.allAccounts.flatMap((n) => {
    const older = n.continues ? store.account(n.continues.accountId) : undefined;
    return older && n.continues ? [{ newer: n, older, from: n.continues.from }] : [];
  });
  if (!links.length) return accounts.map((acc) => ({ acc }));
  return accounts.flatMap((acc) => {
    const m = matchOf(acc);
    const link = links.find((l) => (acc.last4 && (l.newer.last4 === acc.last4 || l.older.last4 === acc.last4) && (!acc.institutionName || findInstitution(acc.institutionName)?.id === (l.newer.institutionId ?? l.older.institutionId))) || (m.score >= 50 && (m.accountId === l.newer.id || m.accountId === l.older.id)));
    if (!link) return [{ acc }];
    const before = acc.transactions.filter((t) => t.date < link.from);
    const after = acc.transactions.filter((t) => t.date >= link.from);
    const runsAcross = before.length > 0 && (after.length > 0 || Boolean(acc.periodEnd && acc.periodEnd >= link.from));
    const day = formatDate(link.from);
    if (!runsAcross) {
      const toOlder = before.length > 0 || Boolean(acc.periodEnd && acc.periodEnd < link.from);
      return [
        toOlder
          ? { acc, force: link.older.id, reason: `Dated before ${day}, when ${link.newer.name} took over from ${link.older.name} under the same number` }
          : { acc, force: link.newer.id, reason: `Dated from ${day}, when ${link.newer.name} took over from ${link.older.name} under the same number` },
      ];
    }
    const carried = before.at(-1)?.balanceAfter ?? null;
    const dayBefore = addDays(link.from, -1);
    const { terms: _asAtItsEnd, ...rest } = acc;
    const older: ExtractedAccount = {
      ...rest,
      transactions: before,
      holdings: [],
      ...(acc.periodEnd && acc.periodEnd >= link.from ? { periodEnd: dayBefore } : {}),
      closingBalance: carried,
      balanceDate: carried !== null ? dayBefore : null,
      availableBalance: null,
      creditLimit: null,
      contributionsToDate: null,
      gainLoss: null,
      governmentBonusToDate: null,
      taxYearContributions: null,
      taxYearInterest: null,
      cashBalance: null,
      annualIncome: null,
      interestRate: null,
      statedMoneyIn: null,
      statedMoneyOut: null,
    };
    const newer: ExtractedAccount = { ...acc, transactions: after, ...(acc.periodStart && acc.periodStart < link.from ? { periodStart: link.from } : {}), openingBalance: carried, statedMoneyIn: null, statedMoneyOut: null };
    const note = `Split at ${formatDate(link.from)}, where ${link.newer.name} carries on from ${link.older.name}: ${before.length === 1 ? 'the row' : `the ${before.length} rows`} before ${before.length === 1 ? 'goes' : 'go'} to ${link.older.name}, ${after.length === 1 ? 'the row' : `the ${after.length} rows`} from it to ${link.newer.name}.${carried !== null ? ` The balance carried over: ${formatMoney(carried)}.` : ''}`;
    return [
      { acc: older, force: link.older.id, reason: `The statement’s rows before ${day}: ${link.newer.name} carries on from ${link.older.name} from that day`, note, split: true },
      { acc: newer, force: link.newer.id, reason: `The statement’s rows from ${day}: ${link.newer.name} carries on from ${link.older.name} from that day`, split: true },
    ];
  });
}

const rowAsChanged = (t: ChosenAccount['rows'][number] | undefined) => (t ? { date: t.date, amount: t.amount, description: t.description } : {});

/** A copy of `into` with `keys` as `from` has them, absent where it has none. */
function withFieldsOf<T extends object, K extends keyof T>(into: T, from: T, keys: readonly K[]): T {
  const out = { ...into };
  for (const k of keys) {
    if (from[k] === undefined) delete out[k];
    else out[k] = from[k];
  }
  return out;
}

/** What a section says that follows from its account and not from you. */
const BY_ACCOUNT = ['matchReason', 'suggestedAccountId', 'currency', 'openingBalance', 'readBalance', 'readAsOwed', 'cashLedger', 'holdings', 'holdingsPartial', 'extraCopies'] as const;
const ROW_CATEGORY = ['payee', 'category', 'categorisedBy', 'ruleId', 'counterpartyAccountId'] as const;

type AccountSays = Pick<DraftTransaction, 'status' | 'include' | 'duplicateOf' | 'adds' | 'insideAccount'>;

/**
 * A row with what the account chosen for it says of it. Your ticks (on the row, and on what it adds
 * to the payment it matches) stay while that is the same: a row is ticked again only when it now is,
 * or is no longer, one recorded there or a move inside the account.
 */
export function rowInAccount(row: DraftTransaction, now: AccountSays): DraftTransaction {
  const { duplicateOf, adds, insideAccount, ...rest } = row;
  const sameMatch = row.status === now.status && duplicateOf === now.duplicateOf;
  const yourAdds = now.adds && sameMatch && adds ? { ...now.adds, include: adds.include } : now.adds;
  return {
    ...rest,
    status: now.status,
    include: sameMatch && insideAccount === now.insideAccount ? row.include : now.include,
    ...(now.duplicateOf ? { duplicateOf: now.duplicateOf } : {}),
    ...(yourAdds ? { adds: yourAdds } : {}),
    ...(now.insideAccount ? { insideAccount: now.insideAccount } : {}),
  };
}

/**
 * A section you moved to another account (docs/INGESTION.md, "Review"): as you have it, with what
 * follows from the account as `fresh`, the same section drafted for that account, has it. Which
 * rows are recorded there, what they add, the sign of a balance owed, moves to its Spaces and the
 * categories its rules give follow; a balance (`yourBalance`), a date or a category you set, your
 * ticks where the account says the same of a row, and your links, are kept. So is your word that the
 * balance is in credit, while the balance is the one you said it of.
 */
export function movedTo(section: DraftSection, fresh: DraftSection, yourBalance: boolean): DraftSection {
  const out: DraftSection = withFieldsOf<DraftSection, keyof DraftSection>(section, fresh, BY_ACCOUNT);
  if (out.extraCopies) out.extraCopies = out.extraCopies.map((c) => ({ ...c, remove: section.extraCopies?.find((x) => x.transactionId === c.transactionId && x.keepId === c.keepId)?.remove ?? c.remove }));
  if (!yourBalance) {
    // Unticked by you, it stays so; one there was none of before is recorded as a draft would.
    // One nothing was read for is there for you to enter its balance, whichever account you choose first.
    out.recordBalance = section.nothingRead ? section.recordBalance : fresh.balance !== undefined && (section.balance === undefined ? fresh.recordBalance : section.recordBalance);
    if (fresh.balance === undefined) delete out.balance;
    else out.balance = fresh.balance;
    if (out.balance !== section.balance) delete out.inCredit;
    if (fresh.readAsOwed) out.matchReason = `${fresh.matchReason ?? 'Chosen by you'}. Its balance is money you owe there, so it is negative`;
  }
  // An investment account's running balance is its cash, another's is its balance.
  if (Boolean(section.cashLedger) !== Boolean(fresh.cashLedger)) {
    if (fresh.cash === undefined) delete out.cash;
    else out.cash = fresh.cash;
  }
  const rows = new Map(fresh.transactions.map((t) => [t.key, t]));
  out.transactions = section.transactions.map((t) => {
    const now = rows.get(t.key);
    if (!now) return t;
    const row = rowInAccount(withFieldsOf(t, now, ['balanceAfter']), now);
    if (t.pendingLink || t.transferMatchBy === 'user') return row;
    const linked = withFieldsOf<DraftTransaction, keyof DraftTransaction>(row, now, ['transferMatch']);
    return t.categorisedBy === 'user' ? linked : withFieldsOf<DraftTransaction, keyof DraftTransaction>(linked, now, ROW_CATEGORY);
  });
  return out;
}

/** A student loan's row for a student finance payment: what it was, and who it was paid to. */
export function loanRowDescription(s: Pick<ExtractedSchedule, 'name' | 'direction' | 'paidTo'>, p: Pick<ExtractedSchedule['payments'][number], 'label'>): string {
  const label = paymentLabel(p.label);
  const what = `${s.name}${label ? ` (${label})` : ''}`;
  return `${what}: paid to ${s.direction === 'to-you' ? 'you' : (s.paidTo ?? 'your university or college')}`;
}

/**
 * Student finance's paid instalments as rows on its student loan (docs/INGESTION.md, "Schedules").
 * Each is money the loan lent you or paid for you, so it adds to what you owe. One paid to you is the
 * other leg of the money that reached your bank: the credit of exactly that amount within 7 days,
 * which commit links as a transfer. One paid for you takes the agreement's category (its fees).
 */
function studentLoanRows(store: Store, schedules: readonly ExtractedSchedule[], opts: { categoriser: Categoriser; loanAccountId: string | undefined; taken: Set<string>; keyPrefix: string; others: (list: Transaction[]) => Transaction[] }): DraftTransaction[] {
  const loanId = opts.loanAccountId;
  if (!loanId || !schedules.length) return [];
  const wrapper = new Set(store.accounts.filter((a) => isWrapperAccount(a.type)).map((a) => a.id));
  const loanType: AccountType = store.account(loanId)?.type ?? 'student_loan';
  const items = schedules.flatMap((s) => s.payments.filter((p) => p.status === 'paid').map((p) => ({ s, p, description: loanRowDescription(s, p) })));
  const dups = classifyDuplicates(
    items.map(({ p, description }) => ({ date: p.date, amount: -p.amount, description })),
    opts.others(store.transactions(loanId)),
    3,
  );
  const credits = store.transactions().filter((t) => t.amount > 0 && t.accountId !== loanId && !wrapper.has(t.accountId) && !t.transferGroup && (t.categorisedBy !== 'user' || TRANSFER_CATEGORIES.has(t.category ?? '')));
  return items.map(({ s, p, description }, i) => {
    const toYou = s.direction === 'to-you';
    const payee = toYou ? s.provider : (s.paidTo ?? s.provider);
    const cat = opts.categoriser.categorise({ accountId: loanId, description, amount: -p.amount, date: p.date, payee });
    const dup = dups[i]!;
    let category = cat.category;
    let categorisedBy = cat.categorisedBy;
    let counterpartyAccountId: string | undefined;
    let transferMatch: string | undefined;
    if (toYou && dup.status === 'new') {
      // The credit of exactly that amount within 7 days: one naming student finance first, then the nearest.
      const names = (t: Transaction) => Number(STUDENT_FINANCE.test(`${t.payee ?? ''} ${t.counterpartyName ?? ''} ${t.description}`));
      const credit = credits
        .filter((t) => !opts.taken.has(t.id) && t.currency === 'GBP' && toMinor(t.amount) === toMinor(p.amount) && Math.abs(diffDays(t.date, p.date)) <= AGREEMENT_RECEIPT_DAYS)
        .sort((a, b) => names(b) - names(a) || Math.abs(diffDays(a.date, p.date)) - Math.abs(diffDays(b.date, p.date)))[0];
      const other = credit ? store.account(credit.accountId) : undefined;
      if (credit && other) {
        opts.taken.add(credit.id);
        transferMatch = credit.id;
        counterpartyAccountId = credit.accountId;
        category = transferLegCategory(loanType, other.type, -p.amount);
        categorisedBy = 'transfer';
      }
    }
    return {
      key: `${opts.keyPrefix}-t${i}`,
      include: dup.status === 'new',
      status: dup.status,
      date: p.date,
      amount: -p.amount,
      description,
      payee,
      ...(dup.duplicateOf ? { duplicateOf: dup.duplicateOf } : {}),
      ...(category ? { category } : {}),
      ...(categorisedBy ? { categorisedBy } : {}),
      ...(counterpartyAccountId ? { counterpartyAccountId } : {}),
      ...(transferMatch ? { transferMatch } : {}),
      row: i,
    };
  });
}

/**
 * The jobs a document's items are about: items naming one PAYE reference, or one employer once
 * names are reduced, are one job. Each is matched to a job of yours, else set up as a new one.
 */
function documentJobs(store: Store, items: { ref: string; who: JobIdentity }[], figures: Extraction['figures'] = []): { jobs: DraftJob[]; jobKeyOf: Map<string, string> } {
  const groups: { who: JobIdentity; names: Set<string>; refs: string[] }[] = [];
  for (const it of items) {
    const key = payerKey(it.who.employer);
    const paye = payeReference(it.who.payeReference);
    let g = groups.find((x) => (paye && payeReference(x.who.payeReference) === paye) || (key && x.names.has(key)));
    if (!g) groups.push((g = { who: { employer: it.who.employer }, names: new Set(), refs: [] }));
    g.refs.push(it.ref);
    if (key) g.names.add(key);
    g.who = { employer: g.who.employer || it.who.employer, payeReference: payeReference(g.who.payeReference) ?? paye, payrollNumber: g.who.payrollNumber ?? it.who.payrollNumber };
  }
  const taken = new Set(store.employments.map((e) => e.id));
  const jobKeyOf = new Map<string, string>();
  const jobs = groups.map((g, i): DraftJob => {
    const key = `j${i}`;
    for (const r of g.refs) jobKeyOf.set(r, key);
    const m = matchEmployment(store.employments, g.who) ?? matchByPayment(store, g.refs.flatMap((r) => (r.startsWith('f') ? [figures[Number(r.slice(1))]!] : [])));
    const id = m ? m.employment.id : newEmploymentId(g.who.employer, taken);
    taken.add(id);
    return {
      key,
      employer: g.who.employer,
      ...(g.who.payeReference ? { payeReference: g.who.payeReference } : {}),
      ...(g.who.payrollNumber ? { payrollNumber: g.who.payrollNumber } : {}),
      ...(m ? { matchedBy: m.by } : {}),
      target: m ? { mode: 'existing', employmentId: id } : { mode: 'new', employment: { id, employer: g.who.employer } },
    };
  });
  return { jobs, jobKeyOf };
}

/**
 * A payslip's job by HMRC's record of the payment it is: a stored payment in the same tax year with
 * the same tax, to the penny and not £0, and the same taxable pay (its gross, or its gross less the
 * pension taken before tax). Two jobs' payments that agree to the penny on both are not a coincidence;
 * a payslip that prints a group's name rather than the employer's is still its job's.
 */
function matchByPayment(store: Store, figures: Extraction['figures']): { employment: Employment; by: 'hmrc' } | undefined {
  const sum = (kind: string) => figures.filter((f) => f.kind === kind).reduce((x, f) => x + toMinor(f.amount), 0);
  const tax = sum('tax_deducted');
  const gross = sum('gross_pay');
  if (!tax || !figures.some((f) => f.kind === 'gross_pay')) return undefined;
  const taxable = [gross, gross - sum('pension_contribution_employee')];
  const years = new Set(figures.flatMap((f) => (f.taxYear ? [f.taxYear] : [])));
  const jobs = new Set(
    store.hmrc.flatMap((r) => (r.type === 'payment' && r.employmentId && (!years.size || years.has(r.taxYear)) && toMinor(r.tax) === tax && taxable.includes(toMinor(r.taxablePay)) ? [r.employmentId] : [])),
  );
  const only = jobs.size === 1 ? store.employment([...jobs][0]) : undefined;
  return only ? { employment: only, by: 'hmrc' } : undefined;
}

/** Is this draft safe to commit without looking (for "Commit all ready")? */
export function draftIsClean(draft: Draft): { clean: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (draft.confidence === 'low') reasons.push('low extraction confidence');
  for (const s of draft.sections) {
    if (s.target.mode === 'new') reasons.push('creates a new account');
    if (s.target.mode === 'skip') reasons.push('an account to choose or a section left out');
    if (s.transactions.some((t) => t.status === 'possible_duplicate')) reasons.push('possible duplicates to check');
    if (s.balanceDateSource === 'upload') reasons.push('balance date unknown');
  }
  if (draft.sections.every((s) => isEmptySection(s)) && !draft.figures.length && !draft.hmrc?.length && !draft.payslips?.length && !draft.agreements?.length) reasons.push('nothing extracted');
  if (draft.figures.some((f) => f.include && f.notInText)) reasons.push('a tax figure isn’t in the document’s own text');
  if (draft.jobs?.some((j) => j.target.mode === 'new' && [...draft.figures, ...(draft.hmrc ?? []), ...(draft.payslips ?? [])].some((x) => x.include && x.jobKey === j.key))) reasons.push('sets up a new job');
  // The same words as the section check (shared/review.ts), so it is said once.
  if (hasNumberInDoubt(draft)) reasons.push('the account number isn’t in the document’s own text');
  // Two lines of one document can say the same (two equal gifts), or one was read twice.
  const lines = draft.figures.filter((f) => f.include).map((f) => JSON.stringify([f.kind, f.label, f.amount, f.currency, f.taxYear, f.periodStart, f.periodEnd, f.payer, f.payerReference, f.accountId, f.work]));
  if (new Set(lines).size < lines.length) reasons.push('the same tax figure more than once');
  if (draft.figures.some((f) => f.include && f.replaces)) reasons.push('replaces earned pay recorded from an earlier upload');
  return { clean: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function uploadDay(): string {
  return today();
}
