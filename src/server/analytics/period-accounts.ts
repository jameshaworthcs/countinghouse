// A company's accounts for one accounting period (docs/FORMULAS.md §22, "The period's accounts"): its
// trial balance, profit and loss account and balance sheet in the micro-entity formats (exact and in
// whole pounds, as Companies House takes them), its fixed asset register, the director's loan over the
// period, its bank reconciled against the balance engine, and what stops it being ready, all worked out
// from its general ledger (analytics/ledger.ts). Pure but for the ledger it reads; nothing is stored.
//
// This is company data: one company's books at a time, served only from its own routes
// (routes/company-books.ts), never joining a figure of yours (ESLint's allowlist, eslint.config.js).

import type { AccountsCheck, AccountsPeriodChoice, BalanceSheet, BankReconciliation, CompanyAccountsResponse, LedgerCheck, LedgerPosting, LoanStatement, PriorPeriodAdjustmentsView, ProfitAndLoss, RegisterRow, ReportCode, TrialBalance } from '../../shared/api';
import { accountingPeriodsOf, type BooksPeriod } from '../../shared/company-books';
import { longDate } from '../../shared/accounts-filing';
import { addDays, type ISODate } from '../../shared/dates';
import { accountLedger, LEDGER_CODES, ledgerCode, ledgerName, PROFIT_LINE_LABELS, SHEET_LINE_LABELS, type ProfitLine, type SheetLine } from '../../shared/ledger';
import { formatMoney, fromMinor, roundToPounds, toMinor } from '../../shared/money';
import { costOn, depreciationTo } from '../../shared/period-end';
import { MICRO_ENTITY_LINES, type Company } from '../../shared/schema';
import type { BalanceEngine } from './balances';
import { companyLedger, ledgerDirectorLoanMovements, type Ledger, type LedgerSource } from './ledger';

const PROFIT_LINES: ProfitLine[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const SHEET_LINES: SheetLine[] = ['A', 'B', 'C', 'D', 'E', 'H', 'I', 'J', 'K'];
/** Lines whose codes are presented as debit balances (assets); the rest as credit balances. */
const DEBIT_LINES = new Set<string>(['A', 'B', 'C', 'D']);
/** The ledger's own clearing codes: a balance on either at a period's end stops it being ready. */
const CLEARING = ['suspense', 'bank-not-imported'];

/** Whether a code is a profit and loss code (closed to retained earnings at each period's end). */
const isProfit = (code: string) => {
  const kind = ledgerCode(code)?.kind;
  return kind === 'income' || kind === 'expense';
};

/** The date a ledger check is about, if it has one: a check dated after a period's end does not stop that period. */
function checkDate(c: LedgerCheck): ISODate | undefined {
  return 'date' in c ? c.date : undefined;
}

/**
 * The accounting periods the Accounts tab offers, newest first: those that reach the books' first day
 * (`ledgerFrom`, else incorporation), up to the one containing `today`.
 */
export function accountsPeriods(company: Company, today: ISODate): BooksPeriod[] {
  const books = company.books;
  if (!books) return [];
  const first = books.ledgerFrom ?? books.incorporatedOn;
  return accountingPeriodsOf(books, today)
    .filter((p) => p.end >= first)
    .reverse();
}

/** Balances by code from postings (pence, debit positive), those `keep` admits. */
function balances(postings: readonly LedgerPosting[], keep: (p: LedgerPosting) => boolean): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of postings) if (keep(p)) out.set(p.ledger, (out.get(p.ledger) ?? 0) + p.amount);
  return out;
}
const sumOf = (m: ReadonlyMap<string, number>, test: (code: string) => boolean) => [...m].reduce((s, [code, v]) => s + (test(code) ? v : 0), 0);

export interface PeriodAccountsInput {
  src: LedgerSource;
  company: Company;
  /** The company's own balance engine (analytics/company-accounts.ts): the bank reconciliation's other side. */
  engine: Pick<BalanceEngine, 'balanceOn' | 'statementFor'>;
  today: ISODate;
  /** The period's last day; absent: the latest period ended, or the current one when none has. */
  period?: ISODate | undefined;
  /** The ledger, when the caller has it already. */
  ledger?: Ledger;
}

