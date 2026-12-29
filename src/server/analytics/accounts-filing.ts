// A company's micro-entity accounts as it files them (docs/FORMULAS.md §22, "Filing the accounts"): for
// one accounting period, the balance sheet in the order and words of Companies House's micro-entity
// form, in whole pounds with the period before, each figure traced to the books; the notes a micro-entity
// gives (employees, advances to directors, commitments and arrangements off the balance sheet); the
// statements above the director's signature; the rounding statement; the optional accounting policies;
// whether the company qualifies for the micro-entity provisions; and what must be done before filing.
// Worked out from the period's accounts (analytics/period-accounts.ts) and what you confirm
// (`books.employees`, `books.accountsNotes`); nothing is stored here, and nothing is sent anywhere.
//
// This is company data, served only from its own routes (routes/company-books.ts). The book value of
// your shares it offers is recorded only when you choose to (POST /api/companies/:id/accounts/book-value).

import { accountingPolicies, approvalLine, COMPANY_TYPE_LABELS, REGISTERED_IN_LABELS, balanceSheetStatements, directorAdvances, longDate, monthsOfYear, qualification, ROUNDING_STATEMENT, type Qualification, type YearFigures } from '../../shared/accounts-filing';
import type { CompanyAccountsResponse, CompanyFilingResponse, EligibilityView, FilingGateItem, FilingSheetLine, IxbrlReadiness, ReportCode } from '../../shared/api';
import { accountingPeriodsOf } from '../../shared/company-books';
import type { ISODate } from '../../shared/dates';
import { ASSET_REGISTER_CLASSES, ledgerCode, PROFIT_LINE_LABELS, type AssetRegisterClass } from '../../shared/ledger';
import { isCompanyNumber, ixbrlProblems, profitProblems, renderIxbrl, sheetProblems, taxonomyFor, type IxbrlAccounts, type IxbrlFigure, type IxbrlSheet, type TradingStatus } from '../../shared/ixbrl';
import { FILING_DISCLAIMER } from '../../shared/disclaimers';
import { formatMoney, fromMinor, mulDivRound, roundToPounds, toMinor } from '../../shared/money';
import { MICRO_ENTITY_LINES, type Company, type MicroEntityLines, type OwnerNote } from '../../shared/schema';
import { ACCOUNTS_FILING_CHANNEL_RULES, COMPANY_SIZE_RULES, companySizeRulesFor, IDENTITY_VERIFICATION, ruleOn, type SizeLimits } from '../../shared/uk';
import type { BalanceEngine } from './balances';
import { companyLedger, type Ledger, type LedgerSource } from './ledger';
import { accountsPeriods, periodAccounts } from './period-accounts';

/** Staff costs (profit and loss line D): a month with any is a month payroll ran. */
const STAFF_COSTS = new Set(['directors-salaries', 'employer-ni', 'staff-pensions']);

/**
 * What would stop a company being a micro-entity, or filing with audit exemption, that only you can
 * say (CA 2006 ss384, 384A(8), 384B, 476, 478): none may apply at any time in the period.
 */
export const MICRO_EXCLUSIONS: readonly { key: string; text: string; source: string }[] = [
  { key: 'public', text: 'A public company.', source: 'CA 2006 ss384(1)(a), 478(a)' },
  { key: 'regulated', text: 'An authorised insurance company, a banking company, an e-money issuer, a MiFID investment firm or a UCITS management company; carrying on insurance market activity; or a Master Trust scheme funder.', source: 'CA 2006 ss384(1)(b), 478(b)' },
  { key: 'group', text: 'A member of an ineligible group (one with a traded or listed company, a Part 4A FSMA permission holder, or another regulated firm in it).', source: 'CA 2006 s384(1)(c), (2)' },
  { key: 'investment', text: 'An investment undertaking or a financial holding undertaking (Directive 2013/34/EU, Article 2(14) and (15)).', source: 'CA 2006 s384B(1)(b)–(c)' },
  { key: 'credit-insurance', text: 'A credit institution (a CRR firm) or an insurance undertaking.', source: 'CA 2006 s384B(1)(d)–(e)' },
  { key: 'charity', text: 'A charity.', source: 'CA 2006 s384B(1)(f)' },
  { key: 'parent', text: 'A parent company (it qualifies only when its group qualifies as small, and not when it prepares group accounts), or a subsidiary whose accounts are included in consolidated group accounts for the year.', source: 'CA 2006 ss384A(8), 384B(2)' },
  { key: 'special-register', text: 'A special register body or an employers’ association (Trade Union and Labour Relations (Consolidation) Act 1992).', source: 'CA 2006 s478(c)' },
  { key: 'group-audit', text: 'A member of a group at any time in the year (a parent or a subsidiary), unless the group qualifies as small and was not ineligible at any time in the year: audit exemption then depends on the group.', source: 'CA 2006 s479(1)' },
  { key: 'audit', text: 'Members holding 10% or more of its shares (of any class) asked for an audit, by notice deposited at least one month before the end of the year.', source: 'CA 2006 s476' },
];

