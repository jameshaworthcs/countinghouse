// A month's figures (docs/FORMULAS.md §18): money in, borrowing, spending by kind, where the net went,
// the estate at both ends with what each value rests on, how well the month is categorised, and each
// line against the complete months before it. One function behind the API, the Overview's month card
// and the month in review's digest, so Claude reads exactly what you see.
//
// Everything is worked out from what is known of the month itself: regular payments as they stood at
// its end, agreement payments as paid by then. Nothing after the month counts but the agreements'
// payments due in the 60 days after it, which their documents gave.

import { movesDirectorLoan } from '../../shared/company';
import { ACCOUNT_TYPE_META, balanceModeOf, WRAPPER_GROUP_LABELS, WRAPPER_GROUPS, type WrapperGroup } from '../../shared/accounts';
import type { MonthAccountValue, MonthCategory, MonthCompared, MonthLine, MonthPayment, MonthRegularChange, MonthRunway, MonthSummary, MonthWhereItem, MonthWhereItWent, MonthWorthSplit } from '../../shared/api';
import { CategoryIndex } from '../../shared/categories';
import { isCashWithdrawal, nameKey } from '../../shared/categorise';
import { addDays, addMonths, diffDays, endOfMonth, eachMonth, type ISODate } from '../../shared/dates';
import { cleanPayee } from '../../shared/merchants';
import { fromMinor, toMinor } from '../../shared/money';
import { applyShareMinor, isJoint, shareOf } from '../../shared/ownership';
import type { WithNotCounted } from '../../shared/not-counted';
import { tidyName } from '../../shared/people';
import type { Account, Transaction } from '../../shared/schema';
import type { Store } from '../store';
import { agreementsView } from './agreements';
import type { BalanceEngine } from './balances';
import { categoryLines, classifyFlow, flows, scanFlows, type FlowTx } from './cashflow';
import type { Coverage } from './coverage';
import { estateOn, missingRatesOn } from './estate';
import { hasRate, myRowGbp, myRowParts, myRowPounds, rowGbp, unconverted, withNotCounted } from './fx';
import { DECIDED, GUESSED, paidInto, personParties } from './queue';
import { detectRecurring } from './recurring';

/** The month's rules, named (docs/FORMULAS.md §18). */
export const MONTH_RULES = {
  /** A one-off is a single payment of at least this much… */
  oneOffMinimum: 250,
  /** …to a payee paid fewer times than this in the 365 days before it. */
  oneOffPriorPayments: 3,
  /** Months a month is compared with: the complete ones among these before it. */
  historyMonths: 12,
  /** A value at market resting on a valuation older than this at the month's end is not the month's. */
  valuationDays: 31,
  /** Agreement payments due this many days after the month are what's coming. */
  comingDays: 60,
  /** New payees and regular changes listed, the largest first. */
  listed: 10,
  /** Categories listed on their own, the largest first. */
  topCategories: 12,
} as const;

const MONEY_IN_LINES = [
  ['pay', 'Pay'],
  ['other-income', 'Other income'],
  ['gifts', 'Gifts received'],
  ['uncategorised-in', 'Uncategorised money in'],
  ['borrowed', 'Borrowed'],
] as const;
const SPENDING_LINES = [
  ['scheduled', 'Scheduled'],
  ['regular', 'Regular'],
  ['one-offs', 'One-offs'],
  ['everyday', 'Everyday'],
  ['money-back', 'Refunds and money paid back'],
] as const;
type MoneyInLine = (typeof MONEY_IN_LINES)[number][0];
type SpendingLine = (typeof SPENDING_LINES)[number][0];

const PAY = new Set(['salary', 'bonus']);
/** Rows on a loan that cost you rather than lend you money. */
const LOAN_CHARGES = new Set(['interest-charges', 'bank-fees']);
/** Where money moved, as a sentence names it ("moved to savings £300, to the Lifetime ISA £333"). */
const MOVED_TO: Record<string, string> = { company: 'your company', savings: 'savings', isa: 'ISAs', lisa: 'the Lifetime ISA', pensions: 'pensions', investments: 'investments', cards: 'credit cards', loans: 'loans', unknown: 'accounts the app doesn’t know' };

/** What a value at market rests on (balances.ts). */
type Basis = NonNullable<ReturnType<BalanceEngine['balanceOn']>>['basis'];

/** Money into your accounts from outside that is neither income nor your own: an employer's pension payment, tax relief, a LISA bonus. */
const FROM_OUTSIDE = new Set(['employer-contribution', 'tax-relief', 'government-bonus']);

/**
 * How many months the cash you could reach at once would cover at your typical spending (FORMULAS.md
 * §18, "Cash cover"), to one decimal place; none without a typical month.
 */
export function runwayOf(accessible: number, typical: number | undefined): MonthRunway {
  return { accessibleCash: accessible, typicalSpending: typical ?? null, months: typical !== undefined && typical > 0 ? Math.round((accessible / typical) * 10) / 10 : null };
}

/** Where money moved to another account of yours lands, by that account's type (undefined: another current account). */
function movedGroup(a: Account | undefined): string | undefined {
  if (!a) return 'unknown';
  if (a.type === 'credit_card') return 'cards';
  const meta = ACCOUNT_TYPE_META[a.type];
  if (meta.liability) return 'loans';
  if (a.type === 'current') return undefined;
  if (a.type === 'savings' || a.type === 'premium_bonds') return 'savings';
  if (meta.group === 'isa' || meta.group === 'lisa' || meta.group === 'pensions' || meta.group === 'investments') return meta.group;
  return 'savings';
}