/** The sub-lines of B and C Companies House's form totals them from: by code. */
function partOf(line: 'B' | 'C', code: string): string {
  if (line === 'B') return code.startsWith('intangible-assets') ? 'Intangible assets' : code === 'investments' ? 'Investments' : 'Tangible assets';
  if (code === 'stock') return 'Stocks';
  return ledgerCode(code)?.account ? 'Cash at bank and in hand' : 'Debtors';
}
const PARTS: Record<'B' | 'C', string[]> = { B: ['Intangible assets', 'Tangible assets', 'Investments'], C: ['Stocks', 'Debtors', 'Cash at bank and in hand'] };

/**
 * One period's statements from the ledger's postings (FORMULAS.md §22, "The period's accounts"): its
 * profit and loss, trial balance and balance sheet (exact and in whole pounds).
 */
function statements(postings: readonly LedgerPosting[], start: ISODate, end: ISODate, openingJournals: ReadonlySet<string>, name: (code: string) => string) {
  const atEnd = balances(postings, (p) => p.date <= end);
  const before = balances(postings, (p) => p.date < start);
  const inPeriod = (code: string) => (atEnd.get(code) ?? 0) - (before.get(code) ?? 0);
  // Retained earnings written in the period by an opening journal are the opening balance, not a movement.
  const openingInPeriod = postings.filter((p) => p.ledger === 'retained-earnings' && p.date >= start && p.date <= end && p.source.kind === 'journal' && openingJournals.has(p.source.id)).reduce((s, p) => s + p.amount, 0);

  // Profit and loss for the period: each code's movement, on its line (by its sign where it can be either).
  const lines = PROFIT_LINES.map((line) => ({ line, label: PROFIT_LINE_LABELS[line], amount: 0, codes: [] as ReportCode[] }));
  for (const code of [...atEnd.keys()].filter(isProfit).sort(byChart)) {
    const movement = inPeriod(code);
    if (!movement) continue;
    const entry = ledgerCode(code)!;
    const line = movement > 0 ? (entry.profitDebit ?? entry.profit!) : entry.profit!;
    const target = lines.find((l) => l.line === line)!;
    target.amount -= movement;
    target.codes.push({ ledger: code, name: name(code), amount: -movement });
  }
  const profitBeforeTax = lines.filter((l) => l.line !== 'G').reduce((s, l) => s + l.amount, 0);
  const tax = lines.find((l) => l.line === 'G')!.amount;
  const profitAndLoss: ProfitAndLoss = { lines, profitBeforeTax, tax, profit: profitBeforeTax + tax };

  // Retained earnings: everything before the period closed into it, and its own movements.
  const profitBefore = sumOf(before, isProfit);
  const reOpeningBooks = (before.get('retained-earnings') ?? 0) + profitBefore + (before.get('dividends') ?? 0) + openingInPeriod;
  const reOtherBooks = inPeriod('retained-earnings') - openingInPeriod;
  const dividends = inPeriod('dividends');

  // Trial balance at the end: balance sheet codes to date, profit and loss codes and dividends for the
  // period, retained earnings as at its start (with its own movements in the period).
  const tbRows: TrialBalance['rows'] = [];
  for (const code of [...new Set([...atEnd.keys(), 'retained-earnings'])].sort(byChart)) {
    const v = isProfit(code) || code === 'dividends' ? inPeriod(code) : code === 'retained-earnings' ? reOpeningBooks + reOtherBooks : (atEnd.get(code) ?? 0);
    if (!v) continue;
    tbRows.push({ ledger: code, name: name(code), debit: Math.max(0, v), credit: Math.max(0, -v) });
  }
  const trialBalance: TrialBalance = { rows: tbRows, debit: tbRows.reduce((s, r) => s + r.debit, 0), credit: tbRows.reduce((s, r) => s + r.credit, 0) };

  // The balance sheet: every balance sheet code but capital and reserves, on its line by its sign.
  const sheet = new Map<SheetLine, ReportCode[]>(SHEET_LINES.map((l) => [l, []]));
  for (const [code, balance] of [...atEnd].sort(([a], [b]) => byChart(a, b))) {
    if (!balance || isProfit(code)) continue;
    const entry = ledgerCode(code);
    if (entry?.kind === 'equity') continue;
    // A code outside the chart (never written: every write is checked) is shown, not lost.
    const line = entry?.sheet ? (balance > 0 ? entry.sheet.debit : entry.sheet.credit) : balance > 0 ? 'C' : 'E';
    sheet.get(line)!.push({ ledger: code, name: name(code), amount: DEBIT_LINES.has(line) ? balance : -balance });
  }
  const exact = (l: SheetLine) => sheet.get(l)!.reduce((s, c) => s + c.amount, 0);
  // B and C are the sums of their rounded sub-lines (as the form totals a breakdown); the rest each rounded.
  const partsOf = (l: 'B' | 'C') =>
    PARTS[l]
      .map((label) => {
        const codes = sheet.get(l)!.filter((c) => partOf(l, c.ledger) === label);
        const e = codes.reduce((s, c) => s + c.amount, 0);
        return { label, codes, exact: e, whole: roundToPounds(e) };
      })
      .filter((x) => x.codes.length);
  const [bParts, cParts] = [partsOf('B'), partsOf('C')];
  const whole = (l: SheetLine) => (l === 'B' ? bParts : l === 'C' ? cParts : undefined)?.reduce((s, x) => s + x.whole, 0) ?? roundToPounds(exact(l));
  const e = Object.fromEntries((['A', 'B', 'C', 'D', 'E', 'H', 'I', 'J'] as const).map((l) => [l, exact(l)])) as Record<'A' | 'B' | 'C' | 'D' | 'E' | 'H' | 'I' | 'J', number>;
  const w = Object.fromEntries((['A', 'B', 'C', 'D', 'E', 'H', 'I', 'J'] as const).map((l) => [l, whole(l)])) as Record<'A' | 'B' | 'C' | 'D' | 'E' | 'H' | 'I' | 'J', number>;
  const eF = e.C + e.D - e.E;
  const eG = e.A + e.B + eF;
  const eK = eG - e.H - e.I - e.J;
  const wF = w.C + w.D - w.E;
  const wG = w.A + w.B + wF;
  const wK = wG - w.H - w.I - w.J;
  const equity = (code: string) => -(atEnd.get(code) ?? 0);
  const [shareCapital, sharePremium, otherReserves] = [equity('share-capital'), equity('share-premium'), equity('other-reserves')];
  const reserve = -(reOpeningBooks + reOtherBooks + dividends + sumOf(atEnd, isProfit) - profitBefore);
  const [shareWhole, premiumWhole, otherWhole] = [shareCapital, sharePremium, otherReserves].map(roundToPounds) as [number, number, number];
  const figure = (ex: number, wh: number) => ({ exact: ex, whole: wh });
  const lineOf = (l: SheetLine | 'F' | 'G', ex: number, wh: number, codes: ReportCode[] = [], parts?: typeof bParts) => ({ line: l, label: SHEET_LINE_LABELS[l], codes, ...(parts ? { parts } : {}), ...figure(ex, wh) });
  const capitalCodes: ReportCode[] = [
    { ledger: 'share-capital', name: 'Called up share capital', amount: shareCapital },
    ...(sharePremium ? [{ ledger: 'share-premium', name: 'Share premium account', amount: sharePremium }] : []),
    ...(otherReserves ? [{ ledger: 'other-reserves', name: 'Other reserves', amount: otherReserves }] : []),
    { ledger: 'retained-earnings', name: 'Profit and loss account', amount: reserve },
  ];
  const total = shareCapital + sharePremium + otherReserves + reserve;
  const balanceSheet: BalanceSheet = {
    lines: [
      lineOf('A', e.A, w.A, sheet.get('A')),
      lineOf('B', e.B, w.B, sheet.get('B'), bParts),
      lineOf('C', e.C, w.C, sheet.get('C'), cParts),
      lineOf('D', e.D, w.D, sheet.get('D')),
      lineOf('E', e.E, w.E, sheet.get('E')),
      lineOf('F', eF, wF),
      lineOf('G', eG, wG),
      lineOf('H', e.H, w.H, sheet.get('H')),
      lineOf('I', e.I, w.I, sheet.get('I')),
      lineOf('J', e.J, w.J, sheet.get('J')),
      lineOf('K', eK, wK, capitalCodes),
    ],
    capital: {
      shareCapital: figure(shareCapital, shareWhole),
      sharePremium: figure(sharePremium, premiumWhole),
      otherReserves: figure(otherReserves, otherWhole),
      reserve: { ...figure(reserve, wK - shareWhole - premiumWhole - otherWhole), opening: -reOpeningBooks, profit: profitAndLoss.profit, dividends, other: -reOtherBooks },
      total: figure(total, wK),
    },
    balances: eK === total,
  };
  return { atEnd, inPeriod, profitAndLoss, trialBalance, balanceSheet, whole: { ...w, F: wF, G: wG, K: wK } as Record<string, number>, netAssets: eK, total, openingReserves: -reOpeningBooks };
}

