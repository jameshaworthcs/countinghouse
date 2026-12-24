// The tools a question about a company may use (src/server/company-ask.ts; docs/ARCHITECTURE.md, "Company
// Ask"): read-only, over one company's books and nothing else. They are the company's side of the line the
// store draws ("Scope", store.ts), as Ask's own tools (ask-tools.ts) are yours: neither can reach the other's.
//
// What keeps them so:
// - **The scope** (`companyScope`) is all they are given. It is a ledger source over one company, which knows
//   no other company, no account of yours and no profile, pay, return or category: asked for one, it has
//   none. No tool here takes the store, and none takes a company as an argument.
// - A company's books hold some rows of yours by design: what you paid for it, and what you lent it. The
//   scope gives those as what they are to the company, an amount on a day: never your words for them, the
//   payee, your notes, or the account they are on.
// - Results name no shareholder and no director, only what the books say of the company.
//
// tests/company-ask.test.ts proves it both ways, and that taking the scope away is caught.

import { z } from 'zod';
import { longDate } from '../shared/accounts-filing';
import { movesDirectorLoan } from '../shared/company';
import { accountingPeriodsOf, companyDeadlines, VAT_SCHEME_LABELS, vatSchemeOn, withinChargeFrom } from '../shared/company-books';
import { formatDate, isISODate, type ISODate } from '../shared/dates';
import { accountLedger, codingLines, LEDGER_CODES, ledgerAccountId, ledgerCode, ledgerName } from '../shared/ledger';
import { formatMoney, fromMinor, toMinor } from '../shared/money';
import type { Account, Company, Transaction } from '../shared/schema';
import type { BalanceEngine } from './analytics/balances';
import { companyCorporationTax } from './analytics/corporation-tax';
import { availableForDividends, taxByDay } from './analytics/director-pack';
import { companyLedger, type LedgerSource } from './analytics/ledger';
import { periodAccounts } from './analytics/period-accounts';
import { companyVat } from './analytics/vat-return';
import { HostToolError } from './models/tool-loop';

export const COMPANY_ASK_TOOLS = ['company_summary', 'company_ledger', 'company_vat', 'company_ct', 'company_accounts', 'company_director_loan', 'company_transactions'] as const;
export type CompanyAskTool = (typeof COMPANY_ASK_TOOLS)[number];

// ─── The scope ───────────────────────────────────────────────────────────────────────────────────────

/** One company's books, and all a tool can see. */
export interface CompanyScope {
  company: Company;
  src: LedgerSource;
  engine: Pick<BalanceEngine, 'balanceOn' | 'statementFor'>;
}

/** What a row of yours is to the company, in place of your words for it. */
const DIRECTORS_WORDS = { 'paid-for': 'Paid by the director for the company', loan: 'Money between the director and the company' } as const;
/** The account rows of yours are said to be on: none of yours. */
const DIRECTOR: Account = { id: 'director', name: 'The director', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: false, createdAt: '2000-01-01T00:00:00Z', updatedAt: '2000-01-01T00:00:00Z' };

/**
 * The guard: one company's books as a source of their own. Every lookup answers for this company alone;
 * a row of yours that its books hold (paid for it, or lent to it) is given with its amount, day and coding,
 * and nothing that says anything of you. The company's record loses what is about you in it: your shares
 * and their value, the job, your account of the loan, your notes.
 */