/** Companies House's words for the sub-lines of B and C (its micro-entity form), in its order: a breakdown it takes but does not ask for. */
const SUB_LINES: Record<'B' | 'C', { part: string | null; label: string }[]> = {
  B: [
    { part: 'Intangible assets', label: 'Intangible assets' },
    { part: 'Tangible assets', label: 'Tangible assets' },
    { part: 'Investments', label: 'Investments (fixed assets)' },
  ],
  C: [
    { part: 'Stocks', label: 'Stocks' },
    { part: 'Debtors', label: 'Debtors' },
    { part: null, label: 'Investments (current assets)' },
    { part: 'Cash at bank and in hand', label: 'Cash at bank and in hand' },
  ],
};
/** Companies House's words for lines A–K (its micro-entity form, the format's own words where the form's help has none). */
const LINE_LABELS: Record<(typeof MICRO_ENTITY_LINES)[number], string> = {
  A: 'Called up share capital not paid',
  B: 'Total fixed assets',
  C: 'Total current assets',
  D: 'Prepayments and accrued income',
  E: 'Creditors: amounts falling due within one year',
  F: 'Net current assets (liabilities)',
  G: 'Total assets less current liabilities',
  H: 'Creditors: amounts falling due after more than one year',
  I: 'Provisions for liabilities',
  J: 'Accruals and deferred income',
  K: 'Total net assets (liabilities)',
};
const TOTAL_WORKING: Partial<Record<string, string>> = { F: 'C + D − E', G: 'A + B + F', K: 'G − H − I − J' };

export interface CompanyFilingInput {
  src: LedgerSource;
  company: Company;
  engine: Pick<BalanceEngine, 'balanceOn' | 'statementFor'>;
  today: ISODate;
  /** The period's last day; absent: the latest period ended, or the current one. */
  period?: ISODate | undefined;
}

/** The whole-pound lines A–K as the accounts give them now: what a filing records. */
export function filingLines(accounts: CompanyAccountsResponse): Required<MicroEntityLines> {
  return Object.fromEntries(MICRO_ENTITY_LINES.map((l) => [l, accounts.balanceSheet.lines.find((x) => x.line === l)!.whole])) as Required<MicroEntityLines>;
}

/** The balance sheet total (gross assets, A + B + C + D) of lines in whole pounds; absent when none of them is given. */
function assetsOf(lines: Partial<Record<string, number | undefined>>): number | undefined {
  const given = (['A', 'B', 'C', 'D'] as const).map((l) => lines[l]);
  return given.some((v) => v !== undefined) ? given.reduce<number>((s, v) => s + (v ?? 0), 0) : undefined;
}

/** What a registrar's fee or the subscribers' shares post to: the transactions that leave a company dormant (CA 2006 s1169(3)). */
const DORMANT_LEDGERS: ReadonlySet<string> = new Set(['companies-house-fees']);
const SUBSCRIBER_LEDGERS: ReadonlySet<string> = new Set(['share-capital', 'share-capital-unpaid']);

/**
 * Whether a company was dormant all period, and whether it has traded by its end, as its books show:
 *
 * - **dormant** (CA 2006 s1169): no significant accounting transaction in the period, which leaves out
 *   the shares its subscribers took (s1169(3)(a): only in the period it was incorporated in) and fees to
 *   the registrar (s1169(3)(b)). Anything else in the books, a loan from its director among it, is one; so
 *   is a penalty for late accounts, which the Act leaves out too but the books do not tell from others;
 * - **trading** once the day it started to trade has come, or it has a sale; else never traded. That it
 *   has stopped is not something the books can tell.
 */
export function tradingOf(ledger: Pick<Ledger, 'postings'>, books: Pick<NonNullable<Company['books']>, 'incorporatedOn' | 'tradeStartedOn'>, p: { start: ISODate; end: ISODate }): { dormant: boolean; status: TradingStatus } {
  const sources = new Map<string, Set<string>>();
  for (const x of ledger.postings) {
    if (x.date < p.start || x.date > p.end) continue;
    const key = `${x.source.kind}:${x.source.id}`;
    (sources.get(key) ?? sources.set(key, new Set()).get(key)!).add(x.ledger);
  }
  const first = p.start === books.incorporatedOn;
  /** Where the money came from or went: said beside what it was for, never by itself. */
  const isMoney = (code: string) => code === 'directors-loan' || Boolean(ledgerCode(code)?.account);
  const insignificant = (codes: ReadonlySet<string>) => {
    const what = [...codes].filter((c) => !isMoney(c));
    return what.length > 0 && what.every((c) => DORMANT_LEDGERS.has(c) || (first && SUBSCRIBER_LEDGERS.has(c)));
  };
  const traded = Boolean(books.tradeStartedOn && books.tradeStartedOn <= p.end) || ledger.postings.some((x) => x.ledger === 'turnover' && x.date <= p.end);
  return { dormant: [...sources.values()].every(insignificant), status: traded ? 'trading' : 'never-traded' };
}

/** The profit and loss account in whole pounds: each line rounded, the profit their sum. */
function wholeProfit(acc: CompanyAccountsResponse): CompanyFilingResponse['profitAndLoss'] {
  const lines = acc.profitAndLoss.lines.map((l) => ({ line: l.line, label: l.label, whole: roundToPounds(l.amount), ...(l.prior !== undefined ? { prior: roundToPounds(l.prior) } : {}) }));
  const priors = lines.map((l) => l.prior);
  return [...lines, { line: 'H' as const, label: PROFIT_LINE_LABELS.H, whole: lines.reduce((s, l) => s + l.whole, 0), ...(priors.every((x) => x !== undefined) ? { prior: priors.reduce((s: number, x) => s + x, 0) } : {}) }];
}

/**
 * One period's filing sheet (FORMULAS.md §22, "Filing the accounts"), or undefined when the company has
 * no such period in its books.
 */
