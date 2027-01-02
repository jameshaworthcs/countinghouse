// Checks shown while reviewing an import, before anything is saved: does what was read add up, and
// does it look like what such a document says? Pure, so the server's "ready to commit" follows the
// same rules as the review page (docs/FORMULAS.md §13).

import { ACCOUNT_TYPE_META } from './accounts';
import { diffDays, formatDate } from './dates';
import { formatMoney, fromMinor, toMinor } from './money';
import { reconcile } from './reconcile';
import type { AccountType, DraftSection } from './schema';

export interface ReviewCheck {
  id: string;
  /** ok: passed. warn: look at it before committing. info: worth knowing. */
  status: 'ok' | 'warn' | 'info';
  title: string;
  detail?: string;
  /** Keys of the draft rows the check is about. */
  rows?: string[];
}

export interface CheckContext {
  /** The type of the account the rows go into, or were detected as. */
  accountType?: AccountType | undefined;
  /** The latest date a row can have: the day the document was uploaded. */
  latest: string;
  /** An export's period is its first and last rows, so checking rows against it proves nothing. */
  periodFromRows?: boolean;
  /** When the account the rows go into opened and closed, when known: rows outside them are not its. */
  openedOn?: string | undefined;
  closedOn?: string | undefined;
}

/**
 * Descriptions of a payment to a card, which is money in on the card's own statement: the usual
 * wordings, or just "Payment" (a card's own export).
 */
const PAYMENT_TO_CARD = /\b(payment received|thank you|direct debit (payment|received)|payment - thank|card payment received|dd payment)\b|^\s*payment\s*$/i;

export type CardSigns<T> = { verdict: 'ok' } | { verdict: 'mostly-in' } | { verdict: 'payments-out'; rows: T[] };

/**
 * A credit card's settled rows: purchases are money out (negative), payments to the card money in.
 * With fewer than 3 rows, only a payment to the card can tell (null without one). Also picks the
 * signs of a CSV layout that names no bank, for a card (docs/INGESTION.md).
 */
export function cardSigns<T extends { amount: number; description: string }>(settled: readonly T[]): CardSigns<T> | null {
  const payments = settled.filter((t) => PAYMENT_TO_CARD.test(t.description));
  const paymentsOut = payments.filter((t) => t.amount < 0);
  if (settled.length < 3) {
    // Too few rows to count, but a payment to the card still shows which way round they are.
    if (paymentsOut.length) return { verdict: 'payments-out', rows: paymentsOut };
    return payments.length ? { verdict: 'ok' } : null;
  }
  const positive = settled.filter((t) => t.amount > 0).length;
  if (positive > settled.length - positive) return { verdict: 'mostly-in' };
  return paymentsOut.length ? { verdict: 'payments-out', rows: paymentsOut } : { verdict: 'ok' };
}

const rowsWord = (n: number) => (n === 1 ? '1 row' : `${n} rows`);

/**
 * A row the document shows as cancelled or declined (struck through, "Cancelled"): money that never
 * moved. The reader says so in `uncertain`; drafting leaves it out, like a pending row.
 */
export const isCancelled = (t: { uncertain?: string | null | undefined }) => Boolean(t.uncertain && /\b(cancell?ed|declined)\b/i.test(t.uncertain));

/** How far after its posting day a payment may be printed as made, and still be read as printed. */
export const MADE_AFTER_POSTED_DAYS = 7;

/**
 * A row the reader was unsure of only because the document prints the day it was made after the
 * day it was posted ("transaction date (Mar 9) is later than process date (Mar 7) as printed"): a
 * card statement does this when a merchant dates a charge ahead. Both dates are recorded as printed,
 * the posting day is the row's date, and the made-on day is a detail, so nothing is in doubt. Only
 * when the row itself shows it (made on, a few days after posted) and the reader's words say nothing
 * else: any mention of something hidden, unclear or another field leaves it for you to check.
 */
export function isMadeAfterPosted(t: { date: string; uncertain?: string | null | undefined; detail?: { transactionDate?: string | undefined } | undefined }): boolean {
  const made = t.detail?.transactionDate;
  if (!t.uncertain || !made || made <= t.date || diffDays(t.date, made) > MADE_AFTER_POSTED_DAYS) return false;
  const words = t.uncertain.trim();
  if (/[;]|\b(amount|sign|hidden|cut|unclear|illegible|partly|partially|blurr\w*|guess\w*|not shown|missing|cropped|faint|description|payee|year)\b/i.test(words)) return false;
  return /^(the\s+)?transaction date\b[^.]*\b(later|after)\b[^.]*\b(process(ing|ed)?|post(ing|ed)?)(\s+date)?\b[^.]*\.?$/i.test(words);
}