export function companyScope(store: LedgerSource, companyId: string, engine: CompanyScope['engine']): CompanyScope | undefined {
  const record = store.company(companyId);
  if (!record?.books) return undefined;
  const { holdings: _h, valuations: _v, accountId: _a, employmentId: _e, directorLoanAccountId: _d, notes: _n, ...kept } = record;
  const company: Company = { ...kept, holdings: [], valuations: [] };
  const own = new Set(store.companyAccounts(companyId).map((a) => a.id));
  const directors = new Map<string, Transaction>();
  for (const t of store.transactions()) {
    if (t.company?.id !== companyId || !movesDirectorLoan(t, store)) continue;
    directors.set(t.id, { id: t.id, accountId: DIRECTOR.id, date: t.date, amount: t.amount, currency: t.currency, description: DIRECTORS_WORDS[t.company.as as keyof typeof DIRECTORS_WORDS], source: {}, company: t.company, ...(t.books ? { books: t.books } : {}) });
  }
  const mine = <T>(id: string | undefined, get: () => T[]): T[] => (id === companyId ? get() : []);
  return {
    company,
    src: {
      company: (id) => (id === companyId ? company : undefined),
      account: (id) => (own.has(id) ? store.account(id) : id === DIRECTOR.id ? DIRECTOR : undefined),
      transaction: (id) => {
        const t = store.transaction(id);
        return t && own.has(t.accountId) ? t : directors.get(id);
      },
      transactions: (accountId) => (accountId === undefined ? [...directors.values()] : own.has(accountId) ? store.transactions(accountId) : []),
      companyAccounts: (id) => mine(id, () => store.companyAccounts(companyId)),
      companyTransactions: (id) => mine(id, () => store.companyTransactions(companyId)),
      companyJournals: (id) => mine(id, () => store.companyJournals(companyId)),
      bookRules: (id) => mine(id, () => store.bookRules(companyId)),
      balances: (accountId) => (own.has(accountId) ? store.balances(accountId) : []),
    },
    engine: { balanceOn: (id, d) => (own.has(id) ? engine.balanceOn(id, d) : null), statementFor: (id, d) => (own.has(id) ? engine.statementFor(id, d) : undefined) } as CompanyScope['engine'],
  };
}

// ─── The tools ───────────────────────────────────────────────────────────────────────────────────────

/** What each tool does, for the model (the system prompt lists them). */
export const COMPANY_TOOL_HELP: Record<CompanyAskTool, string> = {
  company_summary: 'company_summary(): what the company is: its dates, VAT scheme, accounting periods and which are filed, its latest accounts in a line, what its accounts hold today, what it must file or pay next and by when, and the dividends it has declared with the reserves its books show and what they leave for a dividend.',
  company_ledger: 'company_ledger(from? "YYYY-MM-DD", to?, ledger?): its general ledger over a period: each ledger’s debits, credits and balance, income, costs and the profit before tax they make, and what the books ask to be put right. With ledger (a code from the list you are given) also that ledger’s entries, newest first.',
  company_vat: 'company_vat(period? "YYYY-MM-DD"): the VAT return whose period ends that day (default: the next to file): its nine boxes, whether to pay or reclaim, the scheme, what stops it being ready, and every VAT period with its state and due day.',
  company_ct: 'company_ct(period? "YYYY-MM-DD"): the Corporation Tax computation for the period ending that day (default: the one to work on next): profit, allowances, losses, tax, when it and the return are due, what to look at, and every Corporation Tax period with its state.',
  company_accounts: 'company_accounts(period? "YYYY-MM-DD"): the accounts for the accounting period ending that day (default: the latest ended): profit and loss and balance sheet, with the period before, corrections of earlier periods, and what stops them being ready.',
  company_director_loan: 'company_director_loan(period? "YYYY-MM-DD"): the director’s loan over that accounting period: who owed whom at its start and end, and each movement.',
  company_transactions: 'company_transactions(text?, from?, to?, direction? "in"|"out", min?, max?, limit?): payments on the company’s own accounts matching every filter given, with what each is coded to. Gives the exact count, money in, money out and net over every match, and up to limit rows (default 30, at most 100), newest first.',
};