export function companyFiling({ src, company, engine, today, period }: CompanyFilingInput): CompanyFilingResponse | undefined {
  const books = company.books;
  if (!books) return undefined;
  const offered = accountsPeriods(company, today);
  if (!offered.length) return undefined;
  const ledger: Ledger = companyLedger(src, company.id, { until: offered[0]!.end });
  const acc = periodAccounts({ src, company, engine, today, period, ledger });
  if (!acc) return undefined;
  const p = acc.period;
  const first = books.ledgerFrom ?? books.incorporatedOn;
  const notes = books.accountsNotes?.find((n) => n.periodEnd === p.end);
  const employees = books.employees?.find((e) => e.periodEnd === p.end)?.average;
  const filed = books.filings.find((f) => f.kind === 'accounts' && f.periodEnd === p.end);
  const filedFigures = (end: ISODate) => {
    const f = books.filings.find((x) => x.kind === 'accounts' && x.periodEnd === end);
    return f?.kind === 'accounts' && f.figures && Object.values(f.figures).some((v) => v !== undefined) ? f.figures : undefined;
  };

  // ─── The balance sheet, in the form's order ─────────────────────────────────────────────────────
  const line = (l: string) => acc.balanceSheet.lines.find((x) => x.line === l)!;
  const priorSheet = acc.comparative?.sheet;
  const sheet: FilingSheetLine[] = [];
  for (const l of MICRO_ENTITY_LINES) {
    const at = line(l);
    if (l === 'B' || l === 'C') {
      for (const s of SUB_LINES[l]) {
        const part = s.part ? at.parts?.find((x) => x.label === s.part) : undefined;
        sheet.push({ key: `${l}:${s.label}`, line: l, label: s.label, sub: true, whole: part?.whole ?? 0, exact: part?.exact ?? 0, ...(acc.comparative ? (part?.prior !== undefined ? { prior: part.prior } : priorSheet === 'computed' ? { prior: 0 } : {}) : {}), trace: part?.codes ?? [] });
      }
    }
    const working = TOTAL_WORKING[l];
    sheet.push({ key: l, line: l, label: LINE_LABELS[l], whole: at.whole, exact: at.exact, ...(at.prior !== undefined ? { prior: at.prior } : {}), ...(working ? { total: true, working } : l === 'B' || l === 'C' ? { working: 'the sum of the lines above it, each rounded' } : {}), trace: working || l === 'K' ? [] : at.codes });
  }
  const cap = acc.balanceSheet.capital;
  const capitalLine = (key: string, label: string, f: { exact: number; whole: number; prior?: number }, trace: ReportCode[], extra: Partial<FilingSheetLine> = {}): FilingSheetLine => ({ key, label, whole: f.whole, exact: f.exact, ...(f.prior !== undefined ? { prior: f.prior } : {}), trace, ...extra });
  const capCode = (ledgerCode: string) => line('K').codes.filter((c) => c.ledger === ledgerCode);
  const capital: FilingSheetLine[] = [
    capitalLine('share-capital', 'Called up share capital', cap.shareCapital, capCode('share-capital')),
    capitalLine('share-premium', 'Share premium account', cap.sharePremium, capCode('share-premium')),
    capitalLine('revaluation', 'Revaluation reserve', { exact: 0, whole: 0, ...(acc.comparative && priorSheet !== 'unknown' ? { prior: 0 } : {}) }, [], { note: 'Assets are measured at cost under FRS 105: never revalued.' }),
    capitalLine('other-reserves', 'Other reserves', cap.otherReserves, capCode('other-reserves')),
    capitalLine('reserve', 'Profit and loss account', cap.reserve, capCode('retained-earnings'), { note: 'Total net assets less the share capital and other reserves, each rounded: so they add up to it.' }),
    capitalLine('funds', 'Shareholders’ funds', cap.total, [], { total: true, working: 'the sum of the lines above it: total net assets (K)' }),
  ];

  // ─── The notes ──────────────────────────────────────────────────────────────────────────────────
  const loan = acc.directorLoan;
  const advances = directorAdvances(loan ? { opening: loan.opening, movements: loan.movements } : { opening: 0, movements: [] });
  const months = monthsOfYear(p);
  const staff = ledger.postings.filter((x) => STAFF_COSTS.has(x.ledger) && x.date >= p.start && x.date <= p.end);
  const paye = Boolean(books.paye && books.paye.from <= p.end && !(books.paye.closedOn && books.paye.closedOn < p.start));
  const payrollMonths = months.filter((m) => staff.some((x) => x.date >= m.start && x.date <= m.end && x.amount)).length;
  const staffCosts = staff.reduce((s, x) => s + x.amount, 0);
  const hint = paye || staff.length ? { paye, months: months.length, payrollMonths, staffCosts, onePerson: Math.round((payrollMonths * 100) / months.length) / 100 } : undefined;

  // ─── Eligibility ────────────────────────────────────────────────────────────────────────────────
  const rules = companySizeRulesFor(p.start);
  const periods = accountingPeriodsOf(books, p.end).filter((x) => x.end <= p.end);
  const years: YearFigures[] = periods.map((y) => {
    const people = books.employees?.find((e) => e.periodEnd === y.end)?.average;
    if (y.end === p.end) {
      const turnover = y.start >= first ? acc.profitAndLoss.lines.find((l) => l.line === 'A')!.amount : undefined;
      return { start: y.start, end: y.end, turnover, assets: assetsOf(filedFigures(y.end) ?? filingLines(acc)), employees: people };
    }
    const figures = filedFigures(y.end);
    const there = y.end >= first ? periodAccounts({ src, company, engine, today, period: y.end, ledger }) : undefined;
    const turnover = there && y.start >= first ? there.profitAndLoss.lines.find((l) => l.line === 'A')!.amount : undefined;
    return { start: y.start, end: y.end, turnover, assets: assetsOf(figures ?? (there ? filingLines(there) : {})), employees: people };
  });
  const firstYear = periods[0]?.start === books.incorporatedOn;
  const view = (kind: 'micro' | 'small', limits: SizeLimits, q: Qualification): EligibilityView => ({ kind, limits, ...(q.qualifies === undefined ? {} : { qualifies: q.qualifies }), rule: q.rule, years: q.years });
  const micro = qualification(years, rules.micro, { firstYear, previousQualified: notes?.previousQualified });
  let small = qualification(years, rules.small, { firstYear, ...(notes?.previousQualified ? { previousQualified: true } : {}) });
  // Within the micro-entity limits is within the small ones, so a micro-entity is small (FORMULAS.md §22).
  if (small.qualifies === undefined && micro.qualifies) small = { ...small, qualifies: true, rule: micro.rule };
  // Your answer for the year before is asked for, and used, only while the books cannot work it out.
  const askPrevious = rules.covered && micro.askPrevious;
  const eligibility: CompanyFilingResponse['eligibility'] = {
    from: rules.from,
    covered: rules.covered,
    coveredFrom: COMPANY_SIZE_RULES[0]!.from,
    micro: view('micro', rules.micro, micro),
    small: view('small', rules.small, small),
    notExcluded: notes?.notExcluded ?? null,
    previousQualified: askPrevious ? (notes?.previousQualified ?? null) : null,
    askPrevious,
    // The years before the books, whose employees you may give for the size test.
    earlier: periods.filter((y) => y.end < p.end).slice(-3).map((y) => ({ start: y.start, end: y.end, employees: books.employees?.find((e) => e.periodEnd === y.end)?.average ?? null })),
    exclusions: MICRO_EXCLUSIONS.map((x) => ({ ...x })),
  };

  // ─── What must be done before filing ─────────────────────────────────────────────────────────────
  const notesDone = Boolean(notes?.offBalanceSheet && notes.commitments && notes.directors && (!advances.any || notes.advances));
  const particulars = notes?.particulars;
  const eligible = rules.covered && micro.qualifies === true && small.qualifies === true && notes?.notExcluded === true;
  const gate: FilingGateItem[] = [
    { key: 'ended', ok: p.ended, label: 'The period has ended', detail: p.ended ? 'Its last day has passed.' : `It runs to its last day, ${longDate(p.end)}.` },
    { key: 'accounts', ok: acc.ready, label: 'Its accounts are ready', detail: acc.ready ? 'Every check on the Accounts tab is clear.' : `${acc.checks.length} check${acc.checks.length === 1 ? '' : 's'} on the Accounts tab to clear.` },
    { key: 'employees', ok: employees !== undefined, label: 'The average number of employees is given', detail: employees !== undefined ? `${employees}.` : 'Give it below: a note every company gives (CA 2006 s411(1)).' },
    { key: 'notes', ok: notesDone, label: 'The notes are confirmed', detail: notesDone ? 'Arrangements off the balance sheet, advances and guarantees for directors, commitments.' : 'Confirm each note below, “none” where there is none.' },
    { key: 'number', ok: Boolean(company.number), label: 'Its company number is known', detail: company.number ? `${company.number}.` : 'The accounts must give the company’s name and number (CA 2006 s396(A1)(b)): give its number with the company, on its shares’ account page.' },
    { key: 'particulars', ok: Boolean(particulars), label: 'Its particulars are confirmed', detail: particulars ? 'Where it is registered, what kind of company it is, and that it is not being wound up.' : 'Confirm below where it is registered, what kind of company it is, and that it is not being wound up (CA 2006 s396(A1); FRS 105 para 3.13A).' },
    { key: 'eligibility', ok: eligible, label: 'It qualifies for the micro-entity provisions', detail: !rules.covered ? `Periods beginning before ${longDate(COMPANY_SIZE_RULES[0]!.from)} are not covered.` : eligible ? 'By its size, and none of the exclusions applies, as you confirmed.' : micro.qualifies === false ? 'Not by its size: micro-entity accounts are not for it.' : notes?.notExcluded !== true ? 'Confirm that none of the exclusions applies.' : 'Its size cannot be told yet: see below.' },
  ];

  // ─── The book value of your shares ──────────────────────────────────────────────────────────────
  const k = filedFigures(p.end)?.K ?? line('K').whole;
  const unpaid = filedFigures(p.end)?.A ?? line('A').whole;
  const shares = company.holdings.reduce((s, h) => s + h.shares, 0);
  const classes = [...new Set(company.holdings.map((h) => h.shareClass))];
  const totals = [...new Set(company.holdings.map((h) => h.totalShares).filter((t): t is number => t !== undefined))];
  const recorded = company.valuations.find((v) => v.asOf === p.end && v.method === 'net-assets');
  let why: string | undefined;
  if (!p.ended) why = 'The period has not ended.';
  else if (!acc.ready && !filed) why = 'Its accounts are not ready or filed: the figure could still change.';
  else if (!company.holdings.length) why = 'You hold no shares in it here: add your holding on its account page.';
  else if (classes.length !== 1) why = 'Your shares are of more than one class: a book value by class is not worked out here.';
  else if (totals.length !== 1 || company.holdings.some((h) => h.totalShares === undefined)) why = 'Give the shares it has issued with your holding on its account page.';
  else if (!company.accountId) why = 'Your shares in it have no account in your estate to record a value on.';
  const value = why ? undefined : k <= 0 ? 0 : fromMinor(mulDivRound(toMinor(k), Math.round(shares * 1e6), Math.round(totals[0]! * 1e6)));
  // What a book value leaves out: the loan it owes you counted in full beside shares at nothing, and share capital you owe it.
  const pounds = (n: number) => `£${n.toLocaleString('en-GB')}`;
  const owedToYou = loan && loan.closing > 0 ? fromMinor(loan.closing) : 0;
  const caveats: string[] = [];
  if (k < 0 && owedToYou > 0) caveats.push(`Your estate counts the ${formatMoney(owedToYou)} it owes you on your director’s loan in full beside these shares at nothing: with its net liabilities, that may overstate by up to ${formatMoney(Math.min(-k, owedToYou))}.`);
  if (unpaid > 0) caveats.push(`Its share capital not paid (${pounds(unpaid)}, line A) is owed to it by its shareholders, you among them: it is in its net assets already.`);

  const trading = tradingOf(ledger, books, p);
  // The approval as filed, else as you gave it for the accounts to be filed.
  const approval = filed?.kind === 'accounts' ? { date: filed.approvedOn, director: filed.approvedBy, registeredOffice: filed.registeredOffice } : { date: notes?.approvalDate, director: notes?.signingDirector, registeredOffice: notes?.registeredOffice };
  const approved = { ...(approval.date ? { date: approval.date } : {}), ...(approval.director ? { director: approval.director } : {}), ...(approval.registeredOffice ? { registeredOffice: approval.registeredOffice } : {}), ...(notes?.principalActivities ? { principalActivities: notes.principalActivities } : {}) };
  const channel = ruleOn(ACCOUNTS_FILING_CHANNEL_RULES, today);
  const softwareOnly = ACCOUNTS_FILING_CHANNEL_RULES.find((r) => !r.webFiling)!.from;
  const filedLines = filed?.kind === 'accounts' ? (acc.filing?.lines ?? []) : [];
  return {
    company: { id: company.id, name: company.name, ...(company.number ? { number: company.number } : {}) },
    periods: acc.periods,
    period: acc.period,
    channel: { webFiling: channel.webFiling, softwareOnlyFrom: softwareOnly, enhancedAuditStatement: channel.enhancedAuditStatement, enhancedStatementFrom: ACCOUNTS_FILING_CHANNEL_RULES.find((r) => r.enhancedAuditStatement)!.from, identity: { ...IDENTITY_VERIFICATION } },
    accounts: { ready: acc.ready, checks: acc.checks.length, ...(acc.lockedThrough ? { lockedThrough: acc.lockedThrough } : {}) },
    ...(acc.comparative ? { comparative: { start: acc.comparative.start, end: acc.comparative.end, sheet: acc.comparative.sheet, ...(acc.comparative.restated ? { restated: true as const } : {}) } } : {}),
    ...(acc.priorPeriodAdjustments ? { priorPeriodAdjustments: acc.priorPeriodAdjustments } : {}),
    sheet,
    capital,
    lines: filingLines(acc),
    rounding: ROUNDING_STATEMENT,
    notes: {
      offBalanceSheet: notes?.offBalanceSheet ?? null,
      commitments: notes?.commitments ?? null,
      directors: notes?.directors ?? null,
      employees: { average: employees ?? null, ...(acc.comparative ? { prior: books.employees?.find((e) => e.periodEnd === acc.comparative!.end)?.average ?? null } : {}), ...(hint ? { hint } : {}) },
      // The period before's commitments as you confirmed them, beside this period's (FRS 105 paras 3.7, 3.10).
      ...(acc.comparative ? { commitmentsPrior: books.accountsNotes?.find((x) => x.periodEnd === acc.comparative!.end)?.commitments ?? null } : {}),
      advances: { ...advances, loan: Boolean(loan), given: notes?.advances ?? null },
    },
    particulars: particulars ?? null,
    statements: balanceSheetStatements(p, { dormant: trading.dormant }),
    approval: { line: approvalLine(approved.date, approved.director), ...approved },
    trading,
    profitAndLoss: wholeProfit(acc),
    policies: accountingPolicies({
      lives: policiesInForce(books.policies ?? [], new Set(acc.register.map((a) => a.class)), p),
      ownLives: acc.register.some((a) => a.life === 'asset'),
      residual: acc.register.some((a) => a.residual !== undefined),
      months: books.depreciationMonths ?? 'acquisition',
      tangible: acc.register.some((a) => a.class !== 'intangible'),
      intangible: acc.register.some((a) => a.class === 'intangible'),
      vat: Boolean(books.vat && books.vat.registeredFrom <= p.end && !(books.vat.deregisteredOn && books.vat.deregisteredOn <= p.start)),
      accruals: (['prepayments', 'accruals', 'deferred-income', 'accrued-income'] as const).some((c) => acc.trialBalance.rows.some((r) => r.ledger === c)),
    }),
    eligibility,
    gate,
    ready: gate.every((g) => g.ok) && !filed,
    ...(filed?.kind === 'accounts'
      ? { filing: { filedOn: filed.filedOn, ...(filed.reference ? { reference: filed.reference } : {}), ...(filed.approvedOn ? { approvedOn: filed.approvedOn } : {}), ...(filed.approvedBy ? { approvedBy: filed.approvedBy } : {}), ...(filed.registeredOffice ? { registeredOffice: filed.registeredOffice } : {}), lines: filedLines, matches: filedLines.every((l) => l.filed === l.computed) } }
      : {}),
    bookValue: { asOf: p.end, netAssets: k, ...(why ? { why } : {}), ...(shares ? { shares } : {}), ...(classes.length === 1 ? { shareClass: classes[0]! } : {}), ...(totals.length === 1 ? { totalShares: totals[0]! } : {}), caveats, ...(value !== undefined ? { value } : {}), ...(recorded ? { recorded: { value: recorded.value, ...(recorded.netAssets !== undefined ? { netAssets: recorded.netAssets } : {}) } } : {}) },
    disclaimer: FILING_DISCLAIMER,
  };
}

