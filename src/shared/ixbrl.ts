// A micro-entity's accounts as an Inline XBRL file (docs/FORMULAS.md §22, "The iXBRL file";
// docs/UK_RULES.md, "The iXBRL file"): one self-contained XHTML page a person can read, whose figures and
// statements are tagged with the FRC's taxonomy, as Companies House takes accounts from commercial
// software and HMRC takes them beside a CT600. FRS 105 accounts use the FRS 102 entry point, marked as
// micro-entity accounts (Companies House, "Technical Interface Specification: Accounts").
//
// Pure and with no dependencies: it is given the figures, notes and statements the filing sheet works out
// (analytics/accounts-filing.ts) and gives back text. It makes a file for you to check and file. Nothing
// here, or anywhere in the app, sends one to Companies House or HMRC.

import type { ISODate } from './dates';
import { longDate } from './accounts-filing';
import { ruleOn } from './uk';

// ─── The taxonomies ──────────────────────────────────────────────────────────────────────────────────

/** One year's suite of the FRC's taxonomies: the entry point a file names, and the namespaces of the tags used here. */
export interface FrcTaxonomy {
  /** Used for accounting periods ending on or after this day. */
  from: ISODate;
  suite: string;
  schemaRef: string;
  core: string;
  bus: string;
  direp: string;
}

/** A suite by its own date: every one since 2021 is laid out the same way. */
const suite = (from: ISODate, date: ISODate): FrcTaxonomy => ({
  from,
  suite: `FRC ${date.slice(0, 4)}`,
  schemaRef: `https://xbrl.frc.org.uk/FRS-102/${date}/FRS-102-${date}.xsd`,
  core: `http://xbrl.frc.org.uk/fr/${date}/core`,
  bus: `http://xbrl.frc.org.uk/cd/${date}/business`,
  direp: `http://xbrl.frc.org.uk/reports/${date}/direp`,
});

/**
 * The FRC's suites by the last day of the accounting period, each for periods ending in its year: those
 * Companies House and HMRC take (Companies House's specification lists 2022 to 2026). A period ending
 * before the first row takes it: a later suite may tag an earlier period. A new suite is one row, once
 * Companies House lists it and every tag in `TAGS` is found in its schemas (docs/UK_RULES.md).
 */
export const FRC_TAXONOMIES: readonly FrcTaxonomy[] = [suite('2023-01-01', '2023-01-01'), suite('2024-01-01', '2024-01-01'), suite('2025-01-01', '2025-01-01'), suite('2026-01-01', '2026-01-01')];

/** The suite for a period ending on `end`. */
export const taxonomyFor = (end: ISODate): FrcTaxonomy => ruleOn(FRC_TAXONOMIES, end);