const nullable = (type: string) => ({ type: [type, 'null'] });
const DAY = nullable('string');
const ARGS: Record<CompanyAskTool, Record<string, unknown>> = {
  company_summary: {},
  company_ledger: { from: DAY, to: DAY, ledger: nullable('string') },
  company_vat: { period: DAY },
  company_ct: { period: DAY },
  company_accounts: { period: DAY },
  company_director_loan: { period: DAY },
  company_transactions: { text: nullable('string'), from: DAY, to: DAY, direction: { type: ['string', 'null'], enum: ['in', 'out', null] }, min: nullable('number'), max: nullable('number'), limit: nullable('integer') },
};
/** A tool's arguments: each null when not used. None names a company: the scope is the one asked about. */
export const companyToolArgs = (tool: CompanyAskTool): Record<string, unknown> => ({ type: 'object', additionalProperties: false, required: Object.keys(ARGS[tool]), properties: ARGS[tool] });

const Args = z.object({
  period: z.string().nullish(),
  from: z.string().nullish(),
  to: z.string().nullish(),
  ledger: z.string().max(100).nullish(),
  text: z.string().max(200).nullish(),
  direction: z.enum(['in', 'out']).nullish(),
  min: z.number().nullish(),
  max: z.number().nullish(),
  limit: z.number().int().nullish(),
});

export interface CompanyToolResult {
  /** What the model is given back. */
  result: Record<string, unknown>;
  /** One line for the page. */
  summary: string;
  /** Where it can be checked: the company's own page. */
  href: string;
}

const ROWS_DEFAULT = 30;
const ROWS_MAX = 100;
const pounds = fromMinor;
const day = (v: string | null | undefined, field: string): ISODate | undefined => {
  if (!v) return undefined;
  const given: string = v;
  if (!isISODate(v)) throw new HostToolError(`${field} must be a date, YYYY-MM-DD (it was "${given}").`);
  return v;
};
/** What the books ask to be put right, by kind and how many: never the rows themselves. */
const asks = (kinds: readonly string[]) => [...new Set(kinds)].map((kind) => ({ what: kind.replace(/-/g, ' '), count: kinds.filter((k) => k === kind).length }));