/** Each class's depreciation policy in force at a period's end, for the classes on its register: the day it took effect when that was in the period. */
function policiesInForce(policies: NonNullable<NonNullable<Company['books']>['policies']>, classes: ReadonlySet<string>, p: { start: ISODate; end: ISODate }): { class: AssetRegisterClass; months: number; from?: ISODate; before?: number }[] {
  const out: { class: AssetRegisterClass; months: number; from?: ISODate; before?: number }[] = [];
  for (const c of ASSET_REGISTER_CLASSES) {
    if (!classes.has(c)) continue;
    const rows = policies.filter((x) => x.class === c && (!x.effectiveFrom || x.effectiveFrom <= p.end)).sort((a, b) => (a.effectiveFrom ?? '').localeCompare(b.effectiveFrom ?? ''));
    const inForce = rows.at(-1);
    const changed = inForce?.effectiveFrom && inForce.effectiveFrom >= p.start ? inForce.effectiveFrom : undefined;
    // A change in the period: the life before it too (the latest earlier row, for the class), so the period's charge is explained.
    const before = changed ? rows.at(-2)?.months : undefined;
    if (inForce) out.push({ class: c, months: inForce.months, ...(changed ? { from: changed } : {}), ...(before !== undefined ? { before } : {}) });
  }
  return out;
}