/**
 * The postings as accounts drawn up to `asAt` present them (FORMULAS.md §22, "Prior-period adjustments"):
 * each prior-period adjustment made by then counts in the period it corrects, on its last day, not on its
 * own. So it is in no later period's profit; it is in the opening reserves of the period it was made in,
 * and restates the period before beside it. One made after `asAt` is left where it is: accounts drawn up
 * before the error was found, the ones filed among them, never change.
 */
export function presentedPostings(postings: readonly LedgerPosting[], asAt: ISODate): LedgerPosting[] {
  return postings.map((p) => (p.adjusts && p.date <= asAt ? { ...p, date: p.adjusts } : p));
}

/** Whether a code is part of the profit and loss reserve: income, an expense, dividends or retained earnings itself. */
const isReserve = (code: string) => isProfit(code) || code === 'dividends' || code === 'retained-earnings';

/** The prior-period adjustments made in a period, what they did to its opening reserves, and the note on them; undefined when there are none. */
function adjustmentsIn(src: LedgerSource, companyId: string, postings: readonly LedgerPosting[], start: ISODate, end: ISODate, restated: number, name: (code: string) => string): PriorPeriodAdjustmentsView | undefined {
  const made = postings.filter((p) => p.adjusts && p.date >= start && p.date <= end);
  if (!made.length) return undefined;
  const byId = new Map(src.companyJournals(companyId).map((j) => [j.id, j]));
  const journals = [...new Set(made.map((p) => p.source.id))].map((id) => {
    const j = byId.get(id)!;
    const own = made.filter((p) => p.source.id === id);
    return {
      journalId: id,
      date: own[0]!.date,
      memo: j.memo,
      reason: j.priorPeriodAdjustment!.reason,
      forPeriodId: own[0]!.adjusts!,
      reserves: -own.filter((p) => isReserve(p.ledger)).reduce((s, p) => s + p.amount, 0),
      lines: own.map((p) => ({ ledger: p.ledger, name: name(p.ledger), amount: p.amount })),
    };
  });
  const adjustment = journals.reduce((s, j) => s + j.reserves, 0);
  const money = (minor: number) => formatMoney(fromMinor(minor));
  const each = journals.map((j) => `${j.reason.replace(/[.\s]+$/, '')} (the period to ${longDate(j.forPeriodId)}): ${j.reserves ? `reserves ${j.reserves > 0 ? 'increased' : 'reduced'} by ${money(Math.abs(j.reserves))}` : 'no effect on reserves'}.`);
  return {
    openingReserves: { original: restated - adjustment, adjustment, restated },
    journals,
    note: `Prior period adjustment. The comparative figures have been restated to correct ${journals.length === 1 ? 'an error' : 'errors'} in an earlier period. ${each.join(' ')} Profit and loss reserve at the start of the period: ${money(restated - adjustment)} as first stated, ${adjustment < 0 ? 'less' : 'plus'} ${money(Math.abs(adjustment))}, ${money(restated)} as restated.`,
  };
}