/** A month's line amounts, in pence, for comparing months. */
interface MonthLines {
  month: string;
  complete: boolean;
  moneyIn: Record<MoneyInLine, number>;
  income: number;
  spending: Record<SpendingLine, number>;
  spendingTotal: number;
  net: number;
  /** Spending by category, and by category group, refunds into a category netted off; offsets (money back) apart. */
  byCategory: Map<string, { minor: number; count: number }>;
  byGroup: Map<string, { minor: number; count: number }>;
}

/** Where money moved to another account lands, for "where it went" (§18). */
type Place = 'cash' | 'cards' | 'invested' | 'loans' | 'other';
function placeOf(a: Account | undefined): Place | undefined {
  if (!a) return undefined;
  if (a.type === 'credit_card') return 'cards';
  const meta = ACCOUNT_TYPE_META[a.type];
  if (meta.liability) return 'loans';
  if (meta.group === 'cash') return 'cash';
  if (meta.group === 'isa' || meta.group === 'lisa' || meta.group === 'pensions' || meta.group === 'investments') return 'invested';
  return 'other';
}

const WHERE_LABELS: Record<MonthWhereItem['id'] | 'unknownBack' | 'companyBack', string> = {
  cash: 'Kept in current accounts and savings',
  cards: 'Paid off credit cards',
  invested: 'Put into ISAs, pensions and investments',
  loans: 'Paid off loans',
  company: 'Paid for or lent to your company',
  companyBack: 'Paid back by your company',
  unknown: 'Sent to accounts the app doesn’t know',
  unknownBack: 'Came back from accounts the app doesn’t know',
  unexplained: 'Not placed (moving between accounts at the month’s end, or rows the app can’t place)',
};

/** What working out any month needs, built once. */
export class MonthContext {
  readonly cats: CategoryIndex;
  private readonly accounts: Map<string, Account>;
  private readonly loans: Set<string>;
  private readonly scheduled = new Set<string>();
  private readonly payeeDates = new Map<string, ISODate[]>();
  private readonly parties: ReturnType<typeof personParties>;
  /** The people you saved, by id: a payment with one of them goes by the name you gave. */
  private readonly people: Map<string, string>;
  /** Cash and cheques paid in, by transaction id. */
  private readonly cash: ReturnType<typeof paidInto>;
  private readonly linesCache = new Map<string, MonthLines>();

  constructor(
    readonly store: Store,
    readonly engine: BalanceEngine,
    readonly coverage: Coverage,
  ) {
    this.cats = new CategoryIndex(store.categories);
    this.accounts = new Map(store.accounts.map((a) => [a.id, a]));
    this.loans = new Set(store.accounts.filter((a) => ACCOUNT_TYPE_META[a.type].liability && a.type !== 'credit_card').map((a) => a.id));
    // Payments an agreement schedules: paired with one of its payments, or filed by it.
    for (const v of agreementsView(store)) for (const p of v.payments) if (p.paid) this.scheduled.add(p.paid.transactionId);
    for (const t of store.transactions()) {
      if (t.categorisedBy === 'agreement') this.scheduled.add(t.id);
      if (t.amount < 0 && !t.transferGroup) {
        const key = payeeKey(t);
        if (key) (this.payeeDates.get(key) ?? this.payeeDates.set(key, []).get(key)!).push(t.date);
      }
    }
    for (const list of this.payeeDates.values()) list.sort();
    this.parties = personParties(store);
    this.people = new Map(store.people.map((p) => [p.id, p.name]));
    this.cash = paidInto(store);
  }

  /** Every account has data for the month (≥ 90% of its days, §3). */
  isComplete(month: string): boolean {
    const from = `${month}-01`;
    return this.coverage.joint(from, endOfMonth(from)).completeMonths.includes(month);
  }

  /** How many payments to a payee in the 365 days before a day. */
  private priorPayments(key: string, date: ISODate): number {
    const list = this.payeeDates.get(key);
    if (!list) return 0;
    const from = addDays(date, -365);
    let n = 0;
    for (const d of list) if (d >= from && d < date) n++;
    return n;
  }

  /** The bucket a spending payment goes in (§18). */
  private spendingLine(t: Transaction, regular: Set<string>): Exclude<SpendingLine, 'money-back'> {
    if (this.scheduled.has(t.id)) return 'scheduled';
    if (regular.has(t.id)) return 'regular';
    const key = payeeKey(t);
    if (-myRowPounds(this.store, t) >= MONTH_RULES.oneOffMinimum && key && this.priorPayments(key, t.date) < MONTH_RULES.oneOffPriorPayments) return 'one-offs';
    return 'everyday';
  }

  private moneyInLine(f: FlowTx): Exclude<MoneyInLine, 'borrowed'> {
    const c = f.t.category;
    if (!c) return 'uncategorised-in';
    if (PAY.has(c)) return 'pay';
    if (c === 'gifts-received') return 'gifts';
    return 'other-income';
  }