/**
 * The filing sheet's figures as CSV (`format=csv`): the balance sheet in the form's order with the
 * period before, capital and reserves, the notes, the statements and the rounding statement, ending with
 * the disclaimer.
 */
export function filingCsv(company: Pick<Company, 'name' | 'number'>, v: CompanyFilingResponse, cell: (x: string | number) => string): string {
  const out = [['line', 'item', 'this period (£)', v.comparative ? `period to ${v.comparative.end} (£)` : 'period before (£)'].map(cell).join(',')];
  const row = (l: FilingSheetLine) => [l.line && !l.sub ? l.line : '', `${l.sub ? '  ' : ''}${l.label}`, l.whole, l.prior ?? ''].map((x) => cell(x)).join(',');
  for (const l of v.sheet) out.push(row(l));
  out.push(cell('Capital and reserves'));
  for (const l of v.capital) out.push(row(l));
  out.push('', ['company', company.name].map(cell).join(','), ['company number', company.number ?? ''].map(cell).join(','), ['period', `${v.period.start} to ${v.period.end}`].map(cell).join(','));
  if (v.particulars) out.push(['registered in', REGISTERED_IN_LABELS[v.particulars.registeredIn]].map(cell).join(','), ['company type', COMPANY_TYPE_LABELS[v.particulars.type]].map(cell).join(','));
  out.push(['registered office', v.filing?.registeredOffice ?? 'given when the filing is recorded'].map(cell).join(','));
  const n = v.notes;
  const note = (label: string, x: CompanyFilingResponse['notes']['commitments']) => [label, x === null ? 'not confirmed' : 'none' in x ? 'None' : `${x.text}${x.amount !== undefined ? ` (total £${x.amount.toFixed(2)})` : ''}`].map(cell).join(',');
  out.push(['average number of employees', n.employees.average ?? 'not given', ...(n.employees.prior !== undefined ? [`period before: ${n.employees.prior ?? 'not given'}`] : [])].map((x) => cell(x)).join(','));
  out.push(
    [
      'advances and credits to directors (books)',
      n.advances.any ? `owed at the start £${fromMinor(n.advances.opening).toFixed(2)}, advanced £${fromMinor(n.advances.advanced).toFixed(2)}, repaid £${fromMinor(n.advances.repaid).toFixed(2)}, owed at the end £${fromMinor(n.advances.closing).toFixed(2)}, most owed £${fromMinor(n.advances.maximum).toFixed(2)}${n.advances.given ? `; interest ${n.advances.given.interest}; ${n.advances.given.conditions}; written off £${(n.advances.given.writtenOff ?? 0).toFixed(2)}; waived £${(n.advances.given.waived ?? 0).toFixed(2)}` : ''}` : 'None',
    ]
      .map(cell)
      .join(','),
  );
  out.push(note('other advances, credits and guarantees for directors', n.directors));
  out.push(note('financial commitments, guarantees and contingencies', n.commitments));
  if (n.commitmentsPrior !== undefined) out.push(note('financial commitments, guarantees and contingencies (period before)', n.commitmentsPrior));
  out.push(note('arrangements not on the balance sheet', n.offBalanceSheet));
  out.push('');
  for (const s of v.statements) out.push(cell(s.text));
  out.push(cell(v.rounding));
  if (!v.ready && !v.filing) out.push(cell(`Not ready to file: ${v.gate.filter((g) => !g.ok).map((g) => g.label.toLowerCase()).join('; ')}.`));
  out.push('', cell(v.disclaimer));
  return out.join('\n') + '\n';
}