/** Every tag and dimension the file uses, by the taxonomy's own names: what to look for in a new suite. */
export const TAGS = {
  core: [
    'CalledUpShareCapitalNotPaidNotExpressedAsCurrentAsset',
    'FixedAssets',
    'CurrentAssets',
    'PrepaymentsAccruedIncomeNotExpressedWithinCurrentAssetSubtotal',
    'Creditors',
    'NetCurrentAssetsLiabilities',
    'TotalAssetsLessCurrentLiabilities',
    'ProvisionsForLiabilitiesBalanceSheetSubtotal',
    'AccruedLiabilitiesNotExpressedWithinCreditorsSubtotal',
    'NetAssetsLiabilities',
    'Equity',
    'AverageNumberEmployeesDuringPeriod',
    'DateAuthorisationFinancialStatementsForIssue',
    'DirectorSigningFinancialStatements',
    'StatementComplianceWithApplicableReportingFramework',
    'DescriptionFinancialCommitmentsOtherThanCapitalCommitments',
    'FinancialCommitmentsOtherThanCapitalCommitments',
    'GeneralDescriptionPriorPeriodPolicyChangeAdjustmentsTheirEffect',
    'TurnoverRevenue',
    'OtherOperatingIncomeFormat2',
    'RawMaterialsConsumablesUsed',
    'StaffCostsEmployeeBenefitsExpense',
    'DepreciationAmortisationImpairmentExpense',
    'OtherOperatingExpensesFormat2',
    'TaxTaxCreditOnProfitOrLossOnOrdinaryActivities',
    'ProfitLoss',
    'FinancialInstrumentCurrentNon-currentDimension',
    'CurrentFinancialInstruments',
    'Non-currentFinancialInstruments',
  ],
  bus: [
    'UKCompaniesHouseRegisteredNumber',
    'EntityCurrentLegalOrRegisteredName',
    'BalanceSheetDate',
    'StartDateForPeriodCoveredByReport',
    'EndDateForPeriodCoveredByReport',
    'EntityDormantTruefalse',
    'EntityTradingStatus',
    'AccountsStatusAuditedOrUnaudited',
    'AccountsType',
    'AccountingStandardsApplied',
    'NameEntityOfficer',
    'NameProductionSoftware',
    'LegalFormEntity',
    'DescriptionPrincipalActivities',
    'EntityTradingStatusDimension',
    'EntityHasNeverTraded',
    'EntityNoLongerTradingButTradedInPast',
    'AccountsStatusDimension',
    'AuditExempt-NoAccountantsReport',
    'AccountsTypeDimension',
    'FullAccounts',
    'AccountingStandardsDimension',
    'Micro-entities',
    'EntityOfficersDimension',
    'Director1',
    'LegalFormEntityDimension',
    'PrivateLimitedCompanyLtd',
    'CompanyLimitedByGuarantee',
  ],
  direp: [
    'StatementThatCompanyEntitledToExemptionFromAuditUnderSection477CompaniesAct2006RelatingToSmallCompanies',
    'StatementThatCompanyEntitledToExemptionFromAuditUnderSection480CompaniesAct2006RelatingToDormantCompanies',
    'StatementThatMembersHaveNotRequiredCompanyToObtainAnAudit',
    'StatementThatDirectorsAcknowledgeTheirResponsibilitiesUnderCompaniesAct',
    'StatementThatAccountsHaveBeenPreparedInAccordanceWithProvisionsSmallCompaniesRegime',
    'AdvancesCreditsDirectors',
    'AdvancesCreditsMadeInPeriodDirectors',
    'AdvancesCreditsRepaidInPeriodDirectors',
  ],
} as const;
type Tag = `core:${(typeof TAGS.core)[number]}` | `bus:${(typeof TAGS.bus)[number]}` | `direp:${(typeof TAGS.direp)[number]}`;

// ─── What it is made from ────────────────────────────────────────────────────────────────────────────

/** Whether the company trades (Companies House's EntityTradingStatus). */
export type TradingStatus = 'trading' | 'never-traded' | 'no-longer-trading';

/** The legal forms a micro-entity here may have, as its particulars say (schema.ts, `AccountsNotesSchema`). */
export type LegalForm = 'private-limited-by-shares' | 'private-limited-by-guarantee';

/** A figure this period and, when there is one, the period before: whole pounds. */
export interface IxbrlFigure {
  value: number;
  prior?: number | undefined;
}

/** A micro-entity's balance sheet lines (format 1). E, H, I and J are what is owed, positive. */
export type IxbrlSheet = Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K', IxbrlFigure>;

export interface IxbrlAccounts {
  company: { name: string; number: string };
  period: { start: ISODate; end: ISODate };
  /** The period before; `restated` when a prior-period adjustment changed its figures. */
  prior?: { start: ISODate; end: ISODate; restated?: boolean | undefined } | undefined;
  /** What kind of company it is and where it is registered, in words, its registered office, its legal form, and what it did in the period (HMRC asks for that; Companies House does not). */
  particulars: { type: string; registeredIn: string; registeredOffice: string; legalForm: LegalForm; principalActivities?: string | undefined };
  sheet: IxbrlSheet;
  /** Capital and reserves: the total, which is net assets. */
  equity: IxbrlFigure;
  /** Lines A to G of the profit and loss account and the profit (H), each as part of the profit; left out of accounts filed without one. */
  profitAndLoss?: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H', IxbrlFigure> | undefined;
  employees: { average: number; prior?: number | undefined };
  dormant: boolean;
  trading: TradingStatus;
  /** The statements above the signature (accounts-filing.ts, `balanceSheetStatements`), in order. */
  statements: { key: 'audit-exemption' | 'members' | 'responsibilities' | 'micro-entity'; text: string }[];
  approval: { date: ISODate; director: string };
  notes: {
    rounding: string;
    /** Owed by the director at the start and end, advanced and repaid (whole pounds), with the terms in words; absent: none. */
    advances?: { opening: number; advanced: number; repaid: number; closing: number; terms: string } | undefined;
    /** Other advances, credits and guarantees for directors, in words. */
    directors: string;
    commitments: { text: string; amount?: number | undefined; priorText?: string | undefined; priorAmount?: number | undefined };
    offBalanceSheet: string;
    /** The note on a prior-period adjustment. */
    priorPeriod?: string | undefined;
  };
  software: string;
}

