// Generate a realistic, deterministic synthetic dataset in demo-data/ (gitignored), so every screen
// can be seen before any real data exists.
//
//   npm run demo:reset          regenerate
//   tsx scripts/demo-data.ts --if-missing
//   npm run demo:sparse         one month of data in demo-sparse/, as after a first import
//   tsx scripts/demo-data.ts --months=N --dir=<dir> --work=<dir>

import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig, PROJECT_ROOT } from '../src/server/config';
import { enrich } from '../src/server/enrich';
import sharp from 'sharp';
import { nowISO, sha256 } from '../src/server/fsutil';
import { balanceId, documentId, figureId, filingId, hmrcId, holdingsId, payslipId, termsId, transactionId } from '../src/server/ids';
import { GOVUK_ENGINE_VERSION, readGovUkPage } from '../src/server/ingest/govuk';
import { PAYSLIP_ENGINE_VERSION, readUkPayslip } from '../src/server/ingest/payslips';
import { ImportService } from '../src/server/ingest/service';
import { applyReviewActions } from '../src/server/actions';
import { applyRecords, researchIdOf, setOwnerAssumption } from '../src/server/records';
import { WorkArea } from '../src/server/ingest/workarea';
import { Store } from '../src/server/store';
import { addDays, addMonths, diffDays, endOfMonth, formatDate, formatMonth, startOfMonth, today, weekday } from '../src/shared/dates';
import { reverseChargeVat, vatInGross } from '../src/shared/ledger';
import { fromMinor, poundsWithoutPence, roundMoney, toMinor } from '../src/shared/money';
import { employeeNi, parseTaxCode, payeTax, taxMonth } from '../src/shared/paye';
import { lastDayOfMonths, monthsAfter, taxYearOf } from '../src/shared/uk';
import { accountingPeriodsOf, companyDeadlines, type CompanyDeadline } from '../src/shared/company-books';
import { companyEngine } from '../src/server/analytics/company-accounts';
import { periodAccounts } from '../src/server/analytics/period-accounts';
import { companyVat, vatFigures } from '../src/server/analytics/vat-return';
import { CgtAdjustmentSchema, CompanyBooksSchema, EmploymentSchema, ExtractionSchema, HmrcRecordSchema, PayslipRecordSchema, type Account, type BalanceSnapshot, type CgtAdjustment, type CompanyFiling, type Employment, type ExtractedHmrc, type ExtractedPayslip, type Figure, type HmrcRecord, type HoldingsSnapshot, type ImportRecord, type MicroEntityLines, type PayslipRecord, type Transaction } from '../src/shared/schema';
// A PDF with a text layer, as a saved gov.uk page has (the tests' helper).
import { textPdf } from '../tests/pdf';

const args = new Set(process.argv.slice(2));
const option = (name: string) => [...args].find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
/** Months of history: 24 by default; 1 gives this month only, as after a first import. */
const MONTHS = Math.max(1, Number(option('months') ?? 24));
const SPARSE = MONTHS <= 1;
const DIR = path.resolve(PROJECT_ROOT, option('dir') ?? 'demo-data');
/** Its work area, emptied first. Never taken from FINANCE_WORK_DIR, which may be a real one. */
const WORK = option('work') ? path.resolve(PROJECT_ROOT, option('work')!) : path.join(PROJECT_ROOT, '.work', path.basename(DIR));

if (args.has('--if-missing') && existsSync(path.join(DIR, 'meta.json'))) {
  console.log('demo-data/ already exists (npm run demo:reset to regenerate)');
  process.exit(0);
}