/** The filing sheet's figures as JSON (`format=json`): what to file, the notes and statements, ending with the disclaimer. */
export function filingJson(company: Pick<Company, 'name' | 'number'>, v: CompanyFilingResponse): Record<string, unknown> {
  return {
    company: { name: company.name, ...(company.number ? { number: company.number } : {}) },
    period: { start: v.period.start, end: v.period.end },
    ...(v.comparative ? { comparative: { start: v.comparative.start, end: v.comparative.end, sheet: v.comparative.sheet } } : {}),
    currency: 'GBP: the balance sheet in whole pounds, the notes in pounds and pence',
    balanceSheet: v.sheet.map((l) => ({ ...(l.line ? { line: l.line } : {}), label: l.label, ...(l.sub ? { subLine: true } : {}), value: l.whole, ...(l.prior !== undefined ? { prior: l.prior } : {}) })),
    capitalAndReserves: v.capital.map((l) => ({ label: l.label, value: l.whole, ...(l.prior !== undefined ? { prior: l.prior } : {}) })),
    lines: v.lines,
    notes: {
      averageEmployees: v.notes.employees.average,
      ...(v.notes.employees.prior !== undefined ? { averageEmployeesBefore: v.notes.employees.prior } : {}),
      // The books' advances are pence: given here in pounds and pence, as every other note's amount.
      advances: {
        owedAtStart: fromMinor(v.notes.advances.opening),
        advanced: fromMinor(v.notes.advances.advanced),
        repaid: fromMinor(v.notes.advances.repaid),
        owedAtEnd: fromMinor(v.notes.advances.closing),
        mostOwed: fromMinor(v.notes.advances.maximum),
        any: v.notes.advances.any,
        ...(v.notes.advances.given ? { interest: v.notes.advances.given.interest, conditions: v.notes.advances.given.conditions, writtenOff: v.notes.advances.given.writtenOff ?? 0, waived: v.notes.advances.given.waived ?? 0 } : {}),
      },
      directors: v.notes.directors,
      commitments: v.notes.commitments,
      ...(v.notes.commitmentsPrior !== undefined ? { commitmentsBefore: v.notes.commitmentsPrior } : {}),
      offBalanceSheet: v.notes.offBalanceSheet,
    },
    particulars: { number: company.number ?? null, ...(v.particulars ?? {}), ...(v.filing?.registeredOffice ? { registeredOffice: v.filing.registeredOffice } : {}) },
    statements: v.statements.map((s) => s.text),
    rounding: v.rounding,
    ready: v.ready,
    disclaimer: v.disclaimer,
  };
}