// ─── What stops it ───────────────────────────────────────────────────────────────────────────────────

/** A Companies House number: 8 digits, or 2 letters and 6 digits (Scotland SC, Northern Ireland NI…). */
export const isCompanyNumber = (v: string | undefined): boolean => /^(?:\d{8}|[A-Z]{2}\d{6}|[A-Z]\d{7})$/.test(v ?? '');

const SHEET_SUMS: readonly { line: 'F' | 'G' | 'K'; what: string; of: (v: (l: keyof IxbrlSheet) => number) => number }[] = [
  { line: 'F', what: 'Net current assets are not current assets and prepayments less creditors due within a year', of: (v) => v('C') + v('D') - v('E') },
  { line: 'G', what: 'Total assets less current liabilities do not add up', of: (v) => v('A') + v('B') + v('F') },
  { line: 'K', what: 'Net assets are not total assets less current liabilities less what is due later', of: (v) => v('G') - v('H') - v('I') - v('J') },
];

/** Where a balance sheet does not add up, or is not its capital and reserves, in words (empty: it balances). `which`: this period's figures, or the period before's where they are all there. */
export function sheetProblems(sheet: IxbrlSheet, equity: IxbrlFigure, which: 'value' | 'prior' = 'value'): string[] {
  const at = (f: IxbrlFigure) => f[which];
  if (Object.values(sheet).some((f) => at(f) === undefined) || at(equity) === undefined) return [];
  const v = (l: keyof IxbrlSheet) => at(sheet[l])!;
  const out = SHEET_SUMS.filter((s) => s.of(v) !== v(s.line)).map((s) => `${s.what}.`);
  if (v('K') !== at(equity)) out.push('The balance sheet does not balance: net assets are not capital and reserves.');
  if ([...Object.values(sheet), equity].some((f) => !Number.isSafeInteger(at(f)))) out.push('The balance sheet is not in whole pounds.');
  return out;
}

/** What stops the file being made from these accounts, in words (empty: nothing): Companies House refuses one with any of it missing. */
export function ixbrlProblems(a: IxbrlAccounts): string[] {
  const out: string[] = [];
  if (!a.company.name.trim()) out.push('The company has no name.');
  if (!isCompanyNumber(a.company.number)) out.push('The company’s number is not a Companies House number: 8 characters, such as 12345678 or SC123456.');
  if (a.period.end < a.period.start) out.push('The period ends before it starts.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.approval.date)) out.push('There is no date of approval.');
  else if (a.approval.date < a.period.end) out.push('The accounts are approved before the balance sheet date.');
  if (!a.approval.director.trim()) out.push('No director is named as signing the balance sheet.');
  if (!(a.employees.average >= 0)) out.push('The average number of employees is not given.');
  for (const key of ['audit-exemption', 'members', 'responsibilities', 'micro-entity'] as const) if (!a.statements.some((s) => s.key === key && s.text.trim())) out.push(`The balance sheet’s statement is missing: ${key}.`);
  out.push(...sheetProblems(a.sheet, a.equity));
  if (a.prior && !hasPrior(a, 'sheet')) out.push(COMPARATIVE_MISSING);
  if (a.profitAndLoss) out.push(...profitProblems(a).map((p) => p.text));
  return out;
}

/** Said when the period before's balance sheet is not known: a figure not known is never given as nothing. */
const COMPARATIVE_MISSING = 'The balance sheet of the period before is not known, and the accounts must give it (FRS 105 para 3.7).';
const hasPrior = (a: IxbrlAccounts, of: 'sheet' | 'profit'): boolean => (of === 'sheet' ? [...Object.values(a.sheet), a.equity] : Object.values(a.profitAndLoss ?? {})).every((f) => f.prior !== undefined);

/**
 * What stops the file HMRC takes, with the profit and loss account, beyond what stops any: the period
 * before's profit and loss account, and what the company did (HMRC and Companies House, "Joint Filing
 * Validation Checks", 3312: `DescriptionPrincipalActivities` is mandatory, as is the legal form).
 */
export function profitProblems(a: IxbrlAccounts): { key: 'comparative-profit' | 'principal-activities'; text: string }[] {
  return [
    ...(a.prior && !hasPrior(a, 'profit') ? [{ key: 'comparative-profit' as const, text: `The profit and loss account of the period before (to ${longDate(a.prior.end)}) is not in these books, and the accounts must give it (FRS 105 para 3.7). Start the books on or before ${longDate(a.prior.start)}, with that period in them.` }] : []),
    ...(!a.particulars.principalActivities?.trim() ? [{ key: 'principal-activities' as const, text: 'Say what the company did in the period, in a few words: HMRC’s checks refuse accounts that do not (check 3312).' }] : []),
  ];
}

// ─── Writing it ──────────────────────────────────────────────────────────────────────────────────────

const NAMED: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Text made safe for XML, in an element or an attribute: markup escaped, and characters XML 1.0 does not allow left out. */
export function escapeXml(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const allowed = c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || c >= 0x10000;
    if (allowed) out += NAMED[ch] ?? ch;
  }
  return out;
}