/**
 * Income a fund keeps (an accumulation distribution, the equalisation on accumulation units): a
 * platform lists it among the account's transactions, but it buys more of the fund rather than
 * reaching the cash, so the fund's value holds it already. Drafting leaves it out, like a pending
 * row; recorded, it would count as cash the account never had.
 */
export const isReinvested = (t: { description: string; type?: string | null | undefined; detail?: { type?: string | undefined } | undefined }) =>
  [t.description, t.type ?? t.detail?.type ?? ''].some((s) => /\baccumulation distribution\b|\bequali[sz]ation acc(?:umulation)?\b/i.test(s));

export function sectionChecks(section: DraftSection, ctx: CheckContext): ReviewCheck[] {
  const out: ReviewCheck[] = [];
  const rows = section.transactions;
  if (section.numberNotPrinted) {
    out.push({
      id: 'account-number',
      status: 'warn',
      title: 'The account number isn’t in the document’s own text',
      detail: `A number was read as ending ${section.numberNotPrinted}. It may be misread, or be in a picture or written in by hand, so it was not used to choose the account. Check the account against the document.`,
    });
  }
  if (section.notInText?.length) {
    out.push({
      id: 'not-in-text',
      status: 'warn',
      title: `${section.notInText.length === 1 ? 'A figure isn’t' : `${section.notInText.length} figures aren’t`} in the document’s own text`,
      detail: `The document’s text does not print ${section.notInText.join(', ')}. ${section.notInText.length === 1 ? 'It' : 'Each'} may be misread, or be in a picture: check against the document.`,
    });
  }
  // Rows from before the account opened or after it closed: another account's (one it carries on
  // from, under the same number), or a misread date.
  const early = rows.filter((t) => t.include && ctx.openedOn !== undefined && t.date < ctx.openedOn);
  const late = rows.filter((t) => t.include && ctx.closedOn !== undefined && t.date > ctx.closedOn);
  if (early.length || late.length) {
    const n = early.length + late.length;
    out.push({
      id: 'open-dates',
      status: 'warn',
      title: 'Rows outside the account’s open dates',
      detail: `${n === 1 ? 'A row is' : `${n} rows are`} dated ${[early.length ? `before it opened (${formatDate(ctx.openedOn!)})` : '', late.length ? `after it closed (${formatDate(ctx.closedOn!)})` : ''].filter(Boolean).join(' or ')}: another account’s rows, such as one it carries on from under the same number, or a misread date. Choose the right account, or link the two on the account’s page so the statement is split between them.`,
      rows: [...early, ...late].map((t) => t.key),
    });
  }
  // Statements and exports total their settled rows; pending ones are shown separately. Income a
  // fund keeps never reaches the cash a running balance follows.
  const settled = rows.filter((t) => !t.pending && !isReinvested(t));

  // Opening balance + rows = closing balance, and running balances follow the amounts. On an
  // investment account's activity list they are the cash, so the closing cash is what they reach.
  const closing = section.cashLedger ? section.cash : section.balance;
  const r = reconcile({ openingBalance: section.openingBalance, closingBalance: closing, transactions: settled });
  if (section.cashLedger) {
    out.push({
      id: 'cash-ledger',
      status: 'info',
      title: 'The balances here are the account’s cash',
      detail: `On an investment account’s activity list the running balance is the uninvested cash${section.cash !== undefined ? ` (${formatMoney(section.cash)} at the end)` : ''}, not what the account is worth. The rows are recorded; the account’s value comes from a screen or statement that shows its total.`,
    });
  }
  if (r.status !== 'unknown') {
    out.push({
      id: 'reconcile',
      status: r.status === 'ok' ? 'ok' : 'warn',
      title: r.status === 'ok' ? (section.cashLedger ? 'The cash balances add up' : 'Balances add up') : section.cashLedger ? 'The cash balances don’t add up' : 'Balances don’t add up',
      detail: `${r.checks.join(' ')}${r.status === 'mismatch' ? ' Look for a missing row or a wrong sign against the original.' : ''}`,
      ...(r.runningBreaks.length ? { rows: r.runningBreaks.map((i) => settled[i]!.key) } : {}),
    });
  }

  // The totals printed on the statement ("money in", "money out").
  if (section.statedTotals) {
    const inMinor = settled.reduce((s, t) => s + Math.max(0, toMinor(t.amount)), 0);
    const outMinor = settled.reduce((s, t) => s + Math.max(0, -toMinor(t.amount)), 0);
    const parts: { label: string; read: number; stated: number }[] = [];
    if (section.statedTotals.moneyIn !== undefined) parts.push({ label: 'Money in', read: inMinor, stated: toMinor(section.statedTotals.moneyIn) });
    if (section.statedTotals.moneyOut !== undefined) parts.push({ label: 'Money out', read: outMinor, stated: toMinor(Math.abs(section.statedTotals.moneyOut)) });
    const wrong = parts.filter((p) => p.read !== p.stated);
    if (parts.length) {
      out.push({
        id: 'totals',
        status: wrong.length ? 'warn' : 'ok',
        title: wrong.length ? 'The rows don’t match the statement’s totals' : 'The rows match the statement’s totals',
        detail: parts.map((p) => `${p.label}: ${formatMoney(fromMinor(p.read))} read${p.read === p.stated ? '' : `, ${formatMoney(fromMinor(p.stated))} on the statement`}.`).join(' '),
      });
    }
  }

  // Holdings, with any uninvested cash, add up to the value shown. Rounding in what is displayed
  // is allowed for: £1 or 0.1% of the value, whichever is more.
  if (section.holdings.length && section.balance !== undefined && section.holdings.every((h) => !h.currency || h.currency === section.currency)) {
    const held = section.holdings.reduce((s, h) => s + toMinor(h.value), 0) + toMinor(section.cash ?? 0);
    const value = toMinor(section.balance);
    const tolerance = Math.max(100, Math.round(Math.abs(value) * 0.001));
    out.push(
      Math.abs(value - held) <= tolerance
        ? { id: 'holdings', status: 'ok', title: 'The holdings add up to the value' }
        : held < value && section.holdingsPartial
          ? {
              id: 'holdings',
              status: 'info',
              title: 'Part of the holdings list',
              detail: `The holdings${section.cash !== undefined ? ' and cash' : ''} shown come to ${formatMoney(fromMinor(held))} of the ${formatMoney(section.balance)} value: the screen lists only some of them. They join the other holdings recorded for this account on the same day, so screenshots of the rest of the list complete it.`,
            }
          : {
              id: 'holdings',
              status: 'warn',
              title: 'The holdings don’t add up to the value',
              detail: `The holdings${section.cash !== undefined ? ' and cash' : ''} come to ${formatMoney(fromMinor(held))}; the value shown is ${formatMoney(section.balance)}. ${held > value ? 'That is more than the account is worth, so a value is probably misread.' : 'A holding may be missing or misread, or the screen may list only some of them.'}`,
            },
    );
  } else if (section.holdings.length && section.holdingsPartial) {
    out.push({
      id: 'holdings',
      status: 'info',
      title: section.holdings.length === 1 ? 'One holding, without the account’s total' : 'Holdings, without the account’s total',
      detail: 'This screen does not show what the whole account is worth. The holdings join the others recorded for this account on the same day; the value comes from a screen that shows the total.',
    });
  }

  // Rows dated outside the period the statement says it covers: usually a misread year.
  if (section.periodStart && section.periodEnd && rows.length && !ctx.periodFromRows) {
    const outside = rows.filter((t) => t.date < section.periodStart! || t.date > section.periodEnd!);
    out.push(
      outside.length
        ? { id: 'period', status: 'warn', title: `${rowsWord(outside.length)} dated outside the statement period`, detail: `The statement covers ${formatDate(section.periodStart)} to ${formatDate(section.periodEnd)}. Check the dates, especially the year.`, rows: outside.map((t) => t.key) }
        : { id: 'period', status: 'ok', title: 'Every row is within the statement period' },
    );
  }

  // A balance is what the account held after every row the document shows it with: a settled row
  // dated later means a misread date, or a screenshot dated wrongly. (A statement's rows past its
  // period are the period check's.)
  if (section.balance !== undefined && section.recordBalance && section.balanceDate && !section.periodEnd) {
    const later = settled.filter((t) => t.date > section.balanceDate!);
    if (later.length) {
      out.push({ id: 'balance-date', status: 'warn', title: `${rowsWord(later.length)} dated after the balance`, detail: `The balance is dated ${formatDate(section.balanceDate)}, but ${later.length === 1 ? 'this row is' : 'these rows are'} later. A settled row cannot come after the screen or document showing the balance: check the dates against the original.`, rows: later.map((t) => t.key) });
    }
  }

  // You chose the account, and its rows or opening balance are another's.
  if (section.otherAccount && !(section.target.mode === 'existing' && section.target.accountId === section.otherAccount.accountId)) {
    out.push({ id: 'other-account', status: 'warn', title: 'This looks like another of your accounts', detail: `${section.otherAccount.why}. Check which account the document is of before saving it.` });
  }

  // A debt's balance is money owed, so negative: a positive one says the lender owes you.
  if (ctx.accountType && ACCOUNT_TYPE_META[ctx.accountType].liability && section.recordBalance && section.balance !== undefined && section.balance > 0) {
    out.push(
      section.inCredit
        ? { id: 'in-credit', status: 'info', title: 'In credit, as you said', detail: `${formatMoney(section.balance, { currency: section.currency })} is recorded as money the lender owes you.` }
        : { id: 'in-credit', status: 'warn', title: 'The balance says the lender owes you money', detail: `Money you owe is negative, and this is ${formatMoney(section.balance, { currency: section.currency })}. If you owe it, put a minus in front of it; if the account really is in credit, say so beside the balance.` },
    );
  }

  const future = rows.filter((t) => t.date > ctx.latest);
  if (future.length) {
    out.push({ id: 'future', status: 'warn', title: `${rowsWord(future.length)} dated after the upload day`, detail: 'A row cannot be later than the day the document was uploaded. Check the dates, especially the year.', rows: future.map((t) => t.key) });
  }

  // Credit cards: purchases are money out (negative), payments to the card money in.
  const signs = ctx.accountType === 'credit_card' ? cardSigns(settled) : null;
  if (signs?.verdict === 'mostly-in') {
    out.push({ id: 'card-signs', status: 'warn', title: 'Most rows are money in, which is unusual for a card', detail: 'On a credit card, purchases should be negative and payments to the card positive. The signs may be the wrong way round: check against the statement.' });
  } else if (signs?.verdict === 'payments-out') {
    out.push({ id: 'card-signs', status: 'warn', title: `${rowsWord(signs.rows.length)} look like payments to the card but are money out`, detail: 'A payment to the card reduces what you owe, so it should be positive.', rows: signs.rows.map((t) => t.key) });
  } else if (signs) {
    out.push({ id: 'card-signs', status: 'ok', title: 'Signs look right for a credit card' });
  }

  // The same row twice: genuine (two identical coffees) or read twice where screenshots overlap.
  const seen = new Map<string, string[]>();
  for (const t of rows) {
    const k = `${t.date}|${toMinor(t.amount)}|${t.description.trim().toLowerCase()}`;
    (seen.get(k) ?? seen.set(k, []).get(k)!).push(t.key);
  }
  const repeated = [...seen.values()].filter((keys) => keys.length > 1).flat();
  if (repeated.length) {
    out.push({ id: 'repeated', status: 'info', title: `${rowsWord(repeated.length)} appear more than once`, detail: 'They may be genuine, or one row read twice where the parts of a long screenshot overlap. Check each against the original.', rows: repeated });
  }

  const madeAfter = rows.filter((t) => isMadeAfterPosted(t));
  if (madeAfter.length) {
    out.push({ id: 'made-after-posted', status: 'info', title: `${rowsWord(madeAfter.length)} printed as made after the day ${madeAfter.length === 1 ? 'it was' : 'they were'} posted`, detail: `${madeAfter.map((t) => `${formatDate(t.date)} ${t.description}: made ${formatDate(t.detail!.transactionDate!)}`).join('; ')}. Recorded as printed: the row is dated the day it was posted, with the day it was made as a detail.`, rows: madeAfter.map((t) => t.key) });
  }
  const unsure = rows.filter((t) => t.uncertain && !isCancelled(t) && !(isReinvested(t) && !t.include) && !isMadeAfterPosted(t));
  if (unsure.length) {
    out.push({ id: 'uncertain', status: 'warn', title: `${rowsWord(unsure.length)} the reader was unsure of`, detail: unsure.map((t) => `${formatDate(t.date)} ${t.description}: ${t.uncertain}`).join('; '), rows: unsure.map((t) => t.key) });
  }
  const reinvested = rows.filter((t) => isReinvested(t));
  if (reinvested.length) {
    out.push({ id: 'reinvested', status: 'info', title: `${rowsWord(reinvested.length)} reinvested inside a fund: left out`, detail: `${reinvested.map((t) => `${formatDate(t.date)} ${t.description}`).join('; ')}. On accumulation units the income buys more of the fund, so the fund's value holds it already and the cash never sees it. Tick one only if it was paid out as cash.`, rows: reinvested.map((t) => t.key) });
  }
  const cancelled = rows.filter((t) => isCancelled(t));
  if (cancelled.length) {
    out.push({ id: 'cancelled', status: 'info', title: `${rowsWord(cancelled.length)} cancelled: left out`, detail: `${cancelled.map((t) => `${formatDate(t.date)} ${t.description}`).join('; ')}. Shown as cancelled, so no money moved; tick one only if it was charged after all.`, rows: cancelled.map((t) => t.key) });
  }

  const pending = rows.filter((t) => t.pending);
  if (pending.length) {
    out.push({ id: 'pending', status: 'info', title: `${rowsWord(pending.length)} still pending`, detail: 'Pending rows are left out unless you tick them: the settled row arrives with a later statement or export, sometimes with a different amount.', rows: pending.map((t) => t.key) });
  }
  return out;
}
