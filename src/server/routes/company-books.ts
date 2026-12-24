// A company's own records (companies.json, `books`): its dates, registrations and filings, and the
// deadlines worked out from them (shared/company-books.ts, FORMULAS.md §22). These are the company's
// routes, apart from every personal one: no personal route carries a company's books or deadlines
// (DECISIONS 2026-11-26), and tests/company-scope.test.ts lists these as answering for the company.
//
// Its general ledger too (analytics/ledger.ts, FORMULAS.md §22): its postings and checks, the rows to
// code with the links between its rows and yours, its journals and its book rules; and its accounts for
// each accounting period (analytics/period-accounts.ts); its VAT returns (analytics/vat-return.ts),
// Corporation Tax computations (analytics/corporation-tax.ts) and its accounts as it files them at
// Companies House (analytics/accounts-filing.ts). One write here reaches a figure of yours: the book
// value of your shares at a period's end, recorded only when you choose to (`accounts/book-value`).
//
// Only the owner changes the books: no agent token may use the routes that change them (tokens.ts
// lists none of them); an agent proposes instead (`set_company_books`, `add_filing`, `set_books`,
// `link_company`, `add_journal`, `remove_journal`, `add_rule` with `books`).

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { CompanyBooksListItem, CompanyAskListResponse, CompanyBooksResponse, CompanyDividendsResponse } from '../../shared/api';
import { accountingPeriodsOf, addedBooksProblems, booksProblems, keptWithBooks, lockAfterFiling, companyDeadlineAlerts, companyDeadlines, ctPeriodsOf, dividendProblems, FILING_KIND_LABELS, priorPeriodProblem, VAT_FLAT_RATE_SECTORS, VAT_SCHEME_LABELS, vatPeriodsOf, vatSchemeOn, withinChargeAssumed, withinChargeFrom, withVatSchemesKept } from '../../shared/company-books';
import { formatDate, today } from '../../shared/dates';
import { AccountsNotesSchema, BalanceSnapshotSchema, BooksCodingSchema, BooksEmployeesSchema, CompanyBooksSchema, CompanyBooksSetupSchema, CompanyDividendInputSchema, CompanyDividendSchema, CompanyFilingInputSchema, CompanyFilingSchema, CompanySchema, ISODateSchema, JournalInputSchema, MICRO_ENTITY_LINES, RuleSchema, SalaryDividendInputSchema, SlugSchema, TimestampSchema, VatCorrectionSchema, VatDisclosureSchema, VatSchemeChangeSchema, VAT_SCHEMES, type AccountsNotes, type Company, type CompanyDividend, type CompanyDividendInput, type CompanyFiling, type Journal, type Rule, type Transaction } from '../../shared/schema';
import { codingPlace, isLinked } from '../../shared/ledger';
import { availableForDividends, boardMinutes, dividendVouchers, dividendViews, documentHtml, documentText, salaryDividendModel, taxByDay } from '../analytics/director-pack';
import { autoLinkPatches, bookRulePatches, codingView, companyBookRules, companyLedger, ledgerView } from '../analytics/ledger';
import { periodAccounts } from '../analytics/period-accounts';
import { companyVat, filedVatChanges, filedVatChangeText, flatRateJoinWarnings, vatReturnCsv } from '../analytics/vat-return';
import { companyCorporationTax, ctComputationCsv } from '../analytics/corporation-tax';
import { accountsIxbrl, companyFiling, filingCsv, filingJson, ixbrlReadiness } from '../analytics/accounts-filing';
import { formatMoney } from '../../shared/money';
import { defaultAccountingReferenceDate, ruleOn } from '../../shared/uk';
import { companyView } from '../analytics/companies';
import { agentTokenOf, csvCell, queryDate, readJson, type AppContext } from '../context';
import { nowAfter, nowISO, randomHex } from '../fsutil';
import { balanceId, filingId, ruleId } from '../ids';
import { StoreError } from '../store';

const CodingBody = z.object({
  /** null: leave it uncoded, and book rules leave it so (with `reset`, take that away too, so rules may code it). */
  books: BooksCodingSchema.omit({ setBy: true, ruleId: true, uncoded: true }).nullable(),
  reset: z.boolean().optional(),
});
const LinkBody = z.object({
  /** The rows of yours it is the other side of; [] says it is linked to none; null takes the link away. */
  rows: z.array(z.string().regex(/^tx_[0-9a-f]{16}$/)).max(30).nullable(),
  /** A fee you confirm, larger than a link allows by itself: what was sent less what arrived, to the penny. */
  fee: z.number().positive().optional(),
});
const JournalBody = z.object({ journal: JournalInputSchema, /** An edit: the journal's `updatedAt` it was made against. */ was: TimestampSchema.optional() });
const BookRuleBody = RuleSchema.omit({ id: true, createdAt: true, updatedAt: true });

/** The errors a VAT return corrected (method 1) and its own errors reported separately (method 2): each null takes it away. */
const VatCorrectionsBody = z.object({ corrections: z.array(VatCorrectionSchema).max(40).nullable().optional(), disclosed: VatDisclosureSchema.nullable().optional() });

/** What you confirm for one period's accounts: its average number employed, and its notes (each null: take it away). */
const AccountsNotesBody = z.object({
  periodEnd: ISODateSchema,
  employees: BooksEmployeesSchema.shape.average.nullable().optional(),
  notes: AccountsNotesSchema.omit({ periodEnd: true }).nullable().optional(),
});
/** The accounts recorded as filed: the lines you saw, the day and reference, the approval as filed. */
const AccountsFiledBody = z.object({
  periodEnd: ISODateSchema,
  filedOn: ISODateSchema,
  reference: z.string().trim().min(1).max(60).optional(),
  approvedOn: ISODateSchema,
  approvedBy: z.string().trim().min(1).max(120),
  registeredOffice: z.string().trim().min(1).max(200),
  lines: z.object(Object.fromEntries(MICRO_ENTITY_LINES.map((l) => [l, z.number().int()])) as Record<(typeof MICRO_ENTITY_LINES)[number], z.ZodNumber>),
});

/** The approval the accounts to be filed will state, before they are (each null: take it away; absent: as it is). */
const ApprovalBody = z.object({
  approvalDate: ISODateSchema.nullable().optional(),
  signingDirector: AccountsNotesSchema.shape.signingDirector.unwrap().nullable().optional(),
  registeredOffice: AccountsNotesSchema.shape.registeredOffice.unwrap().nullable().optional(),
  principalActivities: AccountsNotesSchema.shape.principalActivities.unwrap().nullable().optional(),
});
const APPROVAL_FIELDS = ['approvalDate', 'signingDirector', 'registeredOffice', 'principalActivities'] as const satisfies readonly (keyof AccountsNotes)[];
/** The VAT returns filed that the owner says may be moved, by their last days (`true`: every one it would): only then is a change that moves them written. */
const ConfirmFiled = z.union([z.literal(true), z.array(ISODateSchema).max(500)]).optional();
/** The schemes a company accounts for VAT by: the one from registration, and each change since (all of them: it replaces the history). */
const VatSchemeBody = z.object({ scheme: z.enum(VAT_SCHEMES), schemeHistory: z.array(VatSchemeChangeSchema).max(20), /** The books' `updatedAt` it was made against. */ was: TimestampSchema.optional(), confirmFiledPeriods: ConfirmFiled });
const PriorPeriodBody = z.object({ journal: JournalInputSchema.required({ priorPeriodAdjustment: true }) });