const NAMESPACES = {
  ix: 'http://www.xbrl.org/2013/inlineXBRL',
  ixt: 'http://www.xbrl.org/inlineXBRL/transformation/2010-04-20',
  xbrli: 'http://www.xbrl.org/2003/instance',
  xbrldi: 'http://xbrl.org/2006/xbrldi',
  link: 'http://www.xbrl.org/2003/linkbase',
  xlink: 'http://www.w3.org/1999/xlink',
  iso4217: 'http://www.xbrl.org/2003/iso4217',
} as const;
/** The scheme a company number identifies a UK company by. */
const ENTITY_SCHEME = 'http://www.companieshouse.gov.uk/';

type When = 'current' | 'prior';
type Member = { id: string; dimension: Tag; member: Tag };
const MEMBERS = {
  withinYear: { id: 'within-one-year', dimension: 'core:FinancialInstrumentCurrentNon-currentDimension', member: 'core:CurrentFinancialInstruments' },
  afterYear: { id: 'after-one-year', dimension: 'core:FinancialInstrumentCurrentNon-currentDimension', member: 'core:Non-currentFinancialInstruments' },
  micro: { id: 'micro-entity', dimension: 'bus:AccountingStandardsDimension', member: 'bus:Micro-entities' },
  unaudited: { id: 'unaudited', dimension: 'bus:AccountsStatusDimension', member: 'bus:AuditExempt-NoAccountantsReport' },
  full: { id: 'full-accounts', dimension: 'bus:AccountsTypeDimension', member: 'bus:FullAccounts' },
  neverTraded: { id: 'never-traded', dimension: 'bus:EntityTradingStatusDimension', member: 'bus:EntityHasNeverTraded' },
  stoppedTrading: { id: 'stopped-trading', dimension: 'bus:EntityTradingStatusDimension', member: 'bus:EntityNoLongerTradingButTradedInPast' },
  director: { id: 'director-1', dimension: 'bus:EntityOfficersDimension', member: 'bus:Director1' },
  byShares: { id: 'private-limited', dimension: 'bus:LegalFormEntityDimension', member: 'bus:PrivateLimitedCompanyLtd' },
  byGuarantee: { id: 'limited-by-guarantee', dimension: 'bus:LegalFormEntityDimension', member: 'bus:CompanyLimitedByGuarantee' },
} as const satisfies Record<string, Member>;