// ─── The accounts as an iXBRL file (shared/ixbrl.ts; FORMULAS.md §22, "The iXBRL file") ───────────────

/** The name an iXBRL file says made it (the taxonomy's name of the production software). */
const SOFTWARE = 'Counting House';

/** The filing sheet as the figures and words an iXBRL file is made from: what is missing is left empty, for `ixbrlProblems` to name. */
function ixbrlAccounts(v: CompanyFilingResponse, opts: { profitAndLoss?: boolean | undefined }): IxbrlAccounts {
  const figure = (l: { whole: number; prior?: number }): IxbrlFigure => ({ value: l.whole, ...(l.prior !== undefined ? { prior: l.prior } : {}) });
  const n = v.notes;
  const words = (x: OwnerNote | null | undefined, none: string) => (!x || 'none' in x ? none : x.text);
  const a = n.advances;
  const given = a.given;
  const pounds = (amount: number | undefined, what: string) => (amount ? ` ${what}: £${roundToPounds(toMinor(amount)).toLocaleString('en-GB')}.` : '');
  return {
    company: { name: v.company.name, number: v.company.number ?? '' },
    period: { start: v.period.start, end: v.period.end },
    ...(v.comparative ? { prior: { start: v.comparative.start, end: v.comparative.end, restated: v.comparative.restated } } : {}),
    particulars: { type: v.particulars ? COMPANY_TYPE_LABELS[v.particulars.type] : '', registeredIn: v.particulars ? REGISTERED_IN_LABELS[v.particulars.registeredIn] : '', registeredOffice: v.approval.registeredOffice ?? '', legalForm: v.particulars?.type ?? 'private-limited-by-shares', principalActivities: v.approval.principalActivities },
    sheet: Object.fromEntries(MICRO_ENTITY_LINES.map((l) => [l, figure(v.sheet.find((x) => x.key === l)!)])) as IxbrlSheet,
    equity: figure(v.capital.find((x) => x.key === 'funds')!),
    ...(opts.profitAndLoss ? { profitAndLoss: Object.fromEntries(v.profitAndLoss.map((l) => [l.line, figure(l)])) as NonNullable<IxbrlAccounts['profitAndLoss']> } : {}),
    employees: { average: n.employees.average ?? NaN, ...(n.employees.prior !== undefined && n.employees.prior !== null ? { prior: n.employees.prior } : {}) },
    dormant: v.trading.dormant,
    trading: v.trading.status,
    statements: v.statements.map((s) => ({ key: s.key, text: s.text })),
    approval: { date: v.approval.date ?? '', director: v.approval.director ?? '' },
    notes: {
      rounding: v.rounding,
      ...(a.any
        ? {
            advances: {
              opening: roundToPounds(a.opening),
              advanced: roundToPounds(a.advanced),
              repaid: roundToPounds(a.repaid),
              closing: roundToPounds(a.closing),
              terms: given ? `Interest: ${given.interest}. Main conditions: ${given.conditions}.${pounds(given.writtenOff, 'Written off')}${pounds(given.waived, 'Waived')}` : '',
            },
          }
        : {}),
      directors: words(n.directors, a.any ? 'There were no other advances, credits or guarantees for directors.' : 'There were no advances or credits to directors, and no guarantees on their behalf.'),
      commitments: {
        text: words(n.commitments, 'There were no financial commitments, guarantees or contingencies not included in the balance sheet.'),
        ...(n.commitments && 'text' in n.commitments && n.commitments.amount !== undefined ? { amount: roundToPounds(toMinor(n.commitments.amount)) } : {}),
        ...(n.commitmentsPrior ? { priorText: words(n.commitmentsPrior, 'none.') } : {}),
        ...(n.commitmentsPrior && 'text' in n.commitmentsPrior && n.commitmentsPrior.amount !== undefined ? { priorAmount: roundToPounds(toMinor(n.commitmentsPrior.amount)) } : {}),
      },
      offBalanceSheet: words(n.offBalanceSheet, 'There were no arrangements not included in the balance sheet.'),
      ...(v.priorPeriodAdjustments ? { priorPeriod: v.priorPeriodAdjustments.note } : {}),
    },
    software: SOFTWARE,
  };
}