const SetupBody = z.object({ books: CompanyBooksSetupSchema, was: TimestampSchema.nullable().optional(), /** The company the page was showing: refused when it is not this one. */ company: SlugSchema.optional(), confirmFiledPeriods: ConfirmFiled });

export function companyBookRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  const { store } = ctx;
  const ownerOnly = (c: Context) => {
    if (agentTokenOf(c)) throw new StoreError('Only the owner changes a company’s books: propose it instead.', 403);
  };
  const companyOr404 = (id: string): Company => {
    const company = store.company(id);
    if (!company) throw new StoreError('No such company', 404);
    return company;
  };
  const booksOr404 = (company: Company) => {
    if (!company.books) throw new StoreError(`${company.name}’s books are not kept here.`, 404);
    return company.books;
  };

  /** The companies whose books are kept here, with what needs you. */
  app.get('/company-books', (c) => {
    const now = today();
    const list: CompanyBooksListItem[] = store.companies.flatMap((co) => {
      if (!co.books) return [];
      const deadlines = companyDeadlines(co, now);
      const next = deadlines.find((d) => d.status !== 'done');
      return [{ id: co.id, name: co.name, overdue: deadlines.filter((d) => d.status === 'overdue').length, dueSoon: deadlines.filter((d) => d.status === 'due-soon').length, ...(next ? { next } : {}) }];
    });
    return c.json(list);
  });

  /** Company deadlines due within 60 days or overdue, across companies, as the Overview shows them beside its own alerts. */
  app.get('/company-alerts', (c) => {
    const now = today();
    return c.json({ alerts: store.companies.flatMap((co) => (co.books ? companyDeadlineAlerts(co, companyDeadlines(co, now)) : [])) });
  });

  /** A company's books, periods and deadlines. */
  app.get('/companies/:id/books', (c) => {
    const company = companyOr404(c.req.param('id'));
    const now = today();
    const books = company.books ?? null;
    const loan = company.directorLoanAccountId ? companyView(store, company, ctx.analytics.engine).directorLoan : undefined;
    const body: CompanyBooksResponse = {
      company: { id: company.id, name: company.name, ...(company.number ? { number: company.number } : {}) },
      books,
      accountingReferenceDate: books ? { value: books.accountingReferenceDate ?? defaultAccountingReferenceDate(books.incorporatedOn), isDefault: !books.accountingReferenceDate } : null,
      periods: books ? { accounts: accountingPeriodsOf(books, now), ct: ctPeriodsOf(books, now), vat: vatPeriodsOf(books, now).map(({ filing: _f, ...p }) => p) } : { accounts: [], ct: [], vat: [] },
      deadlines: companyDeadlines(company, now),
      problems: books ? booksProblems(books) : [],
      withinCharge: books ? { from: withinChargeFrom(books) ?? null, assumed: withinChargeAssumed(books) } : null,
      ...(loan ? { directorLoan: loan } : {}),
    };
    return c.json(body);
  });

  /** Refuses a change that would move VAT returns filed, naming them, unless each is confirmed: they never drift unsaid. */
  const keepFiledVat = (before: Company, after: Company, confirmed: z.infer<typeof ConfirmFiled>) => {
    if (confirmed === true) return;
    const moved = filedVatChanges(store, before, after, today()).filter((x) => !confirmed?.includes(x.periodEnd));
    if (moved.length) throw new StoreError(`${filedVatChangeText(before.name, moved)} Confirm it only to put right a scheme recorded wrongly.`, 422, { code: 'filed-vat-periods', filedPeriods: moved });
  };

  /**
   * Keep a company's books here, or change them: its filings stay. What you set is yours: a proposal
   * never replaces it. Built on the company as it is when written (`Store.updateCompany`), so a filing
   * recorded meanwhile is kept; `was` (and `company`, the page's) must match it, or it is refused.
   */
  app.put('/companies/:id/books', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const { books, was, company: from, confirmFiledPeriods } = await readJson(c, SetupBody);
    if (from !== undefined && from !== id) throw new StoreError('These books are another company’s: reload the page and make your change again.', 409);
    const name = companyOr404(id).name;
    let updatedAt = '';
    await store.updateCompany(
      id,
      (company) => {
        if (!company) throw new StoreError('No such company', 404);
        if (was !== undefined && was !== (company.books?.updatedAt ?? null)) throw new StoreError(`${company.name}’s books changed since you opened them (an applied proposal, or another tab): reload and make your change again.`, 409);
        // A form that does not know of the VAT schemes changes none of them.
        const next = CompanyBooksSchema.parse({ ...withVatSchemesKept(books, company.books), ...keptWithBooks(company.books), setBy: 'owner', updatedAt: nowAfter(company.books?.updatedAt) });
        // Only problems this change adds: one a hand edit left can be put right a step at a time.
        const added = addedBooksProblems(company.books, next);
        if (added.length) throw new StoreError(added.join(' '), 422);
        updatedAt = next.updatedAt;
        const changed = CompanySchema.parse({ ...company, books: next, updatedAt: nowISO() });
        keepFiledVat(company, changed, confirmFiledPeriods);
        return changed;
      },
      `company: ${name} books`,
    );
    return c.json({ ok: true, updatedAt });
  });

  /** Write a filing to a company's books: one per kind and period's end; accounts lock the books through their period's end. */
  const recordFiling = async (id: string, filing: CompanyFiling) => {
    const name = companyOr404(id).name;
    await store.updateCompany(
      id,
      (company) => {
        if (!company) throw new StoreError('No such company', 404);
        const books = booksOr404(company);
        if (books.filings.some((f) => f.kind === filing.kind && f.periodEnd === filing.periodEnd)) throw new StoreError(`${FILING_KIND_LABELS[filing.kind]} for the period to ${formatDate(filing.periodEnd)} is recorded already: remove it first to record it again.`, 409);
        // Accounts recorded as filed lock the books through their period's end.
        const next = { ...books, filings: [...books.filings, filing], ...lockAfterFiling(books, filing) };
        const added = addedBooksProblems(books, next);
        if (added.length) throw new StoreError(added.join(' '), 422);
        return CompanySchema.parse({ ...company, books: next, updatedAt: nowISO() });
      },
      `company: ${name} ${FILING_KIND_LABELS[filing.kind].toLowerCase()} to ${filing.periodEnd}`,
    );
  };

  /** Record a filing (or a payment of Corporation Tax): one per kind and period's end. */
  app.post('/companies/:id/filings', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const input = await readJson(c, CompanyFilingInputSchema);
    if (input.filedOn > today()) throw new StoreError(`${formatDate(input.filedOn)} is in the future.`, 422);
    if (input.kind === 'vat' && input.disclosed && input.disclosed.on > today()) throw new StoreError(`${formatDate(input.disclosed.on)} is in the future.`, 422);
    const filing = CompanyFilingSchema.parse({ ...input, id: filingId(id, input.kind, input.periodEnd), addedBy: 'owner' });
    await recordFiling(id, filing);
    return c.json(filing, 201);
  });

  /** Take a filing away (one recorded by mistake): the deadline it did is open again. */
  app.delete('/companies/:id/filings/:filingId', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const fid = c.req.param('filingId');
    const name = companyOr404(id).name;
    await store.updateCompany(
      id,
      (company) => {
        if (!company) throw new StoreError('No such company', 404);
        const books = booksOr404(company);
        if (!books.filings.some((f) => f.id === fid)) throw new StoreError('No such filing', 404);
        return CompanySchema.parse({ ...company, books: { ...books, filings: books.filings.filter((f) => f.id !== fid) }, updatedAt: nowISO() });
      },
      `company: ${name} filing ${fid} removed`,
    );
    return c.json({ ok: true });
  });

  /**
   * Say which errors on earlier returns a VAT return corrected (VAT Notice 700/45 method 1: its boxes 1
   * and 4 include them), or that its own errors were reported to HMRC separately (method 2). The figures
   * filed stay as they are: this records what was done about them.
   */
  app.put('/companies/:id/filings/:filingId/vat-corrections', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const fid = c.req.param('filingId');
    const body = await readJson(c, VatCorrectionsBody);
    if (body.disclosed && body.disclosed.on > today()) throw new StoreError(`${formatDate(body.disclosed.on)} is in the future.`, 422);
    const name = companyOr404(id).name;
    let saved: unknown;
    await store.updateCompany(
      id,
      (company) => {
        if (!company) throw new StoreError('No such company', 404);
        const books = booksOr404(company);
        const was = books.filings.find((f) => f.id === fid);
        if (!was) throw new StoreError('No such filing', 404);
        if (was.kind !== 'vat') throw new StoreError('Only a VAT return records corrections of VAT errors.', 422);
        const { corrections: _c, disclosed: _d, ...rest } = was;
        const corrections = body.corrections === undefined ? was.corrections : (body.corrections ?? undefined);
        const disclosed = body.disclosed === undefined ? was.disclosed : (body.disclosed ?? undefined);
        const filing = CompanyFilingSchema.parse({ ...rest, ...(corrections?.length ? { corrections } : {}), ...(disclosed ? { disclosed } : {}) });
        const next = { ...books, filings: books.filings.map((f) => (f.id === fid ? filing : f)) };
        const added = addedBooksProblems(books, next);
        if (added.length) throw new StoreError(added.join(' '), 422);
        saved = filing;
        return CompanySchema.parse({ ...company, books: next, updatedAt: nowISO() });
      },
      `company: ${name} VAT corrections on ${fid}`,
    );
    return c.json(saved);
  });

  // ─── The general ledger (FORMULAS.md §22, "The general ledger") ──────────────────────────────────

  const keptOr404 = (id: string): Company => {
    const company = companyOr404(id);
    booksOr404(company);
    return company;
  };

  /** Its postings in a date range, what they add up to by ledger, and the ledger's checks. */
  app.get('/companies/:id/ledger', (c) => c.json(ledgerView(store, keptOr404(c.req.param('id')), queryDate(c.req.query('from')), queryDate(c.req.query('to')), today())));

  /**
   * Its accounts for one accounting period (`?period=<its last day>`; absent: the latest ended, or the
   * current one): trial balance, profit and loss, balance sheet exact and in whole pounds, the fixed
   * asset register, the director's loan, the bank reconciled, and what stops it being ready.
   */
  app.get('/companies/:id/accounts', (c) => {
    const company = keptOr404(c.req.param('id'));
    const wanted = c.req.query('period');
    const period = queryDate(wanted);
    if (wanted && !period) throw new StoreError('A period is given by its last day, YYYY-MM-DD.', 400);
    const body = periodAccounts({ src: store, company, engine: ctx.analytics.companyEngine(company.id), today: today(), period });
    if (!body) throw new StoreError(period ? `${company.name} has no accounting period ending on ${formatDate(period)} in its books.` : `${company.name}’s books reach no accounting period yet.`, 404);
    return c.json(body);
  });

  /**
   * Its VAT returns from the books (`?period=<its last day>`; absent: the next to file): the periods and
   * their state, the return's nine boxes with their working and checks, the return filed against them,
   * the errors on returns filed, penalty points information and the thresholds. `format=csv`: the
   * return's nine boxes, ending with the disclaimer. Nothing is sent to HMRC.
   */
  app.get('/companies/:id/vat', (c) => {
    const company = keptOr404(c.req.param('id'));
    const wanted = c.req.query('period');
    const period = queryDate(wanted);
    if (wanted && !period) throw new StoreError('A VAT period is given by its last day, YYYY-MM-DD.', 400);
    const body = companyVat({ src: store, company, today: today(), period });
    if (!body) throw new StoreError(`${company.name} has no VAT period ending on ${formatDate(period ?? '')} in its books.`, 404);
    if (c.req.query('format') !== 'csv') return c.json(body);
    if (!body.ret) throw new StoreError(`${company.name} has no VAT return to export: it is not registered for VAT here.`, 404);
    return new Response(vatReturnCsv(company, body.ret, csvCell), {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="vat-return-${company.id}-${body.ret.period.end}.csv"` },
    });
  });

  /**
   * Its Corporation Tax computations from the books (`?period=<a CT period's last day>`; absent: the one
   * to work on next): the CT periods and their state, the computation (accounts' profit, adjustments,
   * pre-trading expenditure, capital allowances, losses, non-trading income, tax by financial year) with
   * the CT600's boxes and what stops it being ready. `format=csv`: the boxes and working, ending with the
   * disclaimer. Nothing is sent to HMRC.
   */
  app.get('/companies/:id/corporation-tax', (c) => {
    const company = keptOr404(c.req.param('id'));
    const wanted = c.req.query('period');
    const period = queryDate(wanted);
    if (wanted && !period) throw new StoreError('A Corporation Tax period is given by its last day, YYYY-MM-DD.', 400);
    const body = companyCorporationTax({ src: store, company, engine: ctx.analytics.companyEngine(company.id), today: today(), period });
    if (!body) throw new StoreError(`${company.name} has no Corporation Tax period ending on ${formatDate(period ?? '')} in its books.`, 404);
    if (c.req.query('format') !== 'csv') return c.json(body);
    if (!body.computation) throw new StoreError(`${company.name} has no Corporation Tax computation to export${period ? ' for that period: it is before these books' : ''}.`, 404);
    return new Response(ctComputationCsv(company, { form: body.form, disclaimer: body.disclaimer, computation: body.computation }, csvCell), {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="corporation-tax-${company.id}-${body.computation.period.end}.csv"` },
    });
  });

  // ─── Filing the accounts (analytics/accounts-filing.ts, FORMULAS.md §22, "Filing the accounts") ────

  /** A period's filing sheet, from its accounts and what you confirmed for it (`?period=<its last day>`). */
  const filingOf = (company: Company, period: string | undefined) => {
    const body = companyFiling({ src: store, company, engine: ctx.analytics.companyEngine(company.id), today: today(), period });
    if (!body) throw new StoreError(period ? `${company.name} has no accounting period ending on ${formatDate(period)} in its books.` : `${company.name}’s books reach no accounting period yet.`, 404);
    return body;
  };

  /**
   * Its micro-entity accounts as it files them (`?period=<its last day>`; absent: the latest ended, or
   * the current one): the balance sheet in the form's order and words with the period before, the notes,
   * the statements, eligibility and what must be done before filing. `format=csv` or `format=json`: the
   * figures to file, ending with the disclaimer. Nothing is sent to Companies House.
   */
  app.get('/companies/:id/filing', (c) => {
    const company = keptOr404(c.req.param('id'));
    const wanted = c.req.query('period');
    const period = queryDate(wanted);
    if (wanted && !period) throw new StoreError('A period is given by its last day, YYYY-MM-DD.', 400);
    const body = filingOf(company, period);
    const format = c.req.query('format');
    const name = `accounts-${company.id}-${body.period.end}`;
    if (format === 'csv') return new Response(filingCsv(company, body, csvCell), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` } });
    if (format === 'json') return new Response(JSON.stringify(filingJson(company, body), null, 2) + '\n', { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.json"` } });
    return c.json(body);
  });

  /**
   * What you confirm for a period's accounts: the average number employed (`employees`: a number, or null
   * to take it away) and the notes the books cannot work out (`notes`: replaced whole; null takes them
   * away). Yours alone: no agent token reaches it. Nothing that posts changes, so a locked period's notes
   * can still be put right.
   */
  app.put('/companies/:id/accounts-notes', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const body = await readJson(c, AccountsNotesBody);
    const name = companyOr404(id).name;
    await store.updateCompany(
      id,
      (company) => {
        if (!company) throw new StoreError('No such company', 404);
        const books = booksOr404(company);
        if (!accountingPeriodsOf(books, today()).some((p) => p.end === body.periodEnd)) throw new StoreError(`${company.name} has no accounting period ending on ${formatDate(body.periodEnd)}.`, 422);
        const others = <T extends { periodEnd: string }>(list: readonly T[] | undefined) => (list ?? []).filter((x) => x.periodEnd !== body.periodEnd);
        const employees = body.employees === undefined ? books.employees : [...others(books.employees), ...(body.employees === null ? [] : [{ periodEnd: body.periodEnd, average: body.employees }])].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
        // The approval is given on its own (below): notes saved without it leave it as it is.
        const was = books.accountsNotes?.find((x) => x.periodEnd === body.periodEnd);
        const approval = Object.fromEntries(APPROVAL_FIELDS.flatMap((f) => (was?.[f] === undefined ? [] : [[f, was[f]]])));
        const notes = body.notes === undefined ? books.accountsNotes : [...others(books.accountsNotes), ...(body.notes === null ? (Object.keys(approval).length ? [{ ...approval, periodEnd: body.periodEnd }] : []) : [{ ...approval, ...body.notes, periodEnd: body.periodEnd }])].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
        const { employees: _e, accountsNotes: _n, ...rest } = books;
        return CompanySchema.parse({ ...company, books: { ...rest, ...(employees?.length ? { employees } : {}), ...(notes?.length ? { accountsNotes: notes } : {}) }, updatedAt: nowISO() });
      },
      `company: ${name} accounts notes to ${body.periodEnd}`,
    );
    return c.json({ ok: true });
  });

  /**
   * Record the period's accounts as filed, once you have submitted them: lines A–K as the sheet works
   * them out now (the lines you saw must still be them), the day filed and its reference, and the
   * approval (day and director) as filed. Only when the sheet is ready; it locks the books through the
   * period's end. Never done by itself.
   */
  app.post('/companies/:id/accounts/filed', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const body = await readJson(c, AccountsFiledBody);
    const company = keptOr404(id);
    const sheet = filingOf(company, body.periodEnd);
    if (sheet.filing) throw new StoreError(`The accounts for the period to ${formatDate(body.periodEnd)} are recorded as filed already.`, 409);
    if (!sheet.ready) throw new StoreError(`Not ready to record as filed: ${sheet.gate.filter((g) => !g.ok).map((g) => g.label.toLowerCase()).join('; ')}.`, 422);
    const moved = MICRO_ENTITY_LINES.filter((l) => body.lines[l] !== sheet.lines[l]);
    if (moved.length) throw new StoreError(`The books have changed since you opened the sheet (line${moved.length === 1 ? '' : 's'} ${moved.join(', ')}): reload it and check what you filed.`, 409);
    const now = today();
    if (body.filedOn > now) throw new StoreError(`${formatDate(body.filedOn)} is in the future.`, 422);
    // The approval's days are the books' own check (`booksProblems`), as for any accounts filing recorded.
    const filing = CompanyFilingSchema.parse({ kind: 'accounts', periodStart: sheet.period.start, periodEnd: body.periodEnd, filedOn: body.filedOn, ...(body.reference ? { reference: body.reference } : {}), figures: sheet.lines, approvedOn: body.approvedOn, approvedBy: body.approvedBy, registeredOffice: body.registeredOffice, id: filingId(id, 'accounts', body.periodEnd), addedBy: 'owner' });
    await recordFiling(id, filing);
    return c.json(filing, 201);
  });

  /**
   * Record the book value of your shares at a period's end (FORMULAS.md §9, "Shares in a company"): its
   * net assets (K, as filed or as the books give it) × your shares ÷ the shares it has issued, never below
   * nothing, as a valuation of the account that carries them and a balance on it. Only for one class of
   * share, which you confirm is the only class it has issued (`oneClass`), so its issued shares are that
   * class's. The one write here that reaches a figure of yours, and only on your click.
   */
  app.post('/companies/:id/accounts/book-value', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const { periodEnd } = await readJson(c, z.object({ periodEnd: ISODateSchema, oneClass: z.literal(true, { error: 'Confirm that it has issued shares of your class only: a book value by class is not worked out here.' }) }));
    const company = keptOr404(id);
    const sheet = filingOf(company, periodEnd);
    const bv = sheet.bookValue;
    if (bv.why || bv.value === undefined) throw new StoreError(bv.why ?? 'There is no book value to record.', 422);
    if (bv.recorded) throw new StoreError(`A book value at ${formatDate(periodEnd)} is recorded already (${formatMoney(bv.recorded.value)}).`, 409);
    const account = store.account(company.accountId!);
    if (!account) throw new StoreError('The account that carries your shares is no longer in your data.', 422);
    const pounds = (n: number) => `£${n.toLocaleString('en-GB')}`;
    const worked = bv.netAssets > 0 ? `Book value: net assets ${pounds(bv.netAssets)} × ${bv.shares} of its ${bv.totalShares} ${bv.shareClass} shares (its only class), from its accounts to ${formatDate(periodEnd)}.` : `Book value: nothing (never below). Its accounts to ${formatDate(periodEnd)} show ${bv.netAssets < 0 ? `net liabilities of ${pounds(-bv.netAssets)}` : 'no net assets'}.`;
    // With what a book value leaves out, as many of its caveats as a note holds (400 characters).
    const note = bv.caveats.reduce((n, c) => (`${n} ${c}`.length <= 400 ? `${n} ${c}` : n), worked);
    const stamp = nowISO();
    const balance = BalanceSnapshotSchema.parse({ id: balanceId(account.id, periodEnd, bv.value, 'manual'), accountId: account.id, date: periodEnd, balance: bv.value, currency: 'GBP', kind: 'manual', dateSource: 'document', note, source: {}, createdAt: stamp });
    // Only a balance this request added is taken away if the valuation is not kept: one there already (the
    // same value on the same day, perhaps written by another request meanwhile) stays.
    const added = await store.addBalances([balance], `balance: ${account.name} book value at ${periodEnd}`);
    try {
      await store.updateCompany(
        id,
        (current) => {
          if (!current) throw new StoreError('No such company', 404);
          if (current.valuations.some((v) => v.asOf === periodEnd && v.method === 'net-assets')) throw new StoreError(`A book value at ${formatDate(periodEnd)} is recorded already.`, 409);
          return CompanySchema.parse({ ...current, valuations: [...current.valuations, { asOf: periodEnd, method: 'net-assets', netAssets: bv.netAssets, value: bv.value, note, balanceId: balance.id, source: {} }], updatedAt: stamp });
        },
        `company: ${company.name} book value at ${periodEnd}`,
      );
    } catch (err) {
      if (added > 0) await store.deleteBalance(balance.id, `balance: ${account.name} book value at ${periodEnd} not kept`);
      throw err;
    }
    return c.json({ ok: true, value: bv.value, balanceId: balance.id }, 201);
  });

  /** The rows to code (uncoded first), the links between its rows and yours and what could be linked, its journals and book rules. */
  app.get('/companies/:id/coding', (c) => c.json(codingView(store, keptOr404(c.req.param('id')), queryDate(c.req.query('from')), queryDate(c.req.query('to')))));

  /** A row of this company's books: one of its own accounts' rows, or a row of yours paid for or lent to it. */
  const rowOf = (company: Company, txId: string): Transaction => {
    const t = store.transaction(txId);
    const account = t ? store.account(t.accountId) : undefined;
    if (!t || !account || (account.companyId ? account.companyId !== company.id : t.company?.id !== company.id)) throw new StoreError(`No such row in ${company.name}’s books.`, 404);
    return t;
  };

  /**
   * Code a row: yours, so nothing else changes it. `books: null` leaves it uncoded on purpose (a coding
   * of yours that says so, which book rules leave); with `reset: true` it has no coding at all, and the
   * book rules may code it again.
   */
  app.put('/companies/:id/rows/:txId/books', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const t = rowOf(company, c.req.param('txId'));
    const { books, reset } = await readJson(c, CodingBody);
    if (books) {
      const place = codingPlace(t, { account: (id) => store.account(id), company: (id) => store.company(id) });
      if ('problem' in place) throw new StoreError(place.problem, 422);
      if (isLinked(t) && !(books.ledger === 'directors-loan' && !books.lines?.length && !books.vat)) throw new StoreError('It is linked to money between you and the company, so it is the director’s loan: unlink it first to code it otherwise.', 422);
    }
    const next = books ? { ...books, setBy: 'user' as const } : reset ? undefined : { uncoded: true as const, setBy: 'user' as const };
    await store.updateTransactions([{ id: t.id, patch: { books: next } }], `books: ${company.name} ${books ? 'code' : reset ? 'reset' : 'leave uncoded'} ${t.id}`);
    // Back to no coding: the book rules code it again, as they would have.
    if (reset) {
      const patches = bookRulePatches(store, company.id, { only: new Set([t.id]) });
      if (patches.length) await store.updateTransactions(patches.map(({ id, patch }) => ({ id, patch })), `books: ${company.name} rule codes ${t.id}`, { locked: 'skip' });
    }
    return c.json(store.transaction(t.id));
  });

  /** Link a company row to rows of yours lent to it or repaid by it (null: take the link away; []: linked to none). */
  app.put('/companies/:id/rows/:txId/link', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const t = rowOf(company, c.req.param('txId'));
    if (!store.account(t.accountId)?.companyId) throw new StoreError('A link is set on the company’s row, naming the rows of yours that are the same money.', 422);
    const { rows, fee } = await readJson(c, LinkBody);
    for (const id of rows ?? []) rowOf(company, id);
    if (fee !== undefined && !rows?.length) throw new StoreError('A fee is confirmed on a link to rows of yours.', 422);
    const [updated] = await store.updateTransactions([{ id: t.id, patch: { companyLink: rows === null ? undefined : { rows, setBy: 'user', ...(fee !== undefined ? { fee } : {}) } } }], `books: ${company.name} ${rows?.length ? 'link' : 'unlink'} ${t.id}`);
    return c.json(updated);
  });

  /** Link what the app would link by itself now (exact, unique, within 4 days), without re-working every row. */
  app.post('/companies/:id/links/auto', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const patches = autoLinkPatches(store, company.id);
    if (patches.length) await store.updateTransactions(patches, `books: ${company.name} links worked out (${patches.length})`, { locked: 'skip' });
    return c.json({ changed: patches.length });
  });

  /** A prior-period adjustment names an earlier accounting period of the company's (FORMULAS.md §22, "Prior-period adjustments"). */
  const checkPriorPeriod = (company: Company, journal: Pick<Journal, 'date' | 'lines' | 'opening' | 'priorPeriodAdjustment'>) => {
    const problem = priorPeriodProblem(company.books!, journal);
    if (problem) throw new StoreError(problem, 422);
  };

  /** Write a journal. */
  app.post('/companies/:id/journals', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const { journal } = await readJson(c, JournalBody);
    checkPriorPeriod(company, journal);
    const stamp = nowISO();
    const saved = await store.putJournal({ ...journal, id: `jnl_${randomHex(6)}`, companyId: company.id, createdBy: 'owner', createdAt: stamp, updatedAt: stamp } satisfies Journal, `books: ${company.name} journal ${journal.memo}`);
    return c.json(saved, 201);
  });

  /** Change a journal (yours from then on). */
  app.put('/companies/:id/journals/:jid', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const was = store.journal(c.req.param('jid'));
    if (!was || was.companyId !== company.id) throw new StoreError('No such journal', 404);
    const body = await readJson(c, JournalBody);
    checkPriorPeriod(company, body.journal);
    // What the form gives, whole (evidence it leaves out is taken away), on the journal's own id and company.
    const saved = await store.putJournal({ ...body.journal, id: was.id, companyId: was.companyId, createdBy: 'owner', createdAt: was.createdAt, updatedAt: nowAfter(was.updatedAt) }, `books: ${company.name} journal ${body.journal.memo}`, body.was ? { was: body.was } : {});
    return c.json(saved);
  });

  app.delete('/companies/:id/journals/:jid', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const was = store.journal(c.req.param('jid'));
    if (!was || was.companyId !== company.id) throw new StoreError('No such journal', 404);
    await store.deleteJournal(was.id, `books: ${company.name} journal removed ${was.memo}`);
    return c.json({ ok: true });
  });

  /** A company's book rules applied to its rows now: each row they reach takes what they make of it. */
  const applyBookRules = async (company: Company, label: string) => {
    const patches = bookRulePatches(store, company.id);
    if (patches.length) await store.updateTransactions(patches.map(({ id, patch }) => ({ id, patch })), `books: ${company.name} rule ${label} (${patches.length} coded)`, { locked: 'skip' });
    return patches.length;
  };

  /** Add a book rule, and code the rows it matches. */
  app.post('/companies/:id/book-rules', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const body = await readJson(c, BookRuleBody);
    if (body.match.company?.id !== company.id) throw new StoreError(`A book rule here names ${company.name}.`, 422);
    const stamp = nowISO();
    const rule: Rule = { ...body, id: ruleId(), createdAt: stamp, updatedAt: stamp };
    await store.setBookRules(company.id, [...companyBookRules(store, company.id), rule], `books: ${company.name} rule ${rule.name ?? rule.match.value}`);
    const coded = await applyBookRules(company, rule.name ?? rule.match.value);
    return c.json({ rule, coded }, 201);
  });

  app.put('/companies/:id/book-rules/:ruleId', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const rules = companyBookRules(store, company.id);
    const was = rules.find((r) => r.id === c.req.param('ruleId'));
    if (!was) throw new StoreError('No such rule', 404);
    const body = await readJson(c, BookRuleBody);
    if (body.match.company?.id !== company.id) throw new StoreError(`A book rule here names ${company.name}.`, 422);
    const next = RuleSchema.parse({ ...body, id: was.id, createdAt: was.createdAt, updatedAt: nowISO() });
    await store.setBookRules(company.id, rules.map((r) => (r.id === was.id ? next : r)), `books: ${company.name} rule ${next.name ?? next.match.value}`);
    const coded = await applyBookRules(company, next.name ?? next.match.value);
    return c.json({ rule: next, coded });
  });

  app.delete('/companies/:id/book-rules/:ruleId', async (c) => {
    ownerOnly(c);
    const company = keptOr404(c.req.param('id'));
    const rules = companyBookRules(store, company.id);
    const was = rules.find((r) => r.id === c.req.param('ruleId'));
    if (!was) throw new StoreError('No such rule', 404);
    await store.setBookRules(company.id, rules.filter((r) => r.id !== was.id), `books: ${company.name} rule removed ${was.name ?? was.match.value}`);
    const coded = await applyBookRules(company, `${was.name ?? was.match.value} (removed)`);
    return c.json({ ok: true, coded });
  });

  // ─── /company-books/:companyId (FORMULAS.md §22: "The iXBRL file", "VAT returns", "Prior-period adjustments") ──
  //
  // What a company's books were given after their first routes, all under its own id. A period
  // (`:periodId`) is an accounting period of its, by its last day.

  /** An accounting period named in a path, by its last day. */
  const periodParam = (c: Context): string => {
    const period = queryDate(c.req.param('periodId'));
    if (!period) throw new StoreError('A period is given by its last day, YYYY-MM-DD.', 400);
    return period;
  };
  const companyParam = (c: Context): Company => keptOr404(c.req.param('companyId')!);

  /** Whether the period's accounts can be made into an iXBRL file, and each thing that stops it (`?profitAndLoss=1`: the one HMRC takes). */
  app.get('/company-books/:companyId/accounts/:periodId/ixbrl/readiness', (c) => c.json(ixbrlReadiness(filingOf(companyParam(c), periodParam(c)), today(), { profitAndLoss: c.req.query('profitAndLoss') === '1' })));

  /**
   * The period's accounts as an iXBRL file to check and file yourself (Companies House's software filing;
   * with `?profitAndLoss=1`, the accounts HMRC takes beside a CT600). 422 with what is missing until they
   * are ready: a file with a mandatory tag missing would be refused. Made here; sent nowhere.
   */
  app.get('/company-books/:companyId/accounts/:periodId/ixbrl', (c) => {
    const company = companyParam(c);
    const sheet = filingOf(company, periodParam(c));
    const profitAndLoss = c.req.query('profitAndLoss') === '1';
    const ready = ixbrlReadiness(sheet, today(), { profitAndLoss });
    if (!ready.ready) return c.json({ error: `The iXBRL file cannot be made yet: ${ready.blockers.map((b) => b.text).join(' ')}`, blockers: ready.blockers }, 422);
    const name = profitAndLoss ? ready.fileName.replace(/\.xhtml$/, '-with-profit-and-loss.xhtml') : ready.fileName;
    return new Response(accountsIxbrl(sheet, { profitAndLoss }), { headers: { 'Content-Type': 'application/xhtml+xml; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` } });
  });

  /**
   * The approval the accounts will state, given before they are recorded as filed so their file can be
   * made: the day the board approved them, the director who signs, the registered office, and what the
   * company did in the period, which HMRC asks for. Yours alone.
   */
  app.put('/company-books/:companyId/accounts/:periodId/approval', async (c) => {
    ownerOnly(c);
    const company = companyParam(c);
    const periodEnd = periodParam(c);
    const body = await readJson(c, ApprovalBody);
    let saved: Pick<AccountsNotes, (typeof APPROVAL_FIELDS)[number]> = {};
    await store.updateCompany(
      company.id,
      (current) => {
        if (!current) throw new StoreError('No such company', 404);
        const books = booksOr404(current);
        if (!accountingPeriodsOf(books, today()).some((p) => p.end === periodEnd)) throw new StoreError(`${current.name} has no accounting period ending on ${formatDate(periodEnd)}.`, 404);
        const was = books.accountsNotes?.find((n) => n.periodEnd === periodEnd);
        const next: Record<string, unknown> = { ...was, periodEnd };
        for (const f of APPROVAL_FIELDS) if (body[f] === null) delete next[f];
        else if (body[f] !== undefined) next[f] = body[f];
        const notes = AccountsNotesSchema.parse(next);
        saved = Object.fromEntries(APPROVAL_FIELDS.flatMap((f) => (notes[f] === undefined ? [] : [[f, notes[f]]])));
        const accountsNotes = [...(books.accountsNotes ?? []).filter((n) => n.periodEnd !== periodEnd), notes].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
        const added = addedBooksProblems(books, { ...books, accountsNotes });
        if (added.length) throw new StoreError(added.join(' '), 422);
        return CompanySchema.parse({ ...current, books: { ...books, accountsNotes }, updatedAt: nowISO() });
      },
      `company: ${company.name} accounts approval to ${periodEnd}`,
    );
    return c.json(saved);
  });

  /** How it accounts for VAT: the scheme now and each one used, and the Flat Rate Scheme's sectors with their percentages today. */
  app.get('/company-books/:companyId/vat/scheme', (c) => {
    const vat = companyParam(c).books!.vat;
    const now = today();
    return c.json({
      registeredFrom: vat?.registeredFrom ?? null,
      scheme: vat?.scheme ?? null,
      schemeHistory: vat?.schemeHistory ?? [],
      now: vat ? vatSchemeOn(vat, now) : null,
      warnings: flatRateJoinWarnings(store, companyParam(c), now),
      schemes: VAT_SCHEMES.map((id) => ({ id, label: VAT_SCHEME_LABELS[id] })),
      sectors: VAT_FLAT_RATE_SECTORS.map((s) => ({ id: s.id, label: s.label, percent: ruleOn(s.rates, now).percent })),
    });
  });

  /**
   * Set how it accounts for VAT, whole: the scheme from registration and every change since. A return is
   * worked out by the scheme of its own period, so a change leaves the returns before it as they were; one
   * that would move a return filed is refused (422, naming each) until `confirmFiledPeriods` names it.
   */
  app.put('/company-books/:companyId/vat/scheme', async (c) => {
    ownerOnly(c);
    const company = companyParam(c);
    const { scheme, schemeHistory, was, confirmFiledPeriods } = await readJson(c, VatSchemeBody);
    let updatedAt = '';
    await store.updateCompany(
      company.id,
      (current) => {
        if (!current) throw new StoreError('No such company', 404);
        const books = booksOr404(current);
        if (was !== undefined && was !== books.updatedAt) throw new StoreError(`${current.name}’s books changed since you opened them: reload and make your change again.`, 409);
        if (!books.vat) throw new StoreError(`${current.name} is not registered for VAT here: give its registration in its settings first.`, 422);
        const { schemeHistory: _h, ...vat } = books.vat;
        const next = CompanyBooksSchema.parse({ ...books, vat: { ...vat, scheme, ...(schemeHistory.length ? { schemeHistory } : {}) }, setBy: 'owner', updatedAt: nowAfter(books.updatedAt) });
        const added = addedBooksProblems(books, next);
        if (added.length) throw new StoreError(added.join(' '), 422);
        updatedAt = next.updatedAt;
        const changed = CompanySchema.parse({ ...current, books: next, updatedAt: nowISO() });
        keepFiledVat(current, changed, confirmFiledPeriods);
        return changed;
      },
      `company: ${company.name} VAT scheme`,
    );
    return c.json({ ok: true, updatedAt, warnings: flatRateJoinWarnings(store, companyOr404(company.id), today()) });
  });

  /** The errors of earlier periods corrected in one (`?period=<its last day>`; absent: the latest ended), with what they did to its opening reserves; null when there are none. */
  app.get('/company-books/:companyId/prior-period-adjustments', (c) => {
    const company = companyParam(c);
    const wanted = c.req.query('period');
    const period = queryDate(wanted);
    if (wanted && !period) throw new StoreError('A period is given by its last day, YYYY-MM-DD.', 400);
    const accounts = periodAccounts({ src: store, company, engine: ctx.analytics.companyEngine(company.id), today: today(), period });
    if (!accounts) throw new StoreError(`${company.name} has no such accounting period in its books.`, 404);
    return c.json({ period: { start: accounts.period.start, end: accounts.period.end }, comparative: accounts.comparative ?? null, adjustments: accounts.priorPeriodAdjustments ?? null });
  });

  /** Correct an earlier period's error: a journal in the period it was found, saying which period it corrects and why. What was filed stays as it was. */
  app.post('/company-books/:companyId/prior-period-adjustments', async (c) => {
    ownerOnly(c);
    const company = companyParam(c);
    const { journal } = await readJson(c, PriorPeriodBody);
    checkPriorPeriod(company, journal);
    const stamp = nowISO();
    const saved = await store.putJournal({ ...journal, id: `jnl_${randomHex(6)}`, companyId: company.id, createdBy: 'owner', createdAt: stamp, updatedAt: stamp } satisfies Journal, `books: ${company.name} prior-period adjustment ${journal.memo}`);
    return c.json(saved, 201);
  });

  // ─── Dividends declared, their papers, and salary and dividends (analytics/director-pack.ts) ────────

  /** The company's ledger to today, and the Corporation Tax on its profits to a day that the ledger does not hold. */
  const forDividends = (company: Company) => {
    const ledger = companyLedger(store, company.id, { until: today() });
    return { postings: ledger.postings, taxOn: taxByDay({ src: store, company, engine: ctx.analytics.companyEngine(company.id), ledger }) };
  };
  const dividendsOf = (company: Company) => {
    const { postings, taxOn } = forDividends(company);
    return dividendViews(company, postings, taxOn);
  };
  const dividendParam = (c: Context, company: Company) => {
    const d = dividendsOf(company).find((x) => x.id === c.req.param('dividendId'));
    if (!d) throw new StoreError('No such dividend', 404);
    return d;
  };
  /** A dividend that adds up, naming only rows of this company's own accounts. */
  const checkDividend = (company: Company, d: CompanyDividendInput) => {
    const problems = dividendProblems(d, company.books!);
    for (const id of d.transactionIds ?? []) if (store.account(store.transaction(id)?.accountId ?? '')?.companyId !== company.id) problems.push(`${id} is not a row of ${company.name}’s own accounts.`);
    for (const id of d.journalIds ?? []) {
      const j = store.journal(id);
      if (j?.companyId !== company.id || !j.lines.some((l) => l.ledger === 'dividends')) problems.push(`${id} is not a journal of ${company.name}’s that pays a dividend.`);
    }
    if (problems.length) throw new StoreError(problems.join(' '), 422);
  };
  /** Write the company's dividends as `change` leaves them. */
  const writeDividends = (company: Company, change: (now: CompanyDividend[]) => CompanyDividend[], message: string) =>
    store.updateCompany(
      company.id,
      (current) => {
        if (!current) throw new StoreError('No such company', 404);
        const { dividends: now, ...books } = booksOr404(current);
        const dividends = change(now ?? []).sort((a, b) => a.declaredOn.localeCompare(b.declaredOn) || a.id.localeCompare(b.id));
        const added = addedBooksProblems(current.books, { ...books, dividends });
        if (added.length) throw new StoreError(added.join(' '), 422);
        return CompanySchema.parse({ ...current, books: { ...books, ...(dividends.length ? { dividends } : {}) }, updatedAt: nowISO() });
      },
      message,
    );

  /** The dividends it declared, newest first, each against the reserves the books show that day (CA 2006 s830) and what they show paid of it. */
  app.get('/company-books/:companyId/dividends', (c) => {
    const company = companyParam(c);
    const now = today();
    const { postings, taxOn } = forDividends(company);
    const available = availableForDividends(company, postings, now, taxOn);
    return c.json({ company: { id: company.id, name: company.name }, dividends: dividendViews(company, postings, taxOn), availableToday: available.available, today: available } satisfies CompanyDividendsResponse);
  });

  /**
   * Record a dividend the board declared. It posts nothing: its payment (or a journal crediting the
   * director's loan) does. One the reserves do not cover is recorded, with the warning beside it: it is a
   * record of what was done, and says it may be unlawful.
   */
  app.post('/company-books/:companyId/dividends', async (c) => {
    ownerOnly(c);
    const company = companyParam(c);
    const input = await readJson(c, CompanyDividendInputSchema);
    checkDividend(company, input);
    const d = CompanyDividendSchema.parse({ ...input, id: `div_${randomHex(6)}` });
    await writeDividends(company, (now) => [...now, d], `company: ${company.name} dividend declared ${d.declaredOn}`);
    return c.json(dividendsOf(companyOr404(company.id)).find((x) => x.id === d.id), 201);
  });

  app.get('/company-books/:companyId/dividends/:dividendId', (c) => c.json(dividendParam(c, companyParam(c))));

  app.put('/company-books/:companyId/dividends/:dividendId', async (c) => {
    ownerOnly(c);
    const company = companyParam(c);
    const { id } = dividendParam(c, company);
    const input = await readJson(c, CompanyDividendInputSchema);
    checkDividend(company, input);
    await writeDividends(company, (now) => now.map((x) => (x.id === id ? CompanyDividendSchema.parse({ ...input, id }) : x)), `company: ${company.name} dividend ${id} changed`);
    return c.json(dividendsOf(companyOr404(company.id)).find((x) => x.id === id));
  });

  app.delete('/company-books/:companyId/dividends/:dividendId', async (c) => {
    ownerOnly(c);
    const company = companyParam(c);
    const { id } = dividendParam(c, company);
    await writeDividends(company, (now) => now.filter((x) => x.id !== id), `company: ${company.name} dividend ${id} removed`);
    return c.json({ ok: true });
  });

  /** A dividend's papers: `format=html` a page to print, `format=text` plain text, else the document as JSON. */
  const paper = (c: Context, make: typeof dividendVouchers) => {
    const company = companyParam(c);
    const { reserves, paid: _p, ...d } = dividendParam(c, company);
    const doc = make(company, d, reserves);
    const format = c.req.query('format');
    const name = `${doc.kind === 'voucher' ? 'dividend-voucher' : 'board-minutes'}-${company.id}-${d.declaredOn}`;
    if (format === 'html') return new Response(documentHtml(doc), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `inline; filename="${name}.html"` } });
    if (format === 'text') return new Response(documentText(doc), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.txt"` } });
    return c.json(doc);
  };
  /** The voucher for each shareholder. */
  app.get('/company-books/:companyId/dividends/:dividendId/voucher', (c) => paper(c, dividendVouchers));
  /** The minutes of the board meeting that declared it. */
  app.get('/company-books/:companyId/dividends/:dividendId/minutes', (c) => paper(c, boardMinutes));

  /**
   * What a salary and a dividend come to in tax: arithmetic on the figures in the body and nothing else.
   * The company in the path is only where the page is: neither its books nor any record of yours is read.
   */
  app.post('/company-books/:companyId/salary-dividend-model', async (c) => {
    companyParam(c);
    const model = salaryDividendModel(await readJson(c, SalaryDividendInputSchema));
    if ('problem' in model) throw new StoreError(model.problem, 422);
    return c.json(model);
  });

  // ─── Questions about the company (company-ask.ts): its own books, its own conversations ───────────────

  const Question = z.object({ question: z.string().min(1).max(2000), model: z.string().min(1).max(120).optional() });
  const companyAsk = () => {
    if (!ctx.companyAsk) throw new StoreError('Questions about a company are not available here.', 503);
    return ctx.companyAsk;
  };
  const yours = (c: Context) => {
    if (agentTokenOf(c)) throw new StoreError('Only you can ask, signed in.', 403);
  };

  /** This company's conversations, and the models that can answer. */
  app.get('/company-books/:companyId/ask', async (c) => {
    const company = companyParam(c);
    const ask = companyAsk();
    const [presets, { model }] = await Promise.all([ctx.models.registry.askPresets(store.settings), ask.resolveModel()]);
    return c.json({
      company: { id: company.id, name: company.name },
      conversations: ask.list(company.id),
      // How a model does on Ask's evaluation says nothing of this: none is said to have passed it.
      models: ctx.models.registry.toAskOptionViews(presets).map(({ readiness: _r, ...m }) => m),
      defaultModel: model,
      maxToolCalls: store.settings.ask.maxToolCalls,
      busy: ask.busy(),
      retentionDays: ctx.sessions.limits.days,
    } satisfies CompanyAskListResponse);
  });

  /** Ask about the company: a new conversation, or a follow-up in one of its own (`conversationId`). 202: it is answered in the background. */
  app.post('/company-books/:companyId/ask', async (c) => {
    yours(c);
    const company = companyParam(c);
    const { conversationId, ...input } = await readJson(c, Question.extend({ conversationId: z.string().max(60).optional() }));
    return c.json(conversationId ? await companyAsk().ask(company.id, conversationId, input) : await companyAsk().start(company.id, input), 202);
  });

  app.get('/company-books/:companyId/ask/:conversationId', (c) => c.json(companyAsk().get(companyParam(c).id, c.req.param('conversationId'))));

  /** Stop the question being answered (or take back one waiting: `turnId`). */
  app.post('/company-books/:companyId/ask/:conversationId/cancel', async (c) => {
    yours(c);
    const { turnId } = await readJson(c, z.object({ turnId: z.string().optional() }));
    return c.json(await companyAsk().cancel(companyParam(c).id, c.req.param('conversationId'), turnId));
  });

  /** Delete: off the company's list. It is kept until the retention period ends. */
  app.delete('/company-books/:companyId/ask/:conversationId', async (c) => {
    yours(c);
    await companyAsk().hide(companyParam(c).id, c.req.param('conversationId'));
    return c.json({ hidden: true });
  });

  return app;
}