const STATEMENT_TAGS: Record<IxbrlAccounts['statements'][number]['key'], (dormant: boolean) => Tag> = {
  'audit-exemption': (dormant) =>
    dormant ? 'direp:StatementThatCompanyEntitledToExemptionFromAuditUnderSection480CompaniesAct2006RelatingToDormantCompanies' : 'direp:StatementThatCompanyEntitledToExemptionFromAuditUnderSection477CompaniesAct2006RelatingToSmallCompanies',
  members: () => 'direp:StatementThatMembersHaveNotRequiredCompanyToObtainAnAudit',
  responsibilities: () => 'direp:StatementThatDirectorsAcknowledgeTheirResponsibilitiesUnderCompaniesAct',
  'micro-entity': () => 'direp:StatementThatAccountsHaveBeenPreparedInAccordanceWithProvisionsSmallCompaniesRegime',
};

/** The balance sheet's lines as the format words them, with their tags. */
const SHEET_ROWS: readonly { line: keyof IxbrlSheet; label: string; tag: Tag; member?: Member; total?: true }[] = [
  { line: 'A', label: 'Called up share capital not paid', tag: 'core:CalledUpShareCapitalNotPaidNotExpressedAsCurrentAsset' },
  { line: 'B', label: 'Fixed assets', tag: 'core:FixedAssets' },
  { line: 'C', label: 'Current assets', tag: 'core:CurrentAssets' },
  { line: 'D', label: 'Prepayments and accrued income', tag: 'core:PrepaymentsAccruedIncomeNotExpressedWithinCurrentAssetSubtotal' },
  { line: 'E', label: 'Creditors: amounts falling due within one year', tag: 'core:Creditors', member: MEMBERS.withinYear },
  { line: 'F', label: 'Net current assets (liabilities)', tag: 'core:NetCurrentAssetsLiabilities', total: true },
  { line: 'G', label: 'Total assets less current liabilities', tag: 'core:TotalAssetsLessCurrentLiabilities', total: true },
  { line: 'H', label: 'Creditors: amounts falling due after more than one year', tag: 'core:Creditors', member: MEMBERS.afterYear },
  { line: 'I', label: 'Provisions for liabilities', tag: 'core:ProvisionsForLiabilitiesBalanceSheetSubtotal' },
  { line: 'J', label: 'Accruals and deferred income', tag: 'core:AccruedLiabilitiesNotExpressedWithinCreditorsSubtotal' },
  { line: 'K', label: 'Net assets (liabilities)', tag: 'core:NetAssetsLiabilities', total: true },
];
/** The profit and loss account's lines. A cost is tagged as what it costs, so its figure (part of the profit) turns round. */
const PROFIT_ROWS: readonly { line: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H'; label: string; tag: Tag; cost?: true; total?: true }[] = [
  { line: 'A', label: 'Turnover', tag: 'core:TurnoverRevenue' },
  { line: 'B', label: 'Other income', tag: 'core:OtherOperatingIncomeFormat2' },
  { line: 'C', label: 'Cost of raw materials and consumables', tag: 'core:RawMaterialsConsumablesUsed', cost: true },
  { line: 'D', label: 'Staff costs', tag: 'core:StaffCostsEmployeeBenefitsExpense', cost: true },
  { line: 'E', label: 'Depreciation and other amounts written off assets', tag: 'core:DepreciationAmortisationImpairmentExpense', cost: true },
  { line: 'F', label: 'Other charges', tag: 'core:OtherOperatingExpensesFormat2', cost: true },
  { line: 'G', label: 'Tax', tag: 'core:TaxTaxCreditOnProfitOrLossOnOrdinaryActivities', cost: true },
  { line: 'H', label: 'Profit (loss) for the period', tag: 'core:ProfitLoss', total: true },
];

const STYLE = [
  'body { font-family: Georgia, "Times New Roman", serif; font-size: 11pt; color: #000; background: #fff; margin: 2cm auto; max-width: 17cm; line-height: 1.4; }',
  'h1 { font-size: 16pt; margin: 0 0 4pt; } h2 { font-size: 13pt; margin: 20pt 0 6pt; }',
  'table { width: 100%; border-collapse: collapse; } th, td { padding: 3pt 0; text-align: left; vertical-align: bottom; font-weight: normal; }',
  '.n { text-align: right; width: 3cm; font-variant-numeric: tabular-nums; white-space: nowrap; } th.n { font-weight: bold; }',
  '.t td { border-top: 0.5pt solid #000; font-weight: bold; } .page { page-break-before: always; }',
].join('\n');