/**
 * A company's accounts for one accounting period (FORMULAS.md §22, "The period's accounts"), or
 * undefined when it has no such period (none kept here, or not one of `accountsPeriods`).
 */
export function periodAccounts({ src, company, engine, today, period: wanted, ledger: given }: PeriodAccountsInput): CompanyAccountsResponse | undefined {
  const books = company.books;
  if (!books) return undefined;
  const offered = accountsPeriods(company, today);
  const period = wanted ? offered.find((p) => p.end === wanted) : (offered.find((p) => p.end < today) ?? offered[0]);
  if (!period) return undefined;
  // Worked out to the end of the latest period offered, so each one shown holds its period-end postings.
  const ledger = given ?? companyLedger(src, company.id, { until: offered[0]!.end });
  const { start, end } = period;
  const accountsFiling = (e: ISODate) => books.filings.find((f) => f.kind === 'accounts' && f.periodEnd === e);
  const choice = (p: BooksPeriod): AccountsPeriodChoice => {
    const f = accountsFiling(p.end);
    const lines = f?.kind === 'accounts' && f.figures ? Object.values(f.figures).some((v) => v !== undefined) : false;
    return { start: p.start, end: p.end, ended: p.end < today, ...(f ? { filed: { filedOn: f.filedOn, ...(f.reference ? { reference: f.reference } : {}), lines } } : {}) };
  };
  const openingJournals = new Set(src.companyJournals(company.id).filter((j) => j.opening).map((j) => j.id));
  const name = (code: string) => ledgerName(code, (id) => src.account(id)?.name);
  // As accounts drawn up to this period's end present them: errors of earlier periods found by then restate those.
  const presented = presentedPostings(ledger.postings, end);
  const now = statements(presented, start, end, openingJournals, name);
  const { atEnd, profitAndLoss, trialBalance, balanceSheet } = now;

  // The period before (FRS 105 para 3.7): its balance sheet as filed, where its accounts are recorded
  // with lines, else worked out; its profit and loss when it is in these books.
  const prior = accountingPeriodsOf(books, end).find((p) => p.end === addDays(start, -1));
  let comparative: CompanyAccountsResponse['comparative'];
  if (prior) {
    // Whether these books hold its balance sheet at all: they reach its last day, or their opening balances
    // are as at then or before. Books taken over later say nothing of it, which is not the same as nothing.
    const openings = src.companyJournals(company.id).filter((j) => j.opening);
    const known = openings.every((j) => j.date <= prior.end) && ((books.ledgerFrom ?? books.incorporatedOn) <= prior.end || openings.length > 0);
    const was = statements(presented, prior.start, prior.end, openingJournals, name);
    // The same as they stood before this period's adjustments: what a restatement is measured from.
    const first = statements(presentedPostings(ledger.postings, prior.end), prior.start, prior.end, openingJournals, name);
    const filed = accountsFiling(prior.end);
    const figures = filed?.kind === 'accounts' && filed.figures && Object.values(filed.figures).some((v) => v !== undefined) ? filed.figures : undefined;
    // A line the filing does not give (one left blank) is as the books work it out, when they hold it; a line filed is as filed, moved by what was restated.
    const firstLine = (l: string) => (figures ? (figures as Record<string, number | undefined>)[l] : undefined) ?? (known ? first.whole[l] : undefined);
    const priorLine = (l: string) => {
      const v = firstLine(l);
      return v === undefined ? undefined : v + (was.whole[l] ?? 0) - (first.whole[l] ?? 0);
    };
    for (const l of balanceSheet.lines) {
      const v = priorLine(l.line);
      if (v !== undefined) l.prior = v;
      // B's and C's sub-lines before: as worked out, where the line is (a filing records the lines, not their sub-lines).
      const wasLine = was.balanceSheet.lines.find((x) => x.line === l.line);
      if (known && l.parts && wasLine && (!figures || (figures as Record<string, number | undefined>)[l.line] === undefined))
        for (const label of PARTS[l.line as 'B' | 'C']) {
          const before = wasLine.parts?.find((x) => x.label === label);
          const part = l.parts.find((x) => x.label === label);
          if (part) part.prior = before?.whole ?? 0;
          // A sub-line held before and not now is shown too, at nothing now.
          else if (before) l.parts.push({ label, codes: [], exact: 0, whole: 0, prior: before.whole });
        }
      if (l.parts) l.parts.sort((a, b) => PARTS[l.line as 'B' | 'C'].indexOf(a.label) - PARTS[l.line as 'B' | 'C'].indexOf(b.label));
    }
    const cap = balanceSheet.capital;
    const wasCap = was.balanceSheet.capital;
    const k = priorLine('K');
    if (k !== undefined) cap.total.prior = k;
    if (known) {
      cap.shareCapital.prior = wasCap.shareCapital.whole;
      cap.sharePremium.prior = wasCap.sharePremium.whole;
      cap.otherReserves.prior = wasCap.otherReserves.whole;
      if (k !== undefined) cap.reserve.prior = k - wasCap.shareCapital.whole - wasCap.sharePremium.whole - wasCap.otherReserves.whole;
    }
    // Its profit and loss is in these books when the books reach its first day.
    const inBooks = prior.start >= (books.ledgerFrom ?? books.incorporatedOn) && openings.every((j) => j.date <= prior.start);
    if (inBooks) {
      for (const l of profitAndLoss.lines) l.prior = was.profitAndLoss.lines.find((x) => x.line === l.line)!.amount;
      profitAndLoss.prior = { profitBeforeTax: was.profitAndLoss.profitBeforeTax, tax: was.profitAndLoss.tax, profit: was.profitAndLoss.profit };
    }
    const restated = ledger.postings.some((p) => p.adjusts && p.adjusts <= prior.end && p.date >= start && p.date <= end);
    comparative = {
      start: prior.start,
      end: prior.end,
      sheet: figures ? 'filed' : known ? 'computed' : 'unknown',
      profit: inBooks,
      ...(restated ? { restated: true as const, label: 'Restated' as const, before: { lines: MICRO_ENTITY_LINES.flatMap((l) => (firstLine(l) === undefined ? [] : [{ line: l, whole: firstLine(l)! }])), ...(inBooks ? { profit: first.profitAndLoss.profit } : {}) } } : {}),
    };
  }

  const adjustments = adjustmentsIn(src, company.id, ledger.postings, start, end, now.openingReserves, name);

  // The fixed asset register at the period's end.
  const register: RegisterRow[] = ledger.assets
    .filter((a) => a.acquired <= end && !(a.disposedOn && a.disposedOn < start))
    .map((a) => {
      const was = depreciationTo(a, addDays(start, -1));
      const toDate = depreciationTo(a, end);
      const gone = Boolean(a.disposedOn && a.disposedOn <= end);
      const costAtEnd = costOn(a, end);
      return { ...a, before: was, charge: toDate - was, toDate, costAtEnd, netBookValue: gone ? 0 : costAtEnd - toDate, disposedInPeriod: gone };
    });

  // The director's loan over the period, from its postings, in your sign.
  const loanPostings = ledger.postings.filter((p) => p.ledger === 'directors-loan');
  let directorLoan: LoanStatement | null = null;
  if (company.directorLoanAccountId || loanPostings.length) {
    const booksOpening = loanPostings.filter((p) => p.date < start).reduce((s, p) => s + p.amount, 0);
    const booksClosing = loanPostings.filter((p) => p.date <= end).reduce((s, p) => s + p.amount, 0);
    const movements = ledgerDirectorLoanMovements(src, company.id, ledger.postings)
      .filter((m) => m.date >= start && m.date <= end)
      .map((m) => ({ date: m.date, description: m.description, kind: m.kind, source: m.source, amount: toMinor(m.amount) }));
    directorLoan = { opening: -booksOpening, closing: -booksClosing, movements, books: { opening: booksOpening, closing: booksClosing } };
  }

  // Each company account's ledger against a statement balance that settles the period's last day.
  const reconciliation: BankReconciliation[] = src.companyAccounts(company.id).map((a) => {
    const code = accountLedger(a);
    const held = atEnd.get(code) ?? 0;
    const base = { accountId: a.id, name: a.name, ledger: code, books: held };
    if (a.currency !== 'GBP') return { ...base, statement: null, difference: null, status: 'other-currency' as const };
    const point = engine.balanceOn(a.id, end);
    const statement = point ? toMinor(point.value) : null;
    const settled = engine.statementFor(a.id, end);
    if (settled && statement !== null) return { ...base, statement, difference: statement - held, status: statement === held ? ('reconciled' as const) : ('differs' as const), basis: { date: settled.date, on: settled.on } };
    const moved = held !== 0 || ledger.postings.some((p) => p.ledger === code && p.date >= start && p.date <= end);
    return { ...base, statement, difference: statement === null ? null : statement - held, status: moved ? ('unverified' as const) : ('dormant' as const) };
  });

  // Locking against what was filed: the whole-pound lines filed against those worked out now.
  const filed = accountsFiling(end);
  const filing =
    filed?.kind === 'accounts'
      ? (() => {
          const figures = filed.figures ?? {};
          const compared = MICRO_ENTITY_LINES.flatMap((l) => (figures[l] !== undefined ? [{ line: l, filed: figures[l], computed: now.whole[l]! }] : []));
          return { filedOn: filed.filedOn, ...(filed.reference ? { reference: filed.reference } : {}), lines: compared, matches: compared.every((l) => l.filed === l.computed) };
        })()
      : undefined;

  // What stops it being ready.
  const checks: AccountsCheck[] = [];
  if (end >= today) checks.push({ kind: 'not-ended', end });
  for (const c of ledger.checks) {
    const d = checkDate(c);
    if (!d || d <= end) checks.push({ kind: 'ledger', check: c });
  }
  for (const code of CLEARING) if (atEnd.get(code)) checks.push({ kind: 'clearing', ledger: code, amount: atEnd.get(code)! });
  if (trialBalance.debit !== trialBalance.credit) checks.push({ kind: 'trial-balance', debit: trialBalance.debit, credit: trialBalance.credit });
  if (!balanceSheet.balances) checks.push({ kind: 'sheet', netAssets: now.netAssets, capital: now.total });
  for (const r of reconciliation) if (r.status === 'differs' || r.status === 'other-currency' || r.status === 'unverified') checks.push({ kind: 'bank', reconciliation: r });
  if (filing && !filing.matches) checks.push({ kind: 'drift', lines: filing.lines.filter((l) => l.filed !== l.computed) });

  return {
    company: { id: company.id, name: company.name },
    periods: offered.map(choice),
    period: { ...choice(period), first: period.start === books.incorporatedOn },
    ...(comparative ? { comparative } : {}),
    ...(adjustments ? { priorPeriodAdjustments: adjustments } : {}),
    ...(books.lockedThrough ? { lockedThrough: books.lockedThrough } : {}),
    profitAndLoss,
    balanceSheet,
    trialBalance,
    register,
    directorLoan,
    reconciliation,
    checks,
    ready: checks.length === 0,
    ...(filing ? { filing } : {}),
  };
}

/** The chart's order (balance sheet, then profit and loss), each of the company's own accounts under its parent (`bank:<id>` as `bank`). */
const CHART_ORDER = new Map(LEDGER_CODES.map((c, i) => [c.code, i]));
const chartIndex = (code: string): number => CHART_ORDER.get(code) ?? CHART_ORDER.get(code.split(':')[0]!) ?? Number.MAX_SAFE_INTEGER;
function byChart(a: string, b: string): number {
  return chartIndex(a) - chartIndex(b) || a.localeCompare(b);
}