// Deterministic PRNG (mulberry32).
let seed = 20260928;
function rand(): number {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (a: number, b: number) => roundMoney(a + rand() * (b - a));
const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
const chance = (p: number) => rand() < p;
const gauss = () => Math.sqrt(-2 * Math.log(rand() || 1e-9)) * Math.cos(2 * Math.PI * rand());

const stamp = nowISO();
const END = today();
const START = SPARSE ? startOfMonth(END) : startOfMonth(addMonths(END, -MONTHS));
/**
 * Example Studio's latest year end: the end of the month two months before today, so its books hold a
 * whole year ended (whose accounts are ready, and filed) and the year running, whatever day the demo
 * is made. Its books start the day after the year end before (the opening balances, its last accounts).
 */
const STUDIO_YEAR_END = endOfMonth(addMonths(END, -2));
const STUDIO_OPENING = monthsAfter(STUDIO_YEAR_END, -12);
const STUDIO_LEDGER_FROM = addDays(STUDIO_OPENING, 1);
/** Its balances at the opening, as its last accounts give them (net assets of £96,000): its bank, a computer at its carrying amount, Corporation Tax owed and the loan owed to Jo. */
const STUDIO_OPENING_LINES: { ledger: string; amount: number; asset?: { class: 'computer'; months: number } }[] = [
  { ledger: 'bank:studio-current', amount: 94_492.4 },
  { ledger: 'fixed-assets:computer:cost', amount: 3_150, asset: { class: 'computer', months: 24 } },
  { ledger: 'corporation-tax', amount: -1_312.4 },
  { ledger: 'directors-loan', amount: -350 },
  { ledger: 'retained-earnings', amount: -95_980 },
];

const acct = (id: string, name: string, type: Account['type'], institutionId: string | undefined, extra: Partial<Account> = {}): Account => ({
  id,
  name,
  type,
  currency: 'GBP',
  status: 'open',
  aliases: [],
  includeInNetWorth: type !== 'student_loan' && type !== 'state_pension',
  createdAt: stamp,
  updatedAt: stamp,
  ...(institutionId ? { institutionId } : {}),
  ...extra,
});

const txs: Transaction[] = [];
const occ = new Map<string, number>();
function tx(accountId: string, date: string, amount: number, description: string, extra: Partial<Transaction> = {}): void {
  if (date > END) return;
  const key = `${accountId}|${date}|${amount}|${description}`;
  const n = occ.get(key) ?? 0;
  occ.set(key, n + 1);
  txs.push({ id: transactionId(accountId, date, amount, description, n), accountId, date, amount: roundMoney(amount), currency: 'GBP', description, source: {}, createdAt: stamp, ...extra });
}

/**
 * The company's own current account (Account.companyId): its money is the company's, so nothing on it
 * counts in any figure of Jo's. Its rows are written last and draw nothing from the random sequence, so
 * every personal figure is the same as without it. Some look like Jo's on purpose: Jo's salary paid out, an
 * HMRC payment, and the dividend that Jo's account received, paid out the same day for the same amount.
 */
async function demoCompanyAccount(store: Store, dividendDay: string): Promise<void> {
  await store.upsertAccount(acct('studio-current', 'Example Studio business account', 'current', 'example-bank', { last4: '2468', companyId: 'example-studio', includeInNetWorth: false }));
  const rows: Transaction[] = [];
  const row = (date: string, amount: number, description: string) => {
    if (date <= END) rows.push({ id: transactionId('studio-current', date, amount, description, 0), accountId: 'studio-current', date, amount, currency: 'GBP', description, source: {}, createdAt: stamp });
  };
  // Every month of its books: from the month after its last accounts to this one.
  for (let m = startOfMonth(STUDIO_LEDGER_FROM), i = 0; m <= END; m = addMonths(m, 1), i++) {
    row(addDays(m, 4), 1_800 + 75 * i, 'EXAMPLE CLIENT LTD INV');
    row(addDays(m, 9), -24.99, 'EXAMPLE HOSTING LTD');
    row(addDays(m, 24), 1_150, 'EXAMPLE AGENCY LTD INV');
    row(addDays(m, 27), -1_200, 'J BLOGGS SALARY');
    row(endOfMonth(m), -5, 'EXAMPLE BANK MONTHLY FEE');
    // Interest on its balance, paid gross each month: a non-trading loan relationship credit for Corporation Tax.
    row(endOfMonth(m), roundMoney(26.4 + (i % 5) * 1.73), 'EXAMPLE BANK GROSS INTEREST');
  }
  // What its books make something of (demoCompanyLedger): a laptop kept for years, a year's design
  // tools paid up front, and a service bought from abroad (a reverse charge) twice, in a quarter filed
  // (whose return left it out: demoStudioVatFiled) and in the one running.
  row(addDays(startOfMonth(addMonths(END, -5)), 14), -36, 'EXAMPLE CLOUD INC');
  row(addDays(startOfMonth(addMonths(END, -3)), 11), -1_199, 'EXAMPLE COMPUTERS LTD');
  // A parking fine on a client visit: a fine, not deductible for Corporation Tax.
  row(addDays(startOfMonth(addMonths(END, -6)), 8), -70, 'EXAMPLE COUNCIL PCN');
  row(addDays(startOfMonth(addMonths(END, -2)), 2), -288, 'EXAMPLE DESIGN TOOLS ANNUAL');
  row(addDays(startOfMonth(addMonths(END, -1)), 14), -36, 'EXAMPLE CLOUD INC');
  // The bookkeeper's fee for the quarter to the year end, paid after it (an accrual at the year end).
  row(addDays(startOfMonth(addMonths(END, -1)), 20), -360, 'EXAMPLE BOOKKEEPING LTD');
  // One left for Jo to code, so the Books tab has something to ask.
  row(addDays(startOfMonth(END), 1), -18.4, 'EXAMPLE STATIONERS');
  row(addDays(startOfMonth(addMonths(END, -2)), 18), -1_312.4, 'HMRC CORPORATION TAX');
  row(dividendDay, -480, 'DIVIDEND J BLOGGS');
  // The other side of Jo's loan to it, and of what it paid back (STUDIO_MONEY).
  for (const r of STUDIO_MONEY.filter((x) => x.as === 'loan')) row(r.date, -r.amount, r.amount < 0 ? 'J BLOGGS DIRECTOR LOAN' : 'J BLOGGS LOAN REPAYMENT');
  if (!rows.length) return;
  await store.addTransactions(rows, 'demo: the company’s own account');
  let balance = STUDIO_OPENING_LINES.find((l) => l.ledger === 'bank:studio-current')!.amount;
  const snaps: BalanceSnapshot[] = [];
  let atYearEnd: number | undefined;
  for (const r of [...rows].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    if (r.date > STUDIO_YEAR_END && atYearEnd === undefined) atYearEnd = balance;
    balance = roundMoney(balance + r.amount);
  }
  // Its statement at the year end, so the bank reconciles to a statement balance on that day.
  snaps.push({ id: balanceId('studio-current', STUDIO_YEAR_END, atYearEnd ?? balance, 'statement'), accountId: 'studio-current', date: STUDIO_YEAR_END, balance: atYearEnd ?? balance, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp });
  const last = rows.reduce((m, r) => (r.date > m ? r.date : m), rows[0]!.date);
  snaps.push({ id: balanceId('studio-current', last, balance, 'statement'), accountId: 'studio-current', date: last, balance, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp });
  await store.addBalances(snaps, 'demo: the company’s balance');
}

/**
 * Example Studio's books (companies.json, `books`): Jo runs it and keeps its records here. Incorporated
 * on 2 May 2023, its year to 31 December, trading (and so within the charge to Corporation Tax) from
 * June, registered for VAT from April 2024 with quarters to March, June, September and December. What
 * fell due before today is filed (the second VAT return 9 days late); the latest year's accounts and
 * CT600, not due yet, are still to come.
 * Worked out from its own deadlines, and drawing nothing from the random sequence.
 */
async function demoCompanyBooks(store: Store): Promise<void> {
  const company = store.company('example-studio');
  if (!company) return;
  const books = CompanyBooksSchema.parse({
    incorporatedOn: '2023-05-02',
    accountingReferenceDate: STUDIO_YEAR_END.slice(5),
    // Within the charge to Corporation Tax from when it began trading: no interest or business before.
    withinChargeFrom: '2023-06-01',
    tradeStartedOn: '2023-06-01',
    vat: { registeredFrom: '2024-04-01', scheme: 'cash', schedule: [{ from: '2024-04-01', stagger: 'quarterly-1' }] },
    paye: { from: '2023-07-01' },
    // Its books kept here from the start of its latest year ended: what came before is in the opening balances (demoCompanyLedger).
    ledgerFrom: STUDIO_LEDGER_FROM,
    // Computers over three years, unless a coding says otherwise.
    policies: [
      { class: 'computer', months: 36 },
      { class: 'office', months: 60 },
    ],
    // For Corporation Tax: a trading company with no associated companies, and the main pool's written-down
    // value carried forward from its last computation, before these books (the computer brought in was in it).
    closeInvestmentHolding: false,
    associatedCompanies: [{ periodEnd: STUDIO_YEAR_END, count: 0 }],
    taxBroughtForward: { mainPool: 1_180 },
    updatedAt: stamp,
  });
  if (!accountingPeriodsOf(books, END).some((p) => p.start === STUDIO_LEDGER_FROM && p.end === STUDIO_YEAR_END)) throw new Error(`demo: the studio has no accounting period ${STUDIO_LEDGER_FROM} to ${STUDIO_YEAR_END}`);
  const deadlines = companyDeadlines({ books }, END);
  // Its balance sheets, micro-entity lines (net assets of £96,000 at 31 December 2025, as its valuation says), and its Corporation Tax.
  // The year before its books start is what the opening balances are: whole pounds of them, F, G and K worked out.
  const opening: MicroEntityLines = { A: 20, B: 3150, C: 94492, E: 1662, F: 92830, G: 96000, K: 96000 };
  const older: Record<string, MicroEntityLines> = {
    '2023': { A: 20, B: 1215, C: 18493, E: 6375, F: 12118, G: 13353, K: 13353 },
    '2024': { A: 20, B: 2380, C: 61247, E: 7102, F: 54145, G: 56545, K: 56545 },
  };
  const sheetFor = (end: string) => (end === STUDIO_OPENING ? opening : end < STUDIO_OPENING ? older[end.slice(0, 4)] : undefined);
  const taxFor = (end: string) => (end === STUDIO_OPENING ? 1_312.4 : end < STUDIO_OPENING ? ({ '2023': 2533.25, '2024': 9981.5 } as Record<string, number>)[end.slice(0, 4)] : undefined);
  const vats = deadlines.filter((d) => d.kind === 'vat');
  const filedOnOf = (d: CompanyDeadline, i: number) => {
    const ahead = d === vats[1] ? -9 : 6 + ((i * 7) % 24);
    const day = addDays(d.due, -ahead);
    return day <= d.period.end ? addDays(d.period.end, 3) : day > END ? END : day;
  };
  // What fell due is filed; the latest year's accounts and CT600, not due yet, are still to file
  // (its accounts' filing sheet is ready: demoStudioFilingSheet).
  const filings: CompanyFiling[] = deadlines.flatMap((d, i): CompanyFiling[] => {
    if (d.period.end >= END || d.due >= END) return [];
    const filedOn = filedOnOf(d, i);
    const sheet = sheetFor(d.period.end);
    const taxPaid = taxFor(d.period.end);
    const base = { id: filingId('example-studio', d.kind, d.period.end), addedBy: 'owner' as const, periodEnd: d.period.end, filedOn, ...(d.kind !== 'confirmation' && d.period.start ? { periodStart: d.period.start } : {}) };
    switch (d.kind) {
      case 'accounts':
        return [{ ...base, kind: 'accounts', ...(sheet ? { figures: sheet } : {}) }];
      case 'ct600':
        return [{ ...base, kind: 'ct600', ...(taxPaid !== undefined ? { figures: { taxPayable: taxPaid } } : {}) }];
      case 'ct-payment':
        return [{ ...base, kind: 'ct-payment', ...(taxPaid !== undefined ? { figures: { amount: taxPaid } } : {}) }];
      case 'confirmation':
        return [{ ...base, kind: 'confirmation' }];
      case 'vat': {
        const sales = 9000 + ((i * 1373) % 6000);
        const purchases = 1200 + ((i * 421) % 1500);
        const due = roundMoney(sales * 0.2);
        const reclaimed = roundMoney(purchases * 0.2);
        const figures = { vatDueSales: due, vatDueAcquisitions: 0, totalVatDue: due, vatReclaimedCurrPeriod: reclaimed, netVatDue: roundMoney(Math.abs(due - reclaimed)), totalValueSalesExVAT: sales, totalValuePurchasesExVAT: purchases, totalValueGoodsSuppliedExVAT: 0, totalAcquisitionsExVAT: 0 };
        return [{ ...base, kind: 'vat', reference: String(400_000_000 + i * 7919), figures }];
      }
    }
  });
  await store.upsertCompany({ ...company, books: { ...books, filings }, updatedAt: stamp }, 'demo: the studio’s books');
}

/**
 * Example Studio's general ledger (FORMULAS.md §22): its rows coded (sales with VAT, the laptop
 * capitalised, a year's design tools over the year they cover, a reverse charge on the service from
 * abroad, its salary, Corporation Tax and dividend), book rules for its hosting and bank fees, the
 * hosting plan Jo paid for it coded too, Jo's loan linked to the company's row for it (its repayment is
 * left for the app to link), and two journals: the shares issued at incorporation, unpaid, and each
 * month's pay with the PAYE taken from it. Drawing nothing from the random sequence.
 */
async function demoCompanyLedger(store: Store): Promise<void> {
  const own = store.transactions('studio-current');
  if (!own.length) return;
  const vat = (amount: number, date: string) => ({ amount: vatInGross(amount, date, 'standard'), treatment: 'standard' as const });
  const code = (t: Transaction): Transaction['books'] | undefined => {
    if (/CLIENT LTD INV|AGENCY LTD INV/.test(t.description)) return { ledger: 'turnover', vat: vat(t.amount, t.date), setBy: 'user' };
    // Its life from the company's policy for computers (three years).
    if (t.description === 'EXAMPLE COMPUTERS LTD') return { ledger: 'fixed-assets:computer:cost', vat: vat(t.amount, t.date), asset: { class: 'computer' }, setBy: 'user' };
    if (t.description === 'EXAMPLE BOOKKEEPING LTD') return { ledger: 'professional-fees', vat: vat(t.amount, t.date), covers: { from: addDays(monthsAfter(STUDIO_YEAR_END, -3), 1), to: STUDIO_YEAR_END }, setBy: 'user' };
    if (t.description === 'EXAMPLE DESIGN TOOLS ANNUAL') return { ledger: 'software-hosting', vat: vat(t.amount, t.date), covers: { from: t.date, to: lastDayOfMonths(t.date, 12) }, setBy: 'user' };
    if (t.description === 'EXAMPLE CLOUD INC') return { ledger: 'software-hosting', vat: { amount: reverseChargeVat(t.amount, t.date), treatment: 'reverse-charge' }, setBy: 'user' };
    if (t.description === 'J BLOGGS SALARY') return { ledger: 'directors-salaries', setBy: 'user' };
    if (t.description === 'HMRC CORPORATION TAX') return { ledger: 'corporation-tax', setBy: 'user' };
    if (t.description === 'DIVIDEND J BLOGGS') return { ledger: 'dividends', setBy: 'user' };
    if (t.description === 'EXAMPLE BANK GROSS INTEREST') return { ledger: 'interest-receivable', vat: { amount: 0, treatment: 'exempt' }, setBy: 'user' };
    if (t.description === 'EXAMPLE COUNCIL PCN') return { ledger: 'penalties', setBy: 'user' };
    return undefined;
  };
  const coded = own.flatMap((t) => {
    const books = code(t);
    return books ? [{ id: t.id, patch: { books } }] : [];
  });
  // Jo's hosting plan paid on the card, coded as the studio's cost (over the year it covers).
  const plan = STUDIO_MONEY.find((r) => r.as === 'paid-for');
  const paid = plan ? store.transactions(plan.accountId).find((t) => t.date === plan.date && t.description === plan.description) : undefined;
  if (paid) coded.push({ id: paid.id, patch: { books: { ledger: 'software-hosting', vat: vat(paid.amount, paid.date), covers: { from: paid.date, to: lastDayOfMonths(paid.date, 12) }, invoiceToCompany: true, setBy: 'user' } } });
  // Jo's loan to it, linked to the company's row for the same money.
  const lent = STUDIO_MONEY.find((r) => r.as === 'loan' && r.amount < 0);
  const lentRow = lent ? store.transactions(lent.accountId).find((t) => t.date === lent.date && t.description === lent.description) : undefined;
  const arrived = lentRow ? own.find((t) => t.date === lentRow.date && t.amount === -lentRow.amount) : undefined;
  const links = lentRow && arrived ? [{ id: arrived.id, patch: { companyLink: { rows: [lentRow.id], setBy: 'user' as const } } }] : [];
  await store.updateTransactions([...coded, ...links], 'demo: the studio’s rows coded');
  await store.setBookRules('example-studio', [
    { id: 'rule_demohosting', name: 'Hosting', enabled: true, priority: 100, match: { field: 'description', op: 'contains', value: 'EXAMPLE HOSTING', caseSensitive: false, company: { id: 'example-studio', rows: 'own' } }, set: { books: { ledger: 'software-hosting', vat: { treatment: 'standard' } } }, createdAt: stamp, updatedAt: stamp },
    { id: 'rule_demobankfee', name: 'Bank fees', enabled: true, priority: 100, match: { field: 'description', op: 'contains', value: 'MONTHLY FEE', caseSensitive: false, company: { id: 'example-studio', rows: 'own' } }, set: { books: { ledger: 'bank-charges', vat: { treatment: 'exempt' } } }, createdAt: stamp, updatedAt: stamp },
  ]);
  const journal = (id: string, date: string, memo: string, lines: ([string, number] | { ledger: string; amount: number })[], evidence: string, opening = false) => ({ id, companyId: 'example-studio', date, memo, lines: lines.map((l) => (Array.isArray(l) ? { ledger: l[0], amount: l[1] } : l)), evidence, ...(opening ? { opening } : {}), createdBy: 'owner' as const, createdAt: stamp, updatedAt: stamp });
  // Its books start after its last accounts: the shares issued at incorporation, and the balances then
  // (its bank, a computer at its carrying amount with its remaining life, Corporation Tax owed, what it
  // owed Jo, as the filed accounts give them), carried in as opening balances.
  await store.putJournal(journal('jnl_de0000000001', '2023-05-02', 'Shares issued at incorporation, not yet paid for', [['share-capital-unpaid', 20], ['share-capital', -20]], 'Certificate of incorporation: 20 ordinary shares of £1', true), 'demo: the studio’s shares');
  await store.putJournal(journal('jnl_de0000000002', STUDIO_OPENING, `Opening balances at ${formatDate(STUDIO_OPENING)}`, STUDIO_OPENING_LINES, `Accounts to ${formatDate(STUDIO_OPENING)}`, true), 'demo: the studio’s opening balances');
  for (const t of own.filter((x) => x.description === 'J BLOGGS SALARY')) {
    await store.putJournal(journal(`jnl_de${t.date.replace(/-/g, '').padStart(10, '0')}`, t.date, `${formatMonth(t.date)} payroll: tax and National Insurance taken from pay`, [['directors-salaries', 92.4], ['paye', -92.4]], 'Payroll summary'), 'demo: the studio’s payroll');
  }
}

/**
 * The studio's latest year ended, ready to file (FORMULAS.md §22, "Filing the accounts"): Jo, its one
 * director with a contract of service, is its average employee in that year and the one before, and
 * Jo has confirmed its notes (none of each: Jo's loan to it was in credit throughout, so no advance), its
 * particulars and that none of the exclusions applies. Its accounts for the year before, filed with their lines before
 * its books were kept here, lock the books through that year's end, as the app does when a filing is
 * recorded; the latest year is for Jo to file and record.
 */
async function demoStudioFilingSheet(store: Store): Promise<void> {
  const company = store.company('example-studio');
  if (!company?.books) return;
  const report = periodAccounts({ src: store, company, engine: companyEngine(store, company.id), today: END, period: STUDIO_YEAR_END });
  if (!report) return;
  if (!report.ready) console.warn(`demo: the studio's year to ${STUDIO_YEAR_END} is not ready: ${report.checks.map((c) => (c.kind === 'ledger' ? c.check.kind : c.kind)).join(', ')}`);
  const none = { none: true as const };
  await store.updateCompany(
    company.id,
    (c) =>
      c?.books
        ? {
            ...c,
            books: {
              ...c.books,
              lockedThrough: STUDIO_OPENING,
              employees: [
                { periodEnd: STUDIO_OPENING, average: 1 },
                { periodEnd: STUDIO_YEAR_END, average: 1 },
              ],
              accountsNotes: [{ periodEnd: STUDIO_YEAR_END, offBalanceSheet: none, commitments: none, directors: none, notExcluded: true, particulars: { registeredIn: 'england-and-wales', type: 'private-limited-by-shares', notWoundUp: true } }],
            },
          }
        : c!,
    'demo: the studio’s filing sheet',
  );
}

/**
 * The studio's VAT returns filed for the quarters its books cover whole: the boxes its books give
 * (FORMULAS.md §22, "VAT returns"), but for the quarter with the service from abroad, whose return left
 * the reverse charge out: boxes 1 and 4 short by its VAT, 6 and 7 by its value, the net the same, so the
 * VAT tab shows a return differing from the books with nothing to pay. Earlier quarters keep the figures
 * filed before the books were kept here; the quarter running is open.
 */
async function demoStudioVatFiled(store: Store): Promise<void> {
  const company = store.company('example-studio');
  if (!company?.books) return;
  const vat = companyVat({ src: store, company, today: END });
  if (!vat) return;
  const figures = new Map<string, CompanyFiling>();
  for (const p of vat.periods) {
    const f = company.books.filings.find((x) => x.kind === 'vat' && x.periodEnd === p.end);
    if (!f || f.kind !== 'vat' || p.start < STUDIO_LEDGER_FROM) continue;
    const ret = companyVat({ src: store, company, today: END, period: p.end })!.ret!;
    const boxes = vatFigures(ret.boxes);
    // The reverse charge left out, in pence: its VAT from boxes 1, 3 and 4, its value from 6 and 7.
    const reverse = (box: number) => ret.boxes.find((b) => b.box === box)!.lines.filter((l) => l.treatment === 'reverse-charge').reduce((s, l) => s + l.amount, 0);
    const [rc, rcNet] = [reverse(1), reverse(6)];
    const less = (key: 'vatDueSales' | 'totalVatDue' | 'vatReclaimedCurrPeriod') => fromMinor(toMinor(boxes[key]) - rc);
    const without = (box: number) => poundsWithoutPence(ret.boxes.find((b) => b.box === box)!.exact! - rcNet);
    const filed = rc ? { ...boxes, vatDueSales: less('vatDueSales'), totalVatDue: less('totalVatDue'), vatReclaimedCurrPeriod: less('vatReclaimedCurrPeriod'), totalValueSalesExVAT: without(6), totalValuePurchasesExVAT: without(7) } : boxes;
    figures.set(f.id, { ...f, figures: filed });
  }
  if (!figures.size) return;
  await store.updateCompany(company.id, (c) => (c?.books ? { ...c, books: { ...c.books, filings: c.books.filings.map((f) => figures.get(f.id) ?? f) } } : c!), 'demo: the studio’s VAT returns filed');
}

/** Jo's payments with the studio: each is marked (Transaction.company) as what it was. */
const STUDIO_MONEY: { accountId: string; date: string; amount: number; description: string; payee: string; as: 'paid-for' | 'loan' }[] = SPARSE
  ? []
  : [
      { accountId: 'rewards-card', date: addDays(startOfMonth(addMonths(END, -4)), 11), amount: -59.99, description: 'EXAMPLE HOSTING LTD ANNUAL PLAN', payee: 'Example Hosting Ltd', as: 'paid-for' },
      { accountId: 'current-account', date: addDays(startOfMonth(addMonths(END, -3)), 19), amount: -1_500, description: 'TRANSFER TO EXAMPLE STUDIO LTD', payee: 'Example Studio Ltd', as: 'loan' },
      { accountId: 'current-account', date: addDays(startOfMonth(addMonths(END, -1)), 7), amount: 500, description: 'EXAMPLE STUDIO LTD LOAN REPAYMENT', payee: 'Example Studio Ltd', as: 'loan' },
    ];

/** Mark Jo's payments with the studio (STUDIO_MONEY) as what they were, once the company is in the data. */
async function studioMarks(store: Store): Promise<void> {
  const updates = STUDIO_MONEY.flatMap((r) => {
    const t = store.transactions(r.accountId).find((x) => x.date === r.date && x.description === r.description);
    return t ? [{ id: t.id, patch: { company: { id: 'example-studio', as: r.as, setBy: 'user' as const } } }] : [];
  });
  if (updates.length) await store.updateTransactions(updates, 'demo: money with the studio');
}

/** Jo's general investment account: shares held outside an ISA, so what a sale makes is taxable (Tax → Capital gains). */
const GIA = 'general-investments';
const WIDGETS = { symbol: 'EXWD', isin: 'GB00EXAMPLW4', name: 'Example Widgets plc' };
const GROUP = { symbol: 'EXGR', isin: 'GB00EXAMPLG8', name: 'Example Group plc' };
const WORLD = { symbol: 'EXWF', isin: 'GB00EXAMPLF0', name: 'Example World Fund Acc' };

/**
 * What the account did, for the working to have something of each kind: shares and a fund bought when it was opened,
 * the fund sold and bought back 12 days later (matched with that by the 30-day rule, not with what it first cost), a
 * takeover for shares of another company and some money, and part of those sold. Prices follow the day alone, so
 * nothing is drawn from the random sequence and every other figure is the same as without it.
 */
function demoGia(months: readonly string[]): { rows: Transaction[]; snapshots: BalanceSnapshot[]; holdings: HoldingsSnapshot; takeover: CgtAdjustment } {
  const PAID_IN = 18_000;
  const age = (day: string) => diffDays(START, day) / 30.4;
  const price: Record<string, (day: string) => number> = {
    [WIDGETS.isin]: (d) => roundMoney(6.4 * (1 + 0.022 * age(d)) + 0.12 * Math.sin(age(d))),
    [GROUP.isin]: (d) => roundMoney(13.6 * (1 + 0.023 * age(d)) + 0.3 * Math.sin(age(d))),
    [WORLD.isin]: (d) => roundMoney(20 * (1 + 0.007 * age(d)) + 0.5 * Math.sin(age(d) * 1.3)),
  };
  const day = (monthsAgo: number, of: number) => addDays(startOfMonth(addMonths(END, -monthsAgo)), of - 1);
  const FEE = 5.95;
  const rows: Transaction[] = [];
  const moves: { date: string; isin: string; units: number; cash: number }[] = [];
  const deal = (date: string, side: 'buy' | 'sell', share: typeof WORLD, units: number) => {
    const unitPrice = price[share.isin]!(date);
    const gross = roundMoney(units * unitPrice);
    // Stamp duty is on shares bought, and on no fund.
    const tax = side === 'buy' && share !== WORLD ? roundMoney(gross * 0.005) : 0;
    const amount = side === 'buy' ? -roundMoney(gross + FEE + tax) : roundMoney(gross - FEE);
    const description = `${side === 'buy' ? 'Bought' : 'Sold'} ${units} ${share.name}`;
    rows.push({ id: transactionId(GIA, date, amount, description, 0), accountId: GIA, date, amount, currency: 'GBP', description, category: 'trade', categorisedBy: 'builtin', trade: { side, ...share, units, unitPrice, priceCurrency: 'GBP', grossAmount: gross, fee: FEE, ...(tax ? { tax } : {}) }, source: {}, createdAt: stamp });
    moves.push({ date, isin: share.isin, units: side === 'buy' ? units : -units, cash: amount });
  };
  deal(addDays(START, 6), 'buy', WIDGETS, 900);
  deal(addDays(START, 6), 'buy', WORLD, 450);
  deal(addDays(startOfMonth(addMonths(START, 7)), 9), 'buy', WIDGETS, 300);
  // Sold, and bought back within 30 days: "bed and breakfasting".
  deal(day(5, 8), 'sell', WORLD, 300);
  deal(day(5, 20), 'buy', WORLD, 300);
  // The takeover: 1 new share and 80p for every 2 held.
  const takenOver = day(7, 15);
  const came = { units: 600, cash: 480 };
  const said = `Takeover of ${WIDGETS.name} by ${GROUP.name}`;
  rows.push({ id: transactionId(GIA, takenOver, came.cash, said, 0), accountId: GIA, date: takenOver, amount: came.cash, currency: 'GBP', description: said, type: 'Merger', category: 'trade', categorisedBy: 'builtin', trade: { side: 'corporate_action', ...WIDGETS }, source: {}, createdAt: stamp });
  moves.push({ date: takenOver, isin: WIDGETS.isin, units: -1_200, cash: came.cash }, { date: takenOver, isin: GROUP.isin, units: came.units, cash: 0 });
  deal(day(2, 11), 'sell', GROUP, 450);

  const heldOn = (date: string) => {
    const units = new Map<string, number>();
    let cash = PAID_IN;
    for (const m of moves.filter((x) => x.date <= date)) {
      units.set(m.isin, (units.get(m.isin) ?? 0) + m.units);
      cash = roundMoney(cash + m.cash);
    }
    return { cash, held: [WORLD, WIDGETS, GROUP].flatMap((s) => (units.get(s.isin) ? [{ ...s, units: units.get(s.isin)!, price: price[s.isin]!(date), value: roundMoney(units.get(s.isin)! * price[s.isin]!(date)) }] : [])) };
  };
  const snapshots = months.map((m): BalanceSnapshot => {
    const date = endOfMonth(m) > END ? addDays(END, -2) : endOfMonth(m);
    const { cash, held } = heldOn(date);
    const balance = held.reduce((s, h) => roundMoney(s + h.value), cash);
    return { id: balanceId(GIA, date, balance, 'screenshot'), accountId: GIA, date, balance, currency: 'GBP', kind: 'screenshot', contributions: PAID_IN, dateSource: 'exif', source: {}, createdAt: stamp };
  });
  const last = snapshots.at(-1)!;
  const { cash, held } = heldOn(last.date);
  return {
    rows,
    snapshots,
    holdings: { id: holdingsId(GIA, last.date, last.balance), accountId: GIA, date: last.date, holdings: held.map((h) => ({ name: h.name, isin: h.isin, units: h.units, price: h.price, value: h.value, currency: 'GBP', assetClass: 'equity' as const })), cash, totalValue: last.balance, complete: true, source: {}, createdAt: stamp },
    takeover: CgtAdjustmentSchema.parse({ id: 'cga_de0000000001', kind: 'share_exchange', instrumentKey: WIDGETS.isin, isin: WIDGETS.isin, name: WIDGETS.name, date: takenOver, newInstrumentKey: GROUP.isin, newIsin: GROUP.isin, newName: GROUP.name, units: came.units, newValueGbp: roundMoney(came.units * price[GROUP.isin]!(takenOver)), cashGbp: came.cash, note: 'From the scheme document: 1 new share and 80p for every 2 held (demo)', createdAt: stamp, updatedAt: stamp }),
  };
}

async function main() {
  await rm(DIR, { recursive: true, force: true });
  await rm(WORK, { recursive: true, force: true });
  const store = await Store.open(DIR);
  await store.setProfile({ name: 'Jo Bloggs', dateOfBirth: '1990-05-14', taxRegion: 'england', grossSalary: 115_000, retirementAge: 67 });
  // Demo data never starts agent jobs on its own (they would spend your Claude plan).
  await store.setSettings({ ...store.settings, agents: { ...store.settings.agents, enabled: false } });
  for (const inst of [
    { id: 'example-bank', name: 'Example Bank', kind: 'bank' as const },
    { id: 'example-cards', name: 'Example Cards', kind: 'card_issuer' as const },
    { id: 'example-savings', name: 'Example Savings', kind: 'bank' as const },
    { id: 'ns-and-i', name: 'NS&I', kind: 'government' as const },
    { id: 'example-invest', name: 'Example Invest', kind: 'investment_platform' as const },
    { id: 'example-app', name: 'Example App', kind: 'investment_platform' as const },
    { id: 'example-pensions', name: 'Example Pensions', kind: 'pension_provider' as const },
    { id: 'dwp', name: 'DWP (State Pension)', kind: 'government' as const },
    { id: 'slc', name: 'Student Loans Company', kind: 'government' as const },
  ]) {
    await store.upsertInstitution(inst);
  }
  await store.setAccounts([
    acct('current-account', 'Example Bank current account', 'current', 'example-bank', { last4: '4821' }),
    acct('rewards-card', 'Example Rewards card', 'credit_card', 'example-cards', { last4: '1005' }),
    acct('easy-access', 'Example Savings easy access', 'savings', 'example-savings', { last4: '7733', interestRate: 4.1 }),
    acct('premium-bonds', 'Premium Bonds', 'premium_bonds', 'ns-and-i'),
    acct('stocks-isa', 'Example Invest Stocks & Shares ISA', 'stocks_isa', 'example-invest'),
    acct('lifetime-isa', 'Example Lifetime ISA', 'lisa', 'example-app'),
    ...(SPARSE ? [] : [acct(GIA, 'Example Invest general account', 'gia', 'example-invest', { openedOn: START })]),
    acct('workplace-pension', 'Acme Analytics workplace pension', 'workplace_pension', 'example-pensions', { pension: { employer: 'Acme Analytics Ltd', method: 'salary_sacrifice' } }),
    acct('sipp', 'Example Pensions SIPP', 'sipp', 'example-pensions', { pension: { method: 'relief_at_source' } }),
    acct('state-pension', 'State Pension forecast', 'state_pension', 'dwp'),
    acct('student-loan', 'Student loan (Plan 2)', 'student_loan', 'slc'),
    // Shares in a friend's small company (companies.json), whose books Jo keeps: its own account is
    // added with the company (demoCompanyAccount).
    ...(SPARSE ? [] : [acct('studio-shares', 'Example Studio Ltd shares', 'other_asset', undefined)]),
    // Jo's director's loan with the studio (Company.directorLoanAccountId): what it owes Jo, from the
    // payments marked as paid for it or lent to it, and the figure in its last accounts.
    ...(SPARSE ? [] : [acct('studio-loan', 'Director’s loan: Example Studio Ltd', 'director_loan', undefined)]),
  ]);

  // ── Everyday banking ──
  const months: string[] = [];
  for (let m = START; m <= END; m = addMonths(m, 1)) months.push(m);

  // ── Jobs ── Acme pays £115,000 a year (£110,000 until March 2026), less a salary sacrifice for the
  // pension (£18,000 a year, £15,000 before), so taxable pay stays under £100,000 and the personal
  // allowance whole. This tax year's pay comes with its payslips (PAYE on 1257L) and HMRC's record of
  // each payment; earlier months are the same payroll with the year's tax spread evenly. A second job,
  // marking exam papers over the summer, pays monthly in arrears on BR; its July pay was missed, and
  // you have said it is owed.
  const thisYear = taxYearOf(END);
  const job = (id: string, employer: string, extra: Partial<Employment>): Employment => EmploymentSchema.parse({ id, employer, aliases: [], payrollNumbers: [], owed: [], createdBy: 'import', createdAt: stamp, updatedAt: stamp, ...extra });
  const hmrcRecord = (r: ExtractedHmrc, employmentId: string): HmrcRecord => HmrcRecordSchema.parse({ ...r, id: hmrcId(r), employmentId, source: {}, createdAt: stamp });
  const payslipFigures: Figure[] = [];
  const hmrc: HmrcRecord[] = [];
  const payslip = (payer: string, employmentId: string, month: string, payDate: string, lines: [Figure['kind'], number][]) => {
    for (const [kind, amount] of lines)
      payslipFigures.push({ id: figureId(kind, amount, month, payer, kind), kind, label: kind, amount, currency: 'GBP', taxYear: taxYearOf(payDate).label, periodStart: month, periodEnd: endOfMonth(month), date: payDate, payer, employmentId, source: {}, createdAt: stamp });
  };
  const acmeCode = parseTaxCode('1257L')!;
  let acmeYear = { pay: 0, tax: 0, ni: 0, studentLoan: 0 };
  // The same payslips in full, as an upload of them keeps them (payslips.jsonl).
  const fullSlips: PayslipRecord[] = [];
  const fullSlip = (p: Omit<ExtractedPayslip, 'otherNames' | 'frequency'> & { employmentId: string }) => {
    const { employmentId, ...rest } = p;
    const record = { ...rest, otherNames: [], frequency: 'monthly' as const };
    fullSlips.push(PayslipRecordSchema.parse({ ...record, id: payslipId(record), employmentId, taxYear: taxYearOf(p.payDate).label, source: {}, createdAt: stamp }));
  };
  const marking = SPARSE ? [] : [-4, -3, -2].map((k) => ({ month: startOfMonth(addMonths(END, k)), gross: [900, 1_275, 600][k + 4]! }));
  const missed = marking[1];
  const groceries = ['TESCO STORES 3297 LONDON', "SAINSBURY'S S/MKT LONDON", 'ALDI 84 LONDON', 'WAITROSE 721 LONDON', 'LIDL GB LONDON', 'M&S SIMPLY FOOD LONDON'];
  const coffee = ['PRET A MANGER LONDON', 'COSTA COFFEE 43012', 'CAFFE NERO LONDON', 'GREGGS 1234 LONDON'];
  const takeaway = ['DELIVEROO LONDON', 'UBER *EATS HELP.UBER.COM', 'JUST EAT.CO.UK LTD'];
  const eatingOut = ['NANDOS CLAPHAM', 'WAGAMAMA SOHO', 'DISHOOM KINGS CROSS', 'FRANCO MANCA BRIXTON', 'PIZZA EXPRESS 551'];
  const shopping = ['AMAZON.CO.UK*AB12CD34E', 'AMZNMKTPLACE AMAZON.CO.UK', 'UNIQLO REGENT ST', 'JOHN LEWIS 012', 'ARGOS LTD', 'IKEA WEMBLEY', 'BOOTS 1142 LONDON'];
  let savingsBal = 43_500;
  // Premium Bonds at the £50,000 limit all along: prizes are paid out to the bank.
  const pbBal = 50_000;
  for (const m of months) {
    const mEnd = endOfMonth(m);
    const salaryDay = addDays(mEnd, -3);
    let salary = m >= '2026-04-01' ? 5_061.56 : m >= '2025-04-01' ? 4_973.81 : 4_964.81;
    if (!SPARSE && salaryDay >= thisYear.start && salaryDay <= END) {
      // The payslip's pay after deductions is what reaches the bank.
      const gross = 8_083.33;
      const tax = payeTax({ gross, payDate: salaryDay, code: acmeCode, previousPay: acmeYear.pay, previousTax: acmeYear.tax }) ?? 0;
      const ni = employeeNi(gross, salaryDay) ?? 0;
      acmeYear = { pay: roundMoney(acmeYear.pay + gross), tax: roundMoney(acmeYear.tax + tax), ni: roundMoney(acmeYear.ni + ni), studentLoan: roundMoney(acmeYear.studentLoan + 507) };
      // Plan 2 student loan: 9% of the month's pay over £2,448.75, rounded down to the pound.
      salary = roundMoney(gross - tax - ni - 507);
      payslip('ACME ANALYTICS LTD', 'acme-analytics', m, salaryDay, [['gross_pay', gross], ['tax_deducted', tax], ['national_insurance', ni], ['student_loan_deducted', 507]]);
      fullSlip({
        employer: 'ACME ANALYTICS LTD',
        employmentId: 'acme-analytics',
        payrollNumber: '40021',
        payDate: salaryDay,
        periodStart: m,
        periodEnd: endOfMonth(m),
        periodNumber: taxMonth(salaryDay),
        taxCode: '1257L',
        niLetter: 'A',
        payMethod: 'BACS',
        department: 'Data Science',
        payments: [{ label: 'Basic Salary', amount: 9_583.33 }, { label: 'Pension salary sacrifice', amount: -1_500 }],
        deductions: [
          { label: 'PAYE Tax', amount: tax },
          { label: 'National Insurance', amount: ni },
          { label: 'Student Loan (Plan 2)', amount: 507 },
        ],
        totals: { payments: gross, deductions: roundMoney(tax + ni + 507), taxable: gross, net: salary },
        employerCosts: { pension: 2_075 },
        yearToDate: { gross: acmeYear.pay, taxable: acmeYear.pay, tax: acmeYear.tax, ni: acmeYear.ni, studentLoan: acmeYear.studentLoan, pensionEmployer: roundMoney(2_075 * taxMonth(salaryDay)) },
      });
      hmrc.push(hmrcRecord({ type: 'payment', employer: 'ACME ANALYTICS LIMITED', payDate: salaryDay, taxablePay: gross, tax, ni, taxYear: thisYear.label }, 'acme-analytics'));
    }
    tx('current-account', salaryDay, salary, 'ACME ANALYTICS LTD SALARY', { payee: 'Acme Analytics Ltd' });
    // HMRC's refund of last year's overpaid tax.
    if (!SPARSE && m === `${thisYear.startYear}-08-01`) tx('current-account', `${thisYear.startYear}-08-04`, 248.6, 'HMRC PAYE REFUND', { payee: 'HMRC' });
    // A dividend from the company, with its voucher (below).
    if (!SPARSE && m === `${thisYear.startYear}-06-01`) tx('current-account', `${thisYear.startYear}-06-15`, 480, 'EXAMPLE STUDIO LTD DIVIDEND', { payee: 'Example Studio Ltd', category: 'dividends' });
    const marked = marking.find((x) => x.month === m);
    // The last marking payslip arrives as an upload instead (below): its PDF is kept with it.
    if (marked && marked === marking.at(-1)) tx('current-account', `${addMonths(m, 1).slice(0, 7)}-25`, roundMoney(marked.gross - roundMoney(marked.gross * 0.2)), 'EXAMPLE MARKING LTD SALARY 773104', { payee: 'Example Marking Ltd' });
    else if (marked) {
      const payDate = `${addMonths(m, 1).slice(0, 7)}-25`;
      const tax = roundMoney(marked.gross * 0.2);
      payslip('EXAMPLE MARKING LTD', 'example-marking', m, payDate, [['gross_pay', marked.gross], ['tax_deducted', tax], ['national_insurance', 0]]);
      const before = marking.slice(0, marking.indexOf(marked)).filter((x) => taxYearOf(`${addMonths(x.month, 1).slice(0, 7)}-25`).label === taxYearOf(payDate).label);
      const ytdPay = roundMoney(before.reduce((x, y) => x + y.gross, marked.gross));
      fullSlip({
        employer: 'EXAMPLE MARKING LTD',
        employmentId: 'example-marking',
        payrollNumber: '773104',
        payDate,
        periodStart: m,
        periodEnd: endOfMonth(m),
        periodLabel: formatMonth(m).replace(' ', '-'),
        taxCode: 'BR',
        niLetter: 'A',
        payMethod: 'Bank Transfer',
        payments: [{ label: 'Marking fees', amount: marked.gross }],
        deductions: [
          { label: 'Income Tax', amount: tax },
          { label: 'National Insurance', amount: 0 },
        ],
        totals: { payments: marked.gross, deductions: tax, taxable: marked.gross, nonTaxable: 0, net: roundMoney(marked.gross - tax) },
        employerCosts: { ni: 0 },
        yearToDate: { gross: ytdPay, taxable: ytdPay, tax: roundMoney(ytdPay * 0.2), ni: 0, niEmployer: 0 },
      });
      if (marked !== missed) tx('current-account', payDate, roundMoney(marked.gross - tax), 'EXAMPLE MARKING LTD SALARY 773104', { payee: 'Example Marking Ltd' });
    }
    tx('current-account', `${m.slice(0, 7)}-01`, -1_800, 'OPENRENT LTD RENT REF FLAT 4B');
    if (Number(m.slice(5, 7)) <= 10 && Number(m.slice(5, 7)) >= 1) tx('current-account', `${m.slice(0, 7)}-02`, m.startsWith('2026') ? -205 : -193, 'LB LAMBETH COUNCIL TAX');
    const winter = [1, 2, 3, 11, 12].includes(Number(m.slice(5, 7)));
    tx('current-account', `${m.slice(0, 7)}-05`, winter ? -between(138, 168) : -between(68, 90), 'OCTOPUS ENERGY LIMITED');
    tx('current-account', `${m.slice(0, 7)}-06`, -44.8, 'THAMES WATER UTILITIES');
    tx('current-account', `${m.slice(0, 7)}-08`, -45, 'HYPEROPTIC LTD');
    tx('current-account', `${m.slice(0, 7)}-09`, -18, 'GIFFGAFF.COM');
    tx('current-account', `${m.slice(0, 7)}-11`, m >= '2026-02-01' ? -12.99 : -10.99, 'NETFLIX.COM');
    tx('current-account', `${m.slice(0, 7)}-12`, -11.99, 'SPOTIFY P1A2B3C4D5');
    tx('current-account', `${m.slice(0, 7)}-14`, -45, 'PUREGYM LTD');
    tx('current-account', `${m.slice(0, 7)}-15`, -2.99, 'APPLE.COM/BILL ITUNES.COM');
    if (m.slice(5, 7) === '03') tx('current-account', `${m.slice(0, 7)}-20`, -174.5, 'TV LICENCE MBP');
    if (m.slice(5, 7) === '11') tx('current-account', `${m.slice(0, 7)}-20`, -95, 'AMAZON PRIME*RT4Y3Q2');
    // Transfers out to savings and investments, the day after payday.
    const after = addDays(salaryDay, 1);
    tx('current-account', after, -300, 'EXAMPLE SAVINGS TRANSFER');
    tx('easy-access', addDays(after, 1), 300, 'DEPOSIT FROM EXAMPLE BANK');
    savingsBal += 300;
    tx('current-account', after, -800, 'EXAMPLE INVEST DD');
    tx('current-account', after, -333.33, 'EXAMPLE APP LISA SAVING');
    // The card's direct debit (settles last month's spend).
    tx('current-account', `${m.slice(0, 7)}-18`, -between(600, 1_050), 'EXAMPLE CARDS DD');
    // Interest.
    const interest = roundMoney((savingsBal * 0.041) / 12);
    tx('easy-access', mEnd, interest, 'INTEREST PAID');
    savingsBal += interest;
    // Premium Bonds: up to three prizes a month, paid to the bank in one payment.
    let prizes = 0;
    for (let n = Math.floor(rand() * 4); n > 0; n--) prizes += pick([25, 25, 25, 25, 50, 50, 100]);
    if (prizes) tx('current-account', addDays(`${m.slice(0, 7)}-01`, 3), prizes, 'NS&I PREMIUM BOND PRIZE');
    // Day-to-day.
    for (let d = m; d <= mEnd && d <= END; d = addDays(d, 1)) {
      const wd = weekday(d);
      if (wd >= 1 && wd <= 5 && chance(0.75)) tx('current-account', d, -2.8, 'TFL TRAVEL CH TFL.GOV.UK/CP', { time: '08:1' + Math.floor(rand() * 10) });
      if (wd >= 1 && wd <= 5 && chance(0.45)) tx('current-account', d, -between(2.9, 4.8), pick(coffee), { time: `0${7 + Math.floor(rand() * 3)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}` });
      if (chance(0.22)) tx('current-account', d, -between(20, 95), pick(groceries), { time: `${12 + Math.floor(rand() * 8)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}` });
      if ((wd === 5 || wd === 6) && chance(0.4)) tx('current-account', d, -between(20, 42), pick(takeaway), { time: `${19 + Math.floor(rand() * 3)}:${String(Math.floor(rand() * 60)).padStart(2, '0')}` });
      if ((wd === 0 || wd === 6) && chance(0.3)) tx('rewards-card', d, -between(38, 130), pick(eatingOut));
      if (chance(0.12)) tx('rewards-card', d, -between(12, 190), pick(shopping));
      if ((wd === 5 || wd === 6) && chance(0.35)) tx('current-account', d, -between(6, 28), pick(['WETHERSPOON THE CROWN', 'BREWDOG CLAPHAM', 'THE FALCON PUB']), { time: '21:0' + Math.floor(rand() * 10) });
      if (chance(0.03)) tx('current-account', d, -pick([20, 40, 50]), 'CASH WITHDRAWAL LINK ATM');
      if (chance(0.02)) tx('rewards-card', d, -between(45, 160), pick(['TRAINLINE.COM', 'LNER', 'AVANTI WEST COAST']));
    }
    if (chance(0.3)) tx('rewards-card', addDays(m, 10), -between(10, 80), 'JUSTGIVING DONATION');
    if (['2025-07', '2026-06', '2025-02'].includes(m.slice(0, 7))) {
      tx('rewards-card', addDays(m, 4), -between(260, 600), pick(['EASYJET 0012345', 'BRITISH AIRWAYS 125', 'RYANAIR']));
      tx('rewards-card', addDays(m, 6), -between(520, 1_300), pick(['BOOKING.COM HOTEL', 'AIRBNB * HM12345']));
    }
    if (chance(0.15)) tx('rewards-card', addDays(m, 20), between(15, 80), 'AMAZON.CO.UK REFUND');
  }
  // Money with people, as a bank's export gives a payment between two people's accounts (the To
  // categorise page): family on occasions and for the train home, a friend paying back half of each
  // holiday's hotel, and payments to friends, one with a reference that says nothing. Fixed amounts,
  // so the random draws above are unchanged.
  const person = (date: string, amount: number, name: string, reference: string) => {
    if (date >= START && date <= END) tx('current-account', date, amount, name, { type: 'Faster payment', counterpartyName: name, reference });
  };
  for (let m = START; m <= END; m = addMonths(m, 1)) {
    const ym = m.slice(0, 7);
    const month = ym.slice(5);
    if (month === '05') person(`${ym}-14`, 100, 'BLOGGS R&J', 'Happy birthday xx');
    if (month === '12') person(`${ym}-20`, 150, 'BLOGGS R&J', 'Xmas');
    if (['03', '08', '10'].includes(month)) person(`${ym}-09`, 40, 'BLOGGS R&J', 'Train home');
    if (['01', '04', '07', '09'].includes(month)) person(`${ym}-16`, 25, 'R BLOGGS', 'For you');
    if (['02', '06', '09'].includes(month)) person(`${ym}-22`, -24, 'Sam Sample', 'Tickets');
    if (['04', '10'].includes(month)) person(`${ym}-25`, -18.5, 'SAM SAMPLE', 'pizza');
    if (month === '08') person(`${ym}-03`, -50, 'A N OTHER', 'ta');
  }
  for (const hotel of txs.filter((t) => /BOOKING\.COM HOTEL|AIRBNB/.test(t.description))) person(addDays(hotel.date, 9), roundMoney(-hotel.amount / 2), 'PAT PLACEHOLDER', 'Paris');
  // A payee the app doesn't know, which you put in Hobbies twice, with the next one waiting (a rule
  // to make), and a shop nobody has categorised.
  const unknown = (date: string, amount: number, description: string, extra: Partial<Transaction> = {}) => {
    if (date >= START && date <= END) tx('rewards-card', date, amount, description, extra);
  };
  // Cash paid in, yours to say what it was: after Christmas, and cash taken out and paid back in.
  const cashIn = (date: string, amount: number) => {
    if (date >= START && date <= END) tx('current-account', date, amount, 'POST OFFICE CASH DEPOSIT');
  };
  for (let m = START; m <= END; m = addMonths(m, 1)) {
    const ym = m.slice(0, 7);
    const month = ym.slice(5);
    if (['02', '05'].includes(month)) unknown(`${ym}-17`, -32.5, 'GREENLEAF POTTERY STUDIO', { category: 'hobbies', categorisedBy: 'user' });
    if (month === '08') unknown(`${ym}-17`, -32.5, 'GREENLEAF POTTERY STUDIO');
    if (month === '07') unknown(`${ym}-23`, -64.2, 'MERIDIAN FRAMING');
    // Guesses to check: a café the reader categorised, and a studio the card's own category calls training.
    if (['03', '06', '09'].includes(month)) unknown(`${ym}-11`, -6.8, 'THE COPPER KETTLE', { category: 'eating-out', categorisedBy: 'ai' });
    if (month === '04') unknown(`${ym}-08`, -150, 'EXAMPLE STUDIOS LONDON', { bankCategory: 'Business Services-Conferences & Training' });
    if (month === '01') cashIn(`${ym}-06`, 120);
    if (month === '09' && `${ym}-19` <= END) {
      tx('current-account', `${ym}-05`, -60, 'CASH WITHDRAWAL LINK ATM');
      cashIn(`${ym}-19`, 60);
    }
  }
  // Money with the studio, marked once the company is there (studioMarks, below): a year's hosting paid
  // on Jo's own card, money lent to it from the current account, and part of that paid back. None draws
  // from the random sequence.
  for (const r of STUDIO_MONEY) tx(r.accountId, r.date, r.amount, r.description, { payee: r.payee });
  // The card: the monthly direct debit arrives on it.
  for (const t of txs.filter((x) => x.accountId === 'current-account' && x.description === 'EXAMPLE CARDS DD')) tx('rewards-card', t.date, -t.amount, 'PAYMENT RECEIVED - THANK YOU');

  // ── Balances for ledger accounts (statement closing balances) ──
  const snapshots: BalanceSnapshot[] = [];
  const runLedger = (accountId: string, opening: number) => {
    let bal = opening;
    const list = txs.filter((t) => t.accountId === accountId).sort((a, b) => (a.date < b.date ? -1 : 1));
    let i = 0;
    for (const m of months) {
      const mEnd = endOfMonth(m) > END ? END : endOfMonth(m);
      while (i < list.length && list[i]!.date <= mEnd) bal = roundMoney(bal + list[i++]!.amount);
      if (mEnd < END || accountId === 'current-account') {
        snapshots.push({ id: balanceId(accountId, mEnd, bal, 'statement'), accountId, date: mEnd, balance: bal, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp });
      }
    }
  };
  runLedger('current-account', 12_000);
  runLedger('rewards-card', -905.6);
  runLedger('easy-access', 43_500);
  if (SPARSE) {
    // A first import: this month's card statement and a savings screenshot give today's balances.
    for (const [accountId, opening] of [['rewards-card', -905.6], ['easy-access', 43_500]] as const) {
      const bal = txs.filter((t) => t.accountId === accountId).reduce((sum: number, t) => roundMoney(sum + t.amount), opening);
      snapshots.push({ id: balanceId(accountId, END, bal, 'screenshot'), accountId, date: END, balance: bal, currency: 'GBP', kind: 'screenshot', dateSource: 'exif', source: {}, createdAt: stamp });
    }
  }
  snapshots.push({ id: balanceId('premium-bonds', END, pbBal, 'screenshot'), accountId: 'premium-bonds', date: addDays(END, -12), balance: roundMoney(pbBal), currency: 'GBP', kind: 'screenshot', dateSource: 'exif', source: {}, createdAt: stamp });
  snapshots.push({ id: balanceId('premium-bonds', START, 50_000, 'manual'), accountId: 'premium-bonds', date: START, balance: 50_000, currency: 'GBP', kind: 'manual', source: {}, createdAt: stamp });

  // ── Investments & pensions (valuations with market noise) ──
  const holdings: HoldingsSnapshot[] = [];
  const market = (accountId: string, start: number, monthly: (m: string, i: number) => { own: number; employer?: number; relief?: number; bonus?: number }, every = 1, drift = 0.006, vol = 0.028) => {
    let value = start;
    let paidIn = start;
    let bonus = 0;
    months.forEach((m, i) => {
      const flows = monthly(m, i);
      const payDay = addDays(endOfMonth(m), -2);
      if (flows.own) tx(accountId, payDay, flows.own, 'Regular contribution', { category: 'contribution', categorisedBy: 'builtin' });
      if (flows.employer) tx(accountId, payDay, flows.employer, 'Employer contribution', { category: 'employer-contribution', categorisedBy: 'builtin' });
      if (flows.relief) tx(accountId, addDays(payDay, 40), flows.relief, 'Tax relief received from HMRC', { category: 'tax-relief', categorisedBy: 'builtin' });
      if (flows.bonus) tx(accountId, addDays(payDay, 25), flows.bonus, 'Government bonus', { category: 'government-bonus', categorisedBy: 'builtin' });
      const inflow = (flows.own ?? 0) + (flows.employer ?? 0) + (flows.relief ?? 0) + (flows.bonus ?? 0);
      value = (value + inflow) * (1 + drift + vol * gauss());
      paidIn += (flows.own ?? 0) + (flows.employer ?? 0) + (flows.relief ?? 0);
      bonus += flows.bonus ?? 0;
      const date = endOfMonth(m) > END ? addDays(END, -2) : endOfMonth(m);
      if (i % every === 0 || i === months.length - 1) {
        snapshots.push({
          id: balanceId(accountId, date, roundMoney(value), 'screenshot'),
          accountId,
          date,
          balance: roundMoney(value),
          currency: 'GBP',
          kind: 'screenshot',
          contributions: roundMoney(paidIn),
          dateSource: 'exif',
          source: {},
          createdAt: stamp,
          ...(accountId === 'lifetime-isa' ? { bonusToDate: roundMoney(bonus) } : {}),
        });
      }
    });
    return roundMoney(value);
  };
  const isaValue = market('stocks-isa', 87_000, () => ({ own: 800 }));
  const lisaValue = market('lifetime-isa', 46_000, () => ({ own: 333.33, bonus: 83.33 }), 1, 0.005, 0.022);
  // Acme's whole contribution: the salary sacrificed and its own 6%.
  market('workplace-pension', 154_000, (m) => ({ own: 0, employer: m >= '2026-04-01' ? 2_075 : 1_800 }), 1, 0.0055, 0.025);
  market('sipp', 38_500, (m) => (['03', '09'].includes(m.slice(5, 7)) ? { own: 2_000, relief: 500 } : { own: 0 }), 3);
  // The LISA screenshot shows the allowance used this tax year.
  const lisaLast = snapshots.filter((s) => s.accountId === 'lifetime-isa').at(-1)!;
  const lisaYear = taxYearOf(lisaLast.date);
  lisaLast.taxYearContributions = txs
    .filter((t) => t.accountId === 'lifetime-isa' && t.category === 'contribution' && t.date >= lisaYear.start && t.date <= lisaLast.date)
    .reduce((sum: number, t) => roundMoney(sum + t.amount), 0);
  lisaLast.taxYear = lisaYear.label;
  holdings.push({
    id: holdingsId('stocks-isa', addDays(END, -2), isaValue),
    accountId: 'stocks-isa',
    date: addDays(END, -2),
    holdings: [
      { name: 'Vanguard FTSE Global All Cap Index Fund Acc', isin: 'GB00BD3RZ582', units: roundMoney((isaValue * 0.72) / 271.9), price: 271.9, value: roundMoney(isaValue * 0.72), currency: 'GBP', assetClass: 'equity' },
      { name: 'Vanguard LifeStrategy 80% Equity Fund Acc', isin: 'GB00B4PQW151', units: roundMoney((isaValue * 0.2) / 312.4), price: 312.4, value: roundMoney(isaValue * 0.2), currency: 'GBP', assetClass: 'mixed' },
      { name: 'Vanguard U.K. Government Bond Index Fund Acc', isin: 'IE00B1S74Q32', units: roundMoney((isaValue * 0.07) / 158.2), price: 158.2, value: roundMoney(isaValue * 0.07), currency: 'GBP', assetClass: 'bond' },
    ],
    cash: roundMoney(isaValue * 0.01),
    totalValue: isaValue,
    source: {},
    createdAt: stamp,
  });
  holdings.push({
    id: holdingsId('lifetime-isa', addDays(END, -2), lisaValue),
    accountId: 'lifetime-isa',
    date: addDays(END, -2),
    holdings: [{ name: 'Fidelity Index World Fund P Acc', isin: 'GB00BJS8SJ34', value: roundMoney(lisaValue * 0.99), currency: 'GBP', assetClass: 'equity' }],
    cash: roundMoney(lisaValue * 0.01),
    totalValue: lisaValue,
    source: {},
    createdAt: stamp,
  });
  snapshots.push({ id: balanceId('state-pension', '2026-01-15', 0, 'manual'), accountId: 'state-pension', date: '2026-01-15', balance: 0, currency: 'GBP', kind: 'manual', annualIncome: 11_502.8, source: {}, createdAt: stamp });
  snapshots.push({ id: balanceId('student-loan', '2026-04-05', -42_180.55, 'statement'), accountId: 'student-loan', date: '2026-04-05', balance: -42_180.55, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp });

  const gia = SPARSE ? null : demoGia(months);
  await store.addTransactions([...txs, ...(gia?.rows ?? [])], 'demo: transactions');
  await store.addBalances([...snapshots, ...(gia?.snapshots ?? [])], 'demo: balances');
  await store.addHoldings([...holdings, ...(gia ? [gia.holdings] : [])], 'demo: holdings');
  if (gia) {
    await store.updateCgtAdjustments(() => [gia.takeover], 'demo: a takeover');
    // Nothing was bought back after the last sale, which its rows alone cannot say.
    await store.addCoverageConfirmations([{ id: 'cov_de0000000001', accountId: GIA, from: START, to: END, confirmedAt: stamp }], 'demo: nothing missing');
  }
  const fig = (kind: Figure['kind'], label: string, amount: number, payer: string, extra: Partial<Figure> = {}): Figure => ({
    id: figureId(kind, amount, '2025/26', payer, label),
    kind,
    label,
    amount,
    currency: 'GBP',
    taxYear: '2025/26',
    payer,
    source: {},
    createdAt: stamp,
    ...extra,
  });
  await store.addFigures(
    [
      fig('gross_pay', 'Pay', 95_000.04, 'Acme Analytics Ltd', { payerReference: '123/AB456', employmentId: 'acme-analytics' }),
      fig('tax_deducted', 'Tax', 25_428.4, 'Acme Analytics Ltd', { employmentId: 'acme-analytics' }),
      fig('national_insurance', "Employee's contributions", 3_909.96, 'Acme Analytics Ltd', { employmentId: 'acme-analytics' }),
      fig('student_loan_deducted', 'Student loan deductions', 5_976, 'Acme Analytics Ltd', { employmentId: 'acme-analytics' }),
      // The savings account's interest certificate: what it paid in 2025/26.
      fig('interest_paid', 'Gross interest paid', roundMoney(txs.filter((t) => t.accountId === 'easy-access' && t.description === 'INTEREST PAID' && t.date >= '2025-04-06' && t.date <= '2026-04-05').reduce((sum, t) => sum + t.amount, 0)), 'Example Savings', { accountId: 'easy-access' }),
      ...payslipFigures,
    ],
    'demo: figures',
  );
  await store.setEmployments([
    job('acme-analytics', 'Acme Analytics Ltd', {
      aliases: ['ACME ANALYTICS LTD', 'ACME ANALYTICS LIMITED'],
      payeReference: '123/AB456',
      payrollNumbers: ['40021'],
      startedOn: '2022-09-05',
      pensionAccountId: 'workplace-pension',
      // Its salary sacrifice: Acme pays the whole contribution each month, more from April 2026.
      ...(SPARSE ? {} : { pensionArrangements: [{ accountId: 'workplace-pension', kind: 'monthly' as const, amount: 1_800, from: START, until: '2026-03-31', note: 'Salary sacrifice: the whole contribution, paid by Acme', source: {} }, { accountId: 'workplace-pension', kind: 'monthly' as const, amount: 2_075, from: '2026-04-01', note: 'Salary sacrifice after the pay rise', source: {} }] }),
    }),
    ...(marking.length
      ? [
          job('example-marking', 'Example Marking Ltd', {
            aliases: ['EXAMPLE MARKING LTD'],
            payeReference: '581/NM2207',
            payrollNumbers: ['773104'],
            startedOn: marking[0]!.month,
            owed: missed ? [{ periodEnd: endOfMonth(missed.month), note: 'Their payroll missed it; they will pay it with a later run', markedAt: stamp }] : [],
          }),
        ]
      : []),
  ]);
  // The code HMRC issued Acme for the year, in its annual notice.
  if (!SPARSE) hmrc.push(hmrcRecord({ type: 'tax-code', employer: 'ACME ANALYTICS LIMITED', date: addDays(thisYear.start, -40), code: '1257L', cumulative: true, taxYear: thisYear.label }, 'acme-analytics'));
  // What HMRC's pages say of you: last year worked out (a refund, paid in), your National Insurance
  // record with a year to fill, and the State Pension forecast.
  if (!SPARSE) {
    const last = taxYearOf(addDays(thisYear.start, -1));
    const asOf = addDays(END, -14);
    const record = (r: ExtractedHmrc) => HmrcRecordSchema.parse({ ...r, id: hmrcId(r), source: {}, createdAt: stamp });
    hmrc.push(record({ type: 'settlement', taxYear: last.label, asOf, outcome: 'overpaid', amount: 248.6, calculatedOn: `${thisYear.startYear}-07-14`, outstanding: 0, payments: [] }));
    for (let k = 0; k < 6; k++) {
      const y = taxYearOf(`${thisYear.startYear - k}-06-01`);
      const gap = y.startYear === thisYear.startYear - 5;
      hmrc.push(
        record(
          k === 0
            ? { type: 'ni-year', asOf, taxYear: y.label, status: 'not-available', contributions: [], text: 'Your record for this year is not available yet' }
            : gap
              ? { type: 'ni-year', asOf, taxYear: y.label, status: 'not-full', contributions: [{ kind: 'Paid employment', amount: 212.4 }], voluntaryCost: 523.6, payBy: `${y.startYear + 7}-04-05` }
              : { type: 'ni-year', asOf, taxYear: y.label, status: 'full', contributions: [{ kind: 'Paid employment', amount: [3_909.96, 3_909.96, 5_214.4, 5_382.75][k - 1]! }] },
        ),
      );
    }
    // The forecast page's year is the week's rate × 365.25 / 7, and its month a twelfth of that.
    const spYear = roundMoney((241.3 * 365.25) / 7);
    hmrc.push(record({ type: 'state-pension-forecast', asOf, weekly: 241.3, monthly: roundMoney(spYear / 12), annual: spYear, payableFrom: '2058-05-14', recordTo: `${thisYear.startYear}-04-05`, qualifyingYears: 13, yearsNeeded: 10, assumesYears: 22, maximum: true }));
  }
  if (hmrc.length) await store.upsertRecords('hmrc', hmrc, 'demo: HMRC records');
  if (fullSlips.length) await store.upsertRecords('payslips', fullSlips, 'demo: payslips in full');
  // The company: the holding, its book value from its accounts (as an estimate on its account), and
  // this year's dividend voucher.
  if (!SPARSE) {
    const valued = { id: balanceId('studio-shares', STUDIO_OPENING, 9_600, 'manual'), accountId: 'studio-shares', date: STUDIO_OPENING, balance: 9_600, currency: 'GBP', kind: 'manual' as const, note: `Book value: net assets £96,000 × 2 of its 20 shares, from its accounts to ${formatDate(STUDIO_OPENING)}.`, source: {}, createdAt: stamp };
    await store.addBalances([valued], 'demo: company valuation');
    await store.setCompanies(
      [
        {
          id: 'example-studio',
          name: 'Example Studio Ltd',
          number: '13579246',
          holdings: [{ shareClass: 'B ordinary', shares: 2, totalShares: 20, certificate: '3', acquiredOn: '2023-05-02', source: {} }],
          valuations: [{ asOf: STUDIO_OPENING, method: 'net-assets', netAssets: 96_000, value: 9_600, note: valued.note, balanceId: valued.id, source: {} }],
          accountId: 'studio-shares',
          directorLoanAccountId: 'studio-loan',
          createdBy: 'owner',
          createdAt: stamp,
          updatedAt: stamp,
        },
      ],
      'demo: companies',
    );
    const day = `${thisYear.startYear}-06-15`;
    if (day <= END) await store.addFigures([{ id: figureId('dividends_paid', 480, thisYear.label, 'Example Studio Ltd', 'Dividend'), kind: 'dividends_paid', label: 'Dividend', amount: 480, currency: 'GBP', taxYear: thisYear.label, periodEnd: day, date: day, payer: 'Example Studio Ltd', source: {}, createdAt: stamp }], 'demo: dividend voucher');
    await demoCompanyAccount(store, day);
    await demoCompanyBooks(store);
    await studioMarks(store);
    await demoCompanyLedger(store);
    // The director's loan in its last accounts: what it owed Jo then, its first balance.
    await store.addBalances([{ id: balanceId('studio-loan', STUDIO_OPENING, 350, 'manual'), accountId: 'studio-loan', date: STUDIO_OPENING, balance: 350, currency: 'GBP', kind: 'manual', dateSource: 'document', note: `Director’s loan owed to Jo in the accounts to ${formatDate(STUDIO_OPENING)}.`, source: {}, createdAt: stamp }], 'demo: director’s loan');
  }
  // The flat's tenancy (agreements.json): a year's rent on the 1st of each month, from six months ago.
  if (!SPARSE) {
    const from = startOfMonth(addMonths(END, -6));
    await store.setAgreements(
      [
        {
          id: 'flat-4b-tenancy',
          name: 'Flat 4B tenancy',
          counterparty: 'OpenRent Ltd',
          names: [],
          category: 'rent',
          from,
          until: endOfMonth(addMonths(from, 11)),
          total: 21_600,
          payments: Array.from({ length: 12 }, (_, i) => ({ due: addMonths(from, i), amount: 1_800, label: `Rent for ${formatMonth(addMonths(from, i))}` })),
          details: [
            { label: 'Property', value: 'Flat 4B, 27 Example Road, London' },
            { label: 'Rent', value: '£1,800 a month, due on the 1st' },
            { label: 'Deposit', value: '£2,076, protected by the Deposit Protection Service' },
            { label: 'Break clause', value: 'After six months, on two months’ notice' },
          ],
          agreedOn: addDays(from, -20),
          source: {},
          createdBy: 'owner',
          createdAt: stamp,
          updatedAt: stamp,
        },
      ],
      'demo: agreements',
    );
  }
  // The saver's terms from its statements: a bonus that ends in a few weeks, and the rate before it.
  // The student loan's rate.
  if (!SPARSE) {
    const asOf = endOfMonth(addMonths(END, -1));
    const earlier = endOfMonth(addMonths(END, -7));
    await store.upsertRecords(
      'terms',
      [
        { id: termsId('easy-access', earlier, {}), accountId: 'easy-access', asOf: earlier, rates: [{ applies: 'interest', rate: 4.35, basis: 'AER', variable: true }], source: {}, createdAt: stamp },
        { id: termsId('easy-access', asOf, {}), accountId: 'easy-access', asOf, rates: [{ applies: 'interest', rate: 4.1, basis: 'AER', variable: true, until: addDays(END, 40), label: 'Rate with a 12-month bonus' }], source: {}, createdAt: stamp },
        { id: termsId('student-loan', asOf, {}), accountId: 'student-loan', asOf, rates: [{ applies: 'loan', rate: 7.3, variable: true, label: 'RPI plus up to 3%' }], source: {}, createdAt: stamp },
      ],
      'demo: terms',
    );
  }
  const res = await enrich(store);
  if (!SPARSE) await demoStudioFilingSheet(store);
  if (!SPARSE) await demoStudioVatFiled(store);
  console.log(`demo: ${txs.length} transactions, ${snapshots.length} balances; enrich: ${res.recategorised} categorised, ${res.transfersLinked} transfers linked`);
  // The three oldest coffees as an older version of the app filed them, for re-applying categorisation to change.
  const stale = store.transactions().filter((t) => t.category === 'coffee' && t.categorisedBy === 'builtin').sort((a, b) => a.date.localeCompare(b.date)).slice(0, 3);
  if (stale.length) await store.updateTransactions(stale.map((t) => ({ id: t.id, patch: { category: 'eating-out' } })), 'demo: categories an older version gave');
  // A first import has no research or insights yet: the agents have not run.
  if (!SPARSE) await demoIntelligence(store);

  // A pending import to review: this month's export from the bank, in Monzo's CSV layout, overlapping
  // what is already stored.
  const config = loadConfig({ ...process.env, FINANCE_DATA_DIR: DIR, FINANCE_WORK_DIR: WORK, FINANCE_WATCH: '0' });
  const work = new WorkArea(WORK);
  const prizes = await demoPrizeHistory(work);
  const page = marking.length ? await demoHmrcPage(work, marking) : null;
  // The last marking payslip, uploaded and committed, so the Pay tab has its PDF to show; the next
  // one waits for review.
  const last = marking.at(-1);
  const keptSlip = last ? await demoPayslip(work, marking.slice(0, -1), { month: last.month, gross: last.gross, id: 'd3a3', time: '072500' }) : null;
  const slipPage = marking.length ? await demoPayslip(work, marking, { month: addMonths(marking.at(-1)!.month, 1), gross: 780, id: 'd3a2', time: '073000' }) : null;
  const svc = new ImportService(store, config, work);
  await svc.init();
  if (keptSlip) {
    await svc.refreshDraft(keptSlip);
    await svc.commit(keptSlip);
  }
  await svc.refreshDraft(prizes);
  if (page) await svc.refreshDraft(page);
  if (slipPage) await svc.refreshDraft(slipPage);
  const recent = txs.filter((t) => t.accountId === 'current-account' && t.date >= addDays(END, -12)).sort((a, b) => (a.date < b.date ? -1 : 1));
  const lines = ['Transaction ID,Date,Time,Type,Name,Emoji,Category,Amount,Currency,Local amount,Local currency,Notes and #tags,Address,Receipt,Description,Category split,Money Out,Money In'];
  recent.forEach((t, i) => {
    const d = `${t.date.slice(8, 10)}/${t.date.slice(5, 7)}/${t.date.slice(0, 4)}`;
    lines.push([`tx_demo${i}`, d, t.time ?? '12:00:00', 'Card payment', '', '', '', t.amount.toFixed(2), 'GBP', t.amount.toFixed(2), 'GBP', '', '', '', t.description, '', t.amount < 0 ? t.amount.toFixed(2) : '', t.amount > 0 ? t.amount.toFixed(2) : ''].join(','));
  });
  lines.push(['tx_demo_new1', `${END.slice(8, 10)}/${END.slice(5, 7)}/${END.slice(0, 4)}`, '13:05:00', 'Card payment', 'Dishoom', '', 'Eating out', '-58.40', 'GBP', '-58.40', 'GBP', '', '', '', 'DISHOOM SHOREDITCH', '', '-58.40', ''].join(','));
  await mkdir(WORK, { recursive: true });
  const file = path.join(WORK, 'bank-export.csv');
  await writeFile(file, lines.join('\n'));
  const { record } = await svc.create({ fileName: 'Example-Bank-export-last-2-weeks.csv', bytes: Buffer.from(lines.join('\n')), origin: 'upload', hintAccountId: 'current-account' });
  for (let i = 0; i < 50 && svc.getPending(record!.id)?.status !== 'review'; i++) await new Promise((r) => setTimeout(r, 100));
  await rm(file, { force: true });
  console.log(`demo: pending import ${record?.id} (${svc.getPending(record!.id)?.status})`);
  // The same export again, without the new row: everything on it is already imported.
  const again = await svc.create({ fileName: 'Example-Bank-export-again.csv', bytes: Buffer.from(lines.slice(0, -1).join('\n')), origin: 'upload', hintAccountId: 'current-account' });
  for (let i = 0; i < 50 && svc.getPending(again.record!.id)?.status !== 'review'; i++) await new Promise((r) => setTimeout(r, 100));
  console.log(`demo: nothing new ${[...svc.novelty().keys()].join(', ')}`);
  store.stopWatching();
}

/**
 * Synthetic research, assumptions, insights and context, so every page shows its researched and
 * inferred parts. Everything here is made up and labelled as demo; the figures are illustrative.
 */
async function demoIntelligence(store: Store) {
  const demo = { setBy: 'agent' as const, model: 'demo', promptVersion: 'demo', session: 'demo-data' };
  const src = (title: string) => [{ title: `${title} (demo, synthetic)`, url: 'https://example.com/demo-research', publisher: 'Demo' }];
  const asOf = addDays(END, -28);
  const funds = [
    { id: 'vanguard-ftse-global-all-cap', name: 'Vanguard FTSE Global All Cap Index Fund Acc', isin: 'GB00BD3RZ582', ocf: 0.0023, allocation: { equity: 1 } },
    { id: 'vanguard-lifestrategy-80', name: 'Vanguard LifeStrategy 80% Equity Fund Acc', isin: 'GB00B4PQW151', ocf: 0.002, allocation: { equity: 0.8, bond: 0.2 } },
    { id: 'vanguard-uk-gov-bond', name: 'Vanguard U.K. Government Bond Index Fund Acc', isin: 'IE00B1S74Q32', ocf: 0.0012, allocation: { bond: 1 } },
    { id: 'fidelity-index-world', name: 'Fidelity Index World Fund P Acc', isin: 'GB00BJS8SJ34', ocf: 0.0012, allocation: { equity: 1 } },
  ];
  const cpi = { kind: 'economy.indicator' as const, subject: { topic: 'cpi' }, asOf, sources: src('Inflation target'), confidence: 'high' as const, data: { indicator: 'cpi' as const, basis: 'target' as const, value: 0.02, period: 'long run', publisher: 'Demo central bank' } };
  const eqOutlook = { kind: 'market.outlook' as const, subject: { assetClass: 'equity' as const }, asOf, sources: src('10-year outlook'), confidence: 'medium' as const, data: { assetClass: 'equity' as const, publisher: 'Demo asset manager', horizonYears: 10, currency: 'GBP', expectedReturnNominal: 0.062, range: { low: 0.04, high: 0.085 }, volatility: 0.16 } };
  const bondOutlook = { kind: 'market.outlook' as const, subject: { assetClass: 'bond' as const }, asOf, sources: src('10-year outlook'), confidence: 'medium' as const, data: { assetClass: 'bond' as const, publisher: 'Demo asset manager', horizonYears: 10, currency: 'GBP', expectedReturnNominal: 0.043, range: { low: 0.03, high: 0.055 }, volatility: 0.07 } };
  await applyRecords(store, {
    provenance: demo,
    supersede: false,
    records: [
      ...funds.map((f) => ({ type: 'instrument' as const, record: { id: f.id, name: f.name, isin: f.isin, type: 'fund' as const, aliases: [] } })),
      ...funds.map((f) => ({ type: 'research' as const, record: { kind: 'instrument.facts' as const, subject: { instrumentId: f.id }, asOf, sources: src('Factsheet'), confidence: 'medium' as const, data: { ocf: f.ocf, allocation: f.allocation } } })),
      { type: 'research', record: { kind: 'instrument.performance', subject: { instrumentId: 'vanguard-lifestrategy-80' }, asOf, sources: src('Performance'), confidence: 'medium', data: { currency: 'GBP', periodEnd: asOf, returns: { y1: 0.074, y3: 0.058, y5: 0.061 }, calendarYears: [], volatility: { y5: 0.097 } } } },
      { type: 'research', record: { kind: 'provider.fees', subject: { institutionId: 'example-invest' }, asOf, sources: src('Charges'), confidence: 'medium', data: { tiers: [{ rate: 0.0025 }], capGbpPerYear: 300 } } },
      { type: 'research', record: { kind: 'provider.rates', subject: { institutionId: 'example-savings' }, asOf, sources: src('Savings rates'), confidence: 'medium', data: { products: [{ name: 'Easy Access', accountType: 'savings', aer: 0.041, variable: true }] } } },
      { type: 'research', record: cpi },
      { type: 'research', record: eqOutlook },
      { type: 'research', record: bondOutlook },
      { type: 'assumption', record: { key: 'inflation', scope: { kind: 'global' }, value: 0.022, range: { low: 0.015, high: 0.035 }, asOf, source: 'Demo research', evidence: [], basedOn: [researchIdOf(cpi)], rationale: 'The 2% target with a small premium for recent overshoots (demo).', status: 'active' } },
      { type: 'assumption', record: { key: 'return.expected', scope: { kind: 'assetClass', assetClass: 'equity' }, value: 0.062, range: { low: 0.04, high: 0.085 }, asOf, source: 'Demo research', evidence: [], basedOn: [researchIdOf(eqOutlook)], rationale: 'Published 10-year outlooks for global shares in GBP (demo).', status: 'active' } },
      { type: 'assumption', record: { key: 'return.expected', scope: { kind: 'assetClass', assetClass: 'bond' }, value: 0.043, range: { low: 0.03, high: 0.055 }, asOf, source: 'Demo research', evidence: [], basedOn: [researchIdOf(bondOutlook)], rationale: 'Current gilt yields plus a small term premium (demo).', status: 'active' } },
    ],
  });
  await setOwnerAssumption(store, { key: 'withdrawal.rate', scope: { kind: 'global' }, value: 0.0325, range: { low: 0.025, high: 0.04 }, rationale: 'I would rather plan cautiously (demo).' });
  const ctx = await applyRecords(store, {
    provenance: { setBy: 'owner' },
    supersede: false,
    records: [
      { type: 'context', record: { kind: 'plan', statement: 'You plan to buy a home in 2028 for about £450,000, using your Lifetime ISA for the deposit.', detail: { event: 'buy-home', amount: 450_000, date: '2028-06-30', accountIds: ['lifetime-isa', 'easy-access'] }, status: 'active', origin: { kind: 'form' } } },
      { type: 'context', record: { kind: 'goal', statement: 'You want an emergency fund of six months’ spending.', detail: {}, status: 'active', origin: { kind: 'form' } } },
    ],
  });
  // Insights citing real demo records.
  const all = store.transactions();
  const month = addMonths(END, -1).slice(0, 7);
  const takeaways = all.filter((t) => t.category === 'takeaway' && t.date.startsWith(month));
  const netflix = all.filter((t) => t.description === 'NETFLIX.COM').slice(-3);
  const planId = ctx.written.find((w) => w.type === 'context')!.id;
  const lsFacts = store.research.find((r) => r.kind === 'instrument.facts' && r.subject.instrumentId === 'vanguard-lifestrategy-80')!;
  await applyRecords(store, {
    provenance: demo,
    supersede: false,
    records: [
      {
        type: 'insight',
        record: {
          kind: 'month-review',
          pages: ['overview'],
          subject: { month },
          title: 'A steady month: about a third saved, takeaways creeping up (demo)',
          body: 'The month\nSpending was close to your recent average and you saved about a third of your income (synthetic demo insight).\n\nWorth\nThe ISA and pensions grew with markets; the estate rose by a little over 1%.',
          keyPoints: [
            { text: 'You saved about a third of your income, close to your usual (synthetic demo insight).', evidence: [{ type: 'computed', metric: 'focus.net.amount', label: 'left over' }] },
            ...(takeaways.length ? [{ text: `${takeaways.length} takeaways, more than in a typical month (demo).`, evidence: [{ type: 'transactions' as const, ids: takeaways.map((t) => t.id).slice(0, 20), label: 'takeaways' }] }] : []),
          ],
          sections: [
            { id: 'month', heading: 'Why the month looked like this', body: 'Pay came in on the usual day; rent and bills went out as every month, and the rest of spending was close to typical (demo).' },
            { id: 'typical', heading: 'What moved', body: '- Takeaways: above their usual range, mostly on Fridays.\n- Groceries: a little under their median (demo).' },
            { id: 'worth', heading: 'Worth', body: 'Up a little over 1%: the usual payment into the ISA, and the rest the market (demo).' },
            { id: 'coming', heading: 'Coming up', body: 'The council tax instalment and the annual car insurance are due next month (demo).' },
          ],
          actionKeys: ['cat-takeaway-fridays', 'tax-isa-headroom'],
          watch: ['Whether takeaways come back under their usual range (demo)'],
          followUp: [{ watch: 'Whether the car insurance renewal comes in under last year’s (demo)', outcome: 'happened', note: 'It was a little cheaper (demo).' }],
          evidence: [{ type: 'computed', metric: 'focus.net.amount', label: 'saved this month' }],
          confidence: 'medium',
        },
      },
      ...(takeaways.length ? [{ type: 'insight' as const, record: { kind: 'habit' as const, pages: ['spending' as const], subject: { category: 'takeaway', month }, title: 'Takeaways are creeping up (demo)', body: `${takeaways.length} takeaways last month, mostly on Fridays. At this pace that is several hundred pounds a year (synthetic demo insight).`, evidence: [{ type: 'transactions' as const, ids: takeaways.map((t) => t.id).slice(0, 20), label: `${takeaways.length} takeaways` }], confidence: 'medium' as const } }] : []),
      ...(netflix.length ? [{ type: 'insight' as const, record: { kind: 'subscription' as const, pages: ['spending' as const, 'overview' as const], subject: {}, title: 'Netflix went up this year (demo)', body: 'Your plan rose from £10.99 to £12.99 a month. Worth checking you still use it enough (synthetic demo insight).', evidence: [{ type: 'transactions' as const, ids: netflix.map((t) => t.id), label: 'recent payments' }], confidence: 'high' as const } }] : []),
      { type: 'insight', record: { kind: 'allowance', pages: ['tax'], subject: { taxYear: '2026/27' }, title: 'Room left in your ISA this year (demo)', body: 'Much of this year’s ISA allowance is still unused. Your regular payments will use about three quarters of it by April (synthetic demo insight).', evidence: [{ type: 'account', id: 'stocks-isa', label: 'Example Invest ISA' }], confidence: 'medium' } },
      { type: 'insight', record: { kind: 'fund', pages: ['investments'], subject: { instrumentId: 'vanguard-lifestrategy-80' }, title: 'A low-cost multi-asset fund (demo)', body: 'LifeStrategy 80’s charge is well below the typical UK multi-asset fund; its 20% in bonds makes it less volatile than your all-share funds (synthetic demo insight).', evidence: [{ type: 'research', id: lsFacts.id, label: 'fund research' }], confidence: 'medium' } },
      { type: 'insight', record: { kind: 'projection', pages: ['projections'], subject: {}, title: 'The 2028 deposit looks on track (demo)', body: 'At the recent pace, the LISA and savings together reach a 30% deposit on a £450,000 home by mid-2028, with the bonus included (synthetic demo insight).', evidence: [{ type: 'context', id: planId, label: 'your plan' }, { type: 'account', id: 'lifetime-isa', label: 'LISA' }], confidence: 'low' } },
    ],
  });
  // What the review asked of you: two open actions (actions.json).
  await applyReviewActions(
    store,
    month,
    {
      actions: [
        { key: 'cat-takeaway-fridays', what: 'Set a takeaway budget you would be happy with', why: 'Takeaways were above their usual range last month, mostly on Fridays (demo).', kind: 'money', where: 'budgets' },
        { key: 'tax-isa-headroom', what: 'Decide what to do with this year’s ISA room', why: 'Much of the allowance is unused, and the tax year ends on 5 April (demo).', kind: 'tax', where: 'tax', by: `${taxYearOf(END).startYear + 1}-04-05` },
      ],
      drops: [],
    },
    demo,
  );
  const stampNote = nowISO();
  await store.upsertRecords('notes', [{ id: 'note_00000000000000d1', text: 'We are buying a flat in 2028 and I want six months of spending as an emergency fund (demo).', status: 'applied', proposals: [], createdAt: stampNote, updatedAt: stampNote }], 'demo: note');

  // A capture list: one item ticked off by the data, one partly there, and documents to tick by hand.
  const lastYear = taxYearOf(addMonths(END, -12)).label;
  await applyRecords(store, {
    provenance: demo,
    supersede: false,
    records: [
      { type: 'capture', record: { id: 'p60', title: 'Pay from Acme Analytics', priority: 'high', note: 'Settles your tax band (demo).', asks: [{ id: 'p60', what: `P60 for ${lastYear}`, how: 'Payroll portal PDF, or a photo.', why: 'Gross pay and tax for your return.', check: { type: 'figures', kinds: ['gross_pay'], taxYear: lastYear } }, { id: 'payslip', what: 'Your latest payslip', how: 'Payroll portal PDF.' }] } },
      { type: 'capture', record: { id: 'current-account', title: 'Example Bank current account', accountId: 'current-account', priority: 'high', asks: [{ id: 'statements', what: 'Transactions from three years ago to now', how: 'Your bank’s app → the account → Export transactions → CSV.', why: 'Spending history (demo).', check: { type: 'coverage', from: addMonths(START, -12) } }] } },
      { type: 'capture', record: { id: 'stocks-isa', title: 'Example Invest Stocks & Shares ISA', accountId: 'stocks-isa', priority: 'normal', asks: [{ id: 'value', what: 'Screenshot of the value and holdings this month', check: { type: 'valuation', since: startOfMonth(END), holdings: true } }] } },
      { type: 'capture', record: { id: 'student-loan', title: 'Student loan statement', priority: 'low', asks: [{ id: 'balance', what: 'Screenshot of the balance and repayments', how: 'gov.uk → sign in to manage your student loan.' }] } },
    ],
  });

  // Goals: the flat in 2028 from the LISA and savings, and six months of spending set aside.
  const goalStamp = nowISO();
  await store.setGoals(
    [
      { id: 'flat-deposit', name: 'Flat deposit', kind: 'home-deposit', targetAmount: 135_000, propertyPrice: 450_000, targetDate: '2028-06-30', accountIds: ['lifetime-isa', 'easy-access'], createdAt: goalStamp, updatedAt: goalStamp },
      { id: 'emergency-fund', name: 'Emergency fund', kind: 'emergency-fund', months: 6, accountIds: ['premium-bonds'], createdAt: goalStamp, updatedAt: goalStamp },
    ],
    'demo: goals',
  );

  // Budgets: all spending, a group and two categories (Spending → Budgets).
  const budgetStamp = nowISO();
  await store.setBudgets(
    [
      { monthly: 4_300, createdAt: budgetStamp, updatedAt: budgetStamp },
      { category: 'food', monthly: 650, createdAt: budgetStamp, updatedAt: budgetStamp },
      { category: 'takeaway', monthly: 90, notes: 'Fridays add up (demo).', createdAt: budgetStamp, updatedAt: budgetStamp },
      { category: 'shopping', monthly: 700, createdAt: budgetStamp, updatedAt: budgetStamp },
    ],
    'demo: budgets',
  );

  // Set aside (FORMULAS §21): the marking job's pay and the studio's dividend are kept for the flat,
  // and pay the Lifetime ISA saving up to what they brought in. `--no-earmarks` leaves it out.
  if (!args.has('--no-earmarks')) {
    const text = (value: string) => ({ field: 'description' as const, op: 'contains' as const, value, caseSensitive: false });
    // One saving decided as money put back (the boiler loan, repaid), so the page shows a decision.
    const saving = store.transactions('current-account').filter((t) => t.description === 'EXAMPLE SAVINGS TRANSFER' && t.date >= START)[2];
    const decisions = saving
      ? { [saving.id]: { pot: 'flat-money', parts: [{ effect: 'to-pot' as const, amount: 300 }], reason: 'Paid back what I borrowed for the boiler (demo)', seen: { accountId: saving.accountId, date: saving.date, amount: saving.amount }, decidedAt: nowISO() } }
      : {};
    await store.setEarmarks(
      {
        everyday: ['current-account', 'rewards-card'],
        setAside: ['easy-access'],
        pots: [
          {
            id: 'flat-money',
            name: 'Flat money',
            purpose: 'Side income kept for the flat (demo)',
            start: START,
            // Some set aside at the start: the first month's saving is more than it held, to check.
            opening: SPARSE ? 0 : 150,
            rules: [
              { id: 'marking', name: 'Marking pay', effect: 'source', text: text('EXAMPLE MARKING LTD'), direction: 'in' },
              { id: 'dividend', name: 'Studio dividend', effect: 'source', category: 'dividends' },
              { id: 'lisa', name: 'Lifetime ISA saving', effect: 'use', text: text('EXAMPLE APP LISA SAVING'), direction: 'out', limitTo: ['marking', 'dividend'] },
            ],
            checks: [],
          },
        ],
        decisions,
        updatedAt: nowISO(),
      },
      'demo: set aside',
    );
  }
}

await main();

/**
 * A savings app's prize history, as a screenshot already read: understood, with nothing to record
 * (docs/INGESTION.md, "Nothing new"). Made up, and written straight into the work area so the demo
 * never calls Claude. Returns the import's id.
 */
/**
 * HMRC's page of the marking job's pay, saved from gov.uk and waiting for review: read on this machine
 * from its text, as an upload would be, so no Claude runs. HMRC has the missed month too: the payroll
 * reported it, though the pay never reached the bank.
 */
async function demoHmrcPage(work: WorkArea, marking: { month: string; gross: number }[]): Promise<string> {
  const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const long = (d: string) => `${Number(d.slice(8, 10))} ${names[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
  const money = (n: number) => n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const rows = marking.map((x) => ({ payDate: `${addMonths(x.month, 1).slice(0, 7)}-25`, gross: x.gross, tax: roundMoney(x.gross * 0.2) }));
  const lines = [
    'HM Revenue & Customs JO BLOGGS',
    'Income received to date',
    'Taxable income from EXAMPLE MARKING',
    'LIMITED',
    `Income Tax and National Insurance paid to ${long(rows.at(-1)!.payDate)}`,
    'EXAMPLE MARKING LIMITED has sent us this information.',
    'Date Taxable income (£) Income Tax paid (£) National Insurance paid (£)',
    ...rows.map((r) => `${long(r.payDate)} ${money(r.gross)} ${money(r.tax)} 0.00`),
    `Total ${money(rows.reduce((s, r) => s + r.gross, 0))} ${money(roundMoney(rows.reduce((s, r) => s + r.tax, 0)))} 0.00`,
    `We estimate your annual taxable income from them will be £${money(rows.reduce((s, r) => s + r.gross, 0))}`,
    'HM Revenue & Customs',
  ];
  const text = lines.join('\n');
  const reading = readGovUkPage({ raw: text, layout: text });
  if (!reading) throw new Error('demo: the gov.uk reader did not read the demo page');
  const bytes = textPdf(lines);
  const sha = sha256(bytes);
  const stamp = nowISO();
  const record: ImportRecord = {
    id: `imp_${END.replace(/-/g, '')}_071500_d3a1`,
    status: 'review',
    createdAt: stamp,
    updatedAt: stamp,
    origin: 'upload',
    document: { id: documentId(sha), sha256: sha, fileName: 'Check your Income Tax - GOV.UK.pdf', mediaType: 'application/pdf', size: bytes.length },
    extraction: { engine: 'govuk', engineVersion: GOVUK_ENGINE_VERSION, detail: 'gov.uk page, read on this machine', warnings: [], raw: reading },
  };
  await work.init();
  await work.saveFile(record.document, bytes);
  await work.saveRecord(record);
  return record.id;
}

/**
 * A marking payslip for `month`, saved as a PDF and waiting for review: read on this machine from its
 * text, in full (ingest/payslips.ts), as an upload of it would be. `before` are the months paid
 * earlier, for its year to date.
 */
async function demoPayslip(work: WorkArea, before: { month: string; gross: number }[], slip: { month: string; gross: number; id: string; time: string }): Promise<string> {
  const { month, gross } = slip;
  const payDate = `${addMonths(month, 1).slice(0, 7)}-25`;
  const [mon, year] = [formatMonth(month).split(' ')[0]!, month.slice(0, 4)];
  const paid = before.filter((x) => taxYearOf(`${addMonths(x.month, 1).slice(0, 7)}-25`).label === taxYearOf(payDate).label).reduce((x, y) => x + y.gross, 0);
  const money = (n: number) => n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const tax = roundMoney(gross * 0.2);
  const lines = [
    'EMPLOYER',
    'EXAMPLE MARKING LTD',
    'EMPLOYEE',
    'J Bloggs',
    'DATE',
    `25-${formatMonth(addMonths(month, 1)).split(' ')[0]}-${payDate.slice(0, 4)}`,
    'DEPARTMENT (IF APPLICABLE) N.I. NUMBER AND TABLE',
    'Exams QQ 12 34 56 C - A',
    'TAX CODE',
    'BR',
    'PAY METHOD',
    'Bank Transfer',
    'PERIOD',
    `${mon}-${year}`,
    'YEAR TO DATE RATE HOURS PAYMENTS DEDUCTIONS',
    `Total Pay ${money(paid + gross)}`,
    `Taxable Pay ${money(paid + gross)}`,
    `Tax ${money((paid + gross) * 0.2)}`,
    'Tax Credit 0.00',
    'N.I. Employee 0.00',
    'N.I. Employer 0.00',
    `N.I. Pay ${money(paid + gross)}`,
    'SSP 0.00',
    'SMP 0.00',
    'Pension Employee 0.00',
    'Pension Employer 0.00',
    `Marking fees 25.00 ${money(gross / 25)} ${money(gross)} Income Tax ${money(tax)}`,
    'National Insurance 0.00',
    'TOTAL',
    'HOURS',
    'EMPLOYERS',
    'N.I. 0.00',
    'TAXABLE PAY',
    money(gross),
    'NON-TAXABLE PAY',
    '0.00',
    'TOTAL PAY',
    money(gross),
    'DEDUCTIONS',
    money(tax),
    'NET',
    `PAY ${money(gross - tax)}`,
  ];
  const text = lines.join('\n');
  const reading = readUkPayslip(text);
  if (!reading) throw new Error('demo: the payslip reader did not read the demo payslip');
  const bytes = textPdf(lines);
  const sha = sha256(bytes);
  const stamp = nowISO();
  const record: ImportRecord = {
    id: `imp_${END.replace(/-/g, '')}_${slip.time}_${slip.id}`,
    status: 'review',
    createdAt: stamp,
    updatedAt: stamp,
    origin: 'upload',
    document: { id: documentId(sha), sha256: sha, fileName: `EXAMPLE MARKING LTD - Payslip ${mon}-${year}.pdf`, mediaType: 'application/pdf', size: bytes.length },
    extraction: { engine: 'payslip', engineVersion: PAYSLIP_ENGINE_VERSION, detail: 'payslip, read on this machine', warnings: [], raw: reading },
  };
  await work.init();
  await work.saveFile(record.document, bytes);
  await work.saveRecord(record);
  return record.id;
}

async function demoPrizeHistory(work: WorkArea): Promise<string> {
  const rows: [string, [string, string][]][] = [
    ['September 2026', [['117BQ204518', '£50.00'], ['117BQ204972', '£25.00'], ['121CR551433', '£25.00']]],
    ['August 2026', [['121CR553107', '£25.00'], ['117BQ206120', '£25.00']]],
    ['July 2026', [['117BQ205331', '£100.00'], ['121CR550824', '£25.00']]],
  ];
  let y = 150;
  let body = '<text x="36" y="90" font-size="30" font-weight="700">Prize history</text><text x="36" y="124" font-size="20" fill="#666">Holder’s number ••••3704 (demo)</text>';
  for (const [month, list] of rows) {
    y += 50;
    body += `<text x="36" y="${y}" font-size="20" font-weight="700" fill="#666">${month}</text>`;
    for (const [bond, amount] of list) {
      y += 52;
      body += `<rect x="24" y="${y - 34}" width="702" height="48" rx="10" fill="#fff"/><text x="44" y="${y - 3}" font-size="22" font-weight="600">${bond}</text><text x="706" y="${y - 3}" font-size="22" font-weight="600" text-anchor="end">${amount}</text>`;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="750" height="1334"><rect width="750" height="1334" fill="#f4f5f7"/><g font-family="DejaVu Sans, sans-serif" fill="#15171c">${body}</g></svg>`;
  const bytes = await sharp(Buffer.from(svg)).png().toBuffer();
  const sha = sha256(bytes);
  const stamp = nowISO();
  const record: ImportRecord = {
    id: `imp_${END.replace(/-/g, '')}_070000_d3a0`,
    status: 'review',
    createdAt: stamp,
    updatedAt: stamp,
    origin: 'upload',
    document: { id: documentId(sha), sha256: sha, fileName: 'IMG_0587.PNG', mediaType: 'image/png', size: bytes.length, capturedOn: END, capturedOnSource: 'exif', capturedAt: stamp, image: { width: 750, height: 1334 } },
    extraction: {
      engine: 'claude-cli',
      engineVersion: 'extract-9',
      model: 'claude-opus-5-5',
      warnings: [],
      raw: ExtractionSchema.parse({
        documentType: 'other',
        accounts: [{ accountType: 'premium_bonds', last4: '3704' }],
        notes: ['The list continues below the screen.'],
        nothingToRecord: 'A prize history: prizes won, by bond number and month. The account’s movements are on its Transactions tab.',
        confidence: 'high',
      }),
      verification: { method: 'second-reading', firstModel: 'claude-sonnet-5-5', secondModel: 'claude-opus-5-5', reasons: ['Nothing on the document confirms: Nothing to record'], disagreements: [], kept: 'second' },
    },
  };
  await work.init();
  await work.saveFile(record.document, bytes);
  await work.saveRecord(record);
  return record.id;
}