/**
 * The accounts as an iXBRL 1.1 file: XHTML, with the declaration Companies House asks for on its first
 * line. Throws with what is missing when it cannot be made (`ixbrlProblems`), so no incomplete file is
 * ever written.
 */
export function renderIxbrl(a: IxbrlAccounts): string {
  const problems = ixbrlProblems(a);
  if (problems.length) throw new Error(problems.join(' '));
  const tax = taxonomyFor(a.period.end);
  const contexts = new Map<string, string>();
  let usesPure = false;

  /** A context, written once and only when a fact uses it: the period or its last day (this one's or the one before's), with a dimension's member. */
  const context = (kind: 'period' | 'instant', when: When, member?: Member): string => {
    const id = `${when}-${kind}${member ? `-${member.id}` : ''}`;
    if (!contexts.has(id)) {
      const p = when === 'current' ? a.period : a.prior!;
      const segment = member ? `<xbrli:segment><xbrldi:explicitMember dimension="${member.dimension}">${member.member}</xbrldi:explicitMember></xbrli:segment>` : '';
      const time = kind === 'period' ? `<xbrli:startDate>${p.start}</xbrli:startDate><xbrli:endDate>${p.end}</xbrli:endDate>` : `<xbrli:instant>${p.end}</xbrli:instant>`;
      contexts.set(id, `<xbrli:context id="${id}"><xbrli:entity><xbrli:identifier scheme="${ENTITY_SCHEME}">${escapeXml(a.company.number)}</xbrli:identifier>${segment}</xbrli:entity><xbrli:period>${time}</xbrli:period></xbrli:context>`);
    }
    return id;
  };
  /** A fact in words, or a fixed one with no text of its own. */
  const fact = (tag: Tag, ctx: string, text = '', format?: string): string => {
    const attributes = `name="${tag}" contextRef="${ctx}"${format ? ` format="${format}"` : ''}`;
    return text ? `<ix:nonNumeric ${attributes}>${escapeXml(text)}</ix:nonNumeric>` : `<ix:nonNumeric ${attributes}></ix:nonNumeric>`;
  };
  const date = (tag: Tag, ctx: string, d: ISODate): string => fact(tag, ctx, longDate(d), 'ixt:datelonguk');
  /** A number: written without its sign, which the tag carries, and in brackets for a reader when it is negative. */
  const number = (tag: Tag, ctx: string, value: number, unit: 'GBP' | 'pure' = 'GBP', shown = value): string => {
    if (unit === 'pure') usesPure = true;
    const decimals = unit === 'pure' ? (String(Math.abs(value)).split('.')[1]?.length ?? 0) : 0;
    const digits = Math.abs(value).toLocaleString('en-GB', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    const tagged = `<ix:nonFraction name="${tag}" contextRef="${ctx}" unitRef="${unit}" decimals="${decimals}" scale="0" format="ixt:numcommadot"${value < 0 ? ' sign="-"' : ''}>${digits}</ix:nonFraction>`;
    return shown < 0 ? `(${tagged})` : tagged;
  };

  const { prior } = a;
  const heading = (what: string) => `<div class="page"><h1>${escapeXml(a.company.name)}</h1><h2>${what}</h2>`;
  const columns = (current: string, before: string) =>
    `<tr><th></th><th class="n">${current}</th>${prior ? `<th class="n">${before}${prior.restated ? '<br/>Restated' : ''}</th>` : ''}</tr><tr><th></th><th class="n">£</th>${prior ? '<th class="n">£</th>' : ''}</tr>`;
  const cells = (tag: Tag, kind: 'period' | 'instant', f: IxbrlFigure, member?: Member, cost = false) => {
    // `|| 0`: a cost of nothing turned round is nothing, not minus nothing.
    const cell = (when: When, v: number) => number(tag, context(kind, when, member), cost ? -v || 0 : v, 'GBP', v);
    return `<td class="n">${cell('current', f.value)}</td>${prior ? `<td class="n">${f.prior === undefined ? '' : cell('prior', f.prior)}</td>` : ''}`;
  };
  const row = (label: string, cellsHtml: string, total?: true) => `<tr${total ? ' class="t"' : ''}><td>${label}</td>${cellsHtml}</tr>`;

  const now = context('period', 'current');
  const today = context('instant', 'current');
  const status = a.trading === 'never-traded' ? MEMBERS.neverTraded : a.trading === 'no-longer-trading' ? MEMBERS.stoppedTrading : undefined;

  // What the file says of itself and the company, with nothing of its own to show on the page.
  const hidden = [
    // Trading is the taxonomy's default for the trading status, which is not to be given (Companies House's specification).
    fact('bus:EntityTradingStatus', context('period', 'current', status)),
    fact('bus:EntityDormantTruefalse', now, a.dormant ? 'true' : 'false'),
    fact('bus:AccountsStatusAuditedOrUnaudited', context('period', 'current', MEMBERS.unaudited)),
    fact('bus:AccountsType', context('period', 'current', MEMBERS.full)),
    fact('bus:AccountingStandardsApplied', context('period', 'current', MEMBERS.micro)),
    fact('bus:LegalFormEntity', context('period', 'current', a.particulars.legalForm === 'private-limited-by-guarantee' ? MEMBERS.byGuarantee : MEMBERS.byShares)),
    fact('core:DirectorSigningFinancialStatements', context('period', 'current', MEMBERS.director)),
    fact('bus:NameProductionSoftware', now, a.software),
  ];

  const cover = [
    `<h1>${fact('bus:EntityCurrentLegalOrRegisteredName', now, a.company.name)}</h1>`,
    `<p>Registered number ${fact('bus:UKCompaniesHouseRegisteredNumber', now, a.company.number)}</p>`,
    '<h2>Unaudited micro-entity accounts</h2>',
    `<p>For the period from ${date('bus:StartDateForPeriodCoveredByReport', today, a.period.start)} to ${date('bus:EndDateForPeriodCoveredByReport', today, a.period.end)}</p>`,
  ];

  const profit = a.profitAndLoss
    ? [
        heading('Profit and loss account'),
        '<table>',
        columns(`Period to ${longDate(a.period.end)}`, prior ? `Period to ${longDate(prior.end)}` : ''),
        ...PROFIT_ROWS.map((r) => row(r.label, cells(r.tag, 'period', a.profitAndLoss![r.line], undefined, r.cost), r.total)),
        '</table></div>',
      ]
    : [];

  const sheet = [
    heading(`Balance sheet as at ${date('bus:BalanceSheetDate', today, a.period.end)}`),
    '<table>',
    columns(longDate(a.period.end), prior ? longDate(prior.end) : ''),
    ...SHEET_ROWS.map((r) => row(r.label, cells(r.tag, 'instant', a.sheet[r.line], r.member), r.total)),
    row('Capital and reserves', cells('core:Equity', 'instant', a.equity), true),
    '</table>',
    ...a.statements.map((s) => `<p>${fact(STATEMENT_TAGS[s.key](a.dormant), now, s.text)}</p>`),
    `<p>Approved by the board of directors on ${date('core:DateAuthorisationFinancialStatementsForIssue', today, a.approval.date)} and signed on its behalf by:</p>`,
    `<p>${fact('bus:NameEntityOfficer', context('period', 'current', MEMBERS.director), a.approval.director)}<br/>Director</p></div>`,
  ];

  const n = a.notes;
  const notes: { title: string; body: string[] }[] = [
    { title: 'Company information', body: [`${escapeXml(a.company.name)} is ${escapeXml(a.particulars.type)}, registered in ${escapeXml(a.particulars.registeredIn)} with the number ${escapeXml(a.company.number)}. Its registered office is ${escapeXml(a.particulars.registeredOffice)}.`, ...(a.particulars.principalActivities ? [`Its principal activities in the period: ${fact('bus:DescriptionPrincipalActivities', now, a.particulars.principalActivities)}`] : [])] },
    {
      title: 'Basis of preparation',
      body: [fact('core:StatementComplianceWithApplicableReportingFramework', now, 'These accounts have been prepared in accordance with FRS 105, The Financial Reporting Standard applicable to the Micro-entities Regime, and the micro-entity provisions of the Companies Act 2006.'), escapeXml(n.rounding)],
    },
    {
      title: 'Employees',
      body: [
        `The average number of persons employed by the company in the period was ${number('core:AverageNumberEmployeesDuringPeriod', now, a.employees.average, 'pure')}${prior && a.employees.prior !== undefined ? ` (period before: ${number('core:AverageNumberEmployeesDuringPeriod', context('period', 'prior'), a.employees.prior, 'pure')})` : ''}.`,
      ],
    },
    {
      title: 'Advances and credits to directors, and guarantees on their behalf',
      body: [
        ...(n.advances
          ? [
              // What was owed at the start is at the end of the period before; in a first period there was nothing to owe.
              `Owed by the director at the start of the period: £${prior ? number('direp:AdvancesCreditsDirectors', context('instant', 'prior'), n.advances.opening) : n.advances.opening.toLocaleString('en-GB')}. Advanced in the period: £${number('direp:AdvancesCreditsMadeInPeriodDirectors', now, n.advances.advanced)}. Repaid in the period: £${number('direp:AdvancesCreditsRepaidInPeriodDirectors', now, n.advances.repaid)}. Owed at the end of the period: £${number('direp:AdvancesCreditsDirectors', today, n.advances.closing)}. ${escapeXml(n.advances.terms)}`,
            ]
          : []),
        escapeXml(n.directors),
      ],
    },
    {
      title: 'Financial commitments, guarantees and contingencies',
      body: [
        `${fact('core:DescriptionFinancialCommitmentsOtherThanCapitalCommitments', now, n.commitments.text)}${n.commitments.amount === undefined ? '' : ` Total not included in the balance sheet: £${number('core:FinancialCommitmentsOtherThanCapitalCommitments', today, n.commitments.amount)}.`}`,
        ...(prior && n.commitments.priorText ? [`Period before: ${fact('core:DescriptionFinancialCommitmentsOtherThanCapitalCommitments', context('period', 'prior'), n.commitments.priorText)}${n.commitments.priorAmount === undefined ? '' : ` Total: £${number('core:FinancialCommitmentsOtherThanCapitalCommitments', context('instant', 'prior'), n.commitments.priorAmount)}.`}`] : []),
      ],
    },
    { title: 'Arrangements not included in the balance sheet', body: [escapeXml(n.offBalanceSheet)] },
    ...(n.priorPeriod ? [{ title: 'Prior period adjustment', body: [fact('core:GeneralDescriptionPriorPeriodPolicyChangeAdjustmentsTheirEffect', now, n.priorPeriod)] }] : []),
  ];
  const notesHtml = [heading('Notes to the accounts'), ...notes.flatMap((x, i) => [`<h2>${i + 1}. ${x.title}</h2>`, ...x.body.map((b) => `<p>${b}</p>`)]), '</div>'];

  const units = ['<xbrli:unit id="GBP"><xbrli:measure>iso4217:GBP</xbrli:measure></xbrli:unit>', ...(usesPure ? ['<xbrli:unit id="pure"><xbrli:measure>xbrli:pure</xbrli:measure></xbrli:unit>'] : [])];
  const namespaces = [...Object.entries(NAMESPACES), ['core', tax.core], ['bus', tax.bus], ['direp', tax.direp]].map(([k, v]) => ` xmlns:${k}="${v}"`).join('');
  return `${[
    '<?xml version="1.0"?>',
    `<html xmlns="http://www.w3.org/1999/xhtml"${namespaces} xml:lang="en">`,
    '<head>',
    '<meta http-equiv="Content-Type" content="application/xhtml+xml; charset=UTF-8"/>',
    `<title>${escapeXml(a.company.name)}: accounts to ${longDate(a.period.end)}</title>`,
    `<style type="text/css">\n${escapeXml(STYLE).replace(/&quot;/g, '"')}\n</style>`,
    '</head>',
    '<body>',
    '<div style="display:none">',
    '<ix:header>',
    `<ix:hidden>\n${hidden.join('\n')}\n</ix:hidden>`,
    `<ix:references>\n<link:schemaRef xlink:type="simple" xlink:href="${tax.schemaRef}"/>\n</ix:references>`,
    `<ix:resources>\n${[...contexts.values(), ...units].join('\n')}\n</ix:resources>`,
    '</ix:header>',
    '</div>',
    '<div>',
    ...cover,
    '</div>',
    ...profit,
    ...sheet,
    ...notesHtml,
    '</body>',
    '</html>',
  ].join('\n')}\n`;
}