  /**
   * What a loan lent you or paid for you in [from, to], cards excepted, each payment once: the rows on
   * a loan that took its balance further into debt (not its interest or fees), and money in from a
   * loan whose own row isn't recorded yet (no transfer link to one).
   */
  borrowedIn(from: ISODate, to: ISODate): Transaction[] {
    const out: Transaction[] = [];
    for (const t of this.store.transactions()) {
      if (t.date < from || t.date > to) continue;
      if (this.loans.has(t.accountId)) {
        if (t.amount < 0 && !LOAN_CHARGES.has(t.category ?? '')) out.push(t);
      } else if (t.amount > 0 && !t.transferGroup && t.counterpartyAccountId && this.loans.has(t.counterpartyAccountId)) out.push(t);
    }
    return out;
  }

  /** Your share of what a loan lent, in pence: of the loan, whichever account's row says so. */
  private borrowed(t: Transaction): number {
    return this.loans.has(t.accountId) ? myRowGbp(this.store, t) : applyShareMinor(rowGbp(this.store, t), this.accounts.get(t.counterpartyAccountId!));
  }

  /** A month's lines in pence, with the regular payments as they stood at its end. */
  lines(month: string): MonthLines {
    const hit = this.linesCache.get(month);
    if (hit) return hit;
    const from = `${month}-01`;
    const to = endOfMonth(from);
    const regular = new Set(detectRecurring(this.store, to).flatMap((r) => r.transactionIds));
    const moneyIn = Object.fromEntries(MONEY_IN_LINES.map(([id]) => [id, 0])) as Record<MoneyInLine, number>;
    const spending = Object.fromEntries(SPENDING_LINES.map(([id]) => [id, 0])) as Record<SpendingLine, number>;
    const byCategory = new Map<string, { minor: number; count: number }>();
    const byGroup = new Map<string, { minor: number; count: number }>();
    const bump = (m: Map<string, { minor: number; count: number }>, k: string, minor: number) => {
      const e = m.get(k) ?? m.set(k, { minor: 0, count: 0 }).get(k)!;
      e.minor += minor;
      e.count++;
    };
    for (const f of flows(this.store, from, to)) {
      if (f.cls === 'income') moneyIn[this.moneyInLine(f)] += f.minor;
      else if (f.minor < 0) spending['money-back'] += f.minor;
      else spending[this.spendingLine(f.t, regular)] += f.minor;
      // By category: what was spent in each, its refunds netted off; money paid back stays apart.
      if (f.cls === 'spending' && this.cats.kindOf(f.t.category) !== 'income') {
        const cat = f.t.category ?? 'uncategorised';
        bump(byCategory, cat, f.minor);
        bump(byGroup, f.t.category ? (this.cats.groupOf(f.t.category)?.id ?? f.t.category) : 'uncategorised', f.minor);
      }
    }
    moneyIn.borrowed = this.borrowedIn(from, to).reduce((s, t) => s + Math.abs(this.borrowed(t)), 0);
    const income = moneyIn.pay + moneyIn['other-income'] + moneyIn.gifts + moneyIn['uncategorised-in'];
    const spendingTotal = Object.values(spending).reduce((s, v) => s + v, 0);
    const out: MonthLines = { month, complete: this.isComplete(month), moneyIn, income, spending, spendingTotal, net: income - spendingTotal, byCategory, byGroup };
    this.linesCache.set(month, out);
    return out;
  }

  /** A month's figure against the complete months among the 12 before, and the same month a year before. */
  compared(month: string, pick: (l: MonthLines) => number): MonthCompared | undefined {
    const before = eachMonth(`${addMonths(`${month}-01`, -MONTH_RULES.historyMonths).slice(0, 7)}-01`, addDays(`${month}-01`, -1))
      .slice(-MONTH_RULES.historyMonths)
      .map((m) => this.lines(m))
      .filter((l) => l.complete);
    if (!before.length) return undefined;
    const values = before.map(pick).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[mid]! : Math.round((values[mid - 1]! + values[mid]!) / 2);
    const lastYear = before.find((l) => l.month === addMonths(`${month}-01`, -12).slice(0, 7));
    return { median: fromMinor(median), low: fromMinor(values[0]!), high: fromMinor(values[values.length - 1]!), months: values.length, ...(lastYear ? { lastYear: fromMinor(pick(lastYear)) } : {}) };
  }