export function runCompanyTool({ company, src, engine }: CompanyScope, tool: CompanyAskTool, raw: unknown, today: ISODate): CompanyToolResult {
  const parsed = Args.safeParse(raw ?? {});
  if (!parsed.success) throw new HostToolError(`Its arguments are not right: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}.`);
  const args = parsed.data;
  const books = company.books!;
  const href = `/company/${company.id}`;
  const period = day(args.period, 'period');
  const name = (code: string) => ledgerName(code, (id) => src.account(id)?.name);
  const periodsAre = (list: readonly { end: ISODate }[]) => (list.length ? `it has periods ending ${list.map((p) => p.end).join(', ')}` : 'it has none');

  switch (tool) {
    case 'company_summary': {
      const ledger = companyLedger(src, company.id, { until: today });
      const { postings } = ledger;
      const reserves = availableForDividends(company, postings, today, taxByDay({ src, company, engine, ledger }));
      const accounts = periodAccounts({ src, company, engine, today });
      const line = (l: string) => accounts?.profitAndLoss.lines.find((x) => x.line === l)?.amount ?? 0;
      const held = src.companyAccounts(company.id).map((a) => ({ name: a.name, balance: pounds(postings.filter((p) => p.ledger === accountLedger(a) && p.date <= today).reduce((s, p) => s + p.amount, 0)) }));
      const next = companyDeadlines(company, today).filter((d) => d.status !== 'done').slice(0, 6);
      return {
        result: {
          company: { name: company.name, number: company.number ?? null },
          today,
          incorporated: books.incorporatedOn,
          startedToTrade: books.tradeStartedOn ?? null,
          chargeableToCorporationTaxFrom: withinChargeFrom(books) ?? null,
          vat: books.vat ? { registeredFrom: books.vat.registeredFrom, scheme: VAT_SCHEME_LABELS[vatSchemeOn(books.vat, today).scheme], ...(books.vat.deregisteredOn ? { deregisteredOn: books.vat.deregisteredOn } : {}) } : null,
          accountingPeriods: accountingPeriodsOf(books, today).map((p) => ({ start: p.start, end: p.end, accountsFiledOn: books.filings.find((f) => f.kind === 'accounts' && f.periodEnd === p.end)?.filedOn ?? null })),
          latestAccounts: accounts ? { start: accounts.period.start, end: accounts.period.end, ended: accounts.period.ended, turnover: pounds(line('A')), profitBeforeTax: pounds(accounts.profitAndLoss.profitBeforeTax), profit: pounds(accounts.profitAndLoss.profit), netAssets: pounds(accounts.balanceSheet.capital.total.exact), ready: accounts.ready } : null,
          accountsHeldNow: held,
          toFileOrPayNext: next.map((d) => ({ what: d.title, to: d.to, due: d.due, state: d.status })),
          dividendsDeclared: (books.dividends ?? []).map((d) => ({ declaredOn: d.declaredOn, paidOn: d.paidOn ?? null, kind: d.interimOrFinal, shareClass: d.shareClass, amount: d.totalAmount })),
          reservesInTheBooksNow: pounds(reserves.reserve),
          forDividendsNow: { declaredAndNotPaid: pounds(reserves.unpaid), corporationTaxNotPostedYet: reserves.tax.unknown ? null : pounds(reserves.tax.estimated), available: reserves.tax.unknown ? null : pounds(reserves.available), notes: reserves.notes },
        },
        summary: `${company.name}: ${next[0] ? `next, ${next[0].title} by ${formatDate(next[0].due)}` : 'nothing to file or pay next'}`,
        href,
      };
    }
    case 'company_ledger': {
      const from = day(args.from, 'from') ?? books.ledgerFrom ?? books.incorporatedOn;
      const to = day(args.to, 'to') ?? today;
      if (from > to) throw new HostToolError(`from (${from}) is after to (${to}).`);
      const { postings, checks } = companyLedger(src, company.id, { until: today });
      const within = postings.filter((p) => p.date >= from && p.date <= to);
      const codes = [...new Set(within.map((p) => p.ledger))].sort();
      // One of the company's own accounts, or a code of the chart: another account's is no ledger of its.
      const account = args.ledger ? ledgerAccountId(args.ledger) : undefined;
      if (args.ledger && (!ledgerCode(args.ledger) || (account !== undefined && !src.companyAccounts(company.id).some((a) => a.id === account)))) throw new HostToolError(`There is no ledger "${args.ledger}": use a code from the list of ledgers.`);
      const kindOf = (code: string) => ledgerCode(code)?.kind;
      const sum = (test: (code: string) => boolean) => within.filter((p) => test(p.ledger)).reduce((s, p) => s + p.amount, 0);
      const income = -sum((c) => kindOf(c) === 'income');
      const costs = sum((c) => kindOf(c) === 'expense' && c !== 'corporation-tax-charge');
      const entries = args.ledger ? within.filter((p) => p.ledger === args.ledger).sort((a, b) => b.date.localeCompare(a.date)) : [];
      const limit = Math.min(Math.max(args.limit ?? ROWS_DEFAULT, 1), ROWS_MAX);
      return {
        result: {
          period: { from, to },
          income: pounds(income),
          costs: pounds(costs),
          profitBeforeTax: pounds(income - costs),
          ledgers: codes.map((code) => {
            const list = within.filter((p) => p.ledger === code);
            const debit = list.reduce((s, p) => s + Math.max(0, p.amount), 0);
            const credit = list.reduce((s, p) => s - Math.min(0, p.amount), 0);
            return { ledger: code, name: name(code), kind: kindOf(code) ?? null, debit: pounds(debit), credit: pounds(credit), balance: pounds(debit - credit) };
          }),
          note: 'debits are positive: a cost or something owned is a debit balance; income, or something owed, a credit (negative) one',
          ...(args.ledger ? { entriesOf: args.ledger, count: entries.length, entries: entries.slice(0, limit).map((p) => ({ date: p.date, amount: pounds(p.amount), what: p.memo })), ...(entries.length > limit ? { entriesLeftOut: entries.length - limit } : {}) } : {}),
          toPutRight: asks(checks.map((c) => c.kind)),
        },
        summary: args.ledger ? `${name(args.ledger)}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}` : `Income ${formatMoney(pounds(income))}, costs ${formatMoney(pounds(costs))}, ${formatDate(from)} to ${formatDate(to)}`,
        href: `${href}/ledger`,
      };
    }
    case 'company_vat': {
      const v = companyVat({ src, company, today, period });
      if (!v) throw new HostToolError(`No VAT period ends on ${period}: ${periodsAre(companyVat({ src, company, today })?.periods ?? [])}.`);
      if (!v.registration || !v.ret) return { result: { registered: false, note: `${company.name} is not registered for VAT in these books.` }, summary: 'Not registered for VAT', href: `${href}/vat` };
      const r = v.ret;
      const box5 = r.boxes.find((b) => b.key === 'netVatDue')!.value;
      return {
        result: {
          registeredFrom: v.registration.registeredFrom,
          period: { start: r.period.start, end: r.period.end, due: r.period.due, state: r.period.status, filedOn: r.period.filedOn ?? null },
          scheme: VAT_SCHEME_LABELS[r.scheme],
          boxes: r.boxes.map((b) => ({ box: b.box, label: b.label, amount: b.box <= 5 ? pounds(b.value) : b.value })),
          netVat: pounds(box5),
          direction: r.direction === 'pay' ? 'to pay to HMRC' : r.direction === 'reclaim' ? 'to reclaim from HMRC' : 'nothing either way',
          ready: r.ready,
          stoppedBy: asks(r.checks.map((c) => (c.kind === 'ledger' ? c.check.kind : c.kind))),
          ...(r.flatRate ? { flatRate: { turnoverWithVat: pounds(r.flatRate.turnover), rates: r.flatRate.segments.map((s) => ({ percent: s.percent, amount: pounds(s.vat) })) } } : {}),
          notes: r.notes,
          vatPeriods: v.periods.map((p) => ({ start: p.start, end: p.end, due: p.due, state: p.status, netVat: p.computed === null ? null : pounds(p.computed) })),
        },
        summary: `VAT return to ${formatDate(r.period.end)}: ${formatMoney(pounds(box5))} ${r.direction === 'pay' ? 'to pay' : r.direction === 'reclaim' ? 'to reclaim' : ''}`.trim(),
        href: `${href}/vat`,
      };
    }
    case 'company_ct': {
      const ct = companyCorporationTax({ src, company, engine, today, period });
      if (!ct) throw new HostToolError(`No Corporation Tax period ends on ${period}: ${periodsAre(companyCorporationTax({ src, company, engine, today })?.periods ?? [])}.`);
      const c = ct.computation;
      const list = ct.periods.map((p) => ({ start: p.start, end: p.end, state: p.status, payable: p.payable === null ? null : pounds(p.payable), paymentDue: p.paymentDue, returnDue: p.returnDue }));
      if (!c) return { result: { computation: null, note: 'These books reach no whole Corporation Tax period yet.', corporationTaxPeriods: list }, summary: 'No Corporation Tax computation yet', href: `${href}/corporation-tax` };
      return {
        result: {
          period: { start: c.period.start, end: c.period.end, state: c.period.status },
          paymentDue: c.period.paymentDue,
          returnDue: c.period.returnDue,
          payable: c.period.payable === null ? null : pounds(c.period.payable),
          accountsProfitBeforeTax: pounds(c.accounts.profit),
          adjustments: c.adjustments.map((a) => ({ what: a.label, amount: pounds(a.amount) })),
          ready: c.ready,
          stoppedBy: asks(c.checks.map((x) => x.kind)),
          ct600Boxes: c.boxes.flatMap((b) => (typeof b.value === 'number' && b.value !== 0 && (b.kind === 'pounds' || b.kind === 'money') ? [{ box: b.box, label: b.label, amount: b.kind === 'money' ? pounds(b.value) : b.value }] : [])),
          notes: c.notes.map((x) => x.text),
          corporationTaxPeriods: list,
        },
        summary: `Corporation Tax to ${formatDate(c.period.end)}: ${c.period.payable === null ? 'not worked out' : formatMoney(pounds(c.period.payable))}`,
        href: `${href}/corporation-tax`,
      };
    }
    case 'company_accounts': {
      const a = periodAccounts({ src, company, engine, today, period });
      if (!a) throw new HostToolError(`No accounting period ends on ${period}: ${periodsAre(accountingPeriodsOf(books, today))}.`);
      const pl = a.profitAndLoss;
      return {
        result: {
          period: { start: a.period.start, end: a.period.end, ended: a.period.ended, filedOn: a.period.filed?.filedOn ?? null },
          profitAndLoss: pl.lines.filter((l) => l.amount || l.prior).map((l) => ({ line: l.label, amount: pounds(l.amount), ...(l.prior !== undefined ? { periodBefore: pounds(l.prior) } : {}), madeOf: l.codes.map((c) => ({ what: c.name, amount: pounds(c.amount) })) })),
          profitBeforeTax: pounds(pl.profitBeforeTax),
          tax: pounds(pl.tax),
          profit: pounds(pl.profit),
          ...(pl.prior ? { periodBefore: { profitBeforeTax: pounds(pl.prior.profitBeforeTax), profit: pounds(pl.prior.profit) } } : {}),
          balanceSheet: a.balanceSheet.lines.filter((l) => l.exact || l.prior).map((l) => ({ line: l.label, amount: pounds(l.exact), wholePounds: l.whole, ...(l.prior !== undefined ? { periodBefore: l.prior } : {}) })),
          netAssets: pounds(a.balanceSheet.capital.total.exact),
          ...(a.comparative?.restated ? { periodBeforeRestated: true } : {}),
          ...(a.priorPeriodAdjustments ? { priorPeriodAdjustments: a.priorPeriodAdjustments.note } : {}),
          ready: a.ready,
          stoppedBy: asks(a.checks.map((c) => (c.kind === 'ledger' ? c.check.kind : c.kind))),
          note: 'a cost is negative in the profit and loss account; money owed is positive in its own line of the balance sheet',
        },
        summary: `Accounts to ${formatDate(a.period.end)}: profit ${formatMoney(pounds(pl.profit))}, net assets ${formatMoney(pounds(a.balanceSheet.capital.total.exact))}`,
        href: `${href}/accounts`,
      };
    }
    case 'company_director_loan': {
      const a = periodAccounts({ src, company, engine, today, period });
      if (!a) throw new HostToolError(`No accounting period ends on ${period}: ${periodsAre(accountingPeriodsOf(books, today))}.`);
      const loan = a.directorLoan;
      const who = (minor: number) => (minor > 0 ? 'the company owes the director' : minor < 0 ? 'the director owes the company' : 'neither owes the other');
      return {
        result: loan
          ? {
              period: { start: a.period.start, end: a.period.end },
              atTheStart: { amount: pounds(Math.abs(loan.opening)), who: who(loan.opening) },
              atTheEnd: { amount: pounds(Math.abs(loan.closing)), who: who(loan.closing) },
              count: loan.movements.length,
              movements: loan.movements.slice(-ROWS_MAX).map((m) => ({ date: m.date, what: m.description, amount: pounds(m.amount) })),
              ...(loan.movements.length > ROWS_MAX ? { movementsLeftOut: loan.movements.length - ROWS_MAX } : {}),
              note: 'an amount is positive when what the company owes the director grows',
            }
          : { period: { start: a.period.start, end: a.period.end }, note: 'Nothing has passed between the company and its director on a loan.' },
        summary: loan ? `Director’s loan at ${longDate(a.period.end)}: ${loan.closing ? `${formatMoney(pounds(Math.abs(loan.closing)))}, ${who(loan.closing)}` : 'nothing owed'}` : 'No director’s loan',
        href: `${href}/accounts`,
      };
    }
    case 'company_transactions': {
      const from = day(args.from, 'from');
      const to = day(args.to, 'to');
      if (from && to && from > to) throw new HostToolError(`from (${from}) is after to (${to}).`);
      const words = args.text?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      const codedTo = (t: Transaction) => (t.books && !t.books.uncoded ? codingLines(t.amount, t.books).map((l) => name(l.ledger)) : []);
      const [min, max] = [args.min, args.max].map((v) => (v === null || v === undefined ? undefined : toMinor(Math.abs(v))));
      const rows = src
        .companyTransactions(company.id)
        .filter((t) => {
          const size = Math.abs(toMinor(t.amount));
          if ((from && t.date < from) || (to && t.date > to) || (min !== undefined && size < min) || (max !== undefined && size > max)) return false;
          if (args.direction && (args.direction === 'in') !== t.amount > 0) return false;
          const hay = `${t.description} ${t.payee ?? ''} ${codedTo(t).join(' ')}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        })
        .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
      const inPounds = rows.filter((t) => t.currency === 'GBP');
      const moneyIn = inPounds.reduce((s, t) => s + Math.max(0, toMinor(t.amount)), 0);
      const moneyOut = inPounds.reduce((s, t) => s + Math.min(0, toMinor(t.amount)), 0);
      const shown = rows.slice(0, Math.min(Math.max(args.limit ?? ROWS_DEFAULT, 1), ROWS_MAX));
      return {
        result: {
          ...(from || to ? { period: { from: from ?? null, to: to ?? null } } : {}),
          count: rows.length,
          moneyIn: pounds(moneyIn),
          moneyOut: pounds(moneyOut),
          net: pounds(moneyIn + moneyOut),
          ...(rows.length > inPounds.length ? { notInPounds: rows.length - inPounds.length } : {}),
          ...(rows.length > shown.length ? { rowsLeftOut: rows.length - shown.length, note: 'count and the totals cover every match; only the newest rows are listed' } : {}),
          rows: shown.map((t) => ({ date: t.date, account: src.account(t.accountId)?.name ?? null, description: t.description, amount: t.amount, ...(t.currency !== 'GBP' ? { currency: t.currency } : {}), codedTo: codedTo(t).join(', ') || null })),
        },
        summary: `${rows.length} payment${rows.length === 1 ? '' : 's'} found${moneyOut ? `, money out ${formatMoney(pounds(-moneyOut))}` : ''}${moneyIn ? `, money in ${formatMoney(pounds(moneyIn))}` : ''}`,
        href: `${href}/books`,
      };
    }
  }
}

/**
 * What every question about a company starts from: its name, its accounting periods and accounts, and the
 * ledgers it can be asked for. The rest the model looks up.
 */
export function companyOpening({ company, src }: CompanyScope, today: ISODate): string {
  const books = company.books!;
  const accounts = src.companyAccounts(company.id);
  return [
    `Today is ${today}.`,
    `The company: ${company.name}${company.number ? `, registered number ${company.number}` : ''}, incorporated on ${books.incorporatedOn}.`,
    `Its accounting periods: ${accountingPeriodsOf(books, today).map((p) => `${p.start} to ${p.end}`).join('; ')}.`,
    `Its own accounts: ${accounts.length ? accounts.map((a) => `${a.name} (${accountLedger(a)})`).join('; ') : 'none here'}.`,
    `Ledgers (code: name): ${LEDGER_CODES.filter((c) => !c.account).map((c) => `${c.code}: ${c.name}`).join('; ')}.`,
  ].join('\n');
}
