// Categorisation: decides payee and category for a transaction.
//
// Precedence (first hit wins; a user's manual edit is never overwritten because callers skip
// transactions with categorisedBy = "user"):
//   1. your rules (data/rules.json), by priority
//   2. transfers to/from your own accounts (by account aliases and institution names; never cash
//      from a machine, whichever bank runs it)
//   3. wrapper-account flows (interest and dividends, contributions, tax relief, LISA bonus, fees) on ISA/pension accounts
//   3b. a payment one of your agreements schedules (agreements.json)
//   3c. a payment to a credit card, as the card words it ("Payment", "Direct debit")
//   4a. money in from an investment platform: a withdrawal
//   4. built-in UK merchant list
//   4c/4d. pay: your payroll number, or the name the bank gives a job's pay (not your own company's)
//   5. the bank's own category (Monzo/Starling/Revolut/Amex exports)
//   6. Claude's suggestion (from screenshot/PDF extraction)
//   7. money in on a card from a payee it paid in the 120 days before: a refund, in that purchase's category
//
// Each step reads the row's description first, then what other documents said of the same payment
// (`alsoSaid`): a terse app screenshot is categorised by the statement that showed it in full.

import { ACCOUNT_TYPE_META } from './accounts';
import { agreementPattern, isScheduledPayment, scheduleFit } from './agreements';
import { CategoryIndex, mapBankCategory } from './categories';
import { addDays } from './dates';
import { INSTITUTION_CATALOG, TRANSFER_WORDS } from './institutions';
import { cleanPayee, GENERIC_PAYEES, matchMerchant, normaliseDescription, paymentParts, saysNothing } from './merchants';
import type { Account, AccountType, Agreement, CategorisedBy, Institution, Rule, Transaction } from './schema';

export interface CategoriseInput {
  accountId: string;
  description: string;
  amount: number;
  payee?: string | undefined;
  bankCategory?: string | undefined;
  aiCategory?: string | undefined;
  aiPayee?: string | undefined;
  /** The bank's transaction type, as printed ("Cash withdrawal", "Card payment"). */
  type?: string | undefined;
  /** The day it was paid: an agreement's payments are recognised by when they were due. */
  date?: string | undefined;
  /**
   * What other documents that showed this payment said of it, in their own words (a statement's
   * fuller description, a reference, the other party's name): tried after the description.
   */
  alsoSaid?: readonly string[] | undefined;
}

/**
 * A job's pay as the bank names it (server/analytics/pay.ts, `paidAs`): money in under one of these
 * payees, between half the least and twice the most it has paid, from a year before its first such
 * payment to three months after its last, is salary.
 */
export interface EmployerPay {
  payees: readonly string[];
  least: number;
  most: number;
  first: string;
  last: string;
}

/**
 * The category of the latest purchase on a card from a payee (by `purchaseKey`) in the 120 days up to
 * a date, or "refunds" when that purchase has none of its own; undefined when the card paid it nothing.
 */
export type CardPurchases = (accountId: string, key: string, date: string) => string | undefined;

/** How long after a purchase on a card money back from the same payee is taken for its refund. */
export const CARD_REFUND_DAYS = 120;