/**
 * Whether a period's accounts can be made into an iXBRL file, and what stops them: everything the filing
 * sheet asks for, the approval (its day, the director who signs and the registered office the accounts
 * state), a balance sheet that adds up, and the period before's, which must be known. Companies House
 * refuses a file with any mandatory tag missing, so none is made without them all. With `profitAndLoss`,
 * what stops the one HMRC takes counts too; it is given apart either way.
 */
export function ixbrlReadiness(v: CompanyFilingResponse, today: ISODate, opts: { profitAndLoss?: boolean | undefined } = {}): IxbrlReadiness {
  const a = ixbrlAccounts(v, {});
  // Recorded as filed, what was confirmed then stands: only what the file itself needs is asked for.
  const blockers: IxbrlReadiness['blockers'] = v.gate.filter((g) => !g.ok && !(v.filing && (g.key === 'accounts' || g.key === 'notes'))).map((g) => ({ key: g.key, text: `${g.label}: not yet. ${g.detail}` }));
  const has = (key: string) => blockers.some((b) => b.key === key);
  const need = (key: string, missing: boolean, text: string) => {
    if (missing && !has(key)) blockers.push({ key, text });
  };
  need('number', !isCompanyNumber(a.company.number), 'The company’s number is not a Companies House number: 8 characters, such as 12345678 or SC123456.');
  need('approval-date', !a.approval.date, 'Give the day the board approved the accounts, on or after the balance sheet date (CA 2006 s414(1)).');
  need('signing-director', !a.approval.director, 'Give the director who signs the balance sheet on the board’s behalf (CA 2006 ss414(2), 444(6)).');
  need('registered-office', !a.particulars.registeredOffice, 'Give the registered office, which the accounts must state (CA 2006 s396(A1)(d); FRS 105 para 3.13A).');
  if (a.approval.date > today) blockers.push({ key: 'approval-date', text: 'The accounts are to be approved in the future: make the file once the board has approved them.' });
  const sheet = sheetProblems(a.sheet, a.equity);
  if (sheet.length) blockers.push({ key: 'balance', text: sheet.join(' ') });
  need('comparative', Boolean(v.comparative) && [...Object.values(a.sheet), a.equity].some((f) => f.prior === undefined), `The balance sheet at ${longDate(v.comparative?.end ?? v.period.end)}, the period before, is not known: these books start after it, and the accounts must give it (FRS 105 para 3.7). Record those accounts as filed with every line of their balance sheet (0 where there was nothing), or date the opening balances on that day.`);
  // Anything else the file would refuse to be made without.
  if (!blockers.length) blockers.push(...ixbrlProblems(a).map((text) => ({ key: 'accounts', text })));
  const forHmrc = profitProblems(ixbrlAccounts(v, { profitAndLoss: true }));
  const profitAndLoss = { ready: !blockers.length && !forHmrc.length, blockers: forHmrc };
  if (opts.profitAndLoss) blockers.push(...forHmrc);
  const tax = taxonomyFor(v.period.end);
  const negative = [a.sheet.G, a.equity].some((f) => f.value < 0 || (f.prior ?? 0) < 0);
  const priorSheet = sheetProblems(a.sheet, a.equity, 'prior');
  return {
    company: v.company,
    period: { start: v.period.start, end: v.period.end },
    ready: blockers.length === 0,
    blockers,
    profitAndLoss,
    warnings: [
      ...(negative ? ['It has net liabilities, so total assets less current liabilities or capital and reserves is below nothing. Filing software that applies HMRC’s style rule 5.3 may point at them, because the taxonomy’s names for them have no word in brackets for a negative: the figures and their signs are right.'] : []),
      ...(priorSheet.length ? [`The period before, as filed, does not add up: ${priorSheet.join(' ')}`] : []),
      ...(v.channel.enhancedAuditStatement ? [`From ${longDate(v.channel.enhancedStatementFrom)} a company claiming audit exemption gives a strengthened statement: the words here are those from before it, so check them against Companies House’s.`] : []),
      ...(v.trading.dormant ? ['The books show nothing in the period but its shares or Companies House’s fees, so the accounts say it was dormant (CA 2006 s1169) and claim a dormant company’s audit exemption (s480). Check that is so.'] : []),
      ...(!v.trading.dormant && v.trading.status === 'never-traded' ? ['The books show no sale and no day it started to trade, so the accounts say it has never traded. Give the day in its settings if it has.'] : []),
      ...(v.filing ? ['These accounts are recorded as filed: this file is worked out from the books as they are now, so it may not be the one that was filed.'] : []),
    ],
    taxonomy: { suite: tax.suite, schemaRef: tax.schemaRef },
    approval: v.approval,
    trading: v.trading,
    fileName: `accounts-${v.company.id}-${v.period.end}.xhtml`,
    disclaimer: v.disclaimer,
  };
}

/** A period's accounts as an iXBRL file; `profitAndLoss`: with the profit and loss account, as HMRC takes them beside a CT600. Only when `ixbrlReadiness` says so. */
export const accountsIxbrl = (v: CompanyFilingResponse, opts: { profitAndLoss?: boolean | undefined } = {}): string => renderIxbrl(ixbrlAccounts(v, opts));