  summary(month: string): MonthSummary & WithNotCounted {
    const { store, cats } = this;
    const from = `${month}-01`;
    const to = endOfMonth(from);
    const joint = this.coverage.joint(from, to);
    const lines = this.lines(month);
    const recurring = detectRecurring(store, to);
    const regular = new Set(recurring.flatMap((r) => r.transactionIds));
    const { flows: monthFlows, left } = scanFlows(store, from, to);

    // Money in and spending, line by line, by category group.
    const byLine = new Map<string, { minor: number; count: Set<string>; groups: Map<string, number> }>();
    const add = (line: string, f: FlowTx) => {
      const e = byLine.get(line) ?? byLine.set(line, { minor: 0, count: new Set(), groups: new Map() }).get(line)!;
      e.minor += f.minor;
      e.count.add(f.t.id);
      const group = f.t.category ? (cats.kindOf(f.t.category) === 'income' && f.cls === 'spending' ? f.t.category : (cats.groupOf(f.t.category)?.id ?? f.t.category)) : 'uncategorised';
      e.groups.set(group, (e.groups.get(group) ?? 0) + f.minor);
    };
    const scheduled: MonthPayment[] = [];
    const oneOffs: MonthPayment[] = [];
    for (const f of monthFlows) {
      if (f.cls === 'income') add(this.moneyInLine(f), f);
      else if (f.minor < 0) add('money-back', f);
      else {
        const line = this.spendingLine(f.t, regular);
        add(line, f);
        if (line === 'scheduled' && !scheduled.some((p) => p.id === f.t.id)) scheduled.push(payment(store, f.t));
        if (line === 'one-offs' && !oneOffs.some((p) => p.id === f.t.id)) oneOffs.push(payment(store, f.t));
      }
    }
    const borrowedRows = this.borrowedIn(from, to);
    const groupName = (id: string) => (id === 'uncategorised' ? 'Uncategorised' : cats.name(id));
    const line = (id: string, label: string, pick: (l: MonthLines) => number): MonthLine => {
      const e = byLine.get(id);
      const compared = this.compared(month, pick);
      return {
        id,
        label,
        amount: fromMinor(pick(lines)),
        count: id === 'borrowed' ? borrowedRows.length : (e?.count.size ?? 0),
        groups: e ? [...e.groups.entries()].map(([g, minor]) => ({ id: g, name: groupName(g), amount: fromMinor(minor) })).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)) : [],
        ...(compared ? { compared } : {}),
      };
    };
    const inLines = MONEY_IN_LINES.map(([id, label]) => line(id, label, (l) => l.moneyIn[id]));
    const spendLines = SPENDING_LINES.map(([id, label]) => line(id, label, (l) => l.spending[id]));

    // Where the net went: money moved between your current accounts and the others.
    const groupOfTransfer = new Map<string, Transaction[]>();
    for (const t of store.transactions()) if (t.transferGroup && t.date >= addDays(from, -7) && t.date <= addDays(to, 7)) (groupOfTransfer.get(t.transferGroup) ?? groupOfTransfer.set(t.transferGroup, []).get(t.transferGroup)!).push(t);
    const moved = new Map<string, number>();
    for (const t of store.transactions()) {
      const account = this.accounts.get(t.accountId);
      if (account?.type !== 'current' || t.date < from || t.date > to) continue;
      // Paid for your company or lent to it (or repaid by it): money moved to the company, whatever its category.
      if (movesDirectorLoan(t, store)) {
        moved.set('company', (moved.get('company') ?? 0) - myRowGbp(store, t));
        continue;
      }
      const kind = cats.kindOf(t.category);
      if (!t.transferGroup && kind !== 'transfer' && kind !== 'investment') continue;
      // A loan's money in is borrowing, not money moved.
      if (t.counterpartyAccountId && this.loans.has(t.counterpartyAccountId) && t.amount > 0) continue;
      const other = t.counterpartyAccountId ?? groupOfTransfer.get(t.transferGroup ?? '')?.find((x) => x.id !== t.id)?.accountId;
      const where = movedGroup(other ? this.accounts.get(other) : undefined);
      if (!where) continue;
      moved.set(where, (moved.get(where) ?? 0) - myRowGbp(store, t));
    }

    // What you were worth at each end, and what each value rests on.
    const startDay = addDays(from, -1);
    const start = estateOn(store, this.engine, startDay);
    const end = estateOn(store, this.engine, to);
    const accounts: MonthAccountValue[] = store.accounts
      .filter((a) => a.includeInNetWorth && (!a.closedOn || a.closedOn >= startDay) && (!a.openedOn || a.openedOn <= to))
      .map((a) => {
        const s = this.engine.balanceOn(a.id, startDay);
        const e = this.engine.balanceOn(a.id, to);
        const meta = ACCOUNT_TYPE_META[a.type];
        const market = balanceModeOf(a) === 'market';
        // Not the month's: resting on a valuation after it or long before it, or shared out between two
        // by days. A value worked out from the holdings' prices on the day is the month's, estimated.
        const old = market && e?.basis && !e.basis.prices && (e.basis.after || e.basis.to !== undefined || diffDays(e.basis.date, to) > MONTH_RULES.valuationDays);
        return {
          accountId: a.id,
          name: a.name,
          group: meta.group,
          start: s?.gbp ?? null,
          end: e?.gbp ?? null,
          ...(e?.basis ? { basis: e.basis } : {}),
          estimated: e?.estimated ?? false,
          ...(old ? { oldValuation: true } : {}),
        };
      })
      .filter((a) => a.start !== null || a.end !== null);

    // How well the month is categorised.
    const sumMinor = (list: FlowTx[]) => list.reduce((s, f) => s + f.minor, 0);
    const spendFlows = monthFlows.filter((f) => f.cls === 'spending');
    const inFlows = monthFlows.filter((f) => f.cls === 'income');
    const uncatSpend = sumMinor(spendFlows.filter((f) => !f.t.category));
    const uncatIn = sumMinor(inFlows.filter((f) => !f.t.category));
    // Guessed: categorised from the bank's category or the reader's suggestion, and not a person's
    // or cash or a cheque paid in, which are counted as still to confirm.
    const guessed = (f: FlowTx) => Boolean(f.t.category) && GUESSED.has(f.t.categorisedBy) && !this.parties.has(f.t.id) && !this.cash.has(f.t.id);
    const guessedSpend = sumMinor(spendFlows.filter(guessed));
    const guessedIn = sumMinor(inFlows.filter(guessed));
    const people = { count: 0, in: 0, out: 0 };
    const cash = { count: 0, minor: 0 };
    for (const t of store.transactions()) {
      if (t.date < from || t.date > to || DECIDED.has(t.categorisedBy)) continue;
      if (this.cash.has(t.id)) {
        cash.count++;
        cash.minor += myRowGbp(store, t);
      } else if (this.parties.has(t.id)) {
        people.count++;
        if (t.amount > 0) people.in += myRowGbp(store, t);
        else people.out -= myRowGbp(store, t);
      }
    }
    const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null);

    // Payees new this month, and regular payments that started, stopped or changed price.
    const newPayees = new Map<string, { payee: string; minor: number; count: number }>();
    for (const f of spendFlows) {
      if (f.minor <= 0 || this.parties.has(f.t.id)) continue;
      const key = payeeKey(f.t);
      if (!key || this.priorPayments(key, from) > 0) continue;
      const e = newPayees.get(key) ?? newPayees.set(key, { payee: f.t.payee ?? cleanPayee(f.t.description), minor: 0, count: 0 }).get(key)!;
      e.minor += f.minor;
      e.count++;
    }
    const change = (r: (typeof recurring)[number], date: string, extra: Partial<MonthRegularChange> = {}): MonthRegularChange => ({ payee: r.payee, cadence: r.cadence, amount: r.typicalAmount, date, ...extra });
    const inMonth = (d: string | undefined) => d !== undefined && d >= from && d <= to;
    const started = recurring.filter((r) => inMonth(r.firstDate)).map((r) => change(r, r.firstDate));
    const stopped = recurring.filter((r) => !r.active && inMonth(r.nextDate)).map((r) => change(r, r.nextDate));
    const priceChanged = recurring.filter((r) => inMonth(r.priceChange?.date)).map((r) => change(r, r.priceChange!.date, { amount: r.priceChange!.to, from: r.priceChange!.from }));

    // What the agreements have due in the 60 days after the month.
    const until = addDays(to, MONTH_RULES.comingDays);
    const coming = agreementsView(store, to)
      .flatMap((v) =>
        v.payments
          .filter((p) => p.due > to && p.due <= until && p.status !== 'cancelled')
          .map((p) => ({ date: p.due, amount: p.amount, direction: v.agreement.direction === 'in' ? ('in' as const) : ('out' as const), agreementId: v.agreement.id, name: v.agreement.name, ...(p.label ? { label: p.label } : {}) })),
      )
      .sort((a, b) => a.date.localeCompare(b.date));

    // With no rate for a balance at either end, money moved into it would look like a loss: no change is given.
    const missingRates = [...new Set([startDay, to].flatMap((d) => missingRatesOn(store, this.engine, d)))].sort();
    const worthChange = missingRates.length ? null : fromMinor(toMinor(end.total) - toMinor(start.total));
    const split = this.worthSplit(from, to, lines.net, worthChange, accounts);
    const spendingCompared = this.compared(month, (l) => l.spendingTotal);
    const runway: MonthRunway = runwayOf(end.access.get('now') ?? 0, spendingCompared?.median);
    const netCompared = this.compared(month, (l) => l.net);
    const groups = WRAPPER_GROUPS.map((g: WrapperGroup) => ({ id: g, label: WRAPPER_GROUP_LABELS[g], start: start.wrapper.get(g) ?? 0, end: end.wrapper.get(g) ?? 0 })).filter((g) => g.start !== 0 || g.end !== 0);
    return {
      month,
      from,
      to,
      complete: lines.complete,
      limitedBy: joint.limiting,
      moneyIn: { income: fromMinor(lines.income), borrowed: fromMinor(lines.moneyIn.borrowed), total: fromMinor(lines.income + lines.moneyIn.borrowed), lines: inLines },
      borrowed: borrowedRows.map((t) => payment(store, t)).sort((a, b) => a.date.localeCompare(b.date)),
      spending: {
        total: fromMinor(lines.spendingTotal),
        lines: spendLines,
        scheduled: scheduled.sort((a, b) => a.date.localeCompare(b.date)),
        oneOffs: oneOffs.sort((a, b) => a.amount - b.amount),
        ...(spendingCompared ? { compared: spendingCompared } : {}),
      },
      net: { amount: fromMinor(lines.net), ...(netCompared ? { compared: netCompared } : {}) },
      moved: [...moved.entries()].filter(([, v]) => v !== 0).map(([id, minor]) => ({ id, label: MOVED_TO[id] ?? id, amount: fromMinor(minor) })).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
      worth: { start: start.total, end: end.total, change: worthChange, estimated: start.estimated || end.estimated, ...(missingRates.length ? { missingRates } : {}), groups, accounts, split },
      runway,
      quality: {
        uncategorisedSpending: fromMinor(uncatSpend),
        uncategorisedSpendingShare: share(uncatSpend, lines.spendingTotal),
        uncategorisedIn: fromMinor(uncatIn),
        uncategorisedInShare: share(uncatIn, lines.income),
        peopleToConfirm: { count: people.count, in: fromMinor(people.in), out: fromMinor(people.out) },
        cashToConfirm: { count: cash.count, amount: fromMinor(cash.minor) },
        guessedSpending: fromMinor(guessedSpend),
        guessedSpendingShare: share(guessedSpend, lines.spendingTotal),
        guessedIn: fromMinor(guessedIn),
        guessedInShare: share(guessedIn, lines.income),
      },
      payees: {
        new: [...newPayees.values()].sort((a, b) => b.minor - a.minor).slice(0, MONTH_RULES.listed).map((e) => ({ payee: e.payee, amount: fromMinor(e.minor), count: e.count })),
        started: started.slice(0, MONTH_RULES.listed),
        stopped: stopped.slice(0, MONTH_RULES.listed),
        priceChanged: priceChanged.slice(0, MONTH_RULES.listed),
      },
      coming,
      whereItWent: this.whereItWent(month),
      categories: this.categories(month),
      ...withNotCounted(unconverted(store, left)),
    };
  }

  /** Who a payment with a person is with, when it is one: the name you saved them by, else the bank's name tidied. */
  personOf(txId: string): string | undefined {
    const party = this.parties.get(txId);
    if (!party) return undefined;
    return (party.personId ? this.people.get(party.personId) : undefined) ?? tidyName(party.name);
  }

  /**
   * The month's change in worth, split four ways (FORMULAS.md §18, "Worth split"): left over
   * (income less spending), money from outside (employer contributions, tax relief, government
   * bonuses), market movement on values at market that are the month's, and the rest. The rest is
   * whatever the first three do not explain, so the four add up to the change to the penny.
   */
  private worthSplit(from: ISODate, to: ISODate, netMinor: number, change: number | null, accounts: MonthAccountValue[]): MonthWorthSplit {
    const startDay = addDays(from, -1);
    const inMonth = (d: string) => d >= from && d <= to;
    // The month's market only when both ends rest on a valuation of their own: at the end, one inside
    // the month; at the start, one at most `valuationDays` before it; neither worked back from a later
    // one nor shared out between two. A value from the holdings' prices on the day counts.
    const fresh = (b: Basis | undefined, end: boolean) => {
      if (!b) return false;
      if (b.prices) return true;
      if (b.after || b.to !== undefined) return false;
      return end ? inMonth(b.date) : diffDays(b.date, startDay) <= MONTH_RULES.valuationDays;
    };
    const byCounterparty = new Map<string, Transaction[]>();
    for (const t of this.store.transactions()) if (t.counterpartyAccountId && t.counterpartyAccountId !== t.accountId) (byCounterparty.get(t.counterpartyAccountId) ?? byCounterparty.set(t.counterpartyAccountId, []).get(t.counterpartyAccountId)!).push(t);
    let outside = 0;
    let market = 0;
    let estimated = false;
    const counted: string[] = [];
    for (const v of accounts) {
      const a = this.accounts.get(v.accountId);
      if (!a) continue;
      if (!hasRate(this.store, a.currency)) continue;
      // Each at the rate for its own day, as the values at either end are at theirs; your share once added up.
      const gbp = (row: { amount: number; date: ISODate }) => rowGbp(this.store, { ...row, accountId: a.id });
      if (balanceModeOf(a) !== 'market') {
        const whole = this.store.transactions(a.id).reduce((x, t) => (inMonth(t.date) && t.category && FROM_OUTSIDE.has(t.category) ? x + gbp(t) : x), 0);
        outside += applyShareMinor(whole, a);
        continue;
      }
      const rows = this.store.transactions(a.id);
      const byId = new Map(rows.map((t) => [t.id, t]));
      const all = this.engine.flowsOf(a.id);
      let own = 0;
      let fromOutside = 0;
      for (const f of all) {
        if (!inMonth(f.date)) continue;
        const c = byId.get(f.id)?.category;
        if (c && FROM_OUTSIDE.has(c)) fromOutside += gbp(f);
        else own += gbp(f);
      }
      // Money from outside counts whatever the value rests on.
      outside += applyShareMinor(fromOutside, a);
      const s = this.engine.balanceOn(a.id, startDay);
      const e = this.engine.balanceOn(a.id, to);
      if (v.start === null || v.end === null || !s?.basis || !e?.basis || !fresh(s.basis, false) || !fresh(e.basis, true)) continue;
      // What your other accounts sent it, by their rows naming it: a transfer, not income or spending,
      // with no row of its own for it (linked, or the same amount within 10 days), between the two
      // valuations (the engine moves a value on by its own rows, never by these).
      const groups = new Set(rows.flatMap((t) => (t.transferGroup ? [t.transferGroup] : [])));
      const unlinked = all.filter((f) => !byId.get(f.id)?.transferGroup);
      for (const t of byCounterparty.get(a.id) ?? []) {
        if (t.date <= s.basis.date || t.date > e.basis.date) continue;
        if (t.transferGroup && groups.has(t.transferGroup)) continue;
        const source = this.accounts.get(t.accountId);
        if (classifyFlow(t, this.cats, source, this.store) !== 'excluded') continue;
        if (unlinked.some((f) => toMinor(f.amount) === -toMinor(t.amount) && Math.abs(diffDays(f.date, t.date)) <= 10)) continue;
        // All of it arrived, whoever's account it left.
        own -= rowGbp(this.store, t);
      }
      market += toMinor(v.end) - toMinor(v.start) - applyShareMinor(own, a) - applyShareMinor(fromOutside, a);
      if (s.estimated || e.estimated || s.basis.prices || e.basis.prices) estimated = true;
      counted.push(a.id);
    }
    const otherOwners = this.withOtherOwners(from.slice(0, 7));
    return {
      saved: fromMinor(netMinor),
      fromOutside: fromMinor(outside),
      market: fromMinor(market),
      other: change === null ? null : fromMinor(toMinor(change) - netMinor - outside - market),
      ...(otherOwners ? { otherOwners: fromMinor(-otherOwners) } : {}),
      marketEstimated: estimated,
      marketAccounts: counted,
    };
  }

  /**
   * What of a part of a row on your cash accounts or cards, moved to or from another account of yours, was the
   * other owner's of a joint one, in pence, signed as the row is: you own different shares of the two, so what
   * left yours is not what reached yours. A move between two cash accounts or cards has a row on each, so it
   * is counted once, on the one you own more of.
   */
  private theirs(line: Transaction, mine: number, account: Account | undefined, other: Account): number {
    if (shareOf(account) === shareOf(other)) return 0;
    const place = placeOf(other);
    if ((place === 'cash' || place === 'cards') && shareOf(account) < shareOf(other)) return 0;
    return mine - applyShareMinor(rowGbp(this.store, line), other);
  }

  /** What moving money between your accounts left with the other owners of joint ones in the month, net, in pence (FORMULAS.md §18, "Worth split"). */
  private withOtherOwners(month: string): number {
    if (![...this.accounts.values()].some(isJoint)) return 0;
    const unknown = this.whereItWent(month).items.find((i) => i.id === 'unknown');
    return (unknown?.parts ?? []).filter((p) => p.id.startsWith('joint:')).reduce((x, p) => x + toMinor(p.amount), 0);
  }

  /**
   * Where the month's money went (§18, "Where it went"): left over plus borrowed comes to the change
   * in your current accounts, savings and cards, plus what moved into investments, onto loans and to
   * accounts the app doesn't know. Worked out from the rows on your cash accounts and cards: each
   * part of one that is not income or spending moved money somewhere. What no row places is shown,
   * so the items always add up.
   */
  whereItWent(month: string): MonthWhereItWent {
    const { store, cats } = this;
    const from = `${month}-01`;
    const to = endOfMonth(from);
    const lines = this.lines(month);
    const byAccount = { cash: new Map<string, number>(), cards: new Map<string, number>(), invested: new Map<string, number>() };
    const unknown = new Map<string, { name: string; minor: number; count: number }>();
    const company = new Map<string, { name: string; minor: number; count: number }>();
    let toLoans = 0;
    const pairs = new Map<string, Transaction[]>();
    for (const t of store.transactions()) if (t.transferGroup && t.date >= addDays(from, -10) && t.date <= addDays(to, 10)) (pairs.get(t.transferGroup) ?? pairs.set(t.transferGroup, []).get(t.transferGroup)!).push(t);
    const add = (m: Map<string, number>, k: string, minor: number) => m.set(k, (m.get(k) ?? 0) + minor);
    for (const t of store.transactions()) {
      if (t.date < from || t.date > to) continue;
      const account = this.accounts.get(t.accountId);
      const place = placeOf(account);
      if (place !== 'cash' && place !== 'cards') continue;
      add(byAccount[place], t.accountId, myRowGbp(store, t));
      // Paid for your company or lent to it, or repaid by it: money with the company (never split).
      if (movesDirectorLoan(t, store)) {
        const id = t.company!.id;
        const e = company.get(id) ?? company.set(id, { name: store.company(id)?.name ?? id, minor: 0, count: 0 }).get(id)!;
        e.minor -= myRowGbp(store, t);
        e.count++;
        continue;
      }
      const parts = categoryLines(t, store);
      const inPounds = myRowParts(store, t, parts) ?? [];
      for (const [i, line] of parts.entries()) {
        if (classifyFlow(line, cats, account, store) !== 'excluded') continue;
        const otherId = t.counterpartyAccountId ?? pairs.get(t.transferGroup ?? '')?.find((x) => x.id !== t.id)?.accountId;
        const other = otherId ? placeOf(this.accounts.get(otherId)) : undefined;
        const minor = inPounds[i] ?? 0;
        // What reached the other account, or came from it, is your share of that one: with a joint account on
        // one side, the difference is its other owner's.
        const otherAccount = other ? this.accounts.get(otherId!)! : undefined;
        const theirs = otherAccount ? this.theirs(line, minor, account, otherAccount) : 0;
        if (theirs) {
          const joint = isJoint(otherAccount) ? otherAccount! : account!;
          const e = unknown.get(`joint:${joint.id}`) ?? unknown.set(`joint:${joint.id}`, { name: `The other owner’s share of ${joint.name}`, minor: 0, count: 0 }).get(`joint:${joint.id}`)!;
          e.minor -= theirs;
          e.count++;
        }
        if (other === 'cash' || other === 'cards') continue;
        if (other === 'invested') add(byAccount.invested, otherId!, -(minor - theirs));
        else if (other === 'loans') toLoans += minor - theirs;
        else {
          const name = cleanPayee(t.payee ?? t.description);
          const key = nameKey(name) || name;
          const e = unknown.get(key) ?? unknown.set(key, { name, minor: 0, count: 0 }).get(key)!;
          e.minor -= minor;
          e.count++;
        }
      }
    }
    // Income and spending on your other accounts: interest kept in a cash ISA, tuition a loan paid.
    let loanFlows = 0;
    for (const f of flows(store, from, to)) {
      const place = placeOf(this.accounts.get(f.t.accountId));
      const net = f.cls === 'income' ? f.minor : -f.minor;
      if (place === 'loans') loanFlows += net;
      else if (place === 'invested' || place === 'other') add(byAccount.invested, f.t.accountId, net);
    }
    const borrowed = lines.moneyIn.borrowed;
    const total = lines.net + borrowed;
    const name = (id: string) => this.accounts.get(id)?.name ?? id;
    const parts = (m: Map<string, number>) =>
      [...m.entries()]
        .filter(([, v]) => v !== 0)
        .map(([id, v]) => {
          const account = this.accounts.get(id);
          return { id, name: name(id), amount: fromMinor(v), ...(account ? { type: account.type } : {}) };
        })
        .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    const sum = (m: Map<string, number>) => [...m.values()].reduce((s, v) => s + v, 0);
    const unknownNet = [...unknown.values()].reduce((s, e) => s + e.minor, 0);
    const companyNet = [...company.values()].reduce((s, e) => s + e.minor, 0);
    const items: MonthWhereItem[] = [
      { id: 'cash', label: WHERE_LABELS.cash, amount: fromMinor(sum(byAccount.cash)), parts: parts(byAccount.cash) },
      { id: 'cards', label: WHERE_LABELS.cards, amount: fromMinor(sum(byAccount.cards)), parts: parts(byAccount.cards) },
      { id: 'invested', label: WHERE_LABELS.invested, amount: fromMinor(sum(byAccount.invested)), parts: parts(byAccount.invested) },
      { id: 'loans', label: WHERE_LABELS.loans, amount: fromMinor(borrowed - toLoans + loanFlows), parts: [] },
      {
        id: 'company',
        // Net money back from it (it repaid more than you lent this month) reads as such.
        label: companyNet < 0 ? WHERE_LABELS.companyBack : WHERE_LABELS.company,
        amount: fromMinor(companyNet),
        parts: [...company.entries()].filter(([, e]) => e.minor !== 0).map(([id, e]) => ({ id, name: e.name, amount: fromMinor(e.minor), count: e.count })).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
      },
      {
        id: 'unknown',
        // Net money back from them (a withdrawal from an exchange) reads as such, not as "sent".
        label: unknownNet < 0 ? WHERE_LABELS.unknownBack : WHERE_LABELS.unknown,
        amount: fromMinor(unknownNet),
        parts: [...unknown.entries()].filter(([, e]) => e.minor !== 0).map(([id, e]) => ({ id, name: e.name, amount: fromMinor(e.minor), count: e.count })).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
      },
    ];
    const placed = items.reduce((s, i) => s + toMinor(i.amount), 0);
    items.push({ id: 'unexplained', label: WHERE_LABELS.unexplained, amount: fromMinor(total - placed), parts: [] });
    return { total: fromMinor(total), items: items.filter((i) => i.amount !== 0 || i.id === 'cash') };
  }

  /** Spending by category group, and the largest categories, against the months before (§18, "By category"). */
  categories(month: string): { groups: MonthCategory[]; top: MonthCategory[] } {
    const { cats } = this;
    const lines = this.lines(month);
    const months = eachMonth(addMonths(`${month}-01`, -(MONTH_RULES.historyMonths - 1)), `${month}-01`).slice(-MONTH_RULES.historyMonths);
    const nameOf = (id: string) => (id === 'uncategorised' ? 'Uncategorised' : cats.name(id));
    const view = (id: string, of: (l: MonthLines) => Map<string, { minor: number; count: number }>, group?: { id: string; name: string }): MonthCategory => {
      const compared = this.compared(month, (l) => of(l).get(id)?.minor ?? 0);
      return {
        id,
        name: nameOf(id),
        ...(group ? { group } : {}),
        amount: fromMinor(of(lines).get(id)?.minor ?? 0),
        count: of(lines).get(id)?.count ?? 0,
        ...(compared ? { compared } : {}),
        history: months.map((m) => {
          const l = this.lines(m);
          return { month: m, amount: fromMinor(of(l).get(id)?.minor ?? 0), complete: l.complete };
        }),
      };
    };
    // Every group spent in this month or in a typical month before it.
    const groupIds = new Set<string>([...lines.byGroup.keys()]);
    for (const m of months.slice(0, -1)) for (const [id, e] of this.lines(m).byGroup) if (e.minor > 0) groupIds.add(id);
    const groups = [...groupIds].map((id) => view(id, (l) => l.byGroup)).filter((g) => g.amount !== 0 || (g.compared?.median ?? 0) !== 0);
    groups.sort((a, b) => b.amount - a.amount || (b.compared?.median ?? 0) - (a.compared?.median ?? 0));
    const top = [...lines.byCategory.entries()]
      .filter(([, e]) => e.minor > 0)
      .sort((a, b) => b[1].minor - a[1].minor)
      .slice(0, MONTH_RULES.topCategories)
      .map(([id]) => {
        const g = id === 'uncategorised' ? undefined : cats.groupOf(id);
        return view(id, (l) => l.byCategory, g && g.id !== id ? { id: g.id, name: g.name } : undefined);
      });
    return { groups, top };
  }
}

/** Who a payment is to, reduced for comparing (cash from a machine is nobody's). */
function payeeKey(t: Transaction): string | undefined {
  if (t.category === 'cash-withdrawal' || isCashWithdrawal(t.description, t.type)) return undefined;
  const key = nameKey(t.payee ?? cleanPayee(t.description));
  return key.length >= 2 ? key : undefined;
}

/** A payment as the month lists it, in pounds: your share of it on a joint account, as the totals count it. */
function payment(store: Store, t: Transaction): MonthPayment {
  return { id: t.id, date: t.date, accountId: t.accountId, payee: t.payee ?? cleanPayee(t.description), amount: myRowPounds(store, t), ...(t.category ? { category: t.category } : {}) };
}