/** A name reduced for comparing: "Example Widgets Ltd" and "EXAMPLEWIDGETS" are one. */
export const nameKey = (name: string | undefined) =>
  (name ?? '')
    .toLowerCase()
    .replace(/\b(ltd|limited|plc|llp|uk)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

/** Who a card payment or refund is with, reduced for comparing: the brand when the merchant list knows it, else the cleaned payee. */
export function purchaseKey(description: string): string {
  const m = matchMerchant(description, -1);
  return nameKey(m && !GENERIC_PAYEES.has(m.payee) ? m.payee : cleanPayee(description));
}

/** A payment to a credit card, as the card's own statement words it. */
const CARD_REPAYMENT = /^(?:PAYMENT|PAYMENT RECEIVED|PAYMENT - THANK YOU|PAYMENT THANK YOU|DIRECT DEBIT(?: PAYMENT)?|DD PAYMENT|FASTER PAYMENTS?(?: RECEIVED)?|BANK (?:TRANSFER|PAYMENT)|BACS(?: PAYMENT)?|ONLINE PAYMENT|MOBILE PAYMENT)\b/;

export interface CategoriseResult {
  payee: string;
  category?: string;
  categorisedBy?: CategorisedBy;
  ruleId?: string;
  tags?: string[];
  counterpartyAccountId?: string;
}

/**
 * Cash taken from a machine, by the description or the bank's type for the row. The bank such a row
 * names runs the machine ("Cash withdrawal, Santander, Faro"): it is not one of your accounts.
 */
const CASH_WITHDRAWAL = /\bCASH WITHDRAWAL|\bATM\b|CASH MACHINE|CASHPOINT|\bLINK\b.*\bCASH\b|\bCASH CD\b|\bCSH WDL\b/i;

export function isCashWithdrawal(description: string, type?: string): boolean {
  return CASH_WITHDRAWAL.test(description) || (type !== undefined && CASH_WITHDRAWAL.test(type));
}

/**
 * Cash or a cheque paid in, by the description or the bank's type for the row. Nothing on either
 * says whose money it was (a gift, your own cash back, something sold), so that is yours to say
 * (docs/FORMULAS.md §10, "Cash and cheques paid in"). The caller checks it is money in.
 */
const CASH_DEPOSIT = /\bCASH (?:DEPOSIT|PAID IN|CREDIT)\b|\bPAID IN AT\b|\bCOUNTER CREDIT\b|\bATM DEPOSIT\b|\bDEPOSIT AT (?:ATM|POST OFFICE|BRANCH)\b/i;
/** The bank's type for a row of cash paid in, when that is all it says: "ATM", "Cash", "Cash deposit". */
const CASH_DEPOSIT_TYPE = /^\s*(?:ATM|CASH|CASH DEPOSIT|CASH IN|COUNTER CREDIT)\s*$/i;
/** A cheque, in the description or as the bank's type: "CHEQUE PAID IN AT …", "CHQ DEPOSIT", "Cheque". */
const CHEQUE = /\b(?:CHEQUE|CHQ)S?\b/i;

/** The payees of cash and cheques paid in: no one is named. */
export const CASH_PAID_IN = 'Cash paid in';
export const CHEQUE_PAID_IN = 'Cheque paid in';

export type PaidIn = 'cash' | 'cheque';

/** Cash or a cheque paid in, or neither: a cheque "paid in at" a branch is a cheque. */
export function paidInKind(description: string, type?: string): PaidIn | undefined {
  if (CHEQUE.test(description) || (type !== undefined && CHEQUE.test(type))) return 'cheque';
  if (CASH_DEPOSIT.test(description) || (type !== undefined && (CASH_DEPOSIT.test(type) || CASH_DEPOSIT_TYPE.test(type)))) return 'cash';
  return undefined;
}

/** Accounts whose cash and cheques paid in are yours to say what they were: current and savings accounts, not a card, a loan or an investment. */
export function holdsPaidIn(type: AccountType | undefined): boolean {
  return !type || ACCOUNT_TYPE_META[type].group === 'cash';
}

/** Category for money moving between two of your own accounts, from the other account's type. */
export function transferCategoryFor(otherType: AccountType, thisType?: AccountType): string {
  const other = ACCOUNT_TYPE_META[otherType];
  if (otherType === 'credit_card' || thisType === 'credit_card') return 'credit-card-payment';
  if (other.isa === 'stocks' || other.isa === 'lisa' || other.isa === 'ifisa' || other.pension || otherType === 'gia' || otherType === 'crypto') {
    return 'investment-transfer';
  }
  if (otherType === 'savings' || otherType === 'cash_isa' || otherType === 'premium_bonds') return 'savings-transfer';
  return 'transfer';
}

/** A dividend or fund distribution as providers word it; interactive investor writes "Div 250 VANGUARD FUNDS PLC …". */
export const DIVIDEND_WORDING = /DIVIDEND|DISTRIBUTION|^DIV\b/i;

/** The pattern, its category and direction, and where the row names the investment (group 1), used as the payee. */
type WrapperRule = [pattern: RegExp, category: string, direction?: 'in' | 'out', names?: RegExp];

/**
 * A platform's own reward (Trading 212's "Deposit · Free Shares Promotion", a referral or sign-up
 * bonus): growth, not money you paid in, so it uses no ISA allowance. Its type says "Deposit", so
 * the wording is read first.
 */
const PLATFORM_REWARD = /FREE SHARES?\b|\bPROMOTION\b|\bREFERRAL\b|(WELCOME|SIGN[- ]?UP) BONUS|\bCASHBACK\b/i;

/** What an account paid you, with the words that say which ("Monthly interest", "Fund distribution"). "Fixed" is not one: that is a fund's name. */
const INCOME_NAME = String.raw`(?:(?:CASH|GROSS|NET|CREDIT|DEPOSIT|SAVINGS|TAX[- ]FREE|DAILY|WEEKLY|MONTHLY|QUARTERLY|(?:HALF|BI)[- ]YEARLY|SEMI[- ]ANNUAL|ANNUAL|YEARLY|INTERIM|FINAL|SPECIAL|ACCRUED|ISA|FUND|INCOME|YOUR)\s+)*(?:INTEREST|DIVIDENDS?|DISTRIBUTIONS?)`;
const WHEN = String.raw`(?:\s+(?:(?:FOR|TO)\s+)?(?:\d[\d/.-]*(?:ST|ND|RD|TH)?|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*))*`;

/**
 * Interest or a dividend an account paid, whatever else its row says ("Interest paid on deposit",
 * "Dividend payment in", or just "Monthly interest" typed "Deposit"): growth inside the account, so it
 * uses no allowance. Only words for the payment itself: a fund's name ("Fixed Interest Fund", "Dividend
 * Payment Fund"), or an ISA's ("interest paid monthly"), in what a contribution was for is not one.
 */
const INCOME_PAID = new RegExp(
  [
    /\b(?:INTEREST|DIVIDENDS?|DISTRIBUTIONS?|COUPON)\s+(?:PAID(?!\s+(?:MONTHLY|QUARTERLY|ANNUALLY|YEARLY|AT MATURITY))|RECEIVED|EARNED|CREDITED|ADDED|APPLIED)\b(?!\s+FUND)/.source,
    /(?<!\bFIXED\s+)\b(?:INTEREST|DIVIDENDS?|DISTRIBUTIONS?|COUPON)\s+(?:PAYMENT|DEPOSIT(?:ED)?|FROM)\b(?!\s+FUND)/.source,
    /(?<!\bFIXED\s+)\bINTEREST\s+ON\b|^\s*INCOME\s+(?:PAID|PAYMENT|RECEIVED)\b(?!\s+FUND)/.source,
    String.raw`^\s*${INCOME_NAME}${WHEN}\s*(?:$|:|\s[·|-]\s)`,
  ].join('|'),
  'i',
);

/** You paid it in, by the provider's type for the row: not a bank's general one ("Deposit", "Bank transfer"). */
const PAID_IN_TYPE = /\b(?:CONTRIBUTIONS?|SUBSCRIPTIONS?|DIRECT DEBITS?|LUMP SUM|TOP[- ]?UP|REGULAR (?:SAVING|INVEST)\w*)\b/i;
/** The same, by its description: "Payment to ISA …" too. */
const PAID_IN_WORDS = /\b(?:CONTRIBUTIONS?|SUBSCRIPTIONS?|DIRECT DEBITS?|LUMP SUM|TOP[- ]?UP|REGULAR INVEST\w*)\b|(?<!\b(?:INTEREST|DIVIDENDS?|DISTRIBUTIONS?)\s+)\bPAYMENT (?:IN)?TO (?:(?!FROM )[\w&-]+ ){0,3}(?:L|IF)?ISA\b/i;
/** Except where they say what the interest was paid on ("Interest on your contributions"), or what is in an ISA moved ("ISA transfer in - previous years' subscriptions"). */
const PAID_IN_BEFORE = new RegExp(
  String.raw`^\s*${INCOME_NAME}\s+(?:(?:PAID|PAYMENT|RECEIVED|EARNED|CREDITED|ADDED|APPLIED)\s+)?(?:ON|FROM|FOR|TO)\b|(?<!V)ISA TRANSFER(?:RED)? IN\b|\b(?:PREVIOUS|PRIOR|PAST|EARLIER|CURRENT) (?:TAX )?YEAR(?:S|['’]S|S['’])? (?:SUBSCRIPTION|CONTRIBUTION)`,
  'i',
);

/** Does a row of money in say you paid it in, so that no other word in it (a fund's name, a move) makes it anything else? */
function saysPaidIn(description: string, type: string | undefined): boolean {
  return (type !== undefined && PAID_IN_TYPE.test(type)) || (PAID_IN_WORDS.test(description) && !PAID_IN_BEFORE.test(description));
}

/** What a move of the whole of something says is moving, before its name: not money, nor where it is going. */
const MOVED = String.raw`\bTRANSFER OF (?:(?!(?:FROM|TO|INTO|FUNDS|MONEY) )[\w&-]+ ){0,5}`;
/** After its name: money for it ("Transfer of ISA subscription") is not the thing itself. */
const NOT_MONEY = String.raw`\b(?!\s+(?:SUBSCRIPTION|CONTRIBUTION|PAYMENT|DEPOSIT|TOP[- ]?UP|ALLOWANCE|INSTALMENT))`;
const ISA_MOVED = `${MOVED}(?:L|IF)?ISAS?${NOT_MONEY}`;
/** Taken out to spend, whatever the row calls it. */
const TO_YOUR_BANK = String.raw`(?!.*\b(?:CURRENT|NOMINATED|BANK) ACCOUNT)`;
/**
 * An ISA moving here from another provider, or from here to one, in the words for it ("ISA transfer
 * from Example Bank", "Transfer of ISA to Example Bank"). It uses no allowance, and gives none back.
 */
const ISA_TRANSFER_IN = new RegExp(`(?<!V)ISA TRANSFER|${ISA_MOVED}`, 'i');
const ISA_TRANSFER_OUT = new RegExp(String.raw`(?<!V)ISA TRANSFER(?:RED)? OUT\b${TO_YOUR_BANK}|${ISA_MOVED} TO\b${TO_YOUR_BANK}`, 'i');
const PENSION_TRANSFER_IN = new RegExp(`${MOVED}(?:PENSION|SIPP)${NOT_MONEY}`, 'i');
/** What a provider charges for moving one ("ISA transfer out fee"), but not "no fee". */
const ISA_TRANSFER_FEE = new RegExp(String.raw`^(?=.*(?:(?<!V)ISA TRANSFER|${ISA_MOVED})).*(?<!\b(?:NO|ZERO|WITHOUT|WITHOUT A) )\b(?:FEE|CHARGE)S?\b(?![- ]FREE)`, 'i');

/** Flows inside ISA / pension / investment accounts, recognised from the provider's wording. */
const WRAPPER_RULES: WrapperRule[] = [
  // Trading 212's two rows for a split, whatever the fund is called: units, and no money.
  [/^STOCK SPLIT (?:OPEN|CLOSE)\b/i, 'trade'],
  // A settlement date marks a trade, whatever the fund is called (interactive investor:
  // "12 VANGUARD FTSE GLOB  Del   105.20 S Date 03/02/25").
  [/\bS\s+DATE\s+\d{1,2}\/\d{1,2}\/\d{2,4}\b/i, 'trade', undefined, /^\s*[\d,.]+\s+(.+?)\s+(?:[A-Z]+\s+)?[\d,.]+\s+S\s+DATE\b/i],
  [/GOVERNMENT BONUS|LISA BONUS|\bBONUS\b.*(HMRC|GOV)|HMRC.*BONUS/i, 'government-bonus', 'in'],
  [/TAX RELIEF|BASIC RATE RELIEF|RELIEF AT SOURCE|\bHMRC\b|INCOME TAX RECLAIM/i, 'tax-relief', 'in'],
  // interactive investor marks an employer's regular payment "(E)": "Reg Contribution (E)".
  [/EMPLOYER|CONTRIBUTION \(E\)/i, 'employer-contribution', 'in'],
  [ISA_TRANSFER_IN, 'transfer', 'in'],
  [/TRANSFER IN FROM|TRANSFER FROM .*((?<!V)ISA|PENSION|PLAN)|PENSION TRANSFER|\bTRANSFER IN\b/i, 'transfer', 'in'],
  [PENSION_TRANSFER_IN, 'transfer', 'in'],
  [ISA_TRANSFER_FEE, 'investment-fee', 'out'],
  [ISA_TRANSFER_OUT, 'transfer', 'out'],
  [/CONTRIBUTION|SUBSCRIPTION|DEPOSIT|LUMP SUM|TOP ?UP|DIRECT DEBIT|REGULAR (SAVING|INVEST)|PAYMENT IN|MONEY IN|FASTER PAYMENT|BANK TRANSFER|CARD PAYMENT/i, 'contribution', 'in'],
  [new RegExp(`${DIVIDEND_WORDING.source}|INTEREST|COUPON|INCOME`, 'i'), 'investment-income', 'in', /^DIV\s+[\d,.]+\s+(.+)$/i],
  [/FEE|CHARGE|COMMISSION|STAMP DUTY|PTM LEVY|\bFX\b/i, 'investment-fee', 'out'],
  [/\bBUY\b|\bSELL\b|\bBOUGHT\b|\bSOLD\b|PURCHASE|\bSALE\b|SWITCH|REBALANC|ORDER/i, 'trade'],
  [/WITHDRAW|TRANSFER OUT|PAYMENT OUT|MONEY OUT|DRAWDOWN|TAX[- ]FREE CASH|LUMP SUM PAID/i, 'withdrawal', 'out'],
];

/** Money you paid in whose words are in no rule above ("Payment to ISA"). */
const PAID_IN: WrapperRule = [PAID_IN_WORDS, 'contribution', 'in'];

/** Moves so plain that a description's words for one win over a bank's general type for the row ("Deposit", "Withdrawal"). */
const PLAIN_MOVES: ReadonlySet<RegExp> = new Set([ISA_TRANSFER_IN, PENSION_TRANSFER_IN, ISA_TRANSFER_OUT, ISA_TRANSFER_FEE]);

interface CompiledRule {
  rule: Rule;
  test: (text: string) => boolean;
}

function compileRule(rule: Rule): CompiledRule {
  const { op, value, caseSensitive } = rule.match;
  // Banks pad descriptions with runs of spaces ("EXAMPLE - BARBERS         YORK"): a run is one space,
  // so a rule made from the payee's words matches however the bank spaced them.
  const norm = (s: string) => (caseSensitive ? s : s.toLowerCase()).replace(/\s+/g, ' ');
  const needle = norm(value);
  let test: (text: string) => boolean;
  switch (op) {
    case 'equals':
      test = (t) => norm(t.trim()) === needle.trim();
      break;
    case 'startsWith':
      test = (t) => norm(t).startsWith(needle);
      break;
    case 'endsWith':
      test = (t) => norm(t).trimEnd().endsWith(needle);
      break;
    case 'regex': {
      let re: RegExp | null = null;
      try {
        re = new RegExp(value, caseSensitive ? '' : 'i');
      } catch {
        re = null;
      }
      test = (t) => (re ? re.test(t) : false);
      break;
    }
    default:
      test = (t) => norm(t).includes(needle);
  }
  return { rule, test };
}

/**
 * Who a payment is with when nothing better names them: the source's payee, the reader's, else the
 * description's words. A description that names no one ("Outgoing transaction") takes the words
 * another document gave the same payment ("Example Cafe B - Zettle / Paypal POS").
 */
export function fallbackPayeeOf(input: Pick<CategoriseInput, 'payee' | 'aiPayee' | 'description' | 'alsoSaid'>): string {
  const given = input.payee ?? input.aiPayee;
  if (given !== undefined) return given;
  const named = saysNothing(input.description) ? input.alsoSaid?.find((s) => s.trim() && !saysNothing(s)) : undefined;
  return cleanPayee(named ?? input.description);
}

export function ruleMatches(rule: Rule, input: CategoriseInput, payee?: string): boolean {
  return new Categoriser([rule], new CategoryIndex([]), [], []).matchRule(rule, input, payee);
}

/**
 * Long numbers in a description: runs of 7 or more digits, with a card number printed in fours
 * ("4000 1234 5678 9010") joined up. Nothing else is joined, so a date ("ON 14-03-2026") never
 * becomes one, and a sort code and account ("12-34-56 00012345678") leave the account number whole.
 */
export function longNumbers(description: string): string[] {
  const joined = description.replace(/\b\d{4}(?: \d{4})+\b/g, (m) => m.replace(/ /g, ''));
  return (joined.match(/\d{7,}/g) ?? []).filter((n) => !/^(\d)\1+$/.test(n));
}

/** Where a word begins and ends, in any script: a mark (a vowel sign, say) is part of one, but not the variation selector after a symbol. */
const WORD_START = '(?<![\\p{L}\\p{N}_]\\p{M}*|[^\\P{M}\\uFE00-\\uFE0F])';
const WORD_END = '(?![\\p{L}\\p{N}\\p{M}_])';

/**
 * A name as whole words, for text that `normaliseDescription` has read; null for one with no letter or
 * number, or of fewer than `least` characters once read the same way, however its accents were encoded.
 */
function namePattern(name: string, least: number): RegExp | null {
  const text = normaliseDescription(name);
  return text.normalize('NFC').length >= least && /[\p{L}\p{N}]/u.test(text) ? new RegExp(`${WORD_START}${escapeRegex(text)}${WORD_END}`, 'iu') : null;
}

/** A person's name, or a description that may hold one, as names are compared: no accents, and one kind of apostrophe. */
const plainName = (text: string) => normaliseDescription(text).replace(/[‘’]/g, "'");

/**
 * Money to or from you by name ("TO SAM TAYLOR", "FROM S R TAYLOR", "FROM TAYLOR S", "FROM TAYLOR
 * SR"): from the name in your profile. Only after "to" or "from", so a payer naming you as the payee
 * ("BANK GIRO CREDIT REF ACME, S TAYLOR") is not taken for your own money. Banks print a name without
 * its accents, so it is for a description read by `plainName`.
 */
export function ownNamePattern(name: string | undefined): RegExp | null {
  const parts = plainName(name ?? '').split(' ').filter((p) => /^\p{L}[\p{L}\p{M}'-]+$/u.test(p));
  if (parts.length < 2) return null;
  const [first, ...rest] = parts.map(escapeRegex) as [string, ...string[]];
  const last = rest[rest.length - 1]!;
  const middles = rest.slice(0, -1);
  const initials = parts.slice(0, -1).map((p) => [...p][0]!);
  const variants = [
    `${first}\\s+${middles.map((m) => `(?:${m}\\s+)?`).join('')}${last}`,
    `${initials[0]}\\.?\\s*${initials.slice(1).map((i) => `(?:${i}\\.?\\s*)?`).join('')}${last}`,
    `${last},?\\s+(?:${first}|${initials.join('')}${WORD_END}|${initials[0]}${WORD_END})`,
  ];
  return new RegExp(`${WORD_START}(?:to|from)\\s+(?:(?:mr|mrs|ms|miss|mx|dr)\\.?\\s+)?(?:${variants.join('|')})${WORD_END}`, 'iu');
}

/** How long after closing an account can still be the other side of a row: its last money posting late. */
export const CLOSED_POSTING_DAYS = 7;

const closedFor = (a: Pick<Account, 'status' | 'closedOn'>) => a.status === 'closed' && a.closedOn !== undefined;

/**
 * Of the accounts a row names, those it can be on `date`: an open account, or a closed one from its
 * opening to `CLOSED_POSTING_DAYS` after it closed. Without a date, the open ones (a closed
 * account's rows are old ones).
 */
export function aliveOn<A extends Pick<Account, 'status' | 'openedOn' | 'closedOn'>>(accounts: A[], date: string | undefined): A[] {
  if (!date) return accounts.filter((a) => !closedFor(a));
  return accounts.filter((a) => !closedFor(a) || ((!a.openedOn || a.openedOn <= date) && date <= addDays(a.closedOn!, CLOSED_POSTING_DAYS)));
}

/**
 * Of the accounts a number or an alias names, those it can be on `date` (`aliveOn`); then, of
 * several, those open that very day, when any is: a fixed rate and the easy access it became share
 * one number, and a row is the one's or the other's by when it was.
 */
export function openOnTheDay<A extends Pick<Account, 'status' | 'openedOn' | 'closedOn'>>(accounts: A[], date: string | undefined): A[] {
  const possible = aliveOn(accounts, date);
  if (!date || possible.length < 2) return possible;
  const that = possible.filter((a) => (!a.openedOn || a.openedOn <= date) && (!a.closedOn || date <= a.closedOn));
  return that.length ? that : possible;
}

/**
 * The payee a transfer leg takes once linked to `other`, one of your accounts: the other account's
 * name, when the payee it has names another account of yours (one of two a bank's name fits, or
 * the account it was read as before the link). Undefined to keep the one it has: yours, or one
 * that names no account of yours.
 */
export function linkedPayee(t: Pick<Transaction, 'payee' | 'payeeSetBy'>, other: Pick<Account, 'id' | 'name'>, accounts: readonly Pick<Account, 'id' | 'name'>[]): string | undefined {
  if (t.payeeSetBy === 'user' || !t.payee || t.payee === other.name) return undefined;
  return accounts.some((a) => a.id !== other.id && a.name === t.payee) ? other.name : undefined;
}

export class Categoriser {
  private readonly rules: CompiledRule[];
  private readonly categories: CategoryIndex;
  private readonly accountsById: Map<string, Account>;
  private readonly ownMatchers: { account: Account; aliases: RegExp[]; institution: RegExp[]; ambiguous: boolean; number?: string }[];
  private readonly ownName: RegExp | null;
  private readonly payroll: RegExp | null;
  private readonly agreements: { agreement: Agreement; pattern: RegExp }[];
  private readonly employers: { keys: Set<string>; least: number; most: number; from: string; until: string }[];
  private readonly cardPurchases: CardPurchases | undefined;

  /**
   * `ownerName`: the name in your profile, so money to or from you by name is seen as a transfer.
   * `payrollNumbers`: your payroll numbers at your jobs, so pay that carries one is seen as salary.
   * `agreements`: what you agreed to pay and when, so a payment one schedules takes its category.
   * `employers`: the names the bank gives your jobs' pay, so pay before your payslips is salary.
   * `cardPurchases`: what each card paid whom, so money back from the same payee is its refund.
   */
  constructor(
    rules: Rule[],
    categories: CategoryIndex,
    accounts: Account[],
    institutions: Institution[],
    opts: { ownerName?: string | undefined; payrollNumbers?: readonly string[]; agreements?: readonly Agreement[]; employers?: readonly EmployerPay[]; cardPurchases?: CardPurchases } = {},
  ) {
    this.rules = rules
      .filter((r) => r.enabled)
      .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))
      .map(compileRule);
    this.categories = categories;
    this.ownName = ownNamePattern(opts.ownerName);
    this.payroll = payrollPattern(opts.payrollNumbers);
    this.agreements = (opts.agreements ?? []).map((agreement) => ({ agreement, pattern: agreementPattern(agreement) }));
    this.employers = (opts.employers ?? []).map((e) => ({ keys: new Set(e.payees.map(nameKey).filter((k) => k.length >= 4)), least: e.least / 2, most: e.most * 2, from: addDays(e.first, -366), until: addDays(e.last, 92) }));
    this.cardPurchases = opts.cardPurchases;
    this.accountsById = new Map(accounts.map((a) => [a.id, a]));
    const instById = new Map(institutions.map((i) => [i.id, i]));
    // Closed accounts too: a row dated while one was open can name it (ownAccountsMentioned).
    this.ownMatchers = accounts
      .map((account) => {
        const aliases: RegExp[] = [];
        for (const alias of account.aliases) {
          const re = namePattern(alias, 3);
          if (re) aliases.push(re);
        }
        const institution: RegExp[] = [];
        const inst = account.institutionId ? instById.get(account.institutionId) : undefined;
        const catalog = account.institutionId ? INSTITUTION_CATALOG.find((c) => c.id === account.institutionId) : undefined;
        // Institution names identify transfers only for money-holding institutions; payroll-funded
        // pension providers would mostly produce false positives.
        const kind = inst?.kind ?? catalog?.kind;
        if (kind && kind !== 'pension_provider' && kind !== 'government') {
          if (catalog) institution.push(new RegExp(catalog.match, 'i'));
          else {
            const re = inst ? namePattern(inst.name, 4) : null;
            if (re) institution.push(re);
          }
        }
        // Its number, as another bank prints it: the last digits you gave for it.
        const number = account.last4 && /^\d{4,6}$/.test(account.last4) ? account.last4 : undefined;
        return { account, aliases, institution, ambiguous: Boolean(catalog?.ambiguous), ...(number ? { number } : {}) };
      })
      .filter((m) => m.aliases.length + m.institution.length > 0 || m.number);
  }

  matchRule(rule: Rule, input: CategoriseInput, payee?: string): boolean {
    const m = rule.match;
    if (m.accountIds?.length && !m.accountIds.includes(input.accountId)) return false;
    if (m.direction === 'in' && input.amount < 0) return false;
    if (m.direction === 'out' && input.amount >= 0) return false;
    const abs = Math.abs(input.amount);
    if (m.amountMin !== undefined && abs < m.amountMin) return false;
    if (m.amountMax !== undefined && abs > m.amountMax) return false;
    const compiled = this.rules.find((c) => c.rule.id === rule.id) ?? compileRule(rule);
    const text = m.field === 'payee' ? (payee ?? input.payee ?? cleanPayee(input.description)) : input.description;
    return compiled.test(text);
  }

  /**
   * Own accounts (other than this one) that a description refers to.
   * - An account's number wins: a long number ending in its last digits (a sort code and account,
   *   a card number in a direct debit's reference, "EAV1234567") names that one account.
   * - Otherwise its aliases, and its institution's name. Institution names are only used outside
   *   investment/pension accounts, where platform names also appear in fund names.
   * - A cash withdrawal names none: the bank in it is the machine's (`type`, the bank's type for the
   *   row, can say it is one).
   * - By the row's `date`: a closed account only while it was open (`aliveOn`). Of two accounts
   *   a number or an alias names (a fixed rate and the easy access it became, under one number),
   *   the one open that day (`openOnTheDay`). A bank's name alone is weaker: it never chooses
   *   between your open accounts there, so two stay two ("- Chase" may be only a reference).
   *   Without a date, closed accounts are left out.
   */
  ownAccountsMentioned(accountId: string, description: string, useInstitutions = true, type?: string, date?: string): Account[] {
    if (isCashWithdrawal(description, type)) return [];
    const others = this.ownMatchers.filter((m) => m.account.id !== accountId);
    const numbers = longNumbers(description);
    const byNumber = numbers.length ? others.filter((m) => m.number && numbers.some((n) => n.endsWith(m.number!))) : [];
    if (byNumber.length) return openOnTheDay(byNumber.map((m) => m.account), date);
    const text = normaliseDescription(description);
    const transferish = TRANSFER_WORDS.test(text);
    const byAlias = others.filter((m) => m.aliases.some((re) => re.test(text)));
    // Interest names the bank paying or charging it ("Interest earned on Example Saver"), not
    // another account there: only an alias or number makes it a transfer.
    const interest = /\binterest\b/i.test(type ?? '') || /\bINTEREST\b/i.test(text);
    // When a payment names another party and carries a reference ("... TO ACME LTD REFERENCE ...
    // ExampleBank Ref"), ignore the sending account's own bank name inside the reference unless
    // the party is you: a bank's own reference boilerplate is not another of your accounts there.
    const sendingInst = this.accountsById.get(accountId)?.institutionId;
    const parts = paymentParts(description);
    const nameOnly = parts?.reference && !this.namesOwner(description) ? normaliseDescription(parts.name) : text;
    const byBank = others.filter((m) => !byAlias.includes(m) && useInstitutions && !interest && (!m.ambiguous || transferish) && m.institution.some((re) => re.test(m.account.institutionId && m.account.institutionId === sendingInst ? nameOnly : text)));
    return [...openOnTheDay(byAlias.map((m) => m.account), date), ...aliveOn(byBank.map((m) => m.account), date)];
  }

  /**
   * Your accounts a row's words say its money moved to or from. An ISA moving between providers
   * ("Transfer of ISA from Example Bank") is not money from or to your current account there: the
   * bank's name alone then names only an ISA, a pension or an investment account of yours. The fee
   * for moving one names none: it is the provider's.
   */
  private transferSides(account: Account | undefined, input: CategoriseInput, description: string): Account[] {
    if (account && isWrapperAccount(account.type) && input.amount < 0 && ISA_TRANSFER_FEE.test(description)) return [];
    const byBankToo = !account || !isWrapperAccount(account.type) || account.type === 'cash_isa';
    const sides = this.ownAccountsMentioned(input.accountId, description, byBankToo, input.type, input.date);
    const isaMoves = account?.type === 'cash_isa' && (input.amount >= 0 ? !saysPaidIn(description, input.type) && ISA_TRANSFER_IN.test(description) : ISA_TRANSFER_OUT.test(description));
    if (!isaMoves || !sides.length) return sides;
    const named = new Set(this.ownAccountsMentioned(input.accountId, description, false, input.type, input.date).map((a) => a.id));
    return sides.filter((a) => named.has(a.id) || isWrapperAccount(a.type));
  }

  /** Does the description pay you, or come from you, by name? */
  namesOwner(description: string): boolean {
    return this.ownName?.test(plainName(description)) ?? false;
  }

  categorise(input: CategoriseInput): CategoriseResult {
    const account = this.accountsById.get(input.accountId);
    const fallbackPayee = fallbackPayeeOf(input);
    // The description, then what other documents said of the same payment.
    const texts = [input.description, ...(input.alsoSaid ?? []).filter((s) => s.trim() && s !== input.description)];

    // 1. User rules.
    for (const { rule } of this.rules) {
      if (!texts.some((description) => this.matchRule(rule, { ...input, description }, fallbackPayee))) continue;
      const res: CategoriseResult = {
        payee: rule.set.payee ?? fallbackPayee,
        categorisedBy: 'rule',
        ruleId: rule.id,
      };
      if (rule.set.category) res.category = rule.set.category;
      if (rule.set.tags?.length) res.tags = rule.set.tags;
      // Only an account this categoriser knows: your rows never go to a company's account (the
      // store gives it your accounts alone), nor a company's rows to yours.
      const other = rule.set.counterpartyAccountId ? this.accountsById.get(rule.set.counterpartyAccountId) : undefined;
      if (other) {
        res.counterpartyAccountId = other.id;
        if (!res.category) res.category = transferCategoryFor(other.type, account?.type);
      }
      if (res.category || res.counterpartyAccountId || rule.set.payee) return res;
    }

    const isWrapper = account ? isWrapperAccount(account.type) : false;

    // 1b. Cash or a cheque paid in to a current or savings account: what it was is yours to say on
    // the To categorise page. Nothing here can know, so nothing gives it a category: not the
    // merchant list, the bank's category or the reader's suggestion.
    const paidIn = input.amount > 0 && holdsPaidIn(account?.type) ? texts.map((d) => paidInKind(d, input.type)).find(Boolean) : undefined;
    if (paidIn) return { payee: paidIn === 'cheque' ? CHEQUE_PAID_IN : CASH_PAID_IN };

    // 2. Transfers to your own accounts.
    const mentioned = texts.map((d) => this.transferSides(account, input, d)).find((m) => m.length > 0) ?? [];
    if (mentioned.length > 0) {
      const types = new Set(mentioned.map((a) => (account ? transferLegCategory(account.type, a.type, input.amount) : transferCategoryFor(a.type))));
      const [only] = mentioned;
      const res: CategoriseResult = {
        payee: mentioned.length === 1 && only ? only.name : fallbackPayee,
        category: types.size === 1 ? [...types][0]! : 'transfer',
        categorisedBy: 'transfer',
      };
      if (mentioned.length === 1 && only) res.counterpartyAccountId = only.id;
      return res;
    }

    // 2b. Money to or from you by name, not saying which account: your money moving between your
    // own accounts, not spending or income. Linking it to the other side says which.
    const cash = input.amount < 0 && isCashWithdrawal(input.description, input.type);
    if (!isWrapper && !cash && texts.some((d) => this.namesOwner(d))) {
      return { payee: fallbackPayee, category: account?.type === 'credit_card' ? 'credit-card-payment' : 'transfer', categorisedBy: 'transfer' };
    }

    // 3. Flows inside wrapper accounts: by the provider's type for the row first ("Contribution",
    // "Switch In"), then by its description, which may name a fund ("Fixed Interest Fund") with words
    // of another flow. A bank's general type ("Deposit", "Withdrawal") says only which way the money
    // went, so plain words for interest, a dividend or an ISA moved win over it.
    if (isWrapper) {
      const dir = input.amount >= 0 ? 'in' : 'out';
      const paidIn = dir === 'in' && saysPaidIn(input.description, input.type);
      const flowOf = (text: string) => WRAPPER_RULES.find(([re, , direction]) => (!direction || direction === dir) && !(paidIn && PLAIN_MOVES.has(re)) && re.test(text));
      const typed = input.type ? flowOf(input.type) : undefined;
      const general = !typed || typed[1] === 'contribution' || typed[1] === 'withdrawal';
      if (dir === 'in' && (PLATFORM_REWARD.test(input.description) || (general && !paidIn && INCOME_PAID.test(input.description)))) return { payee: fallbackPayee, category: 'investment-income', categorisedBy: 'builtin' };
      const said = flowOf(input.description);
      const flow = typed && !(general && said && PLAIN_MOVES.has(said[0])) ? typed : (said ?? (paidIn ? PAID_IN : undefined));
      if (flow) {
        const [, category, , names] = flow;
        const investment = input.payee || input.aiPayee ? undefined : names?.exec(input.description)?.[1]?.replace(/\s+/g, ' ').trim();
        return { payee: investment || fallbackPayee, category, categorisedBy: 'builtin' };
      }
    }

    // 3b. A payment one of your agreements schedules: to its counterparty, near a due date, for about
    // what was due. It takes the agreement's category, whatever the merchant list says of the name
    // (a university is paid rent as well as fees). Its payee is worked out as any other's, so it
    // groups with the payments to the same payee before and after the agreement.
    // Money paid to you on an agreement's dates (a student finance instalment) is known by its exact
    // amount, as the bank seldom names the sender: it takes the agreement's counterparty as its payee,
    // and the account that lends it as the other side.
    if (!isWrapper && input.date) {
      const text = `${input.payee ?? ''} ${texts.join(' ')}`;
      const hit = this.agreements.find(({ agreement, pattern }) => this.known(agreement.category) && isScheduledPayment(agreement, pattern, { date: input.date!, amount: input.amount, text, accountId: input.accountId }));
      if (hit?.agreement.direction === 'in') return { payee: hit.agreement.counterparty, category: hit.agreement.category, categorisedBy: 'agreement', ...(hit.agreement.accountId ? { counterpartyAccountId: hit.agreement.accountId } : {}) };
      if (hit) return { payee: fallbackPayee, category: hit.agreement.category, categorisedBy: 'agreement' };
      // The loan's own row for money it lent you on an agreement's dates: the lending, not spending.
      const lent = input.amount < 0 ? this.agreements.find(({ agreement }) => agreement.direction === 'in' && agreement.accountId === input.accountId && this.known(agreement.category) && agreement.payments.some((p) => scheduleFit(agreement, p, input.date!, -input.amount) !== null)) : undefined;
      if (lent) return { payee: lent.agreement.counterparty, category: lent.agreement.category, categorisedBy: 'agreement' };
    }

    // 3c. Money into a credit card that its statement calls a payment: paying the card off.
    if (account?.type === 'credit_card' && input.amount > 0 && this.known('credit-card-payment') && texts.some((d) => CARD_REPAYMENT.test(normaliseDescription(d)))) {
      return { payee: fallbackPayee, category: 'credit-card-payment', categorisedBy: 'builtin' };
    }

    // 4a. Money in from an investment platform (as the list knows it for money paid to one): taken out of your investments.
    if (!isWrapper && input.amount > 0 && this.known('investment-transfer')) {
      for (const d of texts) {
        const platform = matchMerchant(d, -1);
        if (platform?.category === 'investment-transfer') return { payee: platform.payee, category: 'investment-transfer', categorisedBy: 'builtin' };
      }
    }

    // 4. Built-in merchants. A brand the list knows wins; a general word it matches ("COUNCIL",
    // "TICKET") does not overrule the category Claude gave the row reading the whole document.
    for (const d of texts) {
      const merchant = matchMerchant(d, input.amount);
      if (merchant && (!isWrapper || this.categories.kindOf(merchant.category) !== 'expense')) {
        const generic = GENERIC_PAYEES.has(merchant.payee);
        // A general word ("PHARMACY") names no one: the payee is the row's own, or, when its
        // description names no one, another document's ("Example Hill Pharmacy").
        const payee = generic ? fallbackPayee : merchant.payee;
        if (generic && input.aiCategory && input.aiCategory !== merchant.category && this.known(input.aiCategory)) return { payee, category: input.aiCategory, categorisedBy: 'ai' };
        return { payee, category: merchant.category, categorisedBy: 'builtin' };
      }
    }
    // 4b. Cash that only the bank's type calls cash (an app lists it under the machine's bank).
    if (cash && !isWrapper && this.known('cash-withdrawal')) return { payee: fallbackPayee, category: 'cash-withdrawal', categorisedBy: 'builtin' };
    // 4c. Money in that carries one of your payroll numbers: pay. An employer's name alone is not
    // enough, since a company you own also pays you dividends and transfers under its name.
    if (input.amount > 0 && !isWrapper && this.payroll && texts.some((d) => this.payroll!.test(d)) && this.known('salary')) return { payee: fallbackPayee, category: 'salary', categorisedBy: 'builtin' };
    // 4d. Money in under the name the bank gives a job's pay, of about that pay, while the job
    // lasted: pay (not a job at a company you hold shares in: the caller leaves those out).
    if (input.amount > 0 && !isWrapper && this.employers.length && this.known('salary')) {
      const keys = new Set([fallbackPayee, ...texts.map((d) => cleanPayee(d))].map(nameKey));
      const date = input.date;
      if (this.employers.some((e) => [...keys].some((k) => e.keys.has(k)) && input.amount >= e.least && input.amount <= e.most && (!date || (date >= e.from && date <= e.until)))) {
        return { payee: fallbackPayee, category: 'salary', categorisedBy: 'builtin' };
      }
    }

    // 5. Bank-provided category.
    const bank = mapBankCategory(input.bankCategory);
    if (bank && this.known(bank)) return { payee: fallbackPayee, category: bank, categorisedBy: 'bank' };

    // 6. Claude's suggestion.
    if (input.aiCategory && this.known(input.aiCategory)) {
      return { payee: fallbackPayee, category: input.aiCategory, categorisedBy: 'ai' };
    }

    // 7. Money back onto a card from a payee the card paid in the 120 days before: that purchase's
    // refund, in its category, so the two net off.
    if (account?.type === 'credit_card' && input.amount > 0 && input.date && this.cardPurchases) {
      for (const d of texts) {
        const category = this.cardPurchases(input.accountId, purchaseKey(d), input.date);
        const kind = this.categories.kindOf(category);
        if (category && this.known(category) && (kind === 'expense' || category === 'refunds')) return { payee: fallbackPayee, category, categorisedBy: 'builtin' };
        if (category && this.known('refunds')) return { payee: fallbackPayee, category: 'refunds', categorisedBy: 'builtin' };
      }
    }

    return { payee: fallbackPayee };
  }

  private known(id: string): boolean {
    return this.categories.list.length === 0 || this.categories.byId.has(id);
  }
}

/** ISA, LISA, pension and investment accounts: their flows are contributions, relief, fees, trades. */
export function isWrapperAccount(type: AccountType): boolean {
  const meta = ACCOUNT_TYPE_META[type];
  return Boolean(meta.pension || meta.isa || type === 'gia' || type === 'crypto');
}

/** Accounts whose incoming money counts toward an annual allowance (ISAs, LISA, pensions). */
export function isAllowanceWrapper(type: AccountType): boolean {
  const meta = ACCOUNT_TYPE_META[type];
  return Boolean(meta.isa || meta.pension);
}

/**
 * Category for one leg of a transfer between two of your own accounts. Money arriving in an ISA or
 * pension from outside the wrapper is a contribution (it uses allowance); leaving is a withdrawal;
 * wrapper-to-wrapper moves (ISA transfers, pension transfers) are plain transfers.
 */
export function transferLegCategory(thisType: AccountType, otherType: AccountType, amount: number): string {
  const thisWrapper = isWrapperAccount(thisType);
  const otherWrapper = isWrapperAccount(otherType);
  if (thisWrapper && otherWrapper) return 'transfer';
  if (thisWrapper) return amount >= 0 ? 'contribution' : 'withdrawal';
  return transferCategoryFor(otherType, thisType);
}

/**
 * Is it one person's payroll or works number, as far as can be told: 5 to 20 letters and digits. A
 * shorter one is too likely by chance, and is more often a payroll's group code ("Payroll Ref.: Q1")
 * shared by everyone on it.
 */
export const isPayrollNumber = (n: string): boolean => /^[A-Za-z0-9]{5,20}$/.test(n);

/**
 * A bank reference carrying one of your payroll numbers (`isPayrollNumber`), not inside a longer
 * number. Null with none.
 */
export function payrollPattern(numbers: readonly string[] | undefined): RegExp | null {
  const usable = [...new Set((numbers ?? []).filter(isPayrollNumber))];
  return usable.length ? new RegExp(`(?:^|[^0-9])(?:${usable.map(escapeRegex).join('|')})(?:[^0-9]|$)`, 'i') : null;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
